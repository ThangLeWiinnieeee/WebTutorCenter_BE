const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const applicationService = require("../src/services/class.application.service");
const classService = require("../src/services/class.service");
const tutorService = require("../src/services/tutor.service");
const outboxService = require("../src/services/outbox.service");
const learnerAffinityService = require("../src/services/learnerAffinity.service");
const attendanceService = require("../src/services/attendance.service");
const classRepository = require("../src/repositories/class.repository");
const applicationRepository = require("../src/repositories/class.application.repository");
const tutorRepository = require("../src/repositories/tutor.repository");
const userRepository = require("../src/repositories/user.repository");
const { ClassApplicationMapper } = require("../src/mappers");
const locationCache = require("../src/utils/locationCache");

const POSTER_PHONE = "0900000001";
const POSTER_ADDRESS = "Số 1 đường Bí Mật";
const TUTOR_PHONE = "0911111111";
const TUTOR_EMAIL = "giasu@example.com";

const classItem = {
  _id: "cls-1",
  createdBy: "poster-1",
  status: "open",
  subject: "Toán",
  contactPhone: POSTER_PHONE,
  locationLabel: POSTER_ADDRESS,
  provinceName: "Hà Nội",
  districtName: "Ba Đình",
};
const tutor = {
  _id: "tutor-1",
  status: "approved",
  subjects: ["Toán"],
  phone: TUTOR_PHONE,
  userId: { _id: "tutor-u1", fullName: "Gia sư A", email: TUTOR_EMAIL },
};

const stub = (t, application) => {
  const full = { _id: "app-1", classId: classItem, tutorId: tutor, ...application };
  const returns = (target, name, value) => t.mock.method(target, name, async () => value);

  returns(mongoose, "startSession", { withTransaction: (work) => work({}), endSession: async () => {} });
  returns(classRepository, "findById", classItem);
  returns(classRepository, "guardOpen", classItem);
  returns(classRepository, "guardMatched", classItem);
  returns(classRepository, "openToPublic", classItem);
  returns(classRepository, "transitionStatus", classItem);
  returns(attendanceService, "handleApplicationCancelled", null);
  returns(applicationRepository, "guardFeePayment", full);
  returns(tutorRepository, "decrementClassStats", null);
  returns(applicationRepository, "findById", full);
  returns(applicationRepository, "findLockingByClassId", null);
  returns(applicationRepository, "findByClassAndTutor", null);
  returns(applicationRepository, "findApprovedByClassId", full);
  returns(applicationRepository, "findOtherSelected", null);
  returns(applicationRepository, "resetOtherSelectedToPending", null);
  returns(applicationRepository, "transitionStatus", full);
  returns(applicationRepository, "create", full);
  returns(tutorRepository, "findByUserId", tutor);
  returns(tutorRepository, "incrementSubjectAffinity", null);
  returns(userRepository, "findById", { fullName: "Gia sư A" });
  returns(userRepository, "findAllByRole", []);
  returns(outboxService, "enqueueNotification", null);
  returns(learnerAffinityService, "recordClass", null);
  returns(locationCache, "ensureLoaded", null);
  t.mock.method(tutorService, "hasCompleteDocuments", () => true);
};

// Không kiểm tra từng field: liên hệ không được xuất hiện ở bất kỳ đâu trong phản hồi.
const assertNoContact = (dto) => {
  const body = JSON.stringify(dto);
  for (const secret of [POSTER_PHONE, POSTER_ADDRESS, TUTOR_PHONE, TUTOR_EMAIL]) {
    assert.ok(!body.includes(secret), `phản hồi lộ "${secret}"`);
  }
  assert.equal(dto.id, "app-1");
};

const actions = [
  ["gia sư ứng tuyển", { status: "pending" }, () => applicationService.applyForClass("tutor-u1", "cls-1")],
  ["người đăng chọn gia sư", { status: "pending" }, () => applicationService.selectApplicant("poster-1", "cls-1", "app-1")],
  ["gia sư hủy đơn đang chờ", { status: "pending" }, () => applicationService.cancelApplication("tutor-u1", "app-1", "Bận")],
  ["gia sư hủy đơn đã duyệt, chưa đóng phí", { status: "approved" }, () => applicationService.cancelApplication("tutor-u1", "app-1", "Bận")],
  ["gia sư nhận lời mời", { status: "invited", origin: "invite" }, () => applicationService.acceptInvitation("tutor-u1", "app-1")],
  ["gia sư từ chối lời mời", { status: "invited", origin: "invite" }, () => applicationService.declineInvitation("tutor-u1", "app-1", "Bận")],
];

for (const [name, application, run] of actions) {
  test(`${name}: phản hồi không chứa liên hệ của hai bên`, async (t) => {
    stub(t, application);
    assertNoContact(await run());
  });
}

for (const [who, user, feePaid, expected] of [
  ["người đăng, chưa trả phí", { id: "poster-1", role: "user" }, false, null],
  ["người đăng, đã trả phí", { id: "poster-1", role: "user" }, true, TUTOR_PHONE],
  ["admin, chưa trả phí", { id: "admin-1", role: "admin" }, false, TUTOR_PHONE],
]) {
  test(`chi tiết lớp — SĐT gia sư đã ghép: ${who}`, async (t) => {
    stub(t, { status: "approved", feePaid });
    const dto = await classService.getClassById("cls-1", user);
    assert.equal(dto.matchedTutor.fullName, "Gia sư A");
    assert.equal(dto.matchedTutor.phone, expected);
  });
}

test("danh sách bài đăng — SĐT gia sư đã ghép chỉ có sau khi trả phí", () => {
  const phoneOf = (feePaid) => ClassApplicationMapper.toMatchedTutorDTO({ tutorId: tutor, feePaid }).phone;
  assert.equal(phoneOf(false), null);
  assert.equal(phoneOf(true), TUTOR_PHONE);
});
