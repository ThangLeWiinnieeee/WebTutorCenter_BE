const paymentService = require("../services/payment.service");
const { successResponse } = require("../utils/response");
const HTTP_STATUS = require("../constants/status");
const MESSAGE = require("../constants/message");
const handleError = require("../utils/handleError");

// FE origin để bounce người dùng về sau khi cổng redirect (CLIENT_URL có thể nhiều origin, lấy cái đầu).
const CLIENT_URL = (process.env.CLIENT_URL || "http://localhost:4000").split(",")[0].trim();

// Danh sách cổng đã cấu hình để FE cho gia sư chọn.
const getProviders = async (req, res, next) => {
  try {
    return successResponse(res, {
      statusCode: HTTP_STATUS.OK,
      message: MESSAGE.PAYMENT_PROVIDERS_LIST_SUCCESS,
      data: { providers: paymentService.getAvailableProviders() },
    });
  } catch (error) {
    handleError(error, res, next);
  }
};

// Khởi tạo thanh toán phí nhận lớp qua cổng đã chọn
const initiateClassFee = async (req, res, next) => {
  try {
    const providerKey = req.body.provider;
    const base = `${req.protocol}://${req.get("host")}/api/payments/${providerKey}`;
    // req.ip đã tôn trọng "trust proxy" (không tin X-Forwarded-For giả); bỏ tiền tố "::ffff:" cho cổng nhận IPv4.
    const ipAddr = String(req.ip || "127.0.0.1").replace(/^::ffff:/, "");
    const result = await paymentService.initiateClassFeePayment(req.user.id, req.body.applicationId, {
      providerKey,
      promoCode: req.body.promoCode,
      ipAddr,
      returnUrl: `${base}/return`,
      ipnUrl: `${base}/ipn`,
    });
    return successResponse(res, {
      statusCode: HTTP_STATUS.OK,
      message: MESSAGE.PAYMENT_INIT_SUCCESS,
      data: result,
    });
  } catch (error) {
    handleError(error, res, next);
  }
};

// Cổng redirect người dùng về đây (GET, không JWT) → cập nhật trạng thái rồi đưa về FE.
const paymentReturn = async (req, res) => {
  let outcome = { status: "failed", classCode: null };
  try {
    outcome = await paymentService.handleReturn(req.params.provider, req.query);
  } catch (err) {
    // Không để lỗi làm treo trang cổng — coi như thất bại, vẫn đưa người dùng về danh sách nhận lớp.
    console.error("Payment return error:", err);
  }
  const params = new URLSearchParams({ payment: outcome.status });
  if (outcome.classCode) params.set("classCode", outcome.classCode);
  return res.redirect(`${CLIENT_URL}/my-classes?${params.toString()}`);
};

// IPN/callback server-to-server: cổng tự báo kết quả kể cả khi người dùng đã đóng tab.
// Dùng chung handleReturn với redirect; chưa ghi nhận được thì trả mã lỗi để cổng gửi lại.
const paymentIpn = async (req, res) => {
  const { provider } = req.params;
  let recorded = false;
  try {
    // ZaloPay gói dữ liệu trong chuỗi JSON `data`; VNPay gửi qua query (GET), MoMo qua body.
    const payload = provider === "zalopay" ? JSON.parse(req.body.data) : { ...req.query, ...req.body };
    recorded = (await paymentService.handleReturn(provider, payload)).status !== "pending";
  } catch (err) {
    console.error("Payment IPN error:", err);
  }

  if (provider === "vnpay") {
    return res.json(
      recorded
        ? { RspCode: "00", Message: "Confirm Success" }
        : { RspCode: "99", Message: "Not recorded" },
    );
  }
  if (provider === "zalopay") {
    return res.json({ return_code: recorded ? 1 : 0, return_message: recorded ? "success" : "retry" });
  }
  return res.status(recorded ? HTTP_STATUS.NO_CONTENT : HTTP_STATUS.BAD_REQUEST).end();
};

// Lấy lịch sử thanh toán của người dùng hiện tại
const getMyPayments = async (req, res, next) => {
  try {
    const result = await paymentService.getMyPayments(req.user.id, req.query);
    return successResponse(res, {
      statusCode: HTTP_STATUS.OK,
      message: MESSAGE.PAYMENT_LIST_SUCCESS,
      data: result,
    });
  } catch (error) {
    handleError(error, res, next);
  }
};

module.exports = {
  getProviders,
  initiateClassFee,
  paymentReturn,
  paymentIpn,
  getMyPayments,
};
