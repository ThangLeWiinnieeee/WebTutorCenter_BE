/**
 * Chạy một lần sau khi deploy:
 *  1) Tính lại điểm đánh giá của mọi gia sư (sai lệch do các lần xóa vĩnh viễn user trước đây).
 *  2) Điền approvedAt cho đơn đã duyệt từ trước để bảng "gia sư tháng này" có dữ liệu.
 *     Không lưu lại ngày duyệt cũ nên lấy updatedAt của đơn làm ước lượng.
 *
 * Xem trước:  node -r ./scripts/_atlasDns.js scripts/recomputeTutorStats.js
 * Ghi thật:   node -r ./scripts/_atlasDns.js scripts/recomputeTutorStats.js --apply
 */
require("dotenv").config();
const mongoose = require("mongoose");

const Tutor = require("../src/models/tutor.model");
const { ClassApplication } = require("../src/models/class.application.model");
const { CLASS_APPLICATION_STATUS } = require("../src/constants/classApplication");
const reviewRepository = require("../src/repositories/review.repository");
const reviewService = require("../src/services/review.service");

const APPLY = process.argv.includes("--apply");

async function run() {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(APPLY ? "Chế độ: GHI THẬT" : "Chế độ: XEM TRƯỚC (thêm --apply để ghi)");

  const tutors = await Tutor.find({}, "ratingSum reviewCount").lean();
  let wrong = 0;
  for (const tutor of tutors) {
    const { sum, count } = await reviewRepository.aggregateActiveByTutor(tutor._id);
    if (sum === (tutor.ratingSum || 0) && count === (tutor.reviewCount || 0)) continue;
    wrong += 1;
    console.log(`- ${tutor._id}: ${tutor.reviewCount || 0} đánh giá → ${count}`);
    if (APPLY) await reviewService.recomputeTutorRating(tutor._id);
  }
  console.log(`Gia sư sai điểm: ${wrong}/${tutors.length}`);

  const filter = {
    approvedAt: null,
    status: { $in: [CLASS_APPLICATION_STATUS.APPROVED, CLASS_APPLICATION_STATUS.CANCEL_REQUESTED] },
  };
  console.log(`Đơn đã duyệt chưa có approvedAt: ${await ClassApplication.countDocuments(filter)}`);
  if (APPLY) {
    await ClassApplication.updateMany(filter, [{ $set: { approvedAt: "$updatedAt" } }], {
      timestamps: false,
    });
  }
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
