import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getServerSession } from "next-auth/next"
import { authOptions } from "@/lib/auth"
import { requireRole } from "@/lib/rbac"
import { calculatePresentDaysFromRecords, getMonthQueryBounds } from '@/lib/payroll-attendance'

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const session = await getServerSession(authOptions)
  const auth = await requireRole(session, ['ADMIN'])
  if (auth.errorResponse) return auth.errorResponse

  try {
    const { id } = await context.params;

    const payroll = await prisma.monthlyPayroll.findUnique({
      where: { id },
      include: {
        staff: {
          include: {
            department: true,
            designation: true,
            payrollInfo: true,
            employmentPeriods: true,
          }
        }
      }
    });

    if (!payroll) {
      return NextResponse.json({ error: 'Payroll record not found' }, { status: 404 })
    }

    // Calculate system present days dynamically to compare against payroll.presentDays
    const { startDate, endDate, queryStartDate, queryEndDate } = getMonthQueryBounds(
      payroll.month,
      payroll.year,
    );

    const allDailyRecords = await prisma.dailyRecord.findMany({
      where: {
        staffId: payroll.staffId,
        date: { gte: queryStartDate, lte: queryEndDate }
      },
      orderBy: { date: 'asc' }
    });

    const systemPresentDays = calculatePresentDaysFromRecords(
      allDailyRecords,
      payroll.staff,
      startDate,
      endDate,
    );

    return NextResponse.json({
      payroll,
      systemPresentDays
    });

  } catch (error) {
    console.error('Fetch Payroll Details API Error:', error);
    return NextResponse.json({ error: 'Failed to fetch payroll details' }, { status: 500 })
  }
}
