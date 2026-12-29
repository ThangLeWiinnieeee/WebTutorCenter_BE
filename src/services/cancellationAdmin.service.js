const classApplicationRepository = require("../repositories/class.application.repository");
const outboxService = require("./outbox.service");
const classApplicationService = require("./class.application.service");
const paymentService = require("./payment.service");
const { NOTIFICATION_TYPES } = require("../constants/notification");
const { CLASS_APPLICATION_STATUS } = require("../constants/classApplication");
const AppError = require("../utils/AppError");
const MESSAGE = require("../constants/message");
const HTTP_STATUS = require("../constants/status");
const { ClassApplicationMapper } = require("../mappers");
const { buildPagination } = require("../utils/pagination");
const { withTransaction } = require("../utils/transaction");
const { randomUUID } = require("node:crypto");

// Lấy danh sách yêu cầu huỷ đơn nhận lớp kèm thống kê theo trạng thái
const getApplicationCancellations = async (query = {}) => {
  const { page = 1, limit = 10 } = query;
  const status = query.status && query.status !== "all" ? query.status : null;

  const [docs, grouped] = await Promise.all([
    classApplicationRepository.findCancellationsPage({ status, page, limit }),
    classApplicationRepository.countCancellationsGrouped(),
  ]);

  const counts = {
    all: grouped.cancel_requested + grouped.cancelled,
    cancel_requested: grouped.cancel_requested,
    cancelled: grouped.cancelled,
  };
  const totalItems = status ? counts[status] ?? 0 : counts.all;

  return {
    cancellations: ClassApplicationMapper.toDTOs(docs),
    pagination: buildPagination({ page, limit, totalItems }),
    counts,
  };
};

// Duyệt yêu cầu huỷ đơn nhận lớp (mở lại lớp, trừ thống kê, thông báo gia sư và người đăng)
const approveCancellation = async (applicationId) => {
  const application = await classApplicationRepository.findById(applicationId);
  if (!application) throw new AppError(MESSAGE.CLASS_APPLICATION_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
  if (application.status !== CLASS_APPLICATION_STATUS.CANCEL_REQUESTED) {
    throw new AppError(MESSAGE.CLASS_APPLICATION_CANCEL_NOT_REQUESTED, HTTP_STATUS.BAD_REQUEST);
  }

  const tutor = application.tutorId;
  const tutorUserId = tutor.userId?._id ?? tutor.userId;
  const classItem = application.classId;

  await withTransaction(async (session) => {
    const transitioned = await classApplicationRepository.transitionStatus(
      applicationId,
      CLASS_APPLICATION_STATUS.CANCEL_REQUESTED,
      { status: CLASS_APPLICATION_STATUS.CANCELLED },
      { session },
    );
    if (!transitioned) {
      throw new AppError(MESSAGE.CLASS_APPLICATION_CANCEL_NOT_REQUESTED, HTTP_STATUS.CONFLICT);
    }

    const { tutorNote, posterNote } = await paymentService.settleDeposit(application, classItem, { session });
    await classApplicationService.reopenClass(application, { session, posterNote });
    await outboxService.enqueueNotification({
      dedupeKey: `class-application:${applicationId}:cancellation-approved`,
      userId: tutorUserId,
      type: NOTIFICATION_TYPES.CLASS_APPLICATION_CANCEL_APPROVED,
      message: `Yêu cầu hủy lớp ${classItem.classCode} (Môn: ${classItem.subject}) của bạn đã được duyệt.${tutorNote}`,
    }, { session });
  });

  return ClassApplicationMapper.toDTO(await classApplicationRepository.findById(applicationId));
};

// Từ chối yêu cầu huỷ đơn nhận lớp (giữ nguyên đơn, thông báo gia sư)
const rejectCancellation = async (applicationId, reason) => {
  const application = await classApplicationRepository.findById(applicationId);
  if (!application) throw new AppError(MESSAGE.CLASS_APPLICATION_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
  if (application.status !== CLASS_APPLICATION_STATUS.CANCEL_REQUESTED) {
    throw new AppError(MESSAGE.CLASS_APPLICATION_CANCEL_NOT_REQUESTED, HTTP_STATUS.BAD_REQUEST);
  }

  const tutor = application.tutorId;
  const tutorUserId = tutor.userId?._id ?? tutor.userId;
  const classItem = application.classId;

  const reasonText = reason ? ` Lý do: ${reason}` : "";
  const transitionId = randomUUID();
  await withTransaction(async (session) => {
    const transitioned = await classApplicationRepository.transitionStatus(
      applicationId,
      CLASS_APPLICATION_STATUS.CANCEL_REQUESTED,
      { status: CLASS_APPLICATION_STATUS.APPROVED, cancellationReason: null },
      { session },
    );
    if (!transitioned) {
      throw new AppError(MESSAGE.CLASS_APPLICATION_CANCEL_NOT_REQUESTED, HTTP_STATUS.CONFLICT);
    }
    await outboxService.enqueueNotification({
      dedupeKey: `class-application:${applicationId}:cancellation-rejected:${transitionId}`,
      userId: tutorUserId,
      type: NOTIFICATION_TYPES.CLASS_APPLICATION_CANCEL_REJECTED,
      message: `Yêu cầu hủy lớp ${classItem.classCode} (Môn: ${classItem.subject}) đã bị từ chối, bạn vẫn nhận lớp này.${reasonText}`,
    }, { session });
  });

  return ClassApplicationMapper.toDTO(await classApplicationRepository.findById(applicationId));
};

module.exports = {
  getApplicationCancellations,
  approveCancellation,
  rejectCancellation,
};
