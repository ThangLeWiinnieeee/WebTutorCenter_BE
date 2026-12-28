const mongoose = require("mongoose");

const { emitToUser } = require("../configs/socket");
const AppError = require("../utils/AppError");
const HTTP_STATUS = require("../constants/status");
const MESSAGE = require("../constants/message");
const { PAYMENT_STATUS, computeClassFee, isDepositRefundable } = require("../constants/payment");
const { ATTENDANCE_LIMITS } = require("../constants/attendance");
const { CLASS_APPLICATION_STATUS } = require("../constants/classApplication");
const { NOTIFICATION_TYPES, NOTIFICATION_AUDIENCE } = require("../constants/notification");
const ROLES = require("../constants/role");
const paymentRepository = require("../repositories/payment.repository");
const classApplicationRepository = require("../repositories/class.application.repository");
const attendanceRepository = require("../repositories/attendance.repository");
const userRepository = require("../repositories/user.repository");
const promoRepository = require("../repositories/promo.repository");
const promoService = require("./promo.service");
const outboxService = require("./outbox.service");
const attendanceService = require("./attendance.service");
const { getProvider, listProviders } = require("./gateways");
const { PaymentMapper } = require("../mappers");
const { buildPagination } = require("../utils/pagination");
const { withTransaction } = require("../utils/transaction");

// Gia sư bấm thanh toán lại → giao dịch dở trước đó được nhả với mã này. Nếu sau đó cổng vẫn báo
// giao dịch cũ đã trả tiền thì handleReturn ghi nhận bình thường.
const EXPIRED_CODE = "expired";
// Link cổng còn trả tiền được trong khoảng này → voucher chưa dùng được cho lớp khác.
const PROMO_HOLD_MS = 30 * 60 * 1000;

// Trừ voucher cá nhân vào phí nhận lớp (mã chung của trung tâm chỉ dành cho học phí).
const applyVoucher = async (promoCode, fee, userId, applicationId) => {
  const { promo, finalAmount } = await promoService.evaluatePromo(promoCode, fee, userId);
  if (!promo.ownerUserId) {
    throw new AppError(MESSAGE.PROMO_NOT_OWNED, HTTP_STATUS.UNPROCESSABLE_ENTITY);
  }
  const since = new Date(Date.now() - PROMO_HOLD_MS);
  if (await paymentRepository.isPromoHeld(promo.code, applicationId, { since, expiredCode: EXPIRED_CODE })) {
    throw new AppError(MESSAGE.PROMO_HELD_BY_PAYMENT, HTTP_STATUS.CONFLICT);
  }
  return { amount: finalAmount, promoCode: promo.code };
};

// Lấy danh sách cổng thanh toán đã cấu hình để gia sư chọn.
const getAvailableProviders = () => listProviders().filter((p) => p.configured);

// Khởi tạo thanh toán phí nhận lớp qua một cổng: kiểm tra điều kiện, tạo giao dịch pending, trả URL cổng.
const initiateClassFeePayment = async (userId, applicationId, { providerKey, promoCode, ipAddr, returnUrl, ipnUrl }) => {
  const provider = getProvider(providerKey);
  if (!provider) throw new AppError(MESSAGE.PAYMENT_PROVIDER_INVALID, HTTP_STATUS.BAD_REQUEST);
  if (!provider.isConfigured()) {
    throw new AppError(MESSAGE.PAYMENT_CONFIG_MISSING, HTTP_STATUS.INTERNAL_SERVER_ERROR);
  }

  const application = await classApplicationRepository.findById(applicationId);
  if (!application) throw new AppError(MESSAGE.CLASS_APPLICATION_NOT_FOUND, HTTP_STATUS.NOT_FOUND);

  const tutorUserId = application.tutorId?.userId?._id ?? application.tutorId?.userId;
  if (String(tutorUserId) !== String(userId)) {
    throw new AppError(MESSAGE.CLASS_APPLICATION_NOT_FOUND, HTTP_STATUS.FORBIDDEN);
  }

  if (application.status !== CLASS_APPLICATION_STATUS.APPROVED) {
    throw new AppError(MESSAGE.PAYMENT_APPLICATION_NOT_APPROVED, HTTP_STATUS.BAD_REQUEST);
  }
  if (application.feePaid) {
    throw new AppError(MESSAGE.PAYMENT_ALREADY_PAID, HTTP_STATUS.BAD_REQUEST);
  }

  const classItem = application.classId || {};
  if (classItem.deletedAt) throw new AppError(MESSAGE.CLASS_NOT_FOUND, HTTP_STATUS.NOT_FOUND);
  const fee = computeClassFee(classItem.finalFeePerMonth ?? classItem.feePerMonth);
  const { amount, promoCode: appliedCode } = promoCode
    ? await applyVoucher(promoCode, fee, userId, application._id)
    : { amount: fee, promoCode: null };
  if (!amount || amount <= 0) {
    throw new AppError(MESSAGE.PAYMENT_INVALID_AMOUNT, HTTP_STATUS.BAD_REQUEST);
  }

  const txnRef = provider.makeTxnRef(new mongoose.Types.ObjectId().toString());
  let payment;
  try {
    payment = await withTransaction(async (session) => {
      const payable = await classApplicationRepository.guardFeePayment(
        application._id,
        { session },
      );
      if (!payable) {
        throw new AppError(MESSAGE.PAYMENT_ALREADY_PAID, HTTP_STATUS.CONFLICT);
      }
      await paymentRepository.releasePending(application._id, EXPIRED_CODE, { session });
      return paymentRepository.create({
        applicationId: application._id,
        classId: classItem._id ?? application.classId,
        tutorUserId: userId,
        amount,
        promoCode: appliedCode,
        provider: provider.key,
        status: PAYMENT_STATUS.PENDING,
        txnRef,
      }, { session });
    });
  } catch (error) {
    if (error?.code === 11000) {
      throw new AppError(MESSAGE.PAYMENT_PENDING_EXISTS, HTTP_STATUS.CONFLICT);
    }
    throw error;
  }

  let paymentUrl;
  try {
    paymentUrl = await provider.createPaymentUrl({
      amount,
      txnRef,
      orderInfo: `Thanh toan phi nhan lop ${classItem.classCode || ""}`.trim(),
      ipAddr,
      returnUrl,
      ipnUrl,
    });
  } catch (error) {
    await paymentRepository.transitionStatus(payment._id, PAYMENT_STATUS.PENDING, {
      $set: { status: PAYMENT_STATUS.FAILED },
    });
    throw error;
  }

  return { paymentUrl, amount, provider: provider.key };
};

// Báo mọi admin có giao dịch phải hoàn tiền cho gia sư.
const notifyRefundNeeded = async (payment, classCode, reason, { session }) => {
  const admins = await userRepository.findAllByRole(ROLES.ADMIN);
  for (const admin of admins) {
    await outboxService.enqueueNotification({
      dedupeKey: `payment:${payment._id}:refund:${admin._id}`,
      userId: admin._id,
      type: NOTIFICATION_TYPES.CLASS_FEE_PAYMENT_FAILED,
      message: `Cần hoàn tiền giao dịch ${payment.txnRef} (${payment.amount.toLocaleString("vi-VN")}đ) của lớp ${classCode}: ${reason}.`,
      audience: NOTIFICATION_AUDIENCE.ADMIN,
    }, { session });
  }
};

// Gia sư rời lớp đã đóng cọc: học chưa đủ 25% số buổi tháng đầu → ghi nợ hoàn cọc; ngược lại học viên
// phải trả học phí theo số buổi đã học. Trả về phần ghi chú nối vào thông báo cho từng bên.
const settleDeposit = async (application, { session }) => {
  if (!application.feePaid) return { tutorNote: "", posterNote: "" };

  const classItem = application.classId;
  const monthlySessions = classItem.sessionsPerWeek * ATTENDANCE_LIMITS.WEEKS_PER_PERIOD;
  const validSessions = await attendanceRepository.countValidSessionsByClassId(classItem._id, {
    session,
    tutorId: application.tutorId._id,
  });
  const progress = `${validSessions}/${monthlySessions} buổi của tháng đầu`;

  if (!isDepositRefundable(validSessions, monthlySessions)) {
    return {
      tutorNote: ` Lớp đã học ${progress} (từ 25%) nên tiền cọc không được hoàn; học viên thanh toán học phí cho bạn theo số buổi đã học.`,
      posterNote: ` Lớp đã học ${progress} (từ 25%), theo hợp đồng bạn cần thanh toán đủ học phí cho gia sư theo số buổi đã học.`,
    };
  }

  const payment = await paymentRepository.markRefundDue({ applicationId: application._id }, { session });
  if (!payment) return { tutorNote: "", posterNote: "" };
  await notifyRefundNeeded(payment, classItem.classCode, `lớp dừng khi mới học ${progress} (chưa đủ 25%)`, { session });
  return {
    tutorNote: ` Lớp mới học ${progress} (chưa đủ 25%) nên bạn được hoàn tiền cọc ${payment.amount.toLocaleString("vi-VN")}đ, admin sẽ liên hệ để chuyển tiền.`,
    posterNote: "",
  };
};

// Xử lý kết quả cổng báo về (redirect của người dùng hoặc IPN, có thể tới nhiều lần, thứ tự bất kỳ).
// - Chưa xác thực được (chữ ký sai, cổng chưa có kết quả cuối) → "pending", không đụng DB.
// - Đã trả tiền thật luôn thắng: giao dịch từng bị nhả/đánh thất bại vẫn chuyển thành công.
const handleReturn = async (providerKey, query) => {
  const provider = getProvider(providerKey);
  if (!provider) return { status: "failed", classCode: null };

  const parsed = await provider.parseReturn(query);
  if (!parsed.txnRef) return { status: "failed", classCode: null };
  if (!parsed.verified) return { status: "pending", classCode: null };

  let posterId = null;
  const result = await withTransaction(async (session) => {
    const payment = await paymentRepository.findByTxnRef(parsed.txnRef, { session });
    if (!payment) return { status: "failed", classCode: null };

    const classCode = payment.classId?.classCode || "";
    const paidOk = parsed.success && Number(parsed.amount) === Number(payment.amount);
    if (payment.status === PAYMENT_STATUS.SUCCESS) return { status: "success", classCode };
    if (payment.status === PAYMENT_STATUS.FAILED && !paidOk) return { status: "failed", classCode };

    const nextStatus = paidOk ? PAYMENT_STATUS.SUCCESS : PAYMENT_STATUS.FAILED;
    const updatedPayment = await paymentRepository.transitionStatus(
      payment._id,
      payment.status,
      {
        $set: {
          status: nextStatus,
          gatewayResponseCode: parsed.responseCode ?? null,
          ...(paidOk ? { paidAt: new Date() } : {}),
        },
      },
      { session },
    );
    if (!updatedPayment) return { status: "pending", classCode };

    let message = `Bạn đã thanh toán phí nhận lớp cho mã lớp ${classCode} thất bại. Vui lòng liên hệ admin nếu có lỗi.`;
    if (paidOk) {
      const application = await classApplicationRepository.markFeePaid(payment.applicationId, { session });
      if (application) {
        if (payment.promoCode) {
          // Null = voucher vừa hết hạn/đã dùng chỗ khác: tiền đã trả nên vẫn ghi nhận.
          const promo = await promoRepository.findByCode(payment.promoCode);
          if (promo) await promoRepository.incrementUsed(promo._id, { session });
        }
        const period = await attendanceService.ensurePeriodForApprovedApplication(application._id, { session });
        posterId = period.posterId;
        message = `Bạn đã chuyển tiền phí nhận lớp cho mã lớp ${classCode} thành công. Xem chi tiết trong "Hóa đơn thanh toán".`;
      } else {
        // Tiền đã về nhưng lớp không nhận được (trả trùng, hoặc đơn không còn hiệu lực).
        await paymentRepository.markRefundDue({ _id: payment._id }, { session });
        await notifyRefundNeeded(
          payment,
          classCode,
          "lớp đã được đóng phí trước đó hoặc đơn không còn hiệu lực",
          { session },
        );
        message = `Đã nhận tiền cho mã lớp ${classCode}, nhưng lớp đã được đóng phí trước đó hoặc đơn không còn hiệu lực. Admin sẽ liên hệ hoàn tiền cho bạn.`;
      }
    }

    await outboxService.enqueueNotification({
      dedupeKey: `payment:${payment._id}:${nextStatus}`,
      userId: payment.tutorUserId,
      type: paidOk
        ? NOTIFICATION_TYPES.CLASS_FEE_PAID
        : NOTIFICATION_TYPES.CLASS_FEE_PAYMENT_FAILED,
      message,
    }, { session });

    return { status: paidOk ? "success" : "failed", classCode };
  });

  // Phát sau khi commit để "Bài đăng của tôi" của người đăng tải lại đúng dữ liệu mới.
  emitToUser(posterId, "class:fee_paid");
  return result;
};

// Lấy lịch sử hóa đơn thanh toán phí nhận lớp của gia sư đang đăng nhập.
const getMyPayments = async (userId, query = {}) => {
  const page = Number(query.page) || 1;
  const limit = Number(query.limit) || 10;
  const { docs, totalItems } = await paymentRepository.findByTutorUserIdPage(userId, { page, limit });
  return {
    payments: PaymentMapper.toDTOList(docs),
    pagination: buildPagination({ page, limit, totalItems }),
  };
};

module.exports = {
  getAvailableProviders,
  initiateClassFeePayment,
  settleDeposit,
  handleReturn,
  getMyPayments,
};
