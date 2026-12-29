const { CLASS_APPLICATION_STATUS } = require("../constants/classApplication");
const { computeClassFee } = require("../constants/payment");

class ClassApplicationMapper {
  // DTO đầy đủ, có SĐT/email của cả hai bên → CHỈ trả cho admin
  static toDTO(application) {
    if (!application) return null;

    const classItem = application.classId || {};
    const tutor = application.tutorId || {};
    const tutorUser = tutor.userId || {};

    return {
      id: application._id,
      status: application.status,
      origin: application.origin || "apply",
      rejectionReason: application.rejectionReason ?? null,
      cancellationReason: application.cancellationReason ?? null,
      createdAt: application.createdAt,
      updatedAt: application.updatedAt,
      classItem: {
        id: classItem._id,
        classCode: classItem.classCode,
        subject: classItem.subject,
        summary: classItem.summary,
        locationLabel: classItem.locationLabel,
        feePerSession: classItem.feePerSession,
        feePerMonth: classItem.feePerMonth,
        finalFeePerMonth: classItem.finalFeePerMonth ?? classItem.feePerMonth,
        promoCode: classItem.promoCode ?? null,
        promoDiscount: classItem.promoDiscount ?? 0,
        sessionsPerWeek: classItem.sessionsPerWeek,
        minutesPerSession: classItem.minutesPerSession,
        contactPhone: classItem.contactPhone,
        description: classItem.description,
        studentGender: classItem.studentGender,
        studentCount: classItem.studentCount,
        startDate: classItem.startDate,
        availabilitySlots: classItem.availabilitySlots ?? [],
        tutorGenderPref: classItem.tutorGenderPref,
        tutorLevelPref: classItem.tutorLevelPref,
        provinceCode: classItem.provinceCode,
        districtCode: classItem.districtCode,
        provinceName: classItem.provinceName,
        districtName: classItem.districtName,
        status: classItem.status || "open",
        createdAt: classItem.createdAt,
      },
      tutor: {
        id: tutor._id,
        // userId (tài khoản người dùng) để admin mở hội thoại chat với gia sư
        userId: tutorUser._id ?? null,
        fullName: tutorUser.fullName ?? null,
        email: tutorUser.email ?? null,
        avatar: tutorUser.avatar ?? null,
        gender: tutorUser.gender ?? null,
        subjects: tutor.subjects ?? [],
        phone: tutor.phone ?? null,
        occupationStatus: tutor.occupationStatus ?? null,
        schoolName: tutor.schoolName ?? null,
        graduationYear: tutor.graduationYear ?? null,
        bio: tutor.bio ?? null,
        availability: tutor.availability ?? [],
        totalClassesAccepted: tutor.totalClassesAccepted ?? 0,
      },
    };
  }

  // Chuyển danh sách đơn nhận lớp thành danh sách DTO
  static toDTOs(applications) {
    if (!Array.isArray(applications)) return [];
    return applications.map((a) => this.toDTO(a));
  }

  // DTO gọn cho người đăng xem và chọn gia sư ứng tuyển (không lộ thông tin riêng của lớp)
  static toApplicantDTO(application) {
    if (!application) return null;
    const tutor = application.tutorId || {};
    const tutorUser = tutor.userId || {};

    return {
      id: application._id,
      status: application.status,
      createdAt: application.createdAt,
      tutor: {
        id: tutor._id,
        fullName: tutorUser.fullName ?? null,
        avatar: tutorUser.avatar ?? null,
        gender: tutorUser.gender ?? null,
        subjects: tutor.subjects ?? [],
        occupationStatus: tutor.occupationStatus ?? null,
        schoolName: tutor.schoolName ?? null,
        graduationYear: tutor.graduationYear ?? null,
        bio: tutor.bio ?? null,
        totalClassesAccepted: tutor.totalClassesAccepted ?? 0,
      },
    };
  }

  // Chuyển danh sách ứng viên thành danh sách DTO
  static toApplicantDTOs(applications) {
    if (!Array.isArray(applications)) return [];
    return applications.map((a) => this.toApplicantDTO(a));
  }

  // DTO gia sư đã được duyệt nhận lớp. Người đăng chỉ thấy SĐT khi gia sư đã trả phí nhận lớp
  // (nếu không hai bên liên hệ thẳng, bỏ qua bước thu phí); admin luôn thấy.
  static toMatchedTutorDTO(application, canViewPhone = application?.feePaid) {
    if (!application) return null;
    const tutor = application.tutorId || {};
    const tutorUser = tutor.userId || {};

    return {
      id: tutor._id,
      fullName: tutorUser.fullName ?? null,
      avatar: tutorUser.avatar ?? null,
      gender: tutorUser.gender ?? null,
      phone: canViewPhone ? tutor.phone ?? null : null,
      subjects: tutor.subjects ?? [],
      occupationStatus: tutor.occupationStatus ?? null,
      schoolName: tutor.schoolName ?? null,
      graduationYear: tutor.graduationYear ?? null,
      totalClassesAccepted: tutor.totalClassesAccepted ?? 0,
    };
  }

  // DTO lớp cho gia sư xem đơn của mình (chỉ mở thông tin riêng khi đã duyệt và trả phí)
  static toMineDTO(application) {
    if (!application) return null;

    const classItem = application.classId || {};
    // Luồng mới: đã duyệt (approved) CHƯA đủ để mở khóa — phải đã thanh toán phí nhận lớp (feePaid).
    const isApproved = application.status === CLASS_APPLICATION_STATUS.APPROVED;
    const feePaid = Boolean(application.feePaid);
    // Lớp bị admin gỡ → khóa lại, không cho vào điểm danh hay đóng phí nữa.
    const isRemoved = Boolean(classItem.deletedAt);
    const isUnlocked = isApproved && feePaid && !isRemoved;
    // Đã duyệt nhưng chưa trả phí → FE hiện nút "Thanh toán phí nhận lớp" kèm số tiền.
    const needsFeePayment = isApproved && !feePaid && !isRemoved;
    const feeAmount = computeClassFee(classItem.finalFeePerMonth ?? classItem.feePerMonth);

    const publicInfo = {
      id: classItem._id,
      classCode: classItem.classCode,
      subject: classItem.subject,
      summary: classItem.summary,
      locationLabel: isUnlocked
        ? classItem.locationLabel
        : `${classItem.districtName || ""}, ${classItem.provinceName || ""}`.replace(/^, /, ""),
      feePerSession: classItem.feePerSession,
      feePerMonth: classItem.feePerMonth,
      sessionsPerWeek: classItem.sessionsPerWeek,
      minutesPerSession: classItem.minutesPerSession,
      studentCount: classItem.studentCount,
      studentGender: classItem.studentGender,
      startDate: classItem.startDate,
      tutorGenderPref: classItem.tutorGenderPref,
      tutorLevelPref: classItem.tutorLevelPref,
      provinceName: classItem.provinceName,
      districtName: classItem.districtName,
      status: classItem.status || "open",
      completedByPoster: Boolean(classItem.completedByPoster),
      completedByTutor: Boolean(classItem.completedByTutor),
      isRemoved,
      createdAt: classItem.createdAt,
    };

    const privateInfo = isUnlocked
      ? {
          description: classItem.description,
          contactPhone: classItem.contactPhone,
          availabilitySlots: classItem.availabilitySlots ?? [],
          earlyEndReason: classItem.earlyEndReason || null,
          provinceCode: classItem.provinceCode,
          districtCode: classItem.districtCode,
          locationLabel: classItem.locationLabel,
        }
      : {};

    return {
      id: application._id,
      status: application.status,
      // Nguồn gốc đơn: "apply" (gia sư tự nhận lớp) | "invite" (người đăng mời dạy)
      origin: application.origin || "apply",
      rejectionReason: application.rejectionReason ?? null,
      cancellationReason: application.cancellationReason ?? null,
      isUnlocked,
      // Thanh toán phí nhận lớp
      feePaid,
      needsFeePayment,
      feeAmount,
      createdAt: application.createdAt,
      updatedAt: application.updatedAt,
      classItem: { ...publicInfo, ...privateInfo },
    };
  }

  // Chuyển danh sách đơn của gia sư thành danh sách DTO
  static toMineDTOs(applications) {
    if (!Array.isArray(applications)) return [];
    return applications.map((a) => this.toMineDTO(a));
  }

  // DTO lời mời dạy cho gia sư quyết định đồng ý/từ chối (không lộ SĐT và địa chỉ chi tiết)
  static toInvitationDTO(application) {
    if (!application) return null;
    const classItem = application.classId || {};

    return {
      id: application._id,
      status: application.status,
      rejectionReason: application.rejectionReason ?? null,
      createdAt: application.createdAt,
      updatedAt: application.updatedAt,
      classItem: {
        id: classItem._id,
        classCode: classItem.classCode,
        subject: classItem.subject,
        summary: classItem.summary,
        description: classItem.description,
        feePerSession: classItem.feePerSession,
        feePerMonth: classItem.feePerMonth,
        finalFeePerMonth: classItem.finalFeePerMonth ?? classItem.feePerMonth,
        sessionsPerWeek: classItem.sessionsPerWeek,
        minutesPerSession: classItem.minutesPerSession,
        studentCount: classItem.studentCount,
        studentGender: classItem.studentGender,
        startDate: classItem.startDate,
        availabilitySlots: classItem.availabilitySlots ?? [],
        tutorGenderPref: classItem.tutorGenderPref,
        tutorLevelPref: classItem.tutorLevelPref,
        provinceName: classItem.provinceName,
        districtName: classItem.districtName,
        // Khu vực chung chung; KHÔNG trả contactPhone / locationLabel chi tiết
        status: classItem.status || "open",
        createdAt: classItem.createdAt,
      },
    };
  }

  // Chuyển danh sách lời mời thành danh sách DTO
  static toInvitationDTOs(applications) {
    if (!Array.isArray(applications)) return [];
    return applications.map((a) => this.toInvitationDTO(a));
  }

  // DTO gia sư được mời để người đăng theo dõi kết quả mời (trạng thái + lý do từ chối)
  static toInvitedTutorDTO(application) {
    if (!application) return null;
    const tutor = application.tutorId || {};
    const tutorUser = tutor.userId || {};

    return {
      applicationId: application._id,
      status: application.status,
      declineReason: application.rejectionReason ?? null,
      tutor: {
        id: tutor._id,
        fullName: tutorUser.fullName ?? null,
        avatar: tutorUser.avatar ?? null,
        gender: tutorUser.gender ?? null,
        subjects: tutor.subjects ?? [],
        occupationStatus: tutor.occupationStatus ?? null,
        schoolName: tutor.schoolName ?? null,
        graduationYear: tutor.graduationYear ?? null,
        totalClassesAccepted: tutor.totalClassesAccepted ?? 0,
      },
    };
  }
}

module.exports = ClassApplicationMapper;
