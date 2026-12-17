const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const applicationService = require("../src/services/class.application.service");
const classApplicationAdmin = require("../src/services/classApplicationAdmin.service");
const cancellationAdmin = require("../src/services/cancellationAdmin.service");
const attendanceService = require("../src/services/attendance.service");
const outboxService = require("../src/services/outbox.service");
const ClassModel = require("../src/models/class.model");
const applicationRepository = require("../src/repositories/class.application.repository");
const tutorRepository = require("../src/repositories/tutor.repository");
const userRepository = require("../src/repositories/user.repository");

const DAY = 24 * 60 * 60 * 1000;

// Chạy qua class.repository thật, chỉ chặn ở model để bắt đúng dữ liệu ghi xuống bài đăng.
const run = async (t, { status, origin = "invite", startsIn = DAY, classOpen = true }, action) => {
  const classItem = {
    _id: "cls-1",
    classCode: "LOP1",
    subject: "Toán",
    createdBy: "poster-1",
    startDate: new Date(Date.now() + startsIn),
  };
  const application = {
    _id: "app-1",
    status,
    origin,
    classId: classItem,
    tutorId: { _id: "tutor-1", userId: { _id: "tutor-u1", fullName: "Gia sư A" } },
  };
  const returns = (target, name, value) => t.mock.method(target, name, async () => value);
  returns(mongoose, "startSession", { withTransaction: (work) => work({}), endSession: async () => {} });
  returns(applicationRepository, "findById", application);
  returns(applicationRepository, "transitionStatus", application);
  returns(applicationRepository, "guardFeePayment", application);
  returns(userRepository, "findAllByRole", []);
  returns(tutorRepository, "findByUserId", application.tutorId);
  returns(tutorRepository, "decrementClassStats", null);
  returns(userRepository, "findById", { fullName: "Gia sư A" });
  returns(attendanceService, "handleApplicationCancelled", null);
  const notify = returns(outboxService, "enqueueNotification", null);
  const write = t.mock.method(ClassModel, "findOneAndUpdate", () => ({
    lean: async () => (classOpen ? classItem : null),
  }));

  await action();
  const update = write.mock.calls[0]?.arguments[1];
  return {
    update: update?.$set ?? update,
    posterMessage: notify.mock.calls.map((c) => c.arguments[0]).find((n) => n.userId === "poster-1").message,
  };
};

const decline = () => applicationService.declineInvitation("tutor-u1", "app-1", "Bận lịch");
const reject = () => classApplicationAdmin.rejectClassApplication("app-1", "Chưa phù hợp");
const cancel = () => cancellationAdmin.approveCancellation("app-1");
const withdraw = () => applicationService.cancelApplication("tutor-u1", "app-1", "Bận lịch");

for (const [name, status, action] of [
  ["gia sư từ chối lời mời", "invited", decline],
  ["admin từ chối gia sư được mời", "selected", reject],
  ["admin duyệt hủy lớp", "cancel_requested", cancel],
  ["gia sư rút khi chờ admin duyệt", "selected", withdraw],
  ["gia sư bỏ lớp chưa đóng phí", "approved", withdraw],
]) {
  test(`${name}: bài thành công khai và người đăng được báo`, async (t) => {
    const { update, posterMessage } = await run(t, { status }, action);
    assert.equal(update.requestedTutorId, null);
    assert.match(posterMessage, /công khai/);
  });
}

test("bài đã hết hạn: vẫn từ chối được, không báo là đã công khai", async (t) => {
  const { posterMessage } = await run(t, { status: "invited", classOpen: false }, decline);
  assert.doesNotMatch(posterMessage, /công khai/);
});

test("gia sư rời lớp đang học: lớp mở lại với ngày bắt đầu mới, không hết hạn", async (t) => {
  const { update, posterMessage } = await run(t, { status: "cancel_requested", startsIn: -DAY }, cancel);
  assert.equal(update.status, "open");
  assert.ok(update.startDate > new Date(Date.now() + 5 * DAY));
  assert.match(posterMessage, /dời sang/);
});

test("gia sư rời lớp còn xa ngày học: giữ nguyên ngày bắt đầu", async (t) => {
  const { update } = await run(t, { status: "cancel_requested", startsIn: 10 * DAY }, cancel);
  assert.equal(update.startDate, undefined);
});

test("tiền vừa về lúc bấm hủy: không hủy ngay được nữa", async (t) => {
  await assert.rejects(
    run(t, { status: "approved" }, () => {
      t.mock.method(applicationRepository, "guardFeePayment", async () => null);
      return withdraw();
    }),
    (err) => err.statusCode === 409,
  );
});

test("admin từ chối gia sư tự ứng tuyển: bảo chọn người khác trong danh sách", async (t) => {
  const { update, posterMessage } = await run(t, { status: "selected", origin: "apply" }, reject);
  assert.equal(update, undefined);
  assert.match(posterMessage, /danh sách ứng tuyển/);
});
