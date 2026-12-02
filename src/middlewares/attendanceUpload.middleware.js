const multer = require("multer");
const AppError = require("../utils/AppError");
const HTTP_STATUS = require("../constants/status");

// Ảnh điểm danh chỉ giữ trong RAM ở bước này; service mới đẩy lên Cloudinary SAU khi đã kiểm tra
// quyền + trạng thái buổi → request bị từ chối không để lại ảnh rác trên Cloudinary.
const ALLOWED_MIME = ["image/jpeg", "image/jpg", "image/png", "image/webp"];

const attendanceFileFilter = (_req, file, cb) => {
  if (ALLOWED_MIME.includes(file.mimetype)) return cb(null, true);
  return cb(
    new AppError("Chỉ hỗ trợ file ảnh định dạng JPG, PNG hoặc WEBP", HTTP_STATUS.BAD_REQUEST),
    false
  );
};

const uploader = multer({
  storage: multer.memoryStorage(),
  fileFilter: attendanceFileFilter,
  limits: { fileSize: 10 * 1024 * 1024, files: 1 }, // 10 MB theo P7
}).single("photo");

const uploadAttendancePhotoMiddleware = (req, res, next) => {
  uploader(req, res, (err) => {
    if (err) {
      if (err instanceof AppError) return next(err);
      const msg =
        err.code === "LIMIT_FILE_SIZE"
          ? "Ảnh điểm danh không được vượt quá 10MB"
          : "Tải ảnh điểm danh thất bại, vui lòng thử lại";
      return next(new AppError(msg, HTTP_STATUS.BAD_REQUEST));
    }
    return next();
  });
};

module.exports = { uploadAttendancePhotoMiddleware };
