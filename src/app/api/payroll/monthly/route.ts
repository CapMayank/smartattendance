import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { requireRole } from "@/lib/rbac";
import { calculateStaffPayroll, payrollColumns, PayGroup } from "@/lib/payroll-calc";
import { recalculateAttendance } from "@/lib/attendance";
import { calculatePresentDaysFromRecords, getMonthQueryBounds } from "@/lib/payroll-attendance";
import { parseMonthYear } from "@/lib/validators";

type StaffWithPayrollAndPeriods = Prisma.StaffGetPayload<{
  include: { payrollInfo: true; employmentPeriods: true };
}>;

function isStaffEligibleForMonth(
  staff: {
    payrollInfo?: { isActiveForPayroll?: boolean | null } | null;
    employmentPeriods?: { startDate: string; endDate: string | null }[] | null;
  },
  monthStartStr: string,
  monthEndStr: string,
): boolean {
  if (staff.payrollInfo && staff.payrollInfo.isActiveForPayroll === false) {
    return false;
  }
  const periods = staff.employmentPeriods;
  if (!Array.isArray(periods) || periods.length === 0) return true;
  return periods.some((p) => {
    const startsBeforeEnd = p.startDate <= monthEndStr;
    const endsAfterStart = !p.endDate || p.endDate >= monthStartStr;
    return startsBeforeEnd && endsAfterStart;
  });
}

export async function GET(request: Request) {
  try {
    const session = await getServerSession(authOptions);
    const auth = await requireRole(session, ['ADMIN']);
    if (auth.errorResponse) return auth.errorResponse;

    const { searchParams } = new URL(request.url);
    const period = parseMonthYear(searchParams.get("month"), searchParams.get("year"));
    if (!period) {
      return NextResponse.json({ error: "Invalid month or year" }, { status: 400 });
    }
    const { month, year } = period;

    const totalDays = new Date(year, month, 0).getDate();

    // Fetch existing payrolls for the month
    let existingPayrolls = await prisma.monthlyPayroll.findMany({
      where: { month, year },
      include: {
        staff: {
          include: {
            payrollInfo: true,
            employmentPeriods: true,
          }
        }
      }
    });

    const monthStartStr = `${year}-${String(month).padStart(2, '0')}-01`;
    const monthEndStr = `${year}-${String(month).padStart(2, '0')}-${String(totalDays).padStart(2, '0')}`;

    const isMonthAlreadyLocked = existingPayrolls.length > 0 && existingPayrolls.every(p => p.isLocked);

    // Prune unlocked draft rows for staff who exited before this month or were marked inactive for payroll
    if (!isMonthAlreadyLocked && existingPayrolls.length > 0) {
      const ineligibleIds = existingPayrolls
        .filter((p) => !p.isLocked && !isStaffEligibleForMonth(p.staff, monthStartStr, monthEndStr))
        .map((p) => p.id);

      if (ineligibleIds.length > 0) {
        if (prisma.monthlyPayroll?.deleteMany) {
          await prisma.monthlyPayroll.deleteMany({
            where: { id: { in: ineligibleIds }, isLocked: false },
          });
        }
        const removedSet = new Set(ineligibleIds);
        existingPayrolls = existingPayrolls.filter((p) => !removedSet.has(p.id));
      }
    }

    const existingStaffIds = existingPayrolls.map(p => p.staffId);

    // Fetch staff that don't have payroll generated yet
    let staffWithoutPayroll: StaffWithPayrollAndPeriods[] = [];
    if (!isMonthAlreadyLocked) {
      const candidateStaff = await prisma.staff.findMany({
        where: {
          id: { notIn: existingStaffIds },
          OR: [
            { payrollInfo: { isActiveForPayroll: true } },
            { payrollInfo: null }
          ]
        },
        include: { payrollInfo: true, employmentPeriods: true }
      });

      // Filter out staff whose employment periods do not overlap the target month at all
      staffWithoutPayroll = candidateStaff.filter((s) =>
        isStaffEligibleForMonth(s, monthStartStr, monthEndStr),
      );
    }

    const autoSyncTargets = existingPayrolls.filter(
      (p) => !p.isLocked && !p.isPresentDaysManual,
    );

    if (staffWithoutPayroll.length > 0 || autoSyncTargets.length > 0) {
      // Calculate present days from attendance for the staff
      // Fetch 7 days before and after to accurately calculate sandwich rules across month boundaries
      const { startDate, endDate, queryStartDate, queryEndDate } = getMonthQueryBounds(
        month,
        year,
      );

      // Ensure DailyRecord rows reflect the latest logs, holidays, and policy before counting paid days
      await recalculateAttendance(queryStartDate, queryEndDate);

      let autoUpdatedCount = 0;

      if (autoSyncTargets.length > 0) {
        const autoUpdates = await Promise.all(
          autoSyncTargets.map(async (payroll) => {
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

            if (presentDays === payroll.presentDays && payroll.payGroup === staffPayGroup) {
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

            if (!calc) return false;

            await prisma.monthlyPayroll.update({
              where: { id: payroll.id },
              data: {
                presentDays: Math.min(presentDays, totalDays),
                ...payrollColumns(calc),
              },
            });
            return true;
          }),
        );
        autoUpdatedCount = autoUpdates.filter(Boolean).length;
      }

      if (staffWithoutPayroll.length > 0) {
        const newPayrolls = await Promise.all(
          staffWithoutPayroll.map(async (staff) => {
            const attendanceRecords = await prisma.dailyRecord.findMany({
              where: {
                staffId: staff.id,
                date: { gte: queryStartDate, lte: queryEndDate },
              },
              orderBy: { date: "asc" },
            });

            const presentDays = calculatePresentDaysFromRecords(
              attendanceRecords,
              staff,
              startDate,
              endDate,
            );

            const monthlyCtc = staff.payrollInfo?.monthlyCtc || 0;
            const payGroup = (staff.payrollInfo?.payGroup as PayGroup) || "BANK_EPF";
            const targetMonthYear = `${year}-${String(month).padStart(2, "0")}`;
            const calc = calculateStaffPayroll({
              payGroup,
              monthlyCtc,
              presentDays,
              totalDays,
              refundOfAdvance: 0,
              targetMonthYear,
              isHigherPensionOpted: !!staff.payrollInfo?.isHigherPensionOpted,
            });
            if (!calc) return null;

            return {
              staffId: staff.id,
              month,
              year,
              totalDays,
              presentDays,
              isPresentDaysManual: false,
              refundOfAdvance: 0,
              ...payrollColumns(calc),
            };
          }),
        );

        const createData: Prisma.MonthlyPayrollCreateManyInput[] = newPayrolls.filter(
          (p): p is NonNullable<typeof p> => p !== null,
        );

        // Two people opening the same month at once must not fail on the unique (staff, month, year)
        await prisma.monthlyPayroll.createMany({
          data: createData,
          skipDuplicates: true,
        });
      }

      if (staffWithoutPayroll.length > 0 || autoUpdatedCount > 0) {
        existingPayrolls = await prisma.monthlyPayroll.findMany({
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
      }
    }

    // Sort numerically by machineId
    existingPayrolls.sort((a, b) => a.staff.machineId.localeCompare(b.staff.machineId, undefined, { numeric: true }));

    return NextResponse.json(existingPayrolls);
  } catch (error) {
    console.error("Error fetching/generating monthly payroll:", error);
    return NextResponse.json(
      { error: "Failed to fetch/generate monthly payroll" },
      { status: 500 }
    );
  }
}

/** Coerces client input to a finite number >= 0 (anything else becomes 0). */
function nonNegative(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

type PayrollUpdateItem = {
  id: string;
  presentDays: number;
  refundOfAdvance: number;
  monthlyCtc: number;
  totalDays: number;
  payGroup?: PayGroup;
  bonusAmount?: number;
  bonusDays?: number;
  bonusType?: "DAYS" | "FLAT" | "CUSTOM";
  isBonusPfApplicable?: boolean;
};

export async function POST(request: Request) {
  try {
    const session = await getServerSession(authOptions);
    const auth = await requireRole(session, ['ADMIN']);
    if (auth.errorResponse) return auth.errorResponse;

    const body = await request.json();
    const { payrolls } = body; // Array of payroll updates
    
    if (!Array.isArray(payrolls)) {
      return NextResponse.json({ error: "Invalid payload format" }, { status: 400 });
    }

    const updatedPayrolls = await Promise.all((payrolls as PayrollUpdateItem[]).map(async (p) => {
      const { id, bonusType = "CUSTOM", isBonusPfApplicable = false } = p;
      if (typeof id !== "string" || !id) return null;

      // Check if the payroll exists and is not locked before updating
      const existing = await prisma.monthlyPayroll.findUnique({
        where: { id },
        include: { staff: { include: { payrollInfo: true } } },
      });
      if (!existing || existing.isLocked) {
        return null; // Unknown or locked payrolls are never modified
      }

      // The month length comes from the stored row; amounts and days can never be negative
      const totalDays = existing.totalDays;
      const presentDays = Math.min(nonNegative(p.presentDays), totalDays);
      const refundOfAdvance = nonNegative(p.refundOfAdvance);
      const monthlyCtc = nonNegative(p.monthlyCtc);
      const bonusAmount = nonNegative(p.bonusAmount);
      const bonusDays = nonNegative(p.bonusDays);

      const payGroup = (p.payGroup || existing?.payGroup || "BANK_EPF") as PayGroup;
      const targetMonthYear = existing ? `${existing.year}-${String(existing.month).padStart(2, '0')}` : undefined;
      const isHigherPensionOpted = !!existing?.staff?.payrollInfo?.isHigherPensionOpted;
      const calc = calculateStaffPayroll({
        payGroup,
        monthlyCtc,
        presentDays,
        totalDays,
        refundOfAdvance,
        bonusAmount,
        bonusDays,
        bonusType,
        isBonusPfApplicable,
        targetMonthYear,
        isHigherPensionOpted,
      });

      if (calc) {
        const clampedPresentDays = Math.min(presentDays, totalDays);
        const isPresentDaysManual =
          clampedPresentDays !== existing.presentDays
            ? true
            : Boolean(existing.isPresentDaysManual);

        return prisma.monthlyPayroll.update({
          where: { id },
          data: {
            presentDays: clampedPresentDays,
            isPresentDaysManual,
            refundOfAdvance,
            ...payrollColumns(calc)
          }
        });
      }
      return null;
    }));

    return NextResponse.json(updatedPayrolls.filter(Boolean));
  } catch (error) {
    console.error("Error updating monthly payroll:", error);
    return NextResponse.json(
      { error: "Failed to update monthly payroll" },
      { status: 500 }
    );
  }
}
