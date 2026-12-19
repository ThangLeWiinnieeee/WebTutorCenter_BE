const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const tutorService = require("../src/services/tutor.service");
const tutorAdminService = require("../src/services/tutorAdmin.service");
const tutorRepository = require("../src/repositories/tutor.repository");
const userRepository = require("../src/repositories/user.repository");
const subjectService = require("../src/services/subject.service");
const cccdService = require("../src/services/cccd.service");
const notificationService = require("../src/services/notification.service");
const outboxService = require("../src/services/outbox.service");
const { TutorMapper } = require("../src/mappers");
const MESSAGE = require("../src/constants/message");

const USER_ID = "user-1";
const formData = () => ({ subjects: ["Toán"], occupationStatus: "student", bio: "Hồ sơ đã sửa" });

// Giả lập DB: `existing` là hồ sơ đang có, `transitioned` là kết quả chuyển trạng thái có điều kiện.
const stub = (t, { existing = null, transitioned = null } = {}) => {
  t.mock.method(userRepository, "findById", async () => ({ _id: USER_ID }));
  t.mock.method(tutorRepository, "findByUserId", async () => existing);
  t.mock.method(cccdService, "consumeVerificationReceipt", () => ({ decision: "pass" }));
  t.mock.method(subjectService, "getActiveSubjectNames", async () => ["Toán"]);
  t.mock.method(TutorMapper, "toDTO", async (tutor) => tutor);
  return {
    create: t.mock.method(tutorRepository, "create", async (data) => data),
    transition: t.mock.method(tutorRepository, "transitionStatus", async () => transitioned),
    notify: t.mock.method(notificationService, "createNotification", async () => {}),
  };
};

test("hồ sơ bị từ chối được nộp lại: cập nhật hồ sơ cũ về chờ duyệt và xóa lý do từ chối", async (t) => {
  const calls = stub(t, {
    existing: { _id: "tutor-1", status: "rejected" },
    transitioned: { _id: "tutor-1", status: "pending" },
  });

  const result = await tutorService.registerTutor(USER_ID, formData());

  assert.equal(result.status, "pending");
  assert.equal(calls.create.mock.callCount(), 0);
  const [id, expectedStatus, update] = calls.transition.mock.calls[0].arguments;
  assert.equal(id, "tutor-1");
  assert.equal(expectedStatus, "rejected");
  assert.equal(update.status, "pending");
  assert.equal(update.rejectionReason, null);
  assert.equal(update.bio, "Hồ sơ đã sửa");
  assert.equal(calls.notify.mock.callCount(), 1);
});

for (const status of ["pending", "approved"]) {
  test(`hồ sơ ${status} vẫn không được đăng ký lại`, async (t) => {
    const calls = stub(t, { existing: { _id: "tutor-1", status } });
    await assert.rejects(
      () => tutorService.registerTutor(USER_ID, formData()),
      (err) => err.statusCode === 409 && err.message === MESSAGE.TUTOR_ALREADY_REGISTERED,
    );
    assert.equal(calls.transition.mock.callCount(), 0);
  });
}

test("CCCD đã thuộc tài khoản gia sư khác thì không đăng ký được", async (t) => {
  const calls = stub(t);
  t.mock.method(cccdService, "consumeVerificationReceipt", () => ({ idNumberHash: "h1" }));
  t.mock.method(tutorRepository, "isCccdUsedByOther", async () => true);
  await assert.rejects(
    () => tutorService.registerTutor(USER_ID, { ...formData(), cccdVerificationReceipt: "receipt" }),
    (err) => err.statusCode === 409 && err.message === MESSAGE.CCCD_ALREADY_USED,
  );
  assert.equal(calls.create.mock.callCount(), 0);
});

test("không quét CCCD vẫn đăng ký được, nộp lại thì xóa kết quả quét cũ", async (t) => {
  const calls = stub(t, { transitioned: { _id: "tutor-1", status: "pending" } });
  await tutorService.registerTutor(USER_ID, formData());
  assert.equal(calls.create.mock.calls[0].arguments[0].cccdVerification, null);

  tutorRepository.findByUserId.mock.mockImplementation(async () => ({ _id: "tutor-1", status: "rejected" }));
  await tutorService.registerTutor(USER_ID, formData());
  assert.equal(calls.transition.mock.calls[0].arguments[2].cccdVerification, null);
});

test("gửi lại 2 lần cùng lúc: lần đến sau nhận 409, không gửi thêm thông báo", async (t) => {
  const calls = stub(t, { existing: { _id: "tutor-1", status: "rejected" }, transitioned: null });
  await assert.rejects(
    () => tutorService.registerTutor(USER_ID, formData()),
    (err) => err.statusCode === 409,
  );
  assert.equal(calls.notify.mock.callCount(), 0);
});

test("từ chối cùng một hồ sơ nhiều lần dùng dedupeKey khác nhau", async (t) => {
  stub(t, { transitioned: { _id: "tutor-1" } });
  t.mock.method(mongoose, "startSession", async () => ({
    withTransaction: async (work) => work({}),
    endSession: async () => {},
  }));
  t.mock.method(tutorRepository, "findById", async () => ({ _id: "tutor-1", userId: USER_ID, status: "pending" }));
  const enqueue = t.mock.method(outboxService, "enqueueNotification", async () => {});

  await tutorAdminService.rejectTutor("tutor-1", "Ảnh bằng cấp bị mờ");
  await tutorAdminService.rejectTutor("tutor-1", "Bằng cấp chưa đúng môn");

  const keys = enqueue.mock.calls.map((call) => call.arguments[0].dedupeKey);
  assert.equal(new Set(keys).size, 2);
});
