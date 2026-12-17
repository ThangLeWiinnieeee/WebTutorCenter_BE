const mongoose = require("mongoose");
const Tutor = require("../models/tutor.model");
const { TUTOR_STATUS } = require("../constants/tutor");
const { findHiddenIds } = require("./user.repository");

const POPULATE_USER = "fullName email gender dateOfBirth avatar phone isActive deletedAt";

// Gia sư được hiện công khai: hồ sơ đã duyệt và tài khoản không bị khóa/xóa.
const publicFilter = async () => ({
  status: TUTOR_STATUS.APPROVED,
  userId: { $nin: await findHiddenIds() },
});

// Tìm kiếm khớp không dấu + không phân biệt hoa/thường (dùng chung toàn hệ thống).
const {
  buildDiacriticInsensitivePattern,
  diacriticInsensitiveRegex,
} = require("../utils/search");

// Tìm hồ sơ gia sư theo id người dùng
const findByUserId = async (userId) => {
  return await Tutor.findOne({ userId });
};

// "Khoá" hồ sơ gia sư trong transaction bằng một lần ghi: 2 transaction cùng ghi 1 doc thì 1 bên
// dính WriteConflict và được withTransaction chạy lại → dùng để tuần tự hoá thao tác theo gia sư.
const lockForUpdate = async (id, { session } = {}) =>
  Tutor.updateOne({ _id: id }, { $set: { updatedAt: new Date() } }, { session, timestamps: false });

// Tìm hồ sơ gia sư theo id (kèm thông tin người dùng)
const findById = async (id, { session } = {}) => {
  return await Tutor.findById(id).session(session || null).populate("userId", POPULATE_USER);
};

// CCCD này đã thuộc hồ sơ (chưa bị từ chối) của tài khoản khác chưa
const isCccdUsedByOther = async (idNumberHash, userId) =>
  Boolean(
    await Tutor.exists({
      "cccdVerification.idNumberHash": idNumberHash,
      userId: { $ne: userId },
      status: { $ne: TUTOR_STATUS.REJECTED },
    }),
  );

// Tạo hồ sơ gia sư mới
const create = async (tutorData) => {
  const tutor = new Tutor(tutorData);
  return await tutor.save();
};

// Cập nhật hồ sơ gia sư
const update = async (tutorId, updateData, { session } = {}) => {
  return await Tutor.findByIdAndUpdate(tutorId, updateData, { new: true, runValidators: true, session })
    .populate("userId", POPULATE_USER);
};

const transitionStatus = async (tutorId, expectedStatus, updateData, { session } = {}) => {
  return Tutor.findOneAndUpdate(
    { _id: tutorId, status: expectedStatus },
    updateData,
    { new: true, runValidators: true, session },
  );
};

const decrementClassStats = async (tutorId, { session } = {}) => {
  return Tutor.findByIdAndUpdate(
    tutorId,
    [
      {
        $set: {
          totalClassesAccepted: {
            $max: [0, { $subtract: [{ $ifNull: ["$totalClassesAccepted", 0] }, 1] }],
          },
        },
      },
    ],
    { new: true, session },
  );
};

// Một trang hồ sơ gia sư đang chờ duyệt, mới nhất trước.
const findPendingPage = async ({ page = 1, limit = 10 }) => {
  const skip = (Math.max(1, page) - 1) * limit;
  return await Tutor.find({ status: TUTOR_STATUS.PENDING })
    .populate("userId", POPULATE_USER)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit);
};

// Đếm số gia sư theo trạng thái
const countByStatus = async (status) => {
  return await Tutor.countDocuments({ status });
};

// Lấy danh sách tất cả gia sư đã approved, sắp xếp theo totalClassesAccepted (giảm dần)
const findAllApproved = async (page = 1, limit = 20) => {
  const skip = (page - 1) * limit;
  const filter = await publicFilter();
  const tutors = await Tutor.find(filter)
    .populate("userId", POPULATE_USER)
    .sort({ totalClassesAccepted: -1, createdAt: -1 })
    .skip(skip)
    .limit(limit);
  
  const total = await Tutor.countDocuments(filter);
  
  return { tutors, total, page, limit };
};

// Lấy top gia sư nổi bật (sắp xếp theo tổng số lần nhận lớp)
const findTopTutors = async (limit = 10) => {
  return await Tutor.find(await publicFilter())
    .populate("userId", POPULATE_USER)
    .sort({ totalClassesAccepted: -1, createdAt: -1 })
    .limit(limit);
};

// Các gia sư đang hiện công khai trong danh sách id cho trước
const findPublicByIds = async (ids) => {
  return await Tutor.find({ ...(await publicFilter()), _id: { $in: ids } }).populate(
    "userId",
    POPULATE_USER,
  );
};

// Lấy gia sư mới (approved trong N ngày gần đây)
const findNewTutors = async (days = 7, limit = 10) => {
  const dateThreshold = new Date();
  dateThreshold.setDate(dateThreshold.getDate() - days);
  
  return await Tutor.find({
    ...(await publicFilter()),
    updatedAt: { $gte: dateThreshold },
  })
    .populate("userId", POPULATE_USER)
    .sort({ updatedAt: -1 })
    .limit(limit);
};

// Hằng số làm mượt cho công thức Bayesian (score = (v/(v+m))*R + (m/(v+m))*C)
const TRUSTED_BAYESIAN_M = 5;

// Lấy _id của top gia sư uy tín nhất (xếp hạng bằng điểm Bayesian)
const findTrustedTutorIds = async (limit = 10) => {
  const baseMatch = { ...(await publicFilter()), reviewCount: { $gte: 1 } };

  // C = tổng số sao / tổng lượt đánh giá trên toàn bộ gia sư đã duyệt có đánh giá.
  const [global] = await Tutor.aggregate([
    { $match: baseMatch },
    { $group: { _id: null, sumRating: { $sum: "$ratingSum" }, sumCount: { $sum: "$reviewCount" } } },
  ]);
  if (!global || !global.sumCount) return [];
  const C = global.sumRating / global.sumCount;
  const m = TRUSTED_BAYESIAN_M;

  const docs = await Tutor.aggregate([
    { $match: baseMatch },
    {
      $addFields: {
        _trustScore: {
          $add: [
            {
              $multiply: [
                { $divide: ["$reviewCount", { $add: ["$reviewCount", m] }] },
                "$averageRating",
              ],
            },
            { $multiply: [{ $divide: [m, { $add: ["$reviewCount", m] }] }, C] },
          ],
        },
      },
    },
    { $sort: { _trustScore: -1, reviewCount: -1, averageRating: -1, createdAt: -1 } },
    { $limit: limit },
    { $project: { _id: 1 } },
  ]);

  return docs.map((d) => d._id);
};

// Điểm cá nhân hóa của 1 gia sư = tổng điểm các ngữ cảnh "môn|tỉnh" mà gia sư khớp
// (vế rỗng = khớp mọi giá trị). $literal để tên môn không bị hiểu là đường dẫn field.
const buildAffinityScoreExpr = (affinity) => ({
  $add: affinity.map(({ subject, province, score }) => ({
    $cond: [
      {
        $and: [
          ...(subject ? [{ $in: [{ $literal: subject }, { $ifNull: ["$subjects", []] }] }] : []),
          ...(province != null ? [{ $eq: ["$teachingAreas.province", province] }] : []),
        ],
      },
      score,
      0,
    ],
  })),
});

// Tìm kiếm và lọc gia sư đã duyệt (lọc ở tầng DB trước khi phân trang để tổng số chính xác).
// affinity: ngữ cảnh quan tâm của học viên [{ subject, province, score }] → chỉ đổi THỨ TỰ,
// bộ lọc vẫn quyết định tập kết quả. Rỗng → thứ tự chung.
const searchTutors = async (filters = {}, page = 1, limit = 20, { affinity = [] } = {}) => {
  const safePage = Math.max(1, Number(page) || 1);
  const skip = (safePage - 1) * limit;

  // Điều kiện ở cấp Tutor
  const tutorMatch = await publicFilter();
  if (filters.subject) {
    // Khớp chính xác tên môn (không dấu + không phân biệt hoa/thường)
    tutorMatch.subjects = { $regex: `^${buildDiacriticInsensitivePattern(filters.subject)}$`, $options: "i" };
  }
  if (filters.occupationStatus) {
    tutorMatch.occupationStatus = filters.occupationStatus;
  }
  if (filters.province != null && filters.province !== "") {
    tutorMatch["teachingAreas.province"] = Number(filters.province);
  }
  if (filters.district != null && filters.district !== "") {
    tutorMatch["teachingAreas.districts"] = Number(filters.district);
  }

  // Điều kiện ở cấp User (cần join sang collection users)
  const userMatch = {};
  if (filters.gender) {
    userMatch["userId.gender"] = filters.gender;
  }
  if (filters.name && String(filters.name).trim()) {
    // Tìm theo tên gia sư (khớp một phần, không dấu + không phân biệt hoa/thường)
    userMatch["userId.fullName"] = { $regex: buildDiacriticInsensitivePattern(filters.name), $options: "i" };
  }
  if (filters.yearOfBirth) {
    const year = parseInt(filters.yearOfBirth, 10);
    if (!Number.isNaN(year)) {
      // Bỏ qua gia sư chưa có ngày sinh trước khi lấy $year (tránh lỗi/khớp sai)
      userMatch.$expr = {
        $and: [
          { $ne: ["$userId.dateOfBirth", null] },
          { $eq: [{ $year: "$userId.dateOfBirth" }, year] },
        ],
      };
    }
  }

  const pipeline = [
    { $match: tutorMatch },
    {
      // Thay field userId (ObjectId) bằng tài liệu user đã rút gọn → giữ tương thích
      // với TutorMapper (đọc tutor.userId.fullName/email/...).
      $lookup: {
        from: "users",
        let: { uid: "$userId" },
        pipeline: [
          { $match: { $expr: { $eq: ["$_id", "$$uid"] } } },
          { $project: { fullName: 1, email: 1, gender: 1, dateOfBirth: 1, avatar: 1, phone: 1 } },
        ],
        as: "userId",
      },
    },
    { $unwind: "$userId" },
  ];

  if (Object.keys(userMatch).length) {
    pipeline.push({ $match: userMatch });
  }

  // Chuẩn hóa field đánh giá (tài liệu cũ có thể thiếu) để sắp xếp ổn định
  pipeline.push({
    $addFields: {
      _reviewCount: { $ifNull: ["$reviewCount", 0] },
      _averageRating: { $ifNull: ["$averageRating", 0] },
      ...(affinity.length ? { _affinity: buildAffinityScoreExpr(affinity) } : {}),
    },
  });

  // Ưu tiên gia sư có nhiều đánh giá & điểm sao cao (cao → thấp),
  // sau đó tới số lớp đã nhận và gia sư mới hơn để phá hòa.
  const baseSort = { _reviewCount: -1, _averageRating: -1, totalClassesAccepted: -1, createdAt: -1 };

  pipeline.push({
    $facet: {
      items: [
        { $sort: affinity.length ? { _affinity: -1, ...baseSort } : baseSort },
        { $skip: skip },
        { $limit: limit },
      ],
      total: [{ $count: "count" }],
    },
  });

  const result = await Tutor.aggregate(pipeline);
  const tutors = result[0]?.items || [];
  const total = result[0]?.total?.[0]?.count || 0;

  return { tutors, total, page: safePage, limit };
};

// Lấy danh sách gia sư đã duyệt cho admin quản lý đánh giá (tìm theo tên + phân trang)
const findApprovedForReviewAdmin = async ({ page = 1, limit = 10, keyword = "" } = {}) => {
  const skip = (Math.max(1, page) - 1) * limit;
  const pipeline = [
    { $match: { status: TUTOR_STATUS.APPROVED } },
    { $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "user" } },
    { $unwind: "$user" },
  ];

  if (keyword && keyword.trim()) {
    const pattern = diacriticInsensitiveRegex(keyword);
    pipeline.push({ $match: { "user.fullName": pattern } });
  }

  pipeline.push({
    $facet: {
      items: [
        { $sort: { reviewCount: -1, averageRating: -1, createdAt: -1 } },
        { $skip: skip },
        { $limit: limit },
        {
          $project: {
            _id: 1,
            subjects: 1,
            averageRating: 1,
            reviewCount: 1,
            "user._id": 1,
            "user.fullName": 1,
            "user.email": 1,
            "user.avatar": 1,
          },
        },
      ],
      total: [{ $count: "count" }],
    },
  });

  const result = await Tutor.aggregate(pipeline);
  const items = result[0]?.items || [];
  const totalItems = result[0]?.total?.[0]?.count || 0;
  return { items, totalItems };
};

// --- Điểm quan tâm theo môn với suy giảm theo thời gian (half-life) ---
// Toàn bộ công thức decay gom ở đây để chỉ có MỘT nguồn: ghi (nextAffinityEntry) và đọc
// (decayAffinityMap) dùng chung `decay()`.
const { SUBJECT_AFFINITY } = require("../constants/tutor");

// Điểm còn lại sau khi để `ageMs` mili giây trôi qua: cứ mỗi HALF_LIFE_MS thì giảm còn một nửa.
const decay = (score, ageMs) =>
  score * Math.pow(0.5, Math.max(0, ageMs) / SUBJECT_AFFINITY.HALF_LIFE_MS);

// Tính điểm quan tâm mới sau một lần tương tác (suy giảm điểm cũ rồi cộng weight, chặn trần)
const nextAffinityEntry = (prev, weight, now) => {
  const decayed = prev ? decay(prev.s, now - prev.t) : 0;
  return { s: Math.min(SUBJECT_AFFINITY.MAX_SCORE, decayed + weight), t: now };
};

// Đọc điểm quan tâm theo môn đã suy giảm về hiện tại (bỏ các môn dưới ngưỡng)
const decayAffinityMap = (subjectAffinity, now = Date.now()) => {
  const entries =
    subjectAffinity instanceof Map ? subjectAffinity.entries() : Object.entries(subjectAffinity || {});
  const result = {};
  for (const [subject, entry] of entries) {
    if (!entry) continue;
    const score = decay(entry.s, now - entry.t);
    if (score >= SUBJECT_AFFINITY.MIN_SCORE) result[subject] = score;
  }
  return result;
};

// Ghi nhận một lần tương tác của gia sư với một môn (suy giảm điểm cũ trước khi cộng)
// ponytail: hai lần tương tác đồng thời có thể mất 1 lượt cộng (race) — chấp nhận với dữ liệu telemetry.
const incrementSubjectAffinity = async (userId, subject, weight, now = Date.now()) => {
  if (!userId || !subject || !weight || subject.includes(".")) return null;
  const path = `subjectAffinity.${subject}`;
  const doc = await Tutor.findOne({ userId }, { [path]: 1 }).lean();
  const prev = doc?.subjectAffinity?.[subject] || null;
  return await Tutor.updateOne({ userId }, { $set: { [path]: nextAffinityEntry(prev, weight, now) } });
};

// Xóa hồ sơ gia sư của một người dùng (xóa vĩnh viễn tài khoản)
const deleteByUserId = async (userId) => {
  return await Tutor.findOneAndDelete({ userId });
};

const renameSubject = async (oldName, newName, { session } = {}) => {
  return Tutor.updateMany(
    { subjects: oldName },
    { $set: { "subjects.$[subject]": newName } },
    { arrayFilters: [{ subject: oldName }], session },
  );
};

// Số gia sư MỚI (hồ sơ tạo) theo ngày kể từ `since` — cho biểu đồ thống kê.
const aggregateCountByDay = async (since) => {
  return await Tutor.aggregate([
    { $match: { createdAt: { $gte: since } } },
    {
      $group: {
        _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "+07:00" } },
        count: { $sum: 1 },
      },
    },
    { $project: { _id: 0, date: "$_id", count: 1 } },
  ]);
};

module.exports = {
  aggregateCountByDay,
  findByUserId,
  isCccdUsedByOther,
  lockForUpdate,
  findApprovedForReviewAdmin,
  findPublicByIds,
  findById,
  findTrustedTutorIds,
  create,
  update,
  transitionStatus,
  decrementClassStats,
  findPendingPage,
  countByStatus,
  findAllApproved,
  findTopTutors,
  findNewTutors,
  searchTutors,
  incrementSubjectAffinity,
  decayAffinityMap,
  nextAffinityEntry,
  deleteByUserId,
  renameSubject,
};
