const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

// payment.service lấy emitToUser lúc nạp module → phải thay trước khi require service.
const socket = require("../src/configs/socket");
const emitted = [];
let committed = false;
let updates;
let notices;
let refundDue;
socket.emitToUser = (userId, event) => emitted.push({ userId, event, committed });

const gateways = require("../src/services/gateways");
const provider = { key: "vnpay" };
gateways.getProvider = () => provider;

const paymentService = require("../src/services/payment.service");
const paymentController = require("../src/controllers/payment.controller");
const attendanceService = require("../src/services/attendance.service");
const outboxService = require("../src/services/outbox.service");
const paymentRepository = require("../src/repositories/payment.repository");
const classApplicationRepository = require("../src/repositories/class.application.repository");
const userRepository = require("../src/repositories/user.repository");

const returnFromGateway = async (t, success, { verified = true, status = "pending", feePaidBefore = false } = {}) => {
  emitted.length = 0;
  committed = false;
  const payment = { _id: "pay-1", txnRef: "TXN1", status, amount: 120000, applicationId: "app-1", tutorUserId: "tutor-u1" };
  provider.parseReturn = async () => ({ txnRef: "TXN1", verified, success, amount: 120000 });
  t.mock.method(mongoose, "startSession", async () => ({
    withTransaction: async (work) => {
      await work({});
      committed = true;
    },
    endSession: async () => {},
  }));
  t.mock.method(paymentRepository, "findByTxnRef", async () => payment);
  updates = t.mock.method(paymentRepository, "transitionStatus", async () => payment).mock;
  t.mock.method(classApplicationRepository, "markFeePaid", async () => (feePaidBefore ? null : { _id: "app-1" }));
  refundDue = t.mock.method(paymentRepository, "markRefundDue", async () => payment).mock;
  t.mock.method(userRepository, "findAllByRole", async () => [{ _id: "admin-1" }]);
  t.mock.method(attendanceService, "ensurePeriodForApprovedApplication", async () => ({ posterId: "poster-1" }));
  notices = t.mock.method(outboxService, "enqueueNotification", async () => {}).mock;
  return paymentService.handleReturn("vnpay", {});
};

test("đóng phí thành công: báo realtime cho người đăng sau khi đã commit", async (t) => {
  const result = await returnFromGateway(t, true);
  assert.equal(result.status, "success");
  assert.deepEqual(emitted, [{ userId: "poster-1", event: "class:fee_paid", committed: true }]);
});

test("đóng phí thất bại: không báo cho người đăng", async (t) => {
  const result = await returnFromGateway(t, false);
  assert.equal(result.status, "failed");
  assert.deepEqual(emitted.filter((e) => e.userId), []);
});

test("cổng chưa xác nhận được kết quả: báo đang chờ, không đổi giao dịch", async (t) => {
  const result = await returnFromGateway(t, false, { verified: false });
  assert.equal(result.status, "pending");
  assert.equal(updates.callCount(), 0);
});

test("giao dịch đã bị nhả nhưng cổng báo đã trả tiền: vẫn ghi nhận thành công", async (t) => {
  const result = await returnFromGateway(t, true, { status: "failed" });
  assert.equal(result.status, "success");
  assert.equal(updates.calls[0].arguments[1], "failed");
  assert.equal(updates.calls[0].arguments[2].$set.status, "success");
});

test("trả tiền hai lần cho một lớp: lưu giao dịch và báo admin hoàn tiền", async (t) => {
  const result = await returnFromGateway(t, true, { feePaidBefore: true });
  assert.equal(result.status, "success");
  const sent = notices.calls.map((call) => call.arguments[0]);
  assert.deepEqual(sent.map((n) => n.userId), ["admin-1", "tutor-u1"]);
  assert.match(sent[0].message, /hoàn tiền/);
  assert.deepEqual(refundDue.calls[0].arguments[0], { _id: "pay-1" });
  assert.deepEqual(emitted.filter((e) => e.userId), []);
});

test("IPN: chưa ghi nhận được thì báo cổng gửi lại, ghi nhận rồi mới báo xong", async (t) => {
  const ipn = async () => {
    let reply;
    const res = { json: (body) => (reply = body) };
    await paymentController.paymentIpn({ params: { provider: "vnpay" }, query: {}, body: {} }, res);
    return reply.RspCode;
  };
  await returnFromGateway(t, false, { verified: false });
  assert.equal(await ipn(), "99");
  provider.parseReturn = async () => ({ txnRef: "TXN1", verified: true, success: true, amount: 120000 });
  assert.equal(await ipn(), "00");
});
