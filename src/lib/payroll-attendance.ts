import { format } from "date-fns";
import { prisma } from "@/lib/prisma";
import { recalculateAttendance } from "@/lib/attendance";
import { isEmployedOnDate } from "@/lib/employment";
import { calculateStaffPayroll, payrollColumns, PayGroup } from "@/lib/payroll-calc";

export type DailyRecordLike = {
  date: Date;
  status: string;
};

export type StaffEligibilityLike = {
  id: string;
  createdAt: Date;
  joiningDate?: string | null;
  payrollInfo?: {
    doj?: Date | null;
  } | null;
  employmentPeriods?: {
    startDate: string;
    endDate: string | null;
  }[];
};

export function getMonthQueryBounds(month: number, year: number) {
  const totalDays = new Date(year, month, 0).getDate();
  const startDate = new Date(year, month - 1, 1);
  const endDate = new Date(year, month, 0, 23, 59, 59);
  const queryStartDate = new Date(year, month - 1, -6); // 7 days before
  const queryEndDate = new Date(year, month, 7, 23, 59, 59); // 7 days after
  return { totalDays, startDate, endDate, queryStartDate, queryEndDate };
}

export type PayrollDayEvaluation = {
  payrollEligible: number;
  isSandwiched: boolean;
};

function resolveEligibility(staffRecord?: StaffEligibilityLike) {
  if (!staffRecord) {
    return () => true;
  }
  const hasPeriods =
    Array.isArray(staffRecord.employmentPeriods) && staffRecord.employmentPeriods.length > 0;
  const rawDoj =
    staffRecord.payrollInfo?.doj ||
    (staffRecord.joiningDate
      ? new Date(`${staffRecord.joiningDate}T00:00:00`)
      : staffRecord.createdAt);
  const normalizedDoj = rawDoj
    ? new Date(
        new Date(rawDoj).getFullYear(),
        new Date(rawDoj).getMonth(),
        new Date(rawDoj).getDate(),
      )
    : null;

  return (date: Date) => {
    if (hasPeriods) {
      return isEmployedOnDate(staffRecord, format(date, "yyyy-MM-dd"));
    }
    if (normalizedDoj && date < normalizedDoj) {
      return false;
    }
    return true;
  };
}

/**
 * Evaluates a single ordered DailyRecord's payroll eligibility (0, 0.5, or 1)
 * and whether it was deducted under the sandwich rule.
 *
 * A WEEKOFF or HOLIDAY (including consecutive blocks of them) is unpaid when the
 * nearest previous working day OR the nearest next working day is ABSENT.
 */
export function evaluatePayrollDay(
  attendanceRecords: DailyRecordLike[],
  index: number,
  staffRecord?: StaffEligibilityLike,
): PayrollDayEvaluation {
  const isEligibleDate = resolveEligibility(staffRecord);
  return evaluatePayrollDayWithEligibility(attendanceRecords, index, isEligibleDate);
}

function evaluatePayrollDayWithEligibility(
  attendanceRecords: DailyRecordLike[],
  index: number,
  isEligibleDate: (date: Date) => boolean,
): PayrollDayEvaluation {
  const record = attendanceRecords[index];
  if (!record || !isEligibleDate(record.date)) {
    return { payrollEligible: 0, isSandwiched: false };
  }

  if (record.status === "PRESENT") {
    return { payrollEligible: 1, isSandwiched: false };
  }
  if (record.status === "HALF_DAY") {
    return { payrollEligible: 0.5, isSandwiched: false };
  }
  if (record.status === "WEEKOFF" || record.status === "HOLIDAY") {
    let prevWorkingDayStatus: string | null = null;
    for (let j = index - 1; j >= 0; j--) {
      if (!isEligibleDate(attendanceRecords[j].date)) {
        break;
      }
      if (
        attendanceRecords[j].status !== "WEEKOFF" &&
        attendanceRecords[j].status !== "HOLIDAY"
      ) {
        prevWorkingDayStatus = attendanceRecords[j].status;
        break;
      }
    }

    let nextWorkingDayStatus: string | null = null;
    for (let j = index + 1; j < attendanceRecords.length; j++) {
      if (!isEligibleDate(attendanceRecords[j].date)) {
        break;
      }
      if (
        attendanceRecords[j].status !== "WEEKOFF" &&
        attendanceRecords[j].status !== "HOLIDAY"
      ) {
        nextWorkingDayStatus = attendanceRecords[j].status;
        break;
      }
    }

    if (prevWorkingDayStatus === "ABSENT" || nextWorkingDayStatus === "ABSENT") {
      return { payrollEligible: 0, isSandwiched: true };
    }
    return { payrollEligible: 1, isSandwiched: false };
  }

  return { payrollEligible: 0, isSandwiched: false };
}

/**
 * Counts paid days within [startDate, endDate] from ordered DailyRecord rows
 * (which should include +/- 7 days around the month for sandwich evaluation).
 */
export function calculatePresentDaysFromRecords(
  attendanceRecords: DailyRecordLike[],
  staffRecord: StaffEligibilityLike,
  startDate: Date,
  endDate: Date,
): number {
  let presentDays = 0;
  const isEligibleDate = resolveEligibility(staffRecord);

  for (let i = 0; i < attendanceRecords.length; i++) {
    const record = attendanceRecords[i];

    if (record.date >= startDate && record.date <= endDate) {
      presentDays += evaluatePayrollDayWithEligibility(
        attendanceRecords,
        i,
        isEligibleDate,
      ).payrollEligible;
    }
  }

  return presentDays;
}

/**
 * Syncs unlocked MonthlyPayroll rows for a month against freshly recalculated attendance.
 * - When `includeManualOverrides` is false (auto-sync), rows with `isPresentDaysManual === true` are preserved.
 * - When `includeManualOverrides` is true (explicit "Sync with Logs"), manual overrides are overwritten and cleared.
 */
export async function syncUnlockedPayrollsForMonth(
  month: number,
  year: number,
  opts: { includeManualOverrides: boolean; skipRecalculate?: boolean },
): Promise<number> {
  const { totalDays, startDate, endDate, queryStartDate, queryEndDate } = getMonthQueryBounds(
    month,
    year,
  );

  const existingPayrolls = await prisma.monthlyPayroll.findMany({
    where: { month, year },
    include: {
      staff: {
        include: {
          payrollInfo: true,
          employmentPeriods: true,
        },
      },
    },
  });

  if (existingPayrolls.length === 0) {
    return 0;
  }

  const targets = existingPayrolls.filter((p) => {
    if (p.isLocked) return false;
    if (!opts.includeManualOverrides && p.isPresentDaysManual) return false;
    return true;
  });

  if (targets.length === 0) {
    return 0;
  }

  if (!opts.skipRecalculate) {
    await recalculateAttendance(queryStartDate, queryEndDate);
  }

  const updates = await Promise.all(
    targets.map(async (payroll) => {
      const attendanceRecords = await prisma.dailyRecord.findMany({
        where: {
          staffId: payroll.staffId,
          date: { gte: queryStartDate, lte: queryEndDate },
        },
        orderBy: { date: "asc" },
      });

      const presentDays = calculatePresentDaysFromRecords(
        attendanceRecords,
        payroll.staff,
        startDate,
        endDate,
      );
      const staffPayGroup =
        (payroll.staff.payrollInfo?.payGroup as PayGroup) ||
        (payroll.payGroup as PayGroup) ||
        "BANK_EPF";

      const needsUpdate =
        presentDays !== payroll.presentDays ||
        payroll.payGroup !== staffPayGroup ||
        (opts.includeManualOverrides && Boolean(payroll.isPresentDaysManual));

      if (!needsUpdate) {
        return false;
      }

      const monthlyCtc = payroll.staff.payrollInfo?.monthlyCtc || 0;
      const targetMonthYear = `${year}-${String(month).padStart(2, "0")}`;
      const calc = calculateStaffPayroll({
        payGroup: staffPayGroup,
        monthlyCtc,
        presentDays,
        totalDays,
        refundOfAdvance: payroll.refundOfAdvance,
        bonusAmount: payroll.bonusAmount || 0,
        bonusDays: payroll.bonusDays || 0,
        bonusType: payroll.bonusType || "CUSTOM",
        isBonusPfApplicable: payroll.isBonusPfApplicable || false,
        targetMonthYear,
        isHigherPensionOpted: !!payroll.staff.payrollInfo?.isHigherPensionOpted,
      });

      if (!calc) {
        return false;
      }

      await prisma.monthlyPayroll.update({
        where: { id: payroll.id },
        data: {
          presentDays: Math.min(presentDays, totalDays),
          isPresentDaysManual: false,
          ...payrollColumns(calc),
        },
      });
      return true;
    }),
  );

  return updates.filter(Boolean).length;
}
