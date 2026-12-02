/**
 * Migration: chuyển ảnh điểm danh CŨ (đang công khai, type "upload") sang "authenticated"
 * và ghi lại URL đã ký vào DB. Ảnh upload sau bản sửa đã là "authenticated" sẵn.
 *
 * Idempotent: chỉ xử lý ảnh có URL dạng ".../image/upload/..."; chạy lại không đụng ảnh đã chuyển.
 * Ảnh không có publicId (ảnh do client tự gửi URL trước bản sửa) không chuyển được → chỉ log.
 *
 * Chạy thử (không đổi gì, chỉ liệt kê):
 *   node -r ./scripts/_atlasDns.js scripts/migrateAttendancePhotosPrivate.js
 * Chạy thật:
 *   node -r ./scripts/_atlasDns.js scripts/migrateAttendancePhotosPrivate.js --apply
 *
 * Yêu cầu: .env có MONGODB_URI + CLOUDINARY_*. Không chạy tự động trong request path.
 */

require("dotenv").config();
const mongoose = require("mongoose");

const cloudinary = require("../src/configs/cloudinary");
const { AttendanceSession } = require("../src/models/attendance.session.model");
const { signAttendancePhotoUrl } = require("../src/services/attendance.service");

const APPLY = process.argv.includes("--apply");
const PHOTO_FIELDS = ["checkInPhoto", "checkOutPhoto"];
const isPublic = (url) => typeof url === "string" && url.includes("/image/upload/");

const main = async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`[migrate] ${APPLY ? "CHẠY THẬT" : "CHẠY THỬ (thêm --apply để chạy thật)"}`);

  const sessions = await AttendanceSession.find({
    $or: PHOTO_FIELDS.map((f) => ({ [`${f}.url`]: /\/image\/upload\// })),
  }).select(PHOTO_FIELDS.join(" "));

  const stats = { found: 0, migrated: 0, skippedNoPublicId: 0, failed: 0 };
  for (const s of sessions) {
    for (const field of PHOTO_FIELDS) {
      const photo = s[field];
      if (!isPublic(photo?.url)) continue;
      stats.found += 1;
      if (!photo.publicId) {
        stats.skippedNoPublicId += 1;
        console.log(`  - bỏ qua ${s._id}.${field}: không có publicId (${photo.url})`);
        continue;
      }
      if (!APPLY) {
        console.log(`  - sẽ chuyển ${s._id}.${field}: ${photo.publicId}`);
        continue;
      }
      try {
        const asset = await cloudinary.uploader.rename(photo.publicId, photo.publicId, {
          resource_type: "image",
          type: "upload",
          to_type: "authenticated",
          invalidate: true, // xoá bản cache CDN của URL công khai cũ, nếu không link cũ vẫn mở được
        });
        await AttendanceSession.updateOne(
          { _id: s._id },
          { $set: { [`${field}.url`]: signAttendancePhotoUrl(asset) } }
        );
        stats.migrated += 1;
        console.log(`  ✓ ${s._id}.${field}`);
      } catch (err) {
        stats.failed += 1;
        console.error(`  ✗ ${s._id}.${field}: ${err?.message || err?.error?.message || err}`);
      }
    }
  }

  console.log("[migrate] Kết quả:", stats);
  await mongoose.disconnect();
};

main().catch(async (err) => {
  console.error("[migrate] Lỗi:", err);
  await mongoose.disconnect();
  process.exit(1);
});
