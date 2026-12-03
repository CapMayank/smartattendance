import { describe, expect, it } from "vitest";
import {
  calculatePresentDaysFromRecords,
  evaluatePayrollDay,
  getMonthQueryBounds,
  type DailyRecordLike,
  type StaffEligibilityLike,
} from "./payroll-attendance";

const baseStaff: StaffEligibilityLike = {
  id: "staff-1",
  createdAt: new Date("2026-01-01T00:00:00"),
  joiningDate: "2026-01-01",
  payrollInfo: { doj: new Date("2026-01-01T00:00:00") },
  employmentPeriods: [{ startDate: "2026-01-01", endDate: null }],
};

function d(year: number, month: number, day: number): Date {
  return new Date(year, month - 1, day);
}

describe("evaluatePayrollDay (sandwich rule)", () => {
  it("pays PRESENT (1), HALF_DAY (0.5), and deducts ABSENT (0)", () => {
    const records: DailyRecordLike[] = [
      { date: d(2026, 11, 2), status: "PRESENT" },
      { date: d(2026, 11, 3), status: "HALF_DAY" },
      { date: d(2026, 11, 4), status: "ABSENT" },
    ];

    expect(evaluatePayrollDay(records, 0, baseStaff)).toEqual({
      payrollEligible: 1,
      isSandwiched: false,
    });
    expect(evaluatePayrollDay(records, 1, baseStaff)).toEqual({
      payrollEligible: 0.5,
      isSandwiched: false,
    });
    expect(evaluatePayrollDay(records, 2, baseStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: false,
    });
  });

  it("pays HOLIDAY and WEEKOFF when adjacent working days are PRESENT or HALF_DAY", () => {
    const records: DailyRecordLike[] = [
      { date: d(2026, 11, 5), status: "PRESENT" },
      { date: d(2026, 11, 6), status: "HOLIDAY" },
      { date: d(2026, 11, 7), status: "HALF_DAY" },
      { date: d(2026, 11, 8), status: "WEEKOFF" },
      { date: d(2026, 11, 9), status: "PRESENT" },
    ];

    expect(evaluatePayrollDay(records, 1, baseStaff)).toEqual({
      payrollEligible: 1,
      isSandwiched: false,
    });
    expect(evaluatePayrollDay(records, 3, baseStaff)).toEqual({
      payrollEligible: 1,
      isSandwiched: false,
    });
  });

  it("deducts HOLIDAY when absent only on the day before", () => {
    const records: DailyRecordLike[] = [
      { date: d(2026, 11, 5), status: "ABSENT" },
      { date: d(2026, 11, 6), status: "HOLIDAY" },
      { date: d(2026, 11, 7), status: "PRESENT" },
    ];

    expect(evaluatePayrollDay(records, 1, baseStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: true,
    });
  });

  it("deducts HOLIDAY when absent only on the day after", () => {
    const records: DailyRecordLike[] = [
      { date: d(2026, 11, 5), status: "PRESENT" },
      { date: d(2026, 11, 6), status: "HOLIDAY" },
      { date: d(2026, 11, 7), status: "ABSENT" },
    ];

    expect(evaluatePayrollDay(records, 1, baseStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: true,
    });
  });

  it("deducts HOLIDAY when absent on both adjacent days", () => {
    const records: DailyRecordLike[] = [
      { date: d(2026, 11, 5), status: "ABSENT" },
      { date: d(2026, 11, 6), status: "HOLIDAY" },
      { date: d(2026, 11, 7), status: "ABSENT" },
    ];

    expect(evaluatePayrollDay(records, 1, baseStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: true,
    });
  });

  it("deducts WEEKOFF when absent on either adjacent working day", () => {
    const beforeAbsent: DailyRecordLike[] = [
      { date: d(2026, 11, 7), status: "ABSENT" },
      { date: d(2026, 11, 8), status: "WEEKOFF" },
      { date: d(2026, 11, 9), status: "PRESENT" },
    ];
    const afterAbsent: DailyRecordLike[] = [
      { date: d(2026, 11, 7), status: "PRESENT" },
      { date: d(2026, 11, 8), status: "WEEKOFF" },
      { date: d(2026, 11, 9), status: "ABSENT" },
    ];

    expect(evaluatePayrollDay(beforeAbsent, 1, baseStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: true,
    });
    expect(evaluatePayrollDay(afterAbsent, 1, baseStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: true,
    });
  });

  it("deducts both days in a consecutive HOLIDAY + WEEKOFF block if absent before OR after the block", () => {
    const absentBeforeBlock: DailyRecordLike[] = [
      { date: d(2026, 11, 6), status: "ABSENT" },
      { date: d(2026, 11, 7), status: "HOLIDAY" },
      { date: d(2026, 11, 8), status: "WEEKOFF" },
      { date: d(2026, 11, 9), status: "PRESENT" },
    ];

    expect(evaluatePayrollDay(absentBeforeBlock, 1, baseStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: true,
    });
    expect(evaluatePayrollDay(absentBeforeBlock, 2, baseStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: true,
    });

    const absentAfterBlock: DailyRecordLike[] = [
      { date: d(2026, 11, 6), status: "PRESENT" },
      { date: d(2026, 11, 7), status: "HOLIDAY" },
      { date: d(2026, 11, 8), status: "WEEKOFF" },
      { date: d(2026, 11, 9), status: "ABSENT" },
    ];

    expect(evaluatePayrollDay(absentAfterBlock, 1, baseStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: true,
    });
    expect(evaluatePayrollDay(absentAfterBlock, 2, baseStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: true,
    });
  });

  it("does not penalize a holiday/weekoff using an ABSENT day from before the employee joined", () => {
    const legacyStaff: StaffEligibilityLike = {
      id: "staff-legacy",
      createdAt: new Date("2026-11-06T00:00:00"),
      joiningDate: "2026-11-06",
      payrollInfo: { doj: new Date("2026-11-06T00:00:00") },
      employmentPeriods: [],
    };
    const records: DailyRecordLike[] = [
      { date: d(2026, 11, 5), status: "ABSENT" }, // pre-DOJ
      { date: d(2026, 11, 6), status: "HOLIDAY" }, // DOJ
      { date: d(2026, 11, 7), status: "PRESENT" },
    ];

    expect(evaluatePayrollDay(records, 0, legacyStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: false,
    });
    expect(evaluatePayrollDay(records, 1, legacyStaff)).toEqual({
      payrollEligible: 1,
      isSandwiched: false,
    });
  });

  it("does not penalize a holiday/weekoff using an ABSENT day after the employee exited", () => {
    const exitedStaff: StaffEligibilityLike = {
      id: "staff-exited",
      createdAt: new Date("2026-01-01T00:00:00"),
      employmentPeriods: [{ startDate: "2026-01-01", endDate: "2026-11-08" }],
    };
    const records: DailyRecordLike[] = [
      { date: d(2026, 11, 7), status: "PRESENT" },
      { date: d(2026, 11, 8), status: "WEEKOFF" }, // last day of employment
      { date: d(2026, 11, 9), status: "ABSENT" }, // post-exit
    ];

    expect(evaluatePayrollDay(records, 1, exitedStaff)).toEqual({
      payrollEligible: 1,
      isSandwiched: false,
    });
    expect(evaluatePayrollDay(records, 2, exitedStaff)).toEqual({
      payrollEligible: 0,
      isSandwiched: false,
    });
  });
});

describe("calculatePresentDaysFromRecords", () => {
  it("applies the one-sided sandwich rule across month boundaries using the +/- 7 day buffer", () => {
    const { startDate, endDate } = getMonthQueryBounds(11, 2026);
    const records: DailyRecordLike[] = [
      { date: d(2026, 10, 31), status: "ABSENT" }, // prev month buffer
      { date: d(2026, 11, 1), status: "WEEKOFF" }, // deducted (Oct 31 ABSENT)
      { date: d(2026, 11, 2), status: "PRESENT" }, // +1
      { date: d(2026, 11, 3), status: "PRESENT" }, // +1
      { date: d(2026, 11, 4), status: "HOLIDAY" }, // +1 (adjacent PRESENT & HALF_DAY)
      { date: d(2026, 11, 5), status: "HALF_DAY" }, // +0.5
      { date: d(2026, 11, 30), status: "HOLIDAY" }, // deducted (Dec 1 ABSENT)
      { date: d(2026, 12, 1), status: "ABSENT" }, // next month buffer
    ];

    expect(calculatePresentDaysFromRecords(records, baseStaff, startDate, endDate)).toBe(3.5);
  });
});
