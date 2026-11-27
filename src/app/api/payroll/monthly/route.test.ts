import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
  },
  monthlyPayroll: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    createMany: vi.fn(),
    deleteMany: vi.fn(),
    update: vi.fn(),
  },
  staff: {
    findMany: vi.fn(),
  },
  dailyRecord: {
    findMany: vi.fn(),
  },
}));

const mockRecalculateAttendance = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/attendance", () => ({
  recalculateAttendance: mockRecalculateAttendance,
}));

vi.mock("next-auth/next", () => ({
  getServerSession: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  authOptions: {},
}));

import { getServerSession } from "next-auth/next";
import { GET, POST } from "./route";

const session = vi.mocked(getServerSession);

describe("GET /api/payroll/monthly", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.user.findUnique.mockResolvedValue({
      id: "u1",
      name: "Admin",
      role: "ADMIN",
      disabledAt: null,
      mustChangePassword: false,
      staff: null,
      approverDepartments: [],
    });
    session.mockResolvedValue({ user: { id: "u1" } } as never);
    mockRecalculateAttendance.mockResolvedValue(0);
  });

  it("recalculates attendance before generating new monthly payrolls so holidays and weekoffs are counted", async () => {
    const callOrder: string[] = [];
    mockRecalculateAttendance.mockImplementation(async () => {
      callOrder.push("recalculateAttendance");
      return 3;
    });

    mockPrisma.monthlyPayroll.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "p1",
          staffId: "s1",
          presentDays: 3,
          totalDays: 30,
          isPresentDaysManual: false,
          staff: { machineId: "7", payrollInfo: null, employmentPeriods: [] },
        },
      ]);

    mockPrisma.staff.findMany.mockResolvedValue([
      {
        id: "s1",
        machineId: "7",
        createdAt: new Date("2026-01-01"),
        joiningDate: "2026-01-01",
        payrollInfo: {
          doj: new Date("2026-01-01"),
          monthlyCtc: 22400,
          payGroup: "BANK_EPF",
          isActiveForPayroll: true,
        },
        employmentPeriods: [],
      },
    ]);

    mockPrisma.dailyRecord.findMany.mockImplementation(async () => {
      callOrder.push("dailyRecord.findMany");
      return [
        { date: new Date(2026, 10, 1), status: "WEEKOFF" },
        { date: new Date(2026, 10, 2), status: "PRESENT" },
        { date: new Date(2026, 10, 6), status: "HOLIDAY" },
      ];
    });

    mockPrisma.monthlyPayroll.createMany.mockResolvedValue({ count: 1 });

    const res = await GET(new Request("http://localhost/api/payroll/monthly?month=11&year=2026"));
    expect(res.status).toBe(200);

    expect(mockRecalculateAttendance).toHaveBeenCalledTimes(1);
    const [recalcStart, recalcEnd] = mockRecalculateAttendance.mock.calls[0];
    expect(recalcStart).toEqual(new Date(2026, 10, -6));
    expect(recalcEnd).toEqual(new Date(2026, 11, 7, 23, 59, 59));
    expect(callOrder).toEqual(["recalculateAttendance", "dailyRecord.findMany"]);

    expect(mockPrisma.monthlyPayroll.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          staffId: "s1",
          month: 11,
          year: 2026,
          presentDays: 3,
          isPresentDaysManual: false,
        }),
      ],
      skipDuplicates: true,
    });
  });

  it("auto-syncs unlocked unedited drafts while preserving manually overridden rows", async () => {
    const autoRow = {
      id: "p-auto",
      staffId: "s1",
      isLocked: false,
      isPresentDaysManual: false,
      presentDays: 1,
      totalDays: 30,
      payGroup: "BANK_EPF",
      refundOfAdvance: 0,
      bonusAmount: 0,
      bonusDays: 0,
      bonusType: "CUSTOM",
      isBonusPfApplicable: false,
      staff: {
        machineId: "7",
        createdAt: new Date("2026-01-01"),
        joiningDate: "2026-01-01",
        payrollInfo: {
          doj: new Date("2026-01-01"),
          monthlyCtc: 22400,
          payGroup: "BANK_EPF",
        },
        employmentPeriods: [],
      },
    };
    const manualRow = {
      ...autoRow,
      id: "p-manual",
      staffId: "s2",
      isPresentDaysManual: true,
      presentDays: 15,
      staff: { ...autoRow.staff, machineId: "8" },
    };

    mockPrisma.monthlyPayroll.findMany
      .mockResolvedValueOnce([autoRow, manualRow])
      .mockResolvedValueOnce([{ ...autoRow, presentDays: 3 }, manualRow]);
    mockPrisma.staff.findMany.mockResolvedValue([]);
    mockPrisma.dailyRecord.findMany.mockResolvedValue([
      { date: new Date(2026, 10, 1), status: "WEEKOFF" },
      { date: new Date(2026, 10, 2), status: "PRESENT" },
      { date: new Date(2026, 10, 6), status: "HOLIDAY" },
    ]);
    mockPrisma.monthlyPayroll.update.mockResolvedValue({});

    const res = await GET(new Request("http://localhost/api/payroll/monthly?month=11&year=2026"));
    expect(res.status).toBe(200);
    expect(mockRecalculateAttendance).toHaveBeenCalledTimes(1);
    expect(mockPrisma.monthlyPayroll.update).toHaveBeenCalledTimes(1);
    expect(mockPrisma.monthlyPayroll.update).toHaveBeenCalledWith({
      where: { id: "p-auto" },
      data: expect.objectContaining({ presentDays: 3 }),
    });
  });

  it("does not recalculate attendance when all payroll rows are locked or manually overridden and no new staff exist", async () => {
    mockPrisma.monthlyPayroll.findMany.mockResolvedValue([
      {
        id: "p1",
        staffId: "s1",
        isLocked: false,
        isPresentDaysManual: true,
        presentDays: 20,
        totalDays: 30,
        staff: { machineId: "7", payrollInfo: null, employmentPeriods: [] },
      },
    ]);
    mockPrisma.staff.findMany.mockResolvedValue([]);

    const res = await GET(new Request("http://localhost/api/payroll/monthly?month=11&year=2026"));
    expect(res.status).toBe(200);
    expect(mockRecalculateAttendance).not.toHaveBeenCalled();
  });

  it("prunes unlocked draft rows for staff exited before the month or marked inactive, while keeping mid-month exits", async () => {
    const exitedBeforeMonth = {
      id: "p-exited",
      staffId: "s-exited",
      isLocked: false,
      isPresentDaysManual: false,
      presentDays: 20,
      totalDays: 30,
      payGroup: "BANK_EPF",
      staff: {
        machineId: "5",
        createdAt: new Date("2025-01-01"),
        payrollInfo: { isActiveForPayroll: true, monthlyCtc: 22400, payGroup: "BANK_EPF" },
        employmentPeriods: [{ startDate: "2025-01-01", endDate: "2026-10-31" }],
      },
    };
    const inactiveForPayroll = {
      id: "p-inactive",
      staffId: "s-inactive",
      isLocked: false,
      isPresentDaysManual: false,
      presentDays: 20,
      totalDays: 30,
      payGroup: "BANK_EPF",
      staff: {
        machineId: "6",
        createdAt: new Date("2025-01-01"),
        payrollInfo: { isActiveForPayroll: false, monthlyCtc: 22400, payGroup: "BANK_EPF" },
        employmentPeriods: [{ startDate: "2025-01-01", endDate: null }],
      },
    };
    const midMonthExit = {
      id: "p-mid",
      staffId: "s-mid",
      isLocked: false,
      isPresentDaysManual: true,
      presentDays: 15,
      totalDays: 30,
      payGroup: "BANK_EPF",
      staff: {
        machineId: "7",
        createdAt: new Date("2025-01-01"),
        payrollInfo: { isActiveForPayroll: true, monthlyCtc: 22400, payGroup: "BANK_EPF" },
        employmentPeriods: [{ startDate: "2025-01-01", endDate: "2026-11-15" }],
      },
    };

    mockPrisma.monthlyPayroll.findMany.mockResolvedValue([
      exitedBeforeMonth,
      inactiveForPayroll,
      midMonthExit,
    ]);
    mockPrisma.monthlyPayroll.deleteMany.mockResolvedValue({ count: 2 });
    mockPrisma.staff.findMany.mockResolvedValue([]);

    const res = await GET(new Request("http://localhost/api/payroll/monthly?month=11&year=2026"));
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(mockPrisma.monthlyPayroll.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["p-exited", "p-inactive"] }, isLocked: false },
    });
    expect(json).toHaveLength(1);
    expect(json[0].id).toBe("p-mid");
  });
});

describe("POST /api/payroll/monthly", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.user.findUnique.mockResolvedValue({
      id: "u1",
      name: "Admin",
      role: "ADMIN",
      disabledAt: null,
      mustChangePassword: false,
      staff: null,
      approverDepartments: [],
    });
    session.mockResolvedValue({ user: { id: "u1" } } as never);
  });

  it("sets isPresentDaysManual only when presentDays changed, not when only refund or bonus changed", async () => {
    mockPrisma.monthlyPayroll.findUnique
      .mockResolvedValueOnce({
        id: "p-edited-days",
        month: 11,
        year: 2026,
        totalDays: 30,
        presentDays: 27,
        isPresentDaysManual: false,
        isLocked: false,
        payGroup: "BANK_EPF",
        staff: { payrollInfo: { isHigherPensionOpted: false } },
      })
      .mockResolvedValueOnce({
        id: "p-edited-refund",
        month: 11,
        year: 2026,
        totalDays: 30,
        presentDays: 27,
        isPresentDaysManual: false,
        isLocked: false,
        payGroup: "BANK_EPF",
        staff: { payrollInfo: { isHigherPensionOpted: false } },
      });

    mockPrisma.monthlyPayroll.update.mockResolvedValue({ id: "ok" });

    const res = await POST(
      new Request("http://localhost/api/payroll/monthly", {
        method: "POST",
        body: JSON.stringify({
          payrolls: [
            {
              id: "p-edited-days",
              presentDays: 25,
              refundOfAdvance: 0,
              monthlyCtc: 22400,
              totalDays: 30,
            },
            {
              id: "p-edited-refund",
              presentDays: 27,
              refundOfAdvance: 500,
              monthlyCtc: 22400,
              totalDays: 30,
            },
          ],
        }),
      }),
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.monthlyPayroll.update).toHaveBeenNthCalledWith(1, {
      where: { id: "p-edited-days" },
      data: expect.objectContaining({
        presentDays: 25,
        isPresentDaysManual: true,
      }),
    });
    expect(mockPrisma.monthlyPayroll.update).toHaveBeenNthCalledWith(2, {
      where: { id: "p-edited-refund" },
      data: expect.objectContaining({
        presentDays: 27,
        isPresentDaysManual: false,
        refundOfAdvance: 500,
      }),
    });
  });
});
