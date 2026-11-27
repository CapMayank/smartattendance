import { NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { requireRole } from "@/lib/rbac";
import { parseMonthYear } from "@/lib/validators";
import { syncUnlockedPayrollsForMonth } from "@/lib/payroll-attendance";

export async function POST(request: Request) {
  try {
    const session = await getServerSession(authOptions);
    const auth = await requireRole(session, ["ADMIN"]);
    if (auth.errorResponse) return auth.errorResponse;

    const body = await request.json();
    const period = parseMonthYear(body.month, body.year);
    if (!period) {
      return NextResponse.json({ error: "Month and year required" }, { status: 400 });
    }
    const { month, year } = period;

    const updatedCount = await syncUnlockedPayrollsForMonth(month, year, {
      includeManualOverrides: true,
    });

    return NextResponse.json({ success: true, updatedCount });
  } catch (error) {
    console.error("Error syncing attendance to payroll:", error);
    return NextResponse.json(
      { error: "Failed to sync attendance to payroll" },
      { status: 500 },
    );
  }
}
