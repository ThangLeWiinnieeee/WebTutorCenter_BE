const test = require("node:test");
const assert = require("node:assert/strict");

const tutorRepository = require("../src/repositories/tutor.repository");
const classRepository = require("../src/repositories/class.repository");
const classApplicationRepository = require("../src/repositories/class.application.repository");
const userRepository = require("../src/repositories/user.repository");
const userAdminService = require("../src/services/userAdmin.service");
const tutorService = require("../src/services/tutor.service");

test("không xóa được người còn lớp chưa kết thúc, thông báo nêu rõ mã lớp", async (t) => {
  t.mock.method(tutorRepository, "findByUserId", async () => ({ _id: "tutor-1" }));
  t.mock.method(classRepository, "findAllIdsByCreatedBy", async () => []);
  t.mock.method(classApplicationRepository, "findOngoingClassCodes", async () => ["LOP001"]);
  const remove = t.mock.method(userRepository, "softDeleteByAdmin", async () => ({}));

  await assert.rejects(
    () => userAdminService.softDeleteAdminUser("admin-1", "user-1"),
    (err) => err.statusCode === 409 && err.message.includes("LOP001"),
  );
  assert.equal(remove.mock.callCount(), 0);
});

test("đầu tháng tính theo giờ Việt Nam", () => {
  const start = (iso) => tutorService.startOfMonthVN(new Date(iso)).toISOString();
  assert.equal(start("2026-12-31T16:59:59Z"), "2026-11-30T17:00:00.000Z");
  assert.equal(start("2026-12-31T17:00:00Z"), "2026-12-31T17:00:00.000Z");
});
