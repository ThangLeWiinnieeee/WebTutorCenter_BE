const test = require("node:test");
const assert = require("node:assert/strict");

const { computeClassFee } = require("../src/constants/payment");
const paymentService = require("../src/services/payment.service");
const outboxService = require("../src/services/outbox.service");
const attendanceRepository = require("../src/repositories/attendance.repository");
const paymentRepository = require("../src/repositories/payment.repository");
const userRepository = require("../src/repositories/user.repository");

// 2 buổi/tuần → 8 buổi/tháng, mốc 25% = 2 buổi.
const settle = async (t, validSessions, feePaid = true) => {
  t.mock.method(attendanceRepository, "countValidSessionsByClassId", async () => validSessions);
  t.mock.method(userRepository, "findAllByRole", async () => [{ _id: "admin-1" }]);
  const notices = t.mock.method(outboxService, "enqueueNotification", async () => {}).mock;
  const marked = t.mock.method(paymentRepository, "markRefundDue", async () => ({
    _id: "pay-1",
    txnRef: "TXN1",
    amount: 250000,
  })).mock;
  const notes = await paymentService.settleDeposit(
    { _id: "app-1", feePaid, tutorId: { _id: "tutor-1" }, classId: { _id: "cls-1", classCode: "LOP1", sessionsPerWeek: 2 } },
    { session: {} },
  );
  return { ...notes, marked: marked.callCount(), notices: notices.callCount() };
};

test("tiền cọc = 25% học phí tháng đầu", () => {
  assert.equal(computeClassFee(1_000_000), 250_000);
});

test("học chưa đủ 25%: ghi nợ hoàn cọc và báo admin", async (t) => {
  const result = await settle(t, 1);
  assert.equal(result.marked, 1);
  assert.equal(result.notices, 1);
  assert.match(result.tutorNote, /hoàn tiền cọc 250\.000đ/);
  assert.equal(result.posterNote, "");
});

test("học đủ 25%: không hoàn cọc, học viên trả theo số buổi", async (t) => {
  const result = await settle(t, 2);
  assert.equal(result.marked, 0);
  assert.match(result.posterNote, /2\/8 buổi.*số buổi đã học/);
});

test("chưa đóng cọc: không có gì để hoàn", async (t) => {
  const result = await settle(t, 0, false);
  assert.equal(result.marked, 0);
  assert.equal(result.tutorNote, "");
});
