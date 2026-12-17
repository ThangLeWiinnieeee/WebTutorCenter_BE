const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

process.env.ACCESS_TOKEN_SECRET ||= "test-access-secret-at-least-32-characters";
process.env.CCCD_RECEIPT_SECRET ||= "test-cccd-receipt-secret";

const applicationService = require("../src/services/class.application.service");
const classService = require("../src/services/class.service");
const userService = require("../src/services/user.service");
const cccdService = require("../src/services/cccd.service");
const classLifecycle = require("../src/utils/classLifecycle");
const { minClassStartDate } = require("../src/utils/classStartDate");
const { revokeAccessTokens, verifyAccessToken } = require("../src/utils/token");
const classRepository = require("../src/repositories/class.repository");
const applicationRepository = require("../src/repositories/class.application.repository");
const tutorRepository = require("../src/repositories/tutor.repository");
const userRepository = require("../src/repositories/user.repository");
const Promo = require("../src/models/promo.model");
const promoRepository = require("../src/repositories/promo.repository");
const MESSAGE = require("../src/constants/message");

test("ngày bắt đầu sớm nhất tính theo ngày Việt Nam, kể cả lúc 0h–7h sáng", () => {
  const at = (iso) => minClassStartDate(undefined, new Date(iso)).toISOString().slice(0, 10);
  assert.equal(at("2026-01-10T17:00:00Z"), "2026-01-13"); // 0h ngày 11 giờ VN
  assert.equal(at("2026-01-10T16:59:59Z"), "2026-01-12"); // 23h59 ngày 10 giờ VN
});

test("bài vừa đăng với ngày bắt đầu sớm nhất chưa bị nhắc chọn gia sư gấp", async (t) => {
  t.mock.method(applicationRepository, "distinctActiveClassIds", async () => []);
  const find = t.mock.method(classRepository, "findSelectionReminderDueClasses", async () => []);
  await classLifecycle.remindUnselectedClasses();
  const [, deadline] = find.mock.calls[0].arguments;
  assert.ok(minClassStartDate() > deadline);
});

test("lớp mời đích danh: gia sư khác không xem và không ứng tuyển được", async (t) => {
  const classItem = { _id: "cls-1", status: "open", createdBy: "poster-1", requestedTutorId: "tutor-1" };
  t.mock.method(classRepository, "findById", async () => classItem);
  t.mock.method(applicationRepository, "findLockingByClassId", async () => null);
  t.mock.method(applicationRepository, "findByClassAndTutor", async () => null);
  t.mock.method(tutorRepository, "findByUserId", async () => ({ _id: "tutor-2", status: "approved" }));
  t.mock.method(userRepository, "findById", async () => ({}));
  const notFound = (err) => err.statusCode === 404 && err.message === MESSAGE.CLASS_NOT_FOUND;
  await assert.rejects(applicationService.applyForClass("user-2", "cls-1"), notFound);
  await assert.rejects(classService.getClassById("cls-1", { id: "user-2", role: "tutor" }), notFound);
  await assert.rejects(classService.getClassById("cls-1"), notFound);
});

test("bài mời đang chờ gia sư trả lời thì không sửa được", async (t) => {
  t.mock.method(classRepository, "findById", async () => ({ status: "open", createdBy: "poster-1" }));
  t.mock.method(applicationRepository, "countActiveByClassId", async () => 0);
  t.mock.method(applicationRepository, "countByClassId", async () => 1);
  await assert.rejects(
    classService.updatePostedClass("cls-1", "poster-1", {}),
    (err) => err.message === MESSAGE.CLASS_EDIT_INVITE_PENDING,
  );
});

test("gia sư không tự đổi được họ tên, giới tính, ngày sinh; vẫn đổi được số điện thoại", async (t) => {
  const user = { _id: "u1", fullName: "An", gender: "male", dateOfBirth: new Date("2000-01-02") };
  let tutor = { status: "approved" };
  t.mock.method(tutorRepository, "findByUserId", async () => tutor);
  t.mock.method(userRepository, "findById", async () => user);
  t.mock.method(userRepository, "updateProfile", async (_id, data) => ({ ...user, ...data }));
  const same = { fullName: "An", gender: "male", dateOfBirth: "2000-01-02" };
  const locked = (err) => err.message === MESSAGE.TUTOR_IDENTITY_LOCKED;

  for (const change of [{ fullName: "Bình" }, { gender: "female" }, { dateOfBirth: "2001-01-02" }]) {
    await assert.rejects(userService.updateProfile("u1", { ...same, ...change }), locked);
  }
  await userService.updateProfile("u1", { ...same, phone: "0912345678" });
  user.gender = null; // trường còn trống thì điền được
  await userService.updateProfile("u1", { ...same, gender: "female" });
  tutor = null;
  await userService.updateProfile("u1", { ...same, fullName: "Bình" });
});

test("khóa tài khoản: access token cũ hết hiệu lực, token cấp sau vẫn dùng được", () => {
  const now = Math.floor(Date.now() / 1000);
  const sign = (id, iat) => jwt.sign({ id, iat }, process.env.ACCESS_TOKEN_SECRET, { expiresIn: "15m" });
  revokeAccessTokens("locked");
  assert.throws(() => verifyAccessToken(sign("locked", now - 60)));
  assert.equal(verifyAccessToken(sign("locked", now + 1)).id, "locked");
  assert.equal(verifyAccessToken(sign("other", now - 60)).id, "other");
});

test("biên nhận CCCD chỉ chứa mã băm của số CCCD, cùng số thì cùng mã", () => {
  const hash = (idNumber) => {
    const receipt = cccdService.createVerificationReceipt({
      userId: "u1",
      frontUrl: "f",
      backUrl: "b",
      verification: { decision: "pass", extracted: { idNumber } },
    });
    if (idNumber) assert.ok(!JSON.stringify(jwt.decode(receipt)).includes(idNumber));
    return cccdService.consumeVerificationReceipt(receipt, "u1", "f", "b").idNumberHash;
  };
  assert.equal(hash("001200000001"), hash("001200000001"));
  assert.notEqual(hash("001200000001"), hash("001200000002"));
  assert.equal(hash(null), null);
});

test("người khác dùng mã ưu đãi không làm mã bị coi là admin vừa sửa", async (t) => {
  const inc = t.mock.method(Promo, "findOneAndUpdate", async () => ({}));
  const dec = t.mock.method(Promo, "updateOne", async () => ({}));
  await promoRepository.incrementUsed("promo-1");
  await promoRepository.refundUsed("GIAM10");
  assert.equal(inc.mock.calls[0].arguments[2].timestamps, false);
  assert.equal(dec.mock.calls[0].arguments[2].timestamps, false);
});
