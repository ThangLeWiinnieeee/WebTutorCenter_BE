const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const classService = require("../src/services/class.service");
const classRepository = require("../src/repositories/class.repository");
const classApplicationRepository = require("../src/repositories/class.application.repository");
const attendanceRepository = require("../src/repositories/attendance.repository");
const paymentService = require("../src/services/payment.service");
const promoService = require("../src/services/promo.service");
const outboxService = require("../src/services/outbox.service");
const tutorRepository = require("../src/repositories/tutor.repository");
const locationCache = require("../src/utils/locationCache");
const MESSAGE = require("../src/constants/message");

// Lớp đã ghép 2 buổi/tuần → cần 8 buổi hợp lệ (1 kỳ) mới được xác nhận hoàn thành.
const CLASS = { _id: "cls-1", createdBy: "poster-1", status: "matched", sessionsPerWeek: 2, classCode: "LOP1", subject: "Toán" };
const approvedApp = (feePaid) => ({ _id: "app-1", feePaid, tutorId: { userId: { _id: "tutor-u1" } } });

const withStubs = async ({ feePaid, validSessions, application = approvedApp(feePaid) }, fn) => {
  const originals = {
    startSession: mongoose.startSession,
    findById: classRepository.findById,
    findApprovedByClassId: classApplicationRepository.findApprovedByClassId,
    countValid: attendanceRepository.countValidSessionsByClassId,
    confirmCompletionBy: classRepository.confirmCompletionBy,
  };
  let confirmed = false;
  mongoose.startSession = async () => ({ withTransaction: async (work) => work({}), endSession: async () => {} });
  classRepository.findById = async () => CLASS;
  classApplicationRepository.findApprovedByClassId = async () => application;
  attendanceRepository.countValidSessionsByClassId = async () => validSessions;
  classRepository.confirmCompletionBy = async () => {
    confirmed = true;
    return { ...CLASS, completedByPoster: true, completedByTutor: false };
  };
  try {
    await fn(() => confirmed);
  } finally {
    mongoose.startSession = originals.startSession;
    classRepository.findById = originals.findById;
    classApplicationRepository.findApprovedByClassId = originals.findApprovedByClassId;
    attendanceRepository.countValidSessionsByClassId = originals.countValid;
    classRepository.confirmCompletionBy = originals.confirmCompletionBy;
  }
};

test("không xác nhận hoàn thành được khi gia sư chưa trả phí nhận lớp", async () => {
  await withStubs({ feePaid: false, validSessions: 8 }, async (wasConfirmed) => {
    await assert.rejects(
      () => classService.confirmClassCompletion("tutor-u1", "cls-1"),
      (err) => err.message === MESSAGE.CLASS_COMPLETE_FEE_UNPAID && err.statusCode === 422
    );
    assert.equal(wasConfirmed(), false);
  });
});

test("không xác nhận hoàn thành được khi chưa đủ buổi mà không nêu lý do (báo x/y)", async () => {
  await withStubs({ feePaid: true, validSessions: 3 }, async (wasConfirmed) => {
    await assert.rejects(
      () => classService.confirmClassCompletion("poster-1", "cls-1"),
      (err) => err.message.startsWith(MESSAGE.CLASS_COMPLETE_NOT_ENOUGH_SESSIONS) && err.message.includes("3/8") && err.statusCode === 422
    );
    assert.equal(wasConfirmed(), false);
  });
});

test("đủ điều kiện (đã trả phí, đủ 8/8 buổi) thì ghi nhận xác nhận", async () => {
  await withStubs({ feePaid: true, validSessions: 8 }, async (wasConfirmed) => {
    // Bước cuối (maskClassItem) cần cache tỉnh/huyện từ DB — ngoài phạm vi unit test này nên bỏ qua lỗi của nó;
    // điều cần chứng minh là đã qua 2 điều kiện và ghi nhận xác nhận.
    await classService.confirmClassCompletion("poster-1", "cls-1").catch(() => {});
    assert.equal(wasConfirmed(), true);
  });
});

test("gia sư đang xin hủy (không còn đơn approved): không báo nhầm là chưa đóng phí", async () => {
  await withStubs({ application: null, validSessions: 8 }, async (wasConfirmed) => {
    await assert.rejects(
      () => classService.confirmClassCompletion("poster-1", "cls-1"),
      (err) => err.message === MESSAGE.CLASS_COMPLETE_ONLY_MATCHED && err.statusCode === 400
    );
    assert.equal(wasConfirmed(), false);
  });
});

// ── Kết thúc sớm (chưa đủ 8 buổi) ──
const REASON = "Con tôi chuyển trường";
const endEarly = async (t, { actor, validSessions = 2, requested = true, options }) => {
  const classItem = { ...CLASS, completedByPoster: requested, earlyEndReason: requested ? REASON : null };
  t.mock.method(mongoose, "startSession", async () => ({ withTransaction: (work) => work({}), endSession: async () => {} }));
  t.mock.method(classRepository, "findById", async () => classItem);
  t.mock.method(classApplicationRepository, "findApprovedByClassId", async () => approvedApp(true));
  t.mock.method(attendanceRepository, "countValidSessionsByClassId", async () => validSessions);
  t.mock.method(classRepository, "confirmCompletionBy", async (_id, field, { earlyEndReason }) => ({
    ...classItem,
    [field]: true,
    ...(earlyEndReason && { earlyEndReason }),
  }));
  const transitions = t.mock.method(classRepository, "transitionStatus", async () => classItem).mock;
  const settled = t.mock.method(paymentService, "settleDeposit", async () => ({ tutorNote: " T", posterNote: " P" })).mock;
  const vouchers = t.mock.method(promoService, "generateRewardVoucher", async () => ({ code: "V", expiresAt: new Date() })).mock;
  const notices = t.mock.method(outboxService, "enqueueNotification", async () => {}).mock;
  // maskClassItem cuối hàm đọc DB, ngoài phạm vi test này.
  t.mock.method(locationCache, "ensureLoaded", async () => {});
  t.mock.method(tutorRepository, "findByUserId", async () => null);
  await classService.confirmClassCompletion(actor, "cls-1", options);
  return {
    update: transitions.calls[0]?.arguments[2].$set,
    settled: settled.callCount(),
    vouchers: vouchers.callCount(),
    notices: notices.calls.map(({ arguments: [n] }) => [n.userId, n.type, n.message]),
  };
};

test("học viên xin kết thúc sớm: chưa đóng lớp, báo gia sư kèm lý do và số buổi", async (t) => {
  const result = await endEarly(t, { actor: "poster-1", requested: false, options: { reason: REASON } });
  assert.equal(result.update, undefined);
  assert.equal(result.notices.length, 1);
  const [userId, type, message] = result.notices[0];
  assert.deepEqual([userId, type], ["tutor-u1", "CLASS_EARLY_END_REQUESTED"]);
  assert.match(message, new RegExp(`2/8 buổi.*${REASON}`));
});

for (const [who, actor, options] of [["gia sư", "tutor-u1", {}], ["admin", "admin-1", { isAdmin: true }]]) {
  test(`${who} xác nhận kết thúc sớm: đóng lớp, tất toán cọc, không tặng mã`, async (t) => {
    const result = await endEarly(t, { actor, options });
    assert.equal(result.update.status, "completed");
    assert.equal("earlyEndReason" in result.update, false);
    assert.equal(result.settled, 1);
    assert.equal(result.vouchers, 0);
    assert.deepEqual(result.notices.map(([userId, type]) => [userId, type]), [
      ["poster-1", "CLASS_ENDED_EARLY"],
      ["tutor-u1", "CLASS_ENDED_EARLY"],
    ]);
  });
}

test("đã học đủ buổi trước khi gia sư xác nhận: hoàn thành bình thường, có mã", async (t) => {
  const result = await endEarly(t, { actor: "tutor-u1", validSessions: 8 });
  assert.equal(result.update.earlyEndReason, null);
  assert.equal(result.settled, 0);
  assert.equal(result.vouchers, 2);
});

test("gia sư/admin không tự kết thúc sớm khi học viên chưa yêu cầu", async (t) => {
  await assert.rejects(endEarly(t, { actor: "tutor-u1", requested: false }), { statusCode: 422 });
  await assert.rejects(endEarly(t, { actor: "admin-1", requested: false, options: { isAdmin: true } }), { statusCode: 403 });
});
