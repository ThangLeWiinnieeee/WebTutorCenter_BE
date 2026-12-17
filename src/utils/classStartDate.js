const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const MIN_START_LEAD_DAYS = 2;

// Ngày bắt đầu sớm nhất cho phép = hôm nay theo giờ VN + leadDays (0h UTC, đúng cách lưu startDate).
const minClassStartDate = (leadDays = MIN_START_LEAD_DAYS, now = new Date()) => {
  const vn = new Date(now.getTime() + VN_OFFSET_MS);
  return new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate() + leadDays));
};

module.exports = { minClassStartDate };
