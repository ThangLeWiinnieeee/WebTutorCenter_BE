const express = require("express");
const router = express.Router();

const paymentAdminController = require("../controllers/paymentAdmin.controller");
const { validateObjectIdParams } = require("../validations/common.validation");

// Quản lý thanh toán phí nhận lớp của gia sư (/admin/payments)
router.get("/", paymentAdminController.getPayments);
router.patch("/:id/refund", validateObjectIdParams("id"), paymentAdminController.confirmRefund);

module.exports = router;
