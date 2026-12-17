const userRepository = require("../repositories/user.repository");
const tutorRepository = require("../repositories/tutor.repository");
const classRepository = require("../repositories/class.repository");
const classApplicationRepository = require("../repositories/class.application.repository");
const classApplicationService = require("./class.application.service");
const AppError = require("../utils/AppError");
const MESSAGE = require("../constants/message");
const HTTP_STATUS = require("../constants/status");
const { UserMapper } = require("../mappers");
const { buildPagination } = require("../utils/pagination");
const { diacriticInsensitiveRegex } = require("../utils/search");
const { withTransaction } = require("../utils/transaction");
const { revokeAccessTokens } = require("../utils/token");
const { disconnectUser, emitToUser } = require("../configs/socket");

// Khóa/xóa tài khoản → phiên đang mở bị đăng xuất ngay ở lần gọi API kế tiếp.
const endActiveSessions = (userId) => {
  revokeAccessTokens(userId);
  disconnectUser(userId);
};

// Dựng bộ lọc tìm kiếm người dùng cho admin (tên/email/điện thoại + vai trò/trạng thái)
const buildUserFilters = ({ keyword, role, isActive, isVerified }) => {
  const filters = {};
  if (keyword) {
    // Tìm không dấu + không phân biệt hoa/thường (tên/email/điện thoại)
    const pattern = diacriticInsensitiveRegex(keyword);
    filters.$or = [{ fullName: pattern }, { email: pattern }, { phone: pattern }];
  }
  if (role) filters.role = role;
  if (isActive !== undefined) filters.isActive = isActive;
  if (isVerified !== undefined) filters.isVerified = isVerified;
  return filters;
};

// Lấy danh sách người dùng cho admin (lọc + phân trang)
const getAdminUsers = async (query) => {
  const page = query.page || 1;
  const limit = query.limit || 10;
  const filters = buildUserFilters(query);
  const { users, totalItems } = await userRepository.findManyForAdmin(filters, { page, limit });
  return {
    users: UserMapper.toDTOs(users),
    pagination: buildPagination({ page, limit, totalItems }),
  };
};

// Cập nhật thông tin người dùng (admin), có kiểm soát việc cấp/thu quyền admin
const updateAdminUser = async (adminUserId, targetUserId, payload) => {
  const updateData = { fullName: payload.fullName, isVerified: payload.isVerified };
  if (payload.phone !== undefined) {
    updateData.phone = payload.phone || null;
    if (payload.phone) updateData.phoneActivated = true;
  }
  if (payload.gender !== undefined) updateData.gender = payload.gender || null;
  if (payload.dateOfBirth !== undefined) updateData.dateOfBirth = payload.dateOfBirth || null;
  // Cấp/thu quyền admin (user ↔ admin). Chặn tự đổi vai trò của chính mình để tránh
  // tự khóa quyền quản trị. Validation đã giới hạn role ∈ {admin, user}.
  if (payload.role !== undefined) {
    if (String(adminUserId) === String(targetUserId)) {
      throw new AppError(MESSAGE.ADMIN_SELF_ROLE_CHANGE, HTTP_STATUS.BAD_REQUEST);
    }
    updateData.role = payload.role;
  }
  const user = await userRepository.updateByAdmin(targetUserId, updateData);
  if (!user) throw new AppError(MESSAGE.USER_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
  if (payload.role !== undefined) {
    revokeAccessTokens(targetUserId);
    emitToUser(targetUserId, "user:role_changed");
  }
  return UserMapper.toDTO(user);
};

// Bật/tắt trạng thái hoạt động của tài khoản (chặn admin tự khoá mình)
const updateAdminUserStatus = async (adminUserId, targetUserId, isActive) => {
  if (String(adminUserId) === String(targetUserId) && isActive === false) {
    throw new AppError(MESSAGE.ADMIN_SELF_DEACTIVATE, HTTP_STATUS.BAD_REQUEST);
  }
  const user = await userRepository.updateStatus(targetUserId, isActive);
  if (!user) throw new AppError(MESSAGE.USER_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
  if (!isActive) endActiveSessions(targetUserId);
  return UserMapper.toDTO(user);
};

// Xóa người đang có lớp dở dang sẽ bỏ rơi phía còn lại (gia sư/người học) → bắt xử lý lớp trước.
const ensureNoOngoingClasses = async (userId) => {
  const [tutor, classIds] = await Promise.all([
    tutorRepository.findByUserId(userId),
    classRepository.findAllIdsByCreatedBy(userId),
  ]);
  const codes = await classApplicationRepository.findOngoingClassCodes({
    tutorId: tutor?._id,
    classIds,
  });
  if (codes.length) {
    throw new AppError(
      `${MESSAGE.ADMIN_DELETE_USER_HAS_CLASSES}: ${codes.join(", ")}`,
      HTTP_STATUS.CONFLICT,
    );
  }
  return tutor;
};

// Xoá mềm tài khoản người dùng (chặn admin tự xoá mình); rút luôn đơn và lời mời đang chờ của gia sư
const softDeleteAdminUser = async (adminUserId, targetUserId) => {
  if (String(adminUserId) === String(targetUserId)) {
    throw new AppError(MESSAGE.ADMIN_SELF_DELETE, HTTP_STATUS.BAD_REQUEST);
  }
  const tutor = await ensureNoOngoingClasses(targetUserId);
  const user = await withTransaction(async (session) => {
    const deleted = await userRepository.softDeleteByAdmin(targetUserId, adminUserId, { session });
    if (!deleted) throw new AppError(MESSAGE.USER_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
    if (tutor) {
      await classApplicationService.withdrawTutorApplications(tutor._id, deleted.fullName, { session });
    }
    return deleted;
  });
  endActiveSessions(targetUserId);
  return UserMapper.toDTO(user);
};

module.exports = {
  getAdminUsers,
  updateAdminUser,
  updateAdminUserStatus,
  softDeleteAdminUser,
  ensureNoOngoingClasses,
};
