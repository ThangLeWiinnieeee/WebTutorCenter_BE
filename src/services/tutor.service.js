const tutorRepository = require("../repositories/tutor.repository");
const classApplicationRepository = require("../repositories/class.application.repository");
const userRepository = require("../repositories/user.repository");
const subjectService = require("./subject.service");
const notificationService = require("./notification.service");
const { NOTIFICATION_TYPES } = require("../constants/notification");
const AppError = require("../utils/AppError");
const MESSAGE = require("../constants/message");
const HTTP_STATUS = require("../constants/status");
const { TUTOR_STATUS } = require("../constants/tutor");
const OCCUPATION_STATUS = require("../constants/occupationStatus");
const { TutorMapper } = require("../mappers");
const cccdService = require("./cccd.service");
const learnerAffinityService = require("./learnerAffinity.service");

// Hồ sơ chứng thực đầy đủ khi: có CCCD 2 mặt + (sinh viên: thẻ SV 2 mặt | còn lại: ≥1 bằng cấp).
// Dùng để chặn nhận lớp và kiểm tra khi gia sư bổ sung hồ sơ.
const hasCompleteDocuments = (tutor) => {
  if (!tutor) return false;
  if (!tutor.cccdFrontImage || !tutor.cccdBackImage) return false;
  if (tutor.occupationStatus === OCCUPATION_STATUS.STUDENT) {
    return Boolean(tutor.studentCardFrontImage && tutor.studentCardBackImage);
  }
  return Array.isArray(tutor.certificateImages) && tutor.certificateImages.length >= 1;
};

// Tập _id (dạng string) của top 10 gia sư uy tín hiện tại (theo điểm Bayesian).
const getTrustedTutorIdSet = async () => {
  const ids = await tutorRepository.findTrustedTutorIds(10);
  return new Set(ids.map((id) => String(id)));
};

// Gắn cờ isTrusted cho 1 DTO hoặc danh sách DTO dựa trên tập gia sư uy tín.
const markTrusted = (dtos, trustedSet) => {
  const list = Array.isArray(dtos) ? dtos : [dtos];
  for (const dto of list) {
    if (dto) dto.isTrusted = trustedSet.has(String(dto.id));
  }
  return dtos;
};

// Đăng ký hồ sơ gia sư, hoặc nộp lại hồ sơ đã bị từ chối (kiểm tra môn học, năm tốt nghiệp → chờ duyệt)
const registerTutor = async (userId, tutorData) => {
  const user = await userRepository.findById(userId);
  if (!user) {
    throw new AppError(MESSAGE.USER_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
  }

  const existing = await tutorRepository.findByUserId(userId);
  if (existing && existing.status !== TUTOR_STATUS.REJECTED) {
    throw new AppError(MESSAGE.TUTOR_ALREADY_REGISTERED, HTTP_STATUS.CONFLICT);
  }

  // Quét CCCD đang tạm ẩn: không có biên nhận thì admin tự đối chiếu ảnh khi duyệt.
  tutorData.cccdVerification = tutorData.cccdVerificationReceipt
    ? cccdService.consumeVerificationReceipt(
        tutorData.cccdVerificationReceipt,
        userId,
        tutorData.cccdFrontImage,
        tutorData.cccdBackImage
      )
    : null;
  delete tutorData.cccdVerificationReceipt;
  // shortcut: 2 tài khoản nộp cùng lúc vẫn lọt; cần chặn tuyệt đối thì thêm unique index.
  const idNumberHash = tutorData.cccdVerification?.idNumberHash;
  if (idNumberHash && (await tutorRepository.isCccdUsedByOther(idNumberHash, userId))) {
    throw new AppError(MESSAGE.CCCD_ALREADY_USED, HTTP_STATUS.CONFLICT);
  }

  // Môn học phải thuộc danh mục đang bật (nguồn DB, không còn enum cứng)
  const subjects = Array.isArray(tutorData.subjects) ? tutorData.subjects : [];
  if (subjects.length === 0) {
    throw new AppError(MESSAGE.PROFILE_CHANGE_INVALID_SUBJECTS, HTTP_STATUS.UNPROCESSABLE_ENTITY);
  }
  const activeNames = await subjectService.getActiveSubjectNames();
  const activeSet = new Set(activeNames.map((n) => n.toLowerCase()));
  const allValid = subjects.every((s) => activeSet.has(String(s).trim().toLowerCase()));
  if (!allValid) {
    throw new AppError(MESSAGE.PROFILE_CHANGE_INVALID_SUBJECTS, HTTP_STATUS.UNPROCESSABLE_ENTITY);
  }

  // Năm tốt nghiệp gắn với tình trạng nghề nghiệp:
  // - Sinh viên: không có năm tốt nghiệp → ép null
  // - Đã tốt nghiệp / giáo viên: BẮT BUỘC có năm hợp lệ (1950..nay)
  if (tutorData.occupationStatus === OCCUPATION_STATUS.STUDENT) {
    tutorData.graduationYear = null;
    // Sinh viên: chỉ giữ thẻ sinh viên, bỏ bằng cấp
    tutorData.certificateImages = [];
  } else {
    const year = Number(tutorData.graduationYear);
    const currentYear = new Date().getFullYear();
    if (
      tutorData.graduationYear == null ||
      !Number.isInteger(year) ||
      year < 1950 ||
      year > currentYear
    ) {
      throw new AppError(MESSAGE.PROFILE_CHANGE_INVALID_GRAD_YEAR, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }
    tutorData.graduationYear = year;
    // Đã tốt nghiệp / giáo viên: chỉ giữ bằng cấp, bỏ thẻ sinh viên
    tutorData.studentCardFrontImage = null;
    tutorData.studentCardBackImage = null;
  }

  // Chỉ chuyển khi hồ sơ vẫn đang bị từ chối → bấm gửi 2 lần thì lần sau nhận 409.
  const tutor = existing
    ? await tutorRepository.transitionStatus(existing._id, TUTOR_STATUS.REJECTED, {
        ...tutorData,
        status: TUTOR_STATUS.PENDING,
        rejectionReason: null,
      })
    : await tutorRepository.create({ userId, ...tutorData });
  if (!tutor) {
    throw new AppError(MESSAGE.TUTOR_ALREADY_REGISTERED, HTTP_STATUS.CONFLICT);
  }

  await notificationService.createNotification({
    userId,
    type: NOTIFICATION_TYPES.TUTOR_PENDING,
    message: MESSAGE.NOTIF_TUTOR_PENDING,
  });

  // Chủ hồ sơ được xem lại ảnh giấy tờ của chính mình
  return await TutorMapper.toDTO(tutor, user, null, { includeDocuments: true });
};

// Ẩn SĐT/email ở mọi API công khai — liên hệ chỉ được chia sẻ giữa người đăng và gia sư
// sau khi gia sư nhận lớp (tránh bị gọi làm phiền). Giữ dateOfBirth để FE tính tuổi.
const stripContact = (dtos) => {
  for (const dto of Array.isArray(dtos) ? dtos : [dtos]) {
    delete dto.phone;
    delete dto.email;
  }
  return dtos;
};

// 0h ngày 1 của tháng hiện tại theo giờ VN (UTC+7)
const startOfMonthVN = (now = new Date()) => {
  const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
  const vn = new Date(now.getTime() + VN_OFFSET_MS);
  return new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), 1) - VN_OFFSET_MS);
};

// Điền số lớp nhận trong tháng: đếm từ đơn được duyệt nên sang tháng mới tự về 0.
const fillMonthlyCounts = async (dtos) => {
  const rows = await classApplicationRepository.countApprovedSince(
    startOfMonthVN(),
    dtos.map((dto) => dto.id),
  );
  const counts = new Map(rows.map((row) => [String(row._id), row.count]));
  for (const dto of dtos) dto.classesAcceptedThisMonth = counts.get(String(dto.id)) || 0;
};

// Tài khoản của gia sư còn dùng được (không bị khóa/xóa); tutor phải được populate userId
const isAccountVisible = (tutor) =>
  Boolean(tutor.userId) && tutor.userId.isActive !== false && !tutor.userId.deletedAt;

// Danh sách DTO công khai: kèm cờ uy tín, không có thông tin liên hệ
const toPublicDTOList = async (tutors) => {
  const dtoList = await TutorMapper.toDTOList(tutors);
  markTrusted(dtoList, await getTrustedTutorIdSet());
  await fillMonthlyCounts(dtoList);
  return stripContact(dtoList);
};

// Lấy hồ sơ gia sư của người dùng hiện tại (kèm cờ uy tín)
const getTutorProfile = async (userId) => {
  const tutor = await tutorRepository.findByUserId(userId);
  if (!tutor) {
    return null;
  }

  const user = await userRepository.findById(userId);

  // Chủ hồ sơ được xem lại ảnh giấy tờ của chính mình
  const dto = await TutorMapper.toDTO(tutor, user, null, { includeDocuments: true });
  await fillMonthlyCounts([dto]);
  return markTrusted(dto, await getTrustedTutorIdSet());
};

// Lấy danh sách tất cả gia sư đã approved (có phân trang, sắp xếp theo totalClassesAccepted)
const getActiveTutors = async (page = 1, limit = 20) => {
  const result = await tutorRepository.findAllApproved(page, limit);
  const dtoList = await toPublicDTOList(result.tutors);
  return {
    tutors: dtoList,
    total: result.total,
    page: result.page,
    limit: result.limit,
  };
};

// Lấy top 10 gia sư nổi bật (sắp xếp theo tổng số lần nhận lớp)
const getTopTutors = async (limit = 10) => {
  const tutors = await tutorRepository.findTopTutors(limit);
  return toPublicDTOList(tutors);
};

// Lấy top gia sư nhận nhiều lớp nhất tháng này (chưa ai nhận lớp → danh sách rỗng)
const getTopTutorsThisMonth = async (limit = 10) => {
  const rows = await classApplicationRepository.countApprovedSince(startOfMonthVN());
  const tutors = await tutorRepository.findPublicByIds(rows.map((row) => row._id));
  const byId = new Map(tutors.map((tutor) => [String(tutor._id), tutor]));
  const ranked = rows.map((row) => byId.get(String(row._id))).filter(Boolean);
  return toPublicDTOList(ranked.slice(0, limit));
};

// Lấy gia sư mới được approved (trong N ngày gần đây)
const getNewTutors = async (days = 7, limit = 10) => {
  const tutors = await tutorRepository.findNewTutors(days, limit);
  return toPublicDTOList(tutors);
};

// Tìm kiếm & lọc gia sư (học viên đăng nhập được xếp theo mức quan tâm "môn|tỉnh")
const searchActiveTutors = async (filters = {}, page = 1, limit = 20, user = null) => {
  const affinity = await learnerAffinityService.getRankingContexts(user);
  const result = await tutorRepository.searchTutors(filters, page, limit, { affinity });
  const dtoList = await toPublicDTOList(result.tutors);
  return {
    tutors: dtoList,
    total: result.total,
    page: result.page,
    limit: result.limit,
  };
};

// Học viên áp dụng bộ lọc ở /tutors → ghi tín hiệu quan tâm
const recordSearchFilter = (user, filters) => learnerAffinityService.recordFilter(user, filters);

// Lấy chi tiết một gia sư (public endpoint)
const getTutorById = async (tutorId) => {
  const tutor = await tutorRepository.findById(tutorId);
  if (!tutor) {
    throw new AppError(MESSAGE.TUTOR_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
  }
  if (tutor.status !== TUTOR_STATUS.APPROVED || !isAccountVisible(tutor)) {
    throw new AppError(MESSAGE.TUTOR_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
  }
  const dto = await TutorMapper.toDTO(tutor, null);
  markTrusted(dto, await getTrustedTutorIdSet());
  await fillMonthlyCounts([dto]);
  return stripContact(dto);
};

module.exports = {
  hasCompleteDocuments,
  isAccountVisible,
  startOfMonthVN,
  registerTutor,
  getTutorProfile,
  getActiveTutors,
  getTopTutors,
  getTopTutorsThisMonth,
  getNewTutors,
  searchActiveTutors,
  recordSearchFilter,
  getTutorById,
};
