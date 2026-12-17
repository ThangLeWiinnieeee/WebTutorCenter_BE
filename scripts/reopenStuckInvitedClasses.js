/**
 * Mở công khai các bài mời gia sư đích danh đang kẹt: bài còn mở, chưa tới ngày học nhưng lời mời
 * đã không thành (bị từ chối/hủy trước khi có bản sửa tự mở công khai). Chạy lại nhiều lần vẫn an toàn.
 *
 * Chạy thử (chỉ in danh sách):
 *   node -r ./scripts/_atlasDns.js scripts/reopenStuckInvitedClasses.js
 * Mở thật + báo người đăng:
 *   node -r ./scripts/_atlasDns.js scripts/reopenStuckInvitedClasses.js --apply
 */
require("dotenv").config();
const mongoose = require("mongoose");

const ClassModel = require("../src/models/class.model");
const { ClassApplication } = require("../src/models/class.application.model");
const classRepository = require("../src/repositories/class.repository");
const outboxService = require("../src/services/outbox.service");
const { CLASS_STATUS } = require("../src/constants/class");
const { CLASS_APPLICATION_STATUS } = require("../src/constants/classApplication");
const { NOTIFICATION_TYPES } = require("../src/constants/notification");
const { withTransaction } = require("../src/utils/transaction");

const APPLY = process.argv.includes("--apply");

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI);

  // Lời mời còn chờ phản hồi hoặc đang xử lý thì giữ nguyên.
  const liveClassIds = await ClassApplication.distinct("classId", {
    status: {
      $in: [
        CLASS_APPLICATION_STATUS.INVITED,
        CLASS_APPLICATION_STATUS.SELECTED,
        CLASS_APPLICATION_STATUS.APPROVED,
        CLASS_APPLICATION_STATUS.CANCEL_REQUESTED,
      ],
    },
  });
  const stuck = await ClassModel.find({
    _id: { $nin: liveClassIds },
    requestedTutorId: { $ne: null },
    status: CLASS_STATUS.OPEN,
    deletedAt: null,
    startDate: { $gt: new Date() },
  }).lean();

  console.log(`Bài đang kẹt: ${stuck.length}`);
  for (const item of stuck) {
    console.log(`  ${item.classCode} - ${item.subject}`);
    if (!APPLY) continue;
    await withTransaction(async (session) => {
      if (!(await classRepository.openToPublic(item._id, { session }))) return;
      await outboxService.enqueueNotification({
        dedupeKey: `class:${item._id}:invite-reopened`,
        userId: item.createdBy,
        type: NOTIFICATION_TYPES.CLASS_INVITE_DECLINED,
        message: `Gia sư bạn mời không nhận lớp ${item.classCode} (Môn: ${item.subject}). Bài đăng đã chuyển sang công khai để gia sư khác ứng tuyển.`,
      }, { session });
    });
  }
  console.log(APPLY ? "Đã mở công khai." : "Chạy lại với --apply để mở công khai.");
};

run()
  .catch((error) => {
    console.error(`Mở bài kẹt thất bại: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
