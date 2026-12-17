const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const classService = require("../src/services/class.service");
const classRepository = require("../src/repositories/class.repository");
const classApplicationRepository = require("../src/repositories/class.application.repository");
const attendanceRepository = require("../src/repositories/attendance.repository");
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

test("không xác nhận hoàn thành được khi chưa đủ buổi hợp lệ của 1 kỳ (báo x/y)", async () => {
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
