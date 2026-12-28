const paymentRepository = require("../repositories/payment.repository");
const outboxService = require("./outbox.service");
const AppError = require("../utils/AppError");
const MESSAGE = require("../constants/message");
const HTTP_STATUS = require("../constants/status");
const { NOTIFICATION_TYPES } = require("../constants/notification");
const { withTransaction } = require("../utils/transaction");
const { PaymentMapper } = require("../mappers");
const { buildPagination } = require("../utils/pagination");
const { PAYMENT_STATUS } = require("../constants/payment");

// Danh sách thanh toán phí nhận lớp cho admin quản lý (lọc trạng thái/cổng) + thẻ tóm tắt.
const getPayments = async (query = {}) => {
  const page = Number(query.page) || 1;
  const limit = Number(query.limit) || 10;
  const { status, provider } = query;

  const [{ docs, totalItems }, statusSummary, refundPending] = await Promise.all([
    paymentRepository.findPageForAdmin({ page, limit, status, provider }),
    paymentRepository.aggregateStatusSummary(),
    paymentRepository.countRefundPending(),
  ]);

  const counts = { all: 0, pending: 0, success: 0, failed: 0, refund_due: refundPending };
  let totalRevenue = 0;
  for (const row of statusSummary) {
    counts[row._id] = row.count;
    counts.all += row.count;
    if (row._id === PAYMENT_STATUS.SUCCESS) totalRevenue += row.amount;
  }

  return {
    payments: PaymentMapper.toAdminDTOList(docs),
    pagination: buildPagination({ page, limit, totalItems }),
    counts,
    totalRevenue,
  };
};

// Admin đã chuyển tiền hoàn cho gia sư (ngoài hệ thống) → ghi nhận và báo gia sư.
const confirmRefund = async (paymentId) =>
  withTransaction(async (session) => {
    const payment = await paymentRepository.markRefunded(paymentId, { session });
    if (!payment) throw new AppError(MESSAGE.PAYMENT_REFUND_NOT_DUE, HTTP_STATUS.CONFLICT);
    await outboxService.enqueueNotification({
      dedupeKey: `payment:${payment._id}:refunded`,
      userId: payment.tutorUserId,
      type: NOTIFICATION_TYPES.CLASS_FEE_PAID,
      message: `Trung tâm đã hoàn ${payment.amount.toLocaleString("vi-VN")}đ phí nhận lớp của mã lớp ${payment.classId?.classCode || ""} cho bạn.`,
    }, { session });
    return PaymentMapper.toDTO(payment);
  });

module.exports = { getPayments, confirmRefund };
