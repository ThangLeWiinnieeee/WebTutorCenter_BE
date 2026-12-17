const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

// payment.service lấy emitToUser lúc nạp module → phải thay trước khi require service.
const socket = require("../src/configs/socket");
const emitted = [];
let committed = false;
socket.emitToUser = (userId, event) => emitted.push({ userId, event, committed });

const gateways = require("../src/services/gateways");
const provider = { key: "vnpay" };
gateways.getProvider = () => provider;

const paymentService = require("../src/services/payment.service");
const attendanceService = require("../src/services/attendance.service");
const outboxService = require("../src/services/outbox.service");
const paymentRepository = require("../src/repositories/payment.repository");
const classApplicationRepository = require("../src/repositories/class.application.repository");

const returnFromGateway = async (t, success) => {
  emitted.length = 0;
  committed = false;
  const payment = { _id: "pay-1", status: "pending", amount: 120000, applicationId: "app-1", tutorUserId: "tutor-u1" };
  provider.parseReturn = async () => ({ txnRef: "TXN1", success, amount: 120000 });
  t.mock.method(mongoose, "startSession", async () => ({
    withTransaction: async (work) => {
      await work({});
      committed = true;
    },
    endSession: async () => {},
  }));
  t.mock.method(paymentRepository, "findByTxnRef", async () => payment);
  t.mock.method(paymentRepository, "transitionStatus", async () => payment);
  t.mock.method(classApplicationRepository, "markFeePaid", async () => ({ _id: "app-1" }));
  t.mock.method(attendanceService, "ensurePeriodForApprovedApplication", async () => ({ posterId: "poster-1" }));
  t.mock.method(outboxService, "enqueueNotification", async () => {});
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
