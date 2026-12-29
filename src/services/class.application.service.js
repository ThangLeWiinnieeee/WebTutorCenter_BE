const AppError = require("../utils/AppError");
const HTTP_STATUS = require("../constants/status");
const MESSAGE = require("../constants/message");
const { TUTOR_STATUS, SUBJECT_AFFINITY } = require("../constants/tutor");
const ROLES = require("../constants/role");
const { NOTIFICATION_TYPES, NOTIFICATION_AUDIENCE } = require("../constants/notification");
const { CLASS_APPLICATION_STATUS, CLASS_APPLICATION_ORIGIN } = require("../constants/classApplication");
const { CLASS_STATUS } = require("../constants/class");
const classRepository = require("../repositories/class.repository");
const classApplicationRepository = require("../repositories/class.application.repository");
const tutorRepository = require("../repositories/tutor.repository");
const userRepository = require("../repositories/user.repository");
const tutorService = require("./tutor.service");
const outboxService = require("./outbox.service");
const attendanceService = require("./attendance.service");
const learnerAffinityService = require("./learnerAffinity.service");
const { ClassApplicationMapper } = require("../mappers");
const { buildPagination } = require("../utils/pagination");
const { withTransaction } = require("../utils/transaction");
const { minClassStartDate } = require("../utils/classStartDate");
const { randomUUID } = require("node:crypto");

const OCCUPATION_TO_LEVEL = {
  student: "student",
  graduated: "teacher",
  teacher: "teacher",
};

// Một nguồn kiểm tra nghiệp vụ cho API ứng tuyển; FE chỉ hỗ trợ báo sớm cho người dùng.
const getClassApplicationEligibilityError = (classItem, tutor, user) => {
  if (!Array.isArray(tutor?.subjects) || !tutor.subjects.includes(classItem.subject)) {
    return MESSAGE.CLASS_APPLICATION_SUBJECT_MISMATCH;
  }
  if (
    classItem.tutorGenderPref &&
    classItem.tutorGenderPref !== "any" &&
    user?.gender !== classItem.tutorGenderPref
  ) {
    return MESSAGE.CLASS_APPLICATION_GENDER_MISMATCH;
  }
  if (
    classItem.tutorLevelPref &&
    classItem.tutorLevelPref !== "any" &&
    OCCUPATION_TO_LEVEL[tutor?.occupationStatus] !== classItem.tutorLevelPref
  ) {
    return MESSAGE.CLASS_APPLICATION_LEVEL_MISMATCH;
  }
  return null;
};

// Gia sư ứng tuyển vào một lớp (kiểm tra điều kiện, tạo đơn, báo người đăng)
const applyForClass = async (userId, classId) => {
  const classItem = await classRepository.findById(classId);
  if (!classItem) throw new AppError(MESSAGE.CLASS_NOT_FOUND, HTTP_STATUS.NOT_FOUND);

  // Lớp đã có gia sư nhận hoặc đã hết hạn thì không cho nhận nữa
  if (classItem.status && classItem.status !== CLASS_STATUS.OPEN) {
    throw new AppError(MESSAGE.CLASS_APPLICATION_CLASS_CLOSED, HTTP_STATUS.CONFLICT);
  }

  // Người đăng đã chọn gia sư (đơn selected) hoặc lớp đang được xử lý (approved/cancel_requested)
  // → lớp đã bị ẩn khỏi danh sách công khai. Chặn gia sư khác nhận lớp qua URL/API trực tiếp,
  // đồng bộ với tiêu chí ẩn danh sách (LOCK_STATUSES). Lưu ý: status lớp vẫn "open" tới khi admin duyệt.
  const lockingApplication = await classApplicationRepository.findLockingByClassId(classId);
  if (lockingApplication) {
    throw new AppError(MESSAGE.CLASS_APPLICATION_CLASS_TAKEN, HTTP_STATUS.CONFLICT);
  }

  // Không cho phép nhận lớp do chính mình đăng
  if (classItem.createdBy?.toString() === String(userId)) {
    throw new AppError(MESSAGE.CLASS_APPLICATION_OWN_CLASS, HTTP_STATUS.FORBIDDEN);
  }

  const [tutor, tutorUser] = await Promise.all([
    tutorRepository.findByUserId(userId),
    userRepository.findById(userId),
  ]);
  if (!tutor) throw new AppError(MESSAGE.TUTOR_NOT_FOUND, HTTP_STATUS.NOT_FOUND);

  if (tutor.status !== TUTOR_STATUS.APPROVED) {
    throw new AppError(MESSAGE.TUTOR_NOT_APPROVED, HTTP_STATUS.FORBIDDEN);
  }

  // Lớp mời đích danh: gia sư khác coi như không thấy lớp, kể cả khi có link.
  if (classItem.requestedTutorId && String(classItem.requestedTutorId) !== String(tutor._id)) {
    throw new AppError(MESSAGE.CLASS_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
  }

  // Bắt buộc có hồ sơ chứng thực đầy đủ (CCCD + thẻ sinh viên/bằng cấp) trước khi nhận lớp
  if (!tutorService.hasCompleteDocuments(tutor)) {
    throw new AppError(MESSAGE.CLASS_APPLICATION_DOCS_REQUIRED, HTTP_STATUS.UNPROCESSABLE_ENTITY);
  }

  const eligibilityError = getClassApplicationEligibilityError(classItem, tutor, tutorUser);
  if (eligibilityError) {
    throw new AppError(eligibilityError, HTTP_STATUS.UNPROCESSABLE_ENTITY);
  }

  const existing = await classApplicationRepository.findByClassAndTutor(classId, tutor._id);
  if (existing) {
    throw new AppError(MESSAGE.CLASS_APPLICATION_ALREADY_EXISTS, HTTP_STATUS.CONFLICT);
  }

  const tutorName = tutorUser?.fullName || "Gia sư";
  const posterUserId = classItem.createdBy;
  let applicationId;
  try {
    await withTransaction(async (session) => {
      const openClass = await classRepository.guardOpen(classId, { session });
      if (!openClass) {
        throw new AppError(MESSAGE.CLASS_APPLICATION_CLASS_CLOSED, HTTP_STATUS.CONFLICT);
      }
      if (await classApplicationRepository.findLockingByClassId(classId, { session })) {
        throw new AppError(MESSAGE.CLASS_APPLICATION_CLASS_TAKEN, HTTP_STATUS.CONFLICT);
      }
      const application = await classApplicationRepository.create(
        {
          classId,
          tutorId: tutor._id,
          status: CLASS_APPLICATION_STATUS.PENDING,
        },
        { session },
      );
      applicationId = application._id;
      await outboxService.enqueueNotification({
        dedupeKey: `class-application:${application._id}:pending:poster`,
        userId: posterUserId,
        type: NOTIFICATION_TYPES.CLASS_APPLICATION_PENDING,
        message: `Gia sư ${tutorName} vừa ứng tuyển lớp ${classItem.classCode} - Môn: ${classItem.subject}. Vào "Bài đăng của tôi" để chọn gia sư.`,
      }, { session });
    });
  } catch (error) {
    if (error?.code === 11000) {
      throw new AppError(MESSAGE.CLASS_APPLICATION_ALREADY_EXISTS, HTTP_STATUS.CONFLICT);
    }
    throw error;
  }

  // Ứng tuyển = tín hiệu quan tâm mạnh nhất → cộng điểm affinity để feed đẩy môn này lên đầu.
  // Best-effort: không để việc ghi tín hiệu làm hỏng luồng nhận lớp nếu thất bại.
  tutorRepository
    .incrementSubjectAffinity(userId, classItem.subject, SUBJECT_AFFINITY.WEIGHT.APPLY)
    .catch(() => {});

  return ClassApplicationMapper.toMineDTO(
    await classApplicationRepository.findById(applicationId),
  );
};

// Người đăng xem danh sách gia sư ứng tuyển bài đăng của mình (sắp theo số lớp đã dạy giảm dần).
const getApplicantsForPoster = async (userId, classId) => {
  const classItem = await classRepository.findById(classId);
  if (!classItem) throw new AppError(MESSAGE.CLASS_NOT_FOUND, HTTP_STATUS.NOT_FOUND);

  if (String(classItem.createdBy) !== String(userId)) {
    throw new AppError(MESSAGE.CLASS_APPLICANT_NOT_OWNER, HTTP_STATUS.FORBIDDEN);
  }

  const docs = await classApplicationRepository.findApplicantsByClassId(classId);
  return {
    classItem: {
      id: classItem._id,
      classCode: classItem.classCode,
      subject: classItem.subject,
      status: classItem.status || "open",
    },
    applicants: ClassApplicationMapper.toApplicantDTOs(docs),
  };
};

// Người đăng chọn 1 gia sư từ danh sách ứng tuyển → chuyển sang SELECTED, gửi admin duyệt.
const selectApplicant = async (userId, classId, applicationId) => {
  const classItem = await classRepository.findById(classId);
  if (!classItem) throw new AppError(MESSAGE.CLASS_NOT_FOUND, HTTP_STATUS.NOT_FOUND);

  if (String(classItem.createdBy) !== String(userId)) {
    throw new AppError(MESSAGE.CLASS_APPLICANT_NOT_OWNER, HTTP_STATUS.FORBIDDEN);
  }

  if (classItem.status && classItem.status !== CLASS_STATUS.OPEN) {
    throw new AppError(MESSAGE.CLASS_APPLICANT_CLASS_NOT_OPEN, HTTP_STATUS.CONFLICT);
  }

  const application = await classApplicationRepository.findById(applicationId);
  const appClassId = application?.classId?._id ?? application?.classId;
  if (!application || String(appClassId) !== String(classId)) {
    throw new AppError(MESSAGE.CLASS_APPLICATION_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
  }

  if (application.status !== CLASS_APPLICATION_STATUS.PENDING) {
    throw new AppError(MESSAGE.CLASS_APPLICANT_NOT_PENDING, HTTP_STATUS.BAD_REQUEST);
  }

  const tutor = application.tutorId;
  const tutorUserId = tutor.userId?._id ?? tutor.userId;
  const tutorName = tutor.userId?.fullName || "Gia sư";
  const transitionId = randomUUID();

  await withTransaction(async (session) => {
    const currentClass = await classRepository.guardOpen(classId, { session });
    if (!currentClass) {
      throw new AppError(MESSAGE.CLASS_APPLICANT_CLASS_NOT_OPEN, HTTP_STATUS.CONFLICT);
    }
    // Người đăng đổi lựa chọn → gia sư đang được chọn trước đó quay về pending và phải được báo.
    const previous = await classApplicationRepository.findOtherSelected(classId, applicationId, { session });
    await classApplicationRepository.resetOtherSelectedToPending(classId, applicationId, { session });
    if (previous) {
      await outboxService.enqueueNotification({
        dedupeKey: `class-application:${previous._id}:unselected:${transitionId}`,
        userId: previous.tutorId?.userId,
        type: NOTIFICATION_TYPES.CLASS_APPLICATION_NOT_SELECTED,
        message: `Người đăng lớp ${classItem.classCode} - Môn: ${classItem.subject} đã đổi sang gia sư khác. Đơn của bạn quay lại trạng thái chờ và vẫn có thể được chọn lại.`,
      }, { session });
    }
    const transitioned = await classApplicationRepository.transitionStatus(
      applicationId,
      CLASS_APPLICATION_STATUS.PENDING,
      { status: CLASS_APPLICATION_STATUS.SELECTED },
      { session },
    );
    if (!transitioned) {
      throw new AppError(MESSAGE.CLASS_APPLICANT_NOT_PENDING, HTTP_STATUS.CONFLICT);
    }
    await outboxService.enqueueNotification({
      dedupeKey: `class-application:${applicationId}:selected:${transitionId}:tutor`,
      userId: tutorUserId,
      type: NOTIFICATION_TYPES.CLASS_APPLICATION_SELECTED,
      message: `Bạn đã được người đăng chọn cho lớp ${classItem.classCode} - Môn: ${classItem.subject}. Đang chờ admin duyệt.`,
    }, { session });
    await notifyAdmins(
      NOTIFICATION_TYPES.CLASS_APPLICATION_SELECTED,
      `Người đăng đã chọn gia sư ${tutorName} cho lớp ${classItem.classCode} - Môn: ${classItem.subject}. Vui lòng duyệt lớp.`,
      { session, dedupePrefix: `class-application:${applicationId}:selected:${transitionId}:admin` },
    );
  });

  // Tín hiệu cá nhân hóa /tutors (lớp đã tính khi đăng thì bỏ qua), best-effort
  learnerAffinityService.recordClass(userId, classItem).catch(() => {});

  return ClassApplicationMapper.toApplicantDTO(await classApplicationRepository.findById(applicationId));
};

// Lấy danh sách đơn ứng tuyển của gia sư kèm thống kê theo trạng thái
const getMyApplications = async (userId, query = {}) => {
  const tutor = await tutorRepository.findByUserId(userId);
  if (!tutor) throw new AppError(MESSAGE.TUTOR_NOT_FOUND, HTTP_STATUS.NOT_FOUND);

  const { page = 1, limit = 10, group } = query;
  const status = query.status && query.status !== "all" ? query.status : null;

  const closedClassIds = await classApplicationRepository.findClosedClassIdsByTutor(tutor._id);
  const [docs, grouped, groupCounts] = await Promise.all([
    classApplicationRepository.findByTutorIdPage(tutor._id, {
      status,
      group,
      closedClassIds,
      page,
      limit,
    }),
    classApplicationRepository.countByTutorIdGrouped(tutor._id),
    classApplicationRepository.countTutorGroups(tutor._id, closedClassIds),
  ]);

  const counts = {
    all:
      grouped.pending +
      grouped.selected +
      grouped.approved +
      grouped.rejected +
      grouped.not_selected +
      grouped.cancel_requested +
      grouped.cancelled,
    pending: grouped.pending,
    selected: grouped.selected,
    approved: grouped.approved,
    rejected: grouped.rejected,
    not_selected: grouped.not_selected,
    cancel_requested: grouped.cancel_requested,
    cancelled: grouped.cancelled,
    ...groupCounts,
  };
  const totalItems = counts[group || status || "all"] ?? 0;

  return {
    applications: ClassApplicationMapper.toMineDTOs(docs),
    pagination: buildPagination({ page, limit, totalItems }),
    counts,
  };
};

// Gửi thông báo cho tất cả admin
const notifyAdmins = async (type, message, { session, dedupePrefix }) => {
  const admins = await userRepository.findAllByRole(ROLES.ADMIN);
  for (const admin of admins) {
    await outboxService.enqueueNotification({
      dedupeKey: `${dedupePrefix}:${admin._id}`,
      userId: admin._id,
      type,
      message,
      audience: NOTIFICATION_AUDIENCE.ADMIN,
    }, { session });
  }
};

// Lớp mở lại mà ngày bắt đầu đã qua/quá gần → dời đến hôm nay + ngần này ngày để kịp tìm gia sư mới.
const REOPEN_LEAD_DAYS = 7;

// Gia sư rời lớp đã ghép → mở lại bài ở dạng công khai, trừ thống kê, đóng kỳ điểm danh, báo người đăng.
const reopenClass = async (application, { session, posterNote = "" }) => {
  const classItem = application.classId;
  const keepsDate = new Date(classItem.startDate) >= minClassStartDate();
  const startDate = minClassStartDate(REOPEN_LEAD_DAYS);
  const reopened = await classRepository.transitionStatus(
    classItem._id,
    CLASS_STATUS.MATCHED,
    {
      status: CLASS_STATUS.OPEN,
      requestedTutorId: null,
      completedByPoster: false,
      completedByTutor: false,
      earlyEndReason: null,
      completedAt: null,
      ...(keepsDate ? {} : { startDate, selectionReminderSentAt: null }),
    },
    { session },
  );
  if (!reopened) throw new AppError(MESSAGE.CLASS_COMPLETE_ONLY_MATCHED, HTTP_STATUS.CONFLICT);

  await tutorRepository.decrementClassStats(application.tutorId._id, { session });
  await attendanceService.handleApplicationCancelled(application._id, { session });
  const dateNote = keepsDate
    ? ""
    : ` Ngày bắt đầu được dời sang ${startDate.toLocaleDateString("vi-VN", { timeZone: "UTC" })}, bạn có thể sửa lại trong "Bài đăng của tôi".`;
  await outboxService.enqueueNotification({
    dedupeKey: `class-application:${application._id}:cancellation-approved:poster`,
    userId: reopened.createdBy,
    type: NOTIFICATION_TYPES.CLASS_APPLICATION_CANCELLED,
    message: `Gia sư đã hủy nhận lớp ${classItem.classCode} (Môn: ${classItem.subject}) của bạn. Bài đăng đã mở lại công khai để gia sư khác ứng tuyển.${dateNote}${posterNote}`,
  }, { session });
};

// Gia sư rút/huỷ đơn nhận lớp: chưa đóng phí thì huỷ ngay; đã đóng phí thì gửi yêu cầu chờ admin duyệt
const cancelApplication = async (userId, applicationId, reason) => {
  const application = await classApplicationRepository.findById(applicationId);
  if (!application) throw new AppError(MESSAGE.CLASS_APPLICATION_NOT_FOUND, HTTP_STATUS.NOT_FOUND);

  // Đơn phải thuộc về gia sư đang đăng nhập
  const tutorUserId = application.tutorId?.userId?._id ?? application.tutorId?.userId;
  if (String(tutorUserId) !== String(userId)) {
    throw new AppError(MESSAGE.CLASS_APPLICATION_NOT_FOUND, HTTP_STATUS.FORBIDDEN);
  }

  const classItem = application.classId;

  const { status } = application;
  const unpaidApproved = status === CLASS_APPLICATION_STATUS.APPROVED && !application.feePaid;

  if (
    status === CLASS_APPLICATION_STATUS.PENDING ||
    status === CLASS_APPLICATION_STATUS.SELECTED ||
    unpaidApproved
  ) {
    await withTransaction(async (session) => {
      // Tiền vừa về trong lúc bấm hủy → phải đi đường xin admin duyệt.
      if (
        unpaidApproved &&
        !(await classApplicationRepository.guardFeePayment(applicationId, { session }))
      ) {
        throw new AppError(MESSAGE.CLASS_APPLICATION_CANCEL_INVALID_STATUS, HTTP_STATUS.CONFLICT);
      }
      const transitioned = await classApplicationRepository.transitionStatus(
        applicationId,
        status,
        { status: CLASS_APPLICATION_STATUS.CANCELLED, cancellationReason: reason },
        { session },
      );
      if (!transitioned) {
        throw new AppError(MESSAGE.CLASS_APPLICATION_CANCEL_INVALID_STATUS, HTTP_STATUS.CONFLICT);
      }
      if (unpaidApproved) await reopenClass(application, { session });
      if (status === CLASS_APPLICATION_STATUS.SELECTED) {
        const invited = application.origin === CLASS_APPLICATION_ORIGIN.INVITE;
        if (invited) await classRepository.openToPublic(classItem._id, { session });
        await outboxService.enqueueNotification({
          dedupeKey: `class-application:${applicationId}:withdrawn:poster`,
          userId: classItem.createdBy?._id ?? classItem.createdBy,
          type: NOTIFICATION_TYPES.CLASS_APPLICATION_CANCELLED,
          message: `Gia sư bạn chọn đã rút khỏi lớp ${classItem.classCode} (Môn: ${classItem.subject}). ${invited ? "Bài đăng đã chuyển sang công khai để gia sư khác ứng tuyển." : "Bạn vui lòng chọn gia sư khác."}`,
        }, { session });
      }
      await notifyAdmins(
        NOTIFICATION_TYPES.CLASS_APPLICATION_CANCELLED,
        `Gia sư đã hủy đơn nhận lớp ${classItem.classCode} (Môn: ${classItem.subject}).`,
        { session, dedupePrefix: `class-application:${applicationId}:cancelled:admin` },
      );
    });
    return ClassApplicationMapper.toMineDTO(await classApplicationRepository.findById(applicationId));
  }

  if (status === CLASS_APPLICATION_STATUS.APPROVED) {
    const transitionId = randomUUID();
    await withTransaction(async (session) => {
      const matchedClass = await classRepository.guardMatched(classItem._id, { session });
      if (!matchedClass) {
        throw new AppError(MESSAGE.CLASS_COMPLETE_ONLY_MATCHED, HTTP_STATUS.CONFLICT);
      }
      const transitioned = await classApplicationRepository.transitionStatus(
        applicationId,
        CLASS_APPLICATION_STATUS.APPROVED,
        { status: CLASS_APPLICATION_STATUS.CANCEL_REQUESTED, cancellationReason: reason },
        { session },
      );
      if (!transitioned) {
        throw new AppError(MESSAGE.CLASS_APPLICATION_CANCEL_INVALID_STATUS, HTTP_STATUS.CONFLICT);
      }
      await notifyAdmins(
        NOTIFICATION_TYPES.CLASS_APPLICATION_CANCEL_REQUESTED,
        `Gia sư xin hủy lớp đã nhận ${classItem.classCode} (Môn: ${classItem.subject}), cần được duyệt.`,
        {
          session,
          dedupePrefix: `class-application:${applicationId}:cancel-requested:${transitionId}:admin`,
        },
      );
    });
    return ClassApplicationMapper.toMineDTO(await classApplicationRepository.findById(applicationId));
  }

  throw new AppError(MESSAGE.CLASS_APPLICATION_CANCEL_INVALID_STATUS, HTTP_STATUS.BAD_REQUEST);
};

// ──────────────────────────── Luồng mời gia sư trực tiếp (gia sư phản hồi) ────────────────────────────

// Gia sư xem danh sách lời mời dạy lớp gửi tới mình (mặc định các lời mời đang chờ phản hồi).
const getMyInvitations = async (userId, query = {}) => {
  const tutor = await tutorRepository.findByUserId(userId);
  if (!tutor) throw new AppError(MESSAGE.TUTOR_NOT_FOUND, HTTP_STATUS.NOT_FOUND);

  const { page = 1, limit = 10 } = query;
  const status = query.status && query.status !== "all" ? query.status : CLASS_APPLICATION_STATUS.INVITED;

  const { docs, totalItems } = await classApplicationRepository.findInvitationsByTutor(tutor._id, {
    status,
    page,
    limit,
  });

  return {
    invitations: ClassApplicationMapper.toInvitationDTOs(docs),
    pagination: buildPagination({ page, limit, totalItems }),
  };
};

// Tìm lời mời (origin=invite, đang INVITED) thuộc về gia sư đang đăng nhập.
const findOwnPendingInvitation = async (userId, applicationId) => {
  const application = await classApplicationRepository.findById(applicationId);
  if (!application || application.origin !== CLASS_APPLICATION_ORIGIN.INVITE) {
    throw new AppError(MESSAGE.CLASS_INVITE_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
  }

  const tutorUserId = application.tutorId?.userId?._id ?? application.tutorId?.userId;
  if (String(tutorUserId) !== String(userId)) {
    throw new AppError(MESSAGE.CLASS_INVITE_NOT_FOUND, HTTP_STATUS.FORBIDDEN);
  }

  if (application.status !== CLASS_APPLICATION_STATUS.INVITED) {
    throw new AppError(MESSAGE.CLASS_INVITE_NOT_PENDING, HTTP_STATUS.BAD_REQUEST);
  }

  return application;
};

// Gia sư đồng ý lời mời → đơn chuyển SELECTED (vào hàng chờ admin duyệt như luồng chọn gia sư).
const acceptInvitation = async (userId, applicationId) => {
  const application = await findOwnPendingInvitation(userId, applicationId);
  const classItem = application.classId;

  const tutorUser = await userRepository.findById(userId);
  const tutorName = tutorUser?.fullName || "Gia sư";
  const posterUserId = classItem.createdBy?._id ?? classItem.createdBy;

  await withTransaction(async (session) => {
    const openClass = await classRepository.guardOpen(classItem._id, { session });
    if (!openClass) throw new AppError(MESSAGE.CLASS_APPLICANT_CLASS_NOT_OPEN, HTTP_STATUS.CONFLICT);
    const transitioned = await classApplicationRepository.transitionStatus(
      applicationId,
      CLASS_APPLICATION_STATUS.INVITED,
      { status: CLASS_APPLICATION_STATUS.SELECTED },
      { session },
    );
    if (!transitioned) throw new AppError(MESSAGE.CLASS_INVITE_NOT_PENDING, HTTP_STATUS.CONFLICT);
    await outboxService.enqueueNotification({
      dedupeKey: `class-application:${applicationId}:invite-accepted:tutor`,
      userId,
      type: NOTIFICATION_TYPES.CLASS_APPLICATION_SELECTED,
      message: `Bạn đã đồng ý nhận lớp ${classItem.classCode} (Môn: ${classItem.subject}). Vui lòng chờ admin xét duyệt.`,
    }, { session });
    await outboxService.enqueueNotification({
      dedupeKey: `class-application:${applicationId}:invite-accepted:poster`,
      userId: posterUserId,
      type: NOTIFICATION_TYPES.CLASS_INVITE_ACCEPTED,
      message: `Gia sư ${tutorName} đã đồng ý nhận lớp ${classItem.classCode} (Môn: ${classItem.subject}) của bạn. Vui lòng chờ admin xét duyệt.`,
    }, { session });
    await notifyAdmins(
      NOTIFICATION_TYPES.CLASS_APPLICATION_SELECTED,
      `Gia sư ${tutorName} đã đồng ý lời mời lớp ${classItem.classCode} - Môn: ${classItem.subject}. Vui lòng duyệt lớp.`,
      { session, dedupePrefix: `class-application:${applicationId}:invite-accepted:admin` },
    );
  });

  return ClassApplicationMapper.toInvitationDTO(await classApplicationRepository.findById(applicationId));
};

// Lời mời không thành → đơn INVITE_DECLINED, bài thành công khai, báo người đăng.
const closeInvitation = async (application, tutorName, reason, { session }) => {
  const classItem = application.classId;
  const transitioned = await classApplicationRepository.transitionStatus(
    application._id,
    CLASS_APPLICATION_STATUS.INVITED,
    { status: CLASS_APPLICATION_STATUS.INVITE_DECLINED, rejectionReason: reason },
    { session },
  );
  if (!transitioned) throw new AppError(MESSAGE.CLASS_INVITE_NOT_PENDING, HTTP_STATUS.CONFLICT);
  const published = await classRepository.openToPublic(classItem._id, { session });
  await outboxService.enqueueNotification({
    dedupeKey: `class-application:${application._id}:invite-declined:poster`,
    userId: classItem.createdBy?._id ?? classItem.createdBy,
    type: NOTIFICATION_TYPES.CLASS_INVITE_DECLINED,
    message: `Gia sư ${tutorName} đã từ chối dạy lớp ${classItem.classCode} (Môn: ${classItem.subject}) của bạn.${published ? " Bài đăng đã chuyển sang công khai để gia sư khác ứng tuyển." : ""} Lý do: ${reason}`,
  }, { session });
};

// Gia sư từ chối lời mời (kèm lý do, KHÔNG qua admin).
const declineInvitation = async (userId, applicationId, reason) => {
  const application = await findOwnPendingInvitation(userId, applicationId);
  const tutorUser = await userRepository.findById(userId);

  await withTransaction((session) =>
    closeInvitation(application, tutorUser?.fullName || "Gia sư", reason, { session }),
  );

  return ClassApplicationMapper.toInvitationDTO(await classApplicationRepository.findById(applicationId));
};

// Tài khoản gia sư bị xóa → rút mọi đơn đang chờ và đóng các lời mời chưa trả lời.
const withdrawTutorApplications = async (tutorId, tutorName, { session }) => {
  const reason = "Tài khoản gia sư không còn hoạt động";
  await classApplicationRepository.cancelPendingByTutor(tutorId, reason, { session });
  for (const invite of await classApplicationRepository.findPendingInvitesByTutor(tutorId, { session })) {
    if (invite.classId) await closeInvitation(invite, tutorName, reason, { session });
  }
};

module.exports = {
  getClassApplicationEligibilityError,
  applyForClass,
  getApplicantsForPoster,
  selectApplicant,
  getMyApplications,
  cancelApplication,
  getMyInvitations,
  acceptInvitation,
  declineInvitation,
  withdrawTutorApplications,
  reopenClass,
};
