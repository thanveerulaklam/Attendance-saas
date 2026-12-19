const { pool } = require('../config/database');
const { AppError } = require('../utils/AppError');
const {
  ymdFromDate,
  todayYmd,
  addDaysYmd,
  sqlPunchLocalDate,
  getActiveCompanyTimezone,
  runWithCompanyTimezone,
  getShiftStartMsForDate,
  minutesFromMidnight,
} = require('../utils/companyDate');
const {
  computeDayStatus,
  attributedShiftStartDateStr,
  computeHoursInsideForHoursBasedPayroll,
  computeHoursBasedDayStatus,
  computeFlexibleDailyHoursFromLogs,
  computeMonthlyRawWorkedHoursFromLogs,
} = require('./attendanceService');
const { getWeeklyOffs } = require('./holidayService');
const { applyHolidayOverrides, ymdFromDb } = require('../utils/holidayDayOverrides');
const { getAdvanceForEmployeeMonth } = require('./advanceService');
const { markRepaymentDeducted, revertRepaymentDeducted, ensureDueRepaymentsForPayrollMonth, stageUnscheduledLoanDeduction } = require('./advanceLoanService');
const { loadOverridesMap, normalizeAttendanceDateKey } = require('./attendanceOverrideService');
const { isShiftRotationEnabled } = require('./shiftRotationPolicyService');
const {
  settleSriSabari,
  finalizeSriSabariCarry,
  saveRuleBreakdown,
} = require('./payrollProfiles/sriSabariPayroll');
const { mergeSriSabariTotals } = require('./payrollProfiles/sriSabari');
const { resolveShiftIdForEmployeeOnDate } = require('./shiftAssignmentService');
const {
  computeMonthlyBaseAndAbsence,
  computePermissionOffset,
  computeFlexibleMonthlySettlement,
  computePaidLeaveEncashment,
} = require('./payrollMath');
const { normalizeMode } = require('../utils/statutoryDeductions');
const { getCompanyTimezone } = require('./companyService');
const { getPayrollRulesForCompanyId } = require('../payroll/rules');
const { loadBreaksByShiftIds } = require('./shiftService');
const {
  computeLateDeductionAmount,
  computeOverstayDeduction,
  computeOvertimePayAmount,
  dayQualifiesForShiftFraction,
  normalizeLateMode,
  normalizeOvertimePayMode,
  normalizeShiftFraction,
  normalizeOvertimeWindow,
  isLateDayEligible,
  parseDayTimeOverrides,
  applyShiftConfigForDate,
  shiftConfigHasOvernight,
  shiftClockDuration,
} = require('../utils/shiftRules');
const {
  getAdjacentHolidayAbsentKeys,
  getWorkedHalfPresence,
  addDayHalfPresence,
  markAdjacentWeeklyOffsAbsent,
} = require('../utils/holidayAdjacentAbsence');

async function withCompanyIdTimezone(companyId, fn) {
  const tz = await getCompanyTimezone(companyId);
  return runWithCompanyTimezone(tz, fn);
}

async function getCompanyProfileForPayslip(companyId) {
  const result = await pool.query(
    `SELECT name, phone, address FROM companies WHERE id = $1`,
    [companyId]
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    name: row.name,
    phone: row.phone,
    address: row.address,
  };
}

async function assertEmployeePayrollScope(companyId, employeeId, allowedBranchIds) {
  if (allowedBranchIds == null) return;
  const r = await pool.query(
    `SELECT branch_id FROM employees WHERE company_id = $1 AND id = $2`,
    [companyId, employeeId]
  );
  if (r.rowCount === 0) {
    throw new AppError('Employee not found for this company', 404);
  }
  if (allowedBranchIds.length === 0 || !allowedBranchIds.includes(Number(r.rows[0].branch_id))) {
    throw new AppError('Employee not found for this company', 404);
  }
}

function employeeBranchFilterSql(allowedBranchIds, paramIndex, columnName = 'e.branch_id') {
  if (allowedBranchIds == null) {
    return { clause: '', params: [], nextIndex: paramIndex };
  }
  if (allowedBranchIds.length === 0) {
    return { clause: ' AND FALSE', params: [], nextIndex: paramIndex };
  }
  return {
    clause: ` AND ${columnName} = ANY($${paramIndex}::bigint[])`,
    params: [allowedBranchIds],
    nextIndex: paramIndex + 1,
  };
}
const TZ_OFFSETS = { 'Asia/Kolkata': '+05:30', 'Asia/Calcutta': '+05:30', UTC: 'Z', 'Etc/UTC': 'Z' };

/**
 * Normalize punch direction by chronological order (IN, OUT, IN, OUT...).
 * Payroll must mirror attendance report behavior for non-standard device punch types.
 */
function normalizePayrollDayLogs(dayLogs) {
  if (!Array.isArray(dayLogs) || dayLogs.length === 0) return [];
  const sorted = [...dayLogs].sort((a, b) => a.punchTime - b.punchTime);
  return sorted.map((log, idx) => ({
    ...log,
    punchType: idx % 2 === 0 ? 'in' : 'out',
  }));
}

function getMonthBounds(year, month) {
  const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0));
  const end = new Date(Date.UTC(year, month, 1, 0, 0, 0));
  const daysInMonth = new Date(year, month, 0).getDate();
  return { start, end, daysInMonth };
}

/** For compact hours-based shops, map after-midnight close punches to previous attendance day. */
const LATE_CLOSE_CUTOFF_MINUTES = 6 * 60; // 06:00 local

function getLocalMinutesFromMidnight(date) {
  return minutesFromMidnight(date, getActiveCompanyTimezone());
}

function attributedCompactHoursBasedDateStr(punchTime, shiftConfig) {
  const ymd = ymdFromDate(punchTime);
  const startMin = Number(shiftConfig.startHour || 0) * 60 + Number(shiftConfig.startMinute || 0);
  const mins = getLocalMinutesFromMidnight(punchTime);
  if (mins < LATE_CLOSE_CUTOFF_MINUTES && mins < startMin) {
    return addDaysYmd(ymd, -1);
  }
  return ymd;
}

/** Company policy: zero shift PL allowance when rawAbsenceDays exceeds threshold. */
function effectivePaidLeaveDaysAllowed(shiftPaidLeaveDays, rawAbsenceDays, forfeitIfAbsenceGt) {
  let allowed = Number(shiftPaidLeaveDays || 0);
  const th = forfeitIfAbsenceGt;
  if (th != null && th !== '' && Number.isFinite(Number(th)) && Number(rawAbsenceDays) > Number(th)) {
    allowed = 0;
  }
  return allowed;
}

function recalculatePaidLeaveFromRawAbsence(summary, shift, plForfeitIfAbsenceGt, disablePaidLeave = false) {
  if (disablePaidLeave) {
    summary.paidLeaveDaysAllowed = 0;
    summary.paidLeaveUsed = 0;
    summary.absenceDays = Number(summary.rawAbsenceDays || 0);
    return;
  }

  if (summary.attendanceMode === 'hours_based') {
    const required = Number(summary.requiredHoursPerDay || 8);
    const rawAbsenceDaysByHours = required > 0 ? Number(summary.rawAbsenceHours || 0) / required : 0;
    summary.rawAbsenceDays = rawAbsenceDaysByHours;
    const paidLeaveDaysAllowed = effectivePaidLeaveDaysAllowed(
      shift.paidLeaveDays,
      rawAbsenceDaysByHours,
      plForfeitIfAbsenceGt
    );
    summary.paidLeaveDaysAllowed = paidLeaveDaysAllowed;
    const paidLeaveHoursAllowed = Math.max(0, paidLeaveDaysAllowed * required);
    const paidLeaveHoursUsed = Math.min(paidLeaveHoursAllowed, Number(summary.rawAbsenceHours || 0));
    summary.paidLeaveUsed = required > 0 ? paidLeaveHoursUsed / required : 0;
    summary.absenceDays =
      required > 0
        ? Math.max(0, Number(summary.rawAbsenceHours || 0) - paidLeaveHoursUsed) / required
        : 0;
  } else {
    const paidLeaveDaysAllowed = effectivePaidLeaveDaysAllowed(
      shift.paidLeaveDays,
      summary.rawAbsenceDays,
      plForfeitIfAbsenceGt
    );
    summary.paidLeaveDaysAllowed = paidLeaveDaysAllowed;
    summary.paidLeaveUsed = Math.min(paidLeaveDaysAllowed, Number(summary.rawAbsenceDays || 0));
    summary.absenceDays = Math.max(0, Number(summary.rawAbsenceDays || 0) - summary.paidLeaveUsed);
  }

  const requiredHours =
    summary.attendanceMode === 'hours_based' ? Number(summary.requiredHoursPerDay || 8) : 24;
  const unusedPaidLeaveDaysRaw = Math.max(
    0,
    Number(summary.paidLeaveDaysAllowed || 0) - Number(summary.paidLeaveUsed || 0)
  );
  const unusedPaidLeaveHoursRaw = Math.max(0, unusedPaidLeaveDaysRaw * requiredHours);
  summary.unusedPaidLeaveDays = Number(unusedPaidLeaveDaysRaw.toFixed(2));
  summary.unusedPaidLeaveHours = Number(unusedPaidLeaveHoursRaw.toFixed(2));
  summary.unusedPaidLeaveMinutes = Math.round(unusedPaidLeaveHoursRaw * 60);
}

function applyAttendanceOverridesToSummary(
  summary,
  overridesMap,
  holidaySet,
  shift,
  plForfeitIfAbsenceGt,
  options = {}
) {
  const { disablePaidLeave = false } = options;
  if (!overridesMap?.size || !summary?.dayDetails) return summary;

  let deltaPresentWorking = 0;

  for (const detail of summary.dayDetails) {
    const dayKey = normalizeAttendanceDateKey(detail.date);
    const ov = overridesMap.get(dayKey);
    if (!ov || ov.override_status !== 'on_duty') continue;
    if (holidaySet?.has(dayKey)) continue;
    if (detail.status === 'on_duty' || detail.status === 'present') continue;

    if (detail.status === 'absent') {
      deltaPresentWorking += 1;
      detail.status = 'on_duty';
      detail.override_note = ov.note || null;
    } else if (detail.status === 'half_day') {
      deltaPresentWorking += 0.5;
      detail.status = 'on_duty';
      detail.override_note = ov.note || null;
    }
  }

  if (deltaPresentWorking <= 0) return summary;

  summary.presentWorkingDays = Number(summary.presentWorkingDays || 0) + deltaPresentWorking;
  summary.presentDays = Number(summary.presentDays || 0) + deltaPresentWorking;

  if (summary.attendanceMode === 'hours_based') {
    const required = Number(summary.requiredHoursPerDay || 8);
    summary.rawAbsenceHours = Math.max(
      0,
      Number(summary.rawAbsenceHours || 0) - deltaPresentWorking * required
    );
  } else {
    const effectiveWorkingDays = Number(
      summary.effectiveWorkingDays != null ? summary.effectiveWorkingDays : summary.workingDays || 0
    );
    summary.rawAbsenceDays = Math.max(0, effectiveWorkingDays - summary.presentWorkingDays);
  }

  recalculatePaidLeaveFromRawAbsence(summary, shift, plForfeitIfAbsenceGt, disablePaidLeave);
  return summary;
}

function punchesFromSortedDayLogs(sorted) {
  return (sorted || []).map((l) => ({
    punch_time: l.punchTime.toISOString(),
    punch_type: l.punchType,
    device_id: l.deviceId || null,
  }));
}

function lastOutFromSorted(sorted) {
  for (let i = (sorted || []).length - 1; i >= 0; i -= 1) {
    if (sorted[i].punchType === 'out') {
      return sorted[i].punchTime.toISOString();
    }
  }
  return null;
}

function buildDayDetailRecord({
  date,
  status,
  sorted = [],
  firstInTime = null,
  lastOutTime = null,
  totalHoursInside = null,
  late = false,
  minutesLate = 0,
}) {
  const normalized = sorted || [];
  const resolvedFirstIn =
    firstInTime ??
    (normalized.find((l) => l.punchType === 'in')?.punchTime?.toISOString() || null);
  return {
    date,
    firstInTime: resolvedFirstIn,
    lastOutTime: lastOutTime ?? lastOutFromSorted(normalized),
    totalHoursInside,
    late,
    minutesLate,
    status,
    punches: punchesFromSortedDayLogs(normalized),
  };
}

function rowToShiftConfig(row) {
  const [startHour, startMinute] = String(row.start_time).split(':').map(Number);
  const [endHour, endMinute] = String(row.end_time).split(':').map(Number);
  const { isOvernightClock, shiftMs } = shiftClockDuration(startHour, startMinute, endHour, endMinute);
  const graceMs = Number(row.grace_minutes || 0) * 60 * 1000;
  const lunchMinutesAllotted = Number(row.lunch_minutes) >= 0 ? Number(row.lunch_minutes) : 60;
  const rawMode = String(row.attendance_mode ?? 'day_based').toLowerCase();
  const attendanceMode =
    rawMode === 'hours_based'
      ? 'hours_based'
      : rawMode === 'shift_based'
        ? 'shift_based'
        : 'day_based';
  const requiredHoursPerDay = Number(row.required_hours_per_day || 8);
  const monthlyPermissionHours = Number(row.monthly_permission_hours || 0);
  const halfDayHoursRaw = Number(row.half_day_hours);
  const halfDayHours = Number.isFinite(halfDayHoursRaw) ? halfDayHoursRaw : null;
  const fullDayHoursRaw = row.full_day_hours;
  const fullDayHoursNum =
    fullDayHoursRaw === null || fullDayHoursRaw === undefined || fullDayHoursRaw === ''
      ? null
      : Number(fullDayHoursRaw);
  const fullDayHours =
    Number.isFinite(fullDayHoursNum) && fullDayHoursNum >= 0 ? fullDayHoursNum : null;
  const weeklyOffDaysRaw = Array.isArray(row.weekly_off_days) ? row.weekly_off_days : [];
  const weeklyOffDays = [...new Set(
    weeklyOffDaysRaw
      .map((d) => Number(d))
      .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
  )];
  return {
    id: row.id,
    startHour,
    startMinute,
    endHour,
    endMinute,
    isOvernightClock,
    shiftMs,
    graceMs,
    lunchMinutesAllotted,
    lateDeductionMinutes: Number(row.late_deduction_minutes || 0),
    lateDeductionAmount: Number(row.late_deduction_amount || 0),
    lunchOverDeductionMinutes: Number(row.lunch_over_deduction_minutes || 0),
    lunchOverDeductionAmount: Number(row.lunch_over_deduction_amount || 0),
    noLeaveIncentive: Number(row.no_leave_incentive || 0),
    paidLeaveDays: Number(row.paid_leave_days || 0),
    weeklyOffDays,
    attendanceMode,
    requiredHoursPerDay,
    monthlyPermissionHours,
    halfDayHours,
    fullDayHours,
    allowOvertime: row.allow_overtime !== false,
    overtimeRatePerHour: Number(row.overtime_rate_per_hour || 0),
    overtimeRateMode:
      String(row.overtime_rate_mode || 'fixed').toLowerCase() === 'auto'
        ? 'auto'
        : 'fixed',
    lateDeductionMode: normalizeLateMode(row.late_deduction_mode),
    overtimePayMode: normalizeOvertimePayMode(row.overtime_pay_mode),
    overtimeWindow: normalizeOvertimeWindow(row.overtime_window),
    overtimeShiftFraction: normalizeShiftFraction(row.overtime_shift_fraction),
    overtimeQualifyingHours: Math.max(0, Number(row.overtime_qualifying_hours || 0)),
    breaks: Array.isArray(row.breaks) ? row.breaks : [],
    dayTimeOverrides: parseDayTimeOverrides(row.day_time_overrides),
    defaultStartHour: startHour,
    defaultStartMinute: startMinute,
    defaultEndHour: endHour,
    defaultEndMinute: endMinute,
  };
}

const PAYROLL_SHIFT_COLUMNS = `
       id,
       start_time,
       end_time,
       grace_minutes,
       lunch_minutes,
       late_deduction_minutes,
       late_deduction_amount,
       late_deduction_mode,
       lunch_over_deduction_minutes,
       lunch_over_deduction_amount,
       no_leave_incentive,
       paid_leave_days,
       weekly_off_days,
       attendance_mode,
       monthly_permission_hours,
       half_day_hours,
       full_day_hours,
       required_hours_per_day,
       allow_overtime,
       overtime_rate_per_hour,
       overtime_rate_mode,
       overtime_pay_mode,
       overtime_window,
       overtime_shift_fraction,
       overtime_qualifying_hours,
       day_time_overrides`;

async function attachPayrollShiftBreaks(client, config) {
  if (!config?.id) return config;
  const map = await loadBreaksByShiftIds([Number(config.id)], client);
  config.breaks = map.get(Number(config.id)) || [];
  return config;
}

function payrollLogsForStatus(sorted) {
  return (sorted || []).map((l) => ({
    punch_time: l.punchTime,
    punch_type: l.punchType,
  }));
}

function accumulateBreakOverstay(acc, status) {
  const rows = status?.breaks;
  if (Array.isArray(rows) && rows.length) {
    for (const b of rows) {
      const over = Number(b.overMinutes || 0);
      if (!(over > 0)) continue;
      const key = String(b.name || 'Break');
      if (!acc.has(key)) {
        acc.set(key, {
          name: key,
          overDeductionMode: b.overDeductionMode || 'none',
          overDeductionAmount: Number(b.overDeductionAmount || 0),
          overDeductionMinutes: Number(b.overDeductionMinutes || 0),
          overDays: 0,
          overMinutes: 0,
        });
      }
      const row = acc.get(key);
      row.overDays += 1;
      row.overMinutes += over;
    }
    return;
  }
  const lunchOver = Number(status?.lunchOverMinutes || 0);
  if (lunchOver > 0) {
    if (!acc.has('Lunch')) {
      acc.set('Lunch', {
        name: 'Lunch',
        overDeductionMode: 'per_day',
        overDeductionAmount: 0,
        overDeductionMinutes: 0,
        overDays: 0,
        overMinutes: 0,
      });
    }
    const row = acc.get('Lunch');
    row.overDays += 1;
    row.overMinutes += lunchOver;
  }
}

function withPayRuleSummaryFields(base, shift, extras = {}) {
  return {
    ...base,
    lateDeductionMode: shift.lateDeductionMode || 'per_day',
    overtimePayMode: shift.overtimePayMode || 'per_hour',
    overtimeWindow: shift.overtimeWindow || 'total_extra',
    overtimeDays: extras.overtimeDays || 0,
    overtimeMinutes: extras.overtimeMinutes || 0,
    overtimeQualifiedDays: extras.overtimeQualifiedDays || 0,
    breakOverstay: extras.breakOverstay || [],
  };
}

function shiftFractionDayCount(shift, overtimeHours) {
  return dayQualifiesForShiftFraction(overtimeHours, shift?.overtimeQualifyingHours) ? 1 : 0;
}

function shouldCountLateDay(shift, minutesLate) {
  return isLateDayEligible({
    minutesLate,
    mode: shift?.lateDeductionMode,
    thresholdMinutes: shift?.lateDeductionMinutes,
  });
}

function payRuleBreakdownFields(summary, overstay) {
  return {
    lateDeductionMode: summary.lateDeductionMode || 'per_day',
    overtimePayMode: summary.overtimePayMode || 'per_hour',
    overtimeWindow: summary.overtimeWindow || 'total_extra',
    otherBreakOverDeduction: Number(overstay?.otherBreakOverDeduction || 0),
    breakOverstayLines: Array.isArray(overstay?.lines) ? overstay.lines : [],
  };
}

function resolveLateDeduction(summary, flexibleHoursMode) {
  return computeLateDeductionAmount({
    mode: summary.lateDeductionMode,
    lateDays: summary.lateDays,
    lateMinutes: summary.lateMinutes,
    amount: summary.lateDeductionAmount,
    thresholdMinutes: summary.lateDeductionMinutes,
    flexibleHoursMode,
  });
}

function resolveOverstayAmounts(summary, shift) {
  let rows = summary.breakOverstay;
  if (!Array.isArray(rows) || !rows.length) {
    rows = [
      {
        name: 'Lunch',
        overDeductionMode:
          Number(summary.lunchOverDeductionMinutes || 0) > 0 &&
          Number(summary.lunchOverDeductionAmount || 0) > 0
            ? 'per_day'
            : 'none',
        overDeductionAmount: Number(summary.lunchOverDeductionAmount || 0),
        overDeductionMinutes: Number(summary.lunchOverDeductionMinutes || 0),
        overDays: Number(summary.lunchOverDays || 0),
        overMinutes: Number(summary.lunchOverMinutes || 0),
      },
    ];
  } else {
    rows = rows.map((r) => {
      if (String(r.name).toLowerCase() !== 'lunch') return r;
      return {
        ...r,
        overDeductionMode:
          r.overDeductionMode && r.overDeductionMode !== 'none'
            ? r.overDeductionMode
            : Number(summary.lunchOverDeductionMinutes || shift?.lunchOverDeductionMinutes || 0) > 0 &&
              Number(summary.lunchOverDeductionAmount || shift?.lunchOverDeductionAmount || 0) > 0
              ? 'per_day'
              : r.overDeductionMode,
        overDeductionAmount:
          Number(r.overDeductionAmount || summary.lunchOverDeductionAmount || shift?.lunchOverDeductionAmount || 0),
        overDeductionMinutes:
          Number(r.overDeductionMinutes || summary.lunchOverDeductionMinutes || shift?.lunchOverDeductionMinutes || 0),
      };
    });
  }
  return computeOverstayDeduction(rows);
}

function resolveOvertimePay({
  includeOvertime,
  shiftConfig,
  summary,
  dailyRate,
  shiftHours,
}) {
  return computeOvertimePayAmount({
    includeOvertime,
    allowOvertime: shiftConfig.allowOvertime,
    payMode: summary.overtimePayMode || shiftConfig.overtimePayMode,
    rateMode: shiftConfig.overtimeRateMode,
    ratePerHour: shiftConfig.overtimeRatePerHour,
    overtimeHours: summary.overtimeHours,
    overtimeDays: summary.overtimeDays,
    overtimeMinutes: summary.overtimeMinutes,
    qualifiedOvertimeDays: summary.overtimeQualifiedDays,
    shiftFraction: shiftConfig.overtimeShiftFraction,
    qualifyingHours: shiftConfig.overtimeQualifyingHours,
    dailyRate,
    shiftHours,
  });
}

async function getDefaultShiftForCompany(client, companyId) {
  const result = await client.query(
    `SELECT ${PAYROLL_SHIFT_COLUMNS}
     FROM shifts
     WHERE company_id = $1
     ORDER BY id
     LIMIT 1`,
    [companyId]
  );

  if (result.rowCount === 0) {
    throw new AppError('No shift configured for company', 400);
  }

  return attachPayrollShiftBreaks(client, rowToShiftConfig(result.rows[0]));
}

/**
 * Get shift config for an employee. Uses employee's assigned shift_id if set, else company default.
 * When rotation is enabled and dateStr is provided, resolves shift for that calendar date.
 */
async function getShiftForEmployee(client, companyId, employeeId, dateStr = null) {
  const empResult = await client.query(
    `SELECT shift_id FROM employees WHERE company_id = $1 AND id = $2`,
    [companyId, employeeId]
  );
  const fallbackShiftId = empResult.rowCount > 0 ? empResult.rows[0].shift_id : null;

  let shiftId = fallbackShiftId;
  if (dateStr) {
    const rotationEnabled = await isShiftRotationEnabled(companyId);
    if (rotationEnabled) {
      shiftId = await resolveShiftIdForEmployeeOnDate(
        client,
        companyId,
        employeeId,
        dateStr,
        fallbackShiftId
      );
    }
  }

  if (shiftId) {
    const result = await client.query(
      `SELECT ${PAYROLL_SHIFT_COLUMNS}
       FROM shifts
       WHERE company_id = $1 AND id = $2`,
      [companyId, shiftId]
    );

    if (result?.rowCount > 0) {
      return attachPayrollShiftBreaks(client, rowToShiftConfig(result.rows[0]));
    }
  }

  return getDefaultShiftForCompany(client, companyId);
}

/** Add or subtract days from YYYY-MM-DD (IST calendar), return YYYY-MM-DD. */
function addDays(isoDateStr, delta) {
  return addDaysYmd(isoDateStr, delta);
}

/**
 * For incomplete months (current month viewed before month-end), only count working days
 * and absence for dates that have already occurred. Avoids penalizing staff for future days.
 */
function getLastDateToConsider(year, month, asOfDate) {
  const todayStr = todayYmd();
  const [ty, tm] = todayStr.split('-').map(Number);
  const isCurrentMonth = year === ty && month === tm;
  const lastDayOfMonth = new Date(year, month, 0).getDate();
  const lastDayStr = `${year}-${String(month).padStart(2, '0')}-${String(lastDayOfMonth).padStart(2, '0')}`;

  if (!isCurrentMonth || !asOfDate) {
    return lastDayStr;
  }
  const asOfStr =
    typeof asOfDate === 'string' ? asOfDate.slice(0, 10) : ymdFromDate(asOfDate);
  return asOfStr < lastDayStr ? asOfStr : lastDayStr;
}

async function getAttendanceSummary(companyId, employeeId, year, month, options = {}) {
  const { treatHolidayAdjacentAbsenceAsWorking = false, asOfDate = null } = options;
  const client = await pool.connect();
  try {
    const { daysInMonth } = getMonthBounds(year, month);
    const monthFirstStr = `${year}-${String(month).padStart(2, '0')}-01`;
    const monthLastStr = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;

    const shift = await getShiftForEmployee(client, companyId, employeeId);
    const rotationEnabled = await isShiftRotationEnabled(companyId);
    const dayShiftCache = new Map();
    const getDayShift = async (dayKey) => {
      let cfg;
      if (!rotationEnabled) {
        cfg = shift;
      } else if (dayShiftCache.has(dayKey)) {
        cfg = dayShiftCache.get(dayKey);
      } else {
        cfg = await getShiftForEmployee(client, companyId, employeeId, dayKey);
        dayShiftCache.set(dayKey, cfg);
      }
      return applyShiftConfigForDate(cfg, dayKey);
    };

    const companyPlResult = await client.query(
      `SELECT paid_leave_forfeit_if_absence_gt, shifts_compact_ui, flexible_hours_mode FROM companies WHERE id = $1`,
      [companyId]
    );
    const plForfeitIfAbsenceGt = companyPlResult.rows[0]?.paid_leave_forfeit_if_absence_gt;
    const shiftsCompactUi = companyPlResult.rows[0]?.shifts_compact_ui === true;
    const flexibleHoursMode = companyPlResult.rows[0]?.flexible_hours_mode === true;

    const needOvernightRange =
      rotationEnabled ||
      (shiftConfigHasOvernight(shift) &&
        (shift.attendanceMode === 'shift_based' || shift.attendanceMode === 'hours_based'));
    const rangeStart = needOvernightRange
      ? addDays(monthFirstStr, -1)
      : monthFirstStr;
    const rangeEnd = needOvernightRange
      ? addDays(monthLastStr, 1)
      : monthLastStr;

    const [logsResult, holidaySet] = await Promise.all([
      client.query(
        `SELECT punch_time, punch_type, device_id
         FROM attendance_logs
         WHERE company_id = $1
           AND employee_id = $2
           AND ${sqlPunchLocalDate(getActiveCompanyTimezone())} >= $3::date
           AND ${sqlPunchLocalDate(getActiveCompanyTimezone())} <= $4::date
         ORDER BY punch_time ASC`,
        [companyId, employeeId, rangeStart, rangeEnd]
      ),
      getHolidayDatesForRange(companyId, monthFirstStr, monthLastStr, shift.weeklyOffDays),
    ]);

    const firstDayStr = `${year}-${String(month).padStart(2, '0')}-01`;
    const lastDayOfMonthStr = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;
    const lastDateToConsider = getLastDateToConsider(year, month, asOfDate);

    let workingDays = 0;
    let workingDaysInMonth = 0;
    for (let d = 1; d <= daysInMonth; d += 1) {
      const dayStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      if (!holidaySet.has(dayStr)) workingDaysInMonth += 1;
      if (dayStr > lastDateToConsider) continue;
      if (!holidaySet.has(dayStr)) workingDays += 1;
    }

    const logsByDay = new Map();

    for (const row of logsResult.rows) {
      const punchTime = new Date(row.punch_time);
      const punchYmd = ymdFromDate(punchTime);
      const punchShift = await getDayShift(punchYmd);
      let key;
      if (shiftsCompactUi && punchShift.attendanceMode === 'hours_based') {
        key = attributedCompactHoursBasedDateStr(punchTime, punchShift);
      } else if (
        punchShift.isOvernightClock &&
        (punchShift.attendanceMode === 'shift_based' || punchShift.attendanceMode === 'hours_based')
      ) {
        key = attributedShiftStartDateStr(punchTime, punchShift);
      } else {
        key = punchYmd;
      }
      if (key < monthFirstStr || key > monthLastStr) continue;
      if (!logsByDay.has(key)) {
        logsByDay.set(key, []);
      }
      logsByDay.get(key).push({
        punchTime,
        punchType: row.punch_type.toLowerCase(),
        deviceId: row.device_id || null,
      });
    }

    /** Days where employee actually worked (workedMs > 0 or hoursInside > 0). */
    const presentDayKeys = new Set();
    const firstHalfPresentKeys = new Set();
    const secondHalfPresentKeys = new Set();
    let presentDays = 0;
    let presentWorkingDays = 0;
    let totalOvertimeMs = 0;
    let overtimeDays = 0;
    let overtimeQualifiedDays = 0;
    const breakOverstayAcc = new Map();
    let totalLateMs = 0;
    let totalLunchOverMs = 0;
    /** Number of days employee was late (for fixed deduction per late day). */
    let lateDays = 0;
    /** Number of days employee went over allotted lunch (for fixed deduction per day). */
    let lunchOverDays = 0;
    /** Number of half-days (each contributes 0.5 present / 0.5 absence). */
    let halfDayDays = 0;

    const allottedLunchMs = (shift.lunchMinutesAllotted ?? 60) * 60 * 1000;

    // Hours-based mode: payroll is hour-ratio based for all companies.
    // No half-day/full-day buckets are used; each day contributes workedHours/requiredHours.
    if (shift.attendanceMode === 'hours_based') {
      const dayDetails = [];

      let rawAbsenceDays = 0;
      let rawAbsenceHours = 0;
      let overtimeHours = 0;
      let overtimeDays = 0;
      let overtimeQualifiedDays = 0;
      let overtimeMinutesAcc = 0;
      const breakOverstayAcc = new Map();

      const flexibleDailyHours = flexibleHoursMode
        ? computeFlexibleDailyHoursFromLogs(logsResult.rows)
        : null;

      // Iterate every calendar day up to lastDateToConsider so working days with no punches
      // are counted absent (logsByDay only had keys where at least one punch existed).
      for (let d = 1; d <= daysInMonth; d += 1) {
        const dayKey = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        if (dayKey > lastDateToConsider) {
          break;
        }
        const dayShift = await getDayShift(dayKey);
        const required = Number(dayShift.requiredHoursPerDay || 8);
        const isHoliday = holidaySet.has(dayKey);
        const dayLogs = logsByDay.get(dayKey) || [];

        if (!dayLogs.length) {
          if (isHoliday) {
            dayDetails.push(
              buildDayDetailRecord({
                date: dayKey,
                status: 'weekly_off',
              })
            );
          } else {
            if (!flexibleHoursMode) {
              rawAbsenceDays += 1;
              rawAbsenceHours += required;
            }
            dayDetails.push(
              buildDayDetailRecord({
                date: dayKey,
                status: 'absent',
                totalHoursInside: 0,
              })
            );
          }
          continue;
        }

        const sorted = normalizePayrollDayLogs(dayLogs);
        const hoursInside = flexibleHoursMode
          ? flexibleDailyHours?.get(dayKey) || 0
          : computeHoursInsideForHoursBasedPayroll(sorted, dayShift, dayKey);
        const workedHoursCapped = Math.min(required, Math.max(0, Number(hoursInside || 0)));

        const presentFraction = required > 0 ? workedHoursCapped / required : 0;
        let statusLabel = 'absent';

        if (!flexibleHoursMode) {
          const hbStatus = computeHoursBasedDayStatus(
            payrollLogsForStatus(sorted),
            dayShift,
            dayKey,
            false
          );
          accumulateBreakOverstay(breakOverstayAcc, hbStatus);
          const dayOtHours = Number(hbStatus.overtimeHours || 0);
          const dayOtMin = Number(hbStatus.overtimeMinutes || Math.round(dayOtHours * 60));
          if (dayOtMin > 0) {
            overtimeHours += dayOtHours;
            overtimeMinutesAcc += dayOtMin;
            overtimeDays += 1;
            overtimeQualifiedDays += shiftFractionDayCount(shift, dayOtHours);
          }
        }
        if (hoursInside >= required) {
          statusLabel = 'present';
        } else if (presentFraction > 0) {
          statusLabel = 'half_day';
        }

        let firstInTime = null;
        for (const log of sorted) {
          if (log.punchType === 'in') {
            firstInTime = log.punchTime;
            break;
          }
        }

        let isLate = false;
        let minutesLate = 0;
        if (!flexibleHoursMode && firstInTime && !isHoliday) {
          const [y, mo, dNum] = dayKey.split('-').map(Number);
          const shiftStartMs = getShiftStartMsForDate(
            y,
            mo,
            dNum,
            dayShift.startHour,
            dayShift.startMinute
          );
          const allowedStartMs = shiftStartMs + dayShift.graceMs;
          if (firstInTime.getTime() > allowedStartMs) {
            isLate = true;
            const diffMs = firstInTime.getTime() - allowedStartMs;
            minutesLate = Math.round(diffMs / (60 * 1000));
            if (shouldCountLateDay(dayShift, minutesLate)) {
              totalLateMs += diffMs;
              lateDays += 1;
            }
          }
        }

        if (!flexibleHoursMode) {
          if (presentFraction > 0) {
            presentDayKeys.add(dayKey);
            addDayHalfPresence(firstHalfPresentKeys, secondHalfPresentKeys, dayKey, {
              present: true,
              halfDay: presentFraction > 0 && presentFraction < 1,
              sortedLogs: sorted,
              shift: dayShift,
            });
            presentDays += presentFraction;
            if (!isHoliday) {
              presentWorkingDays += presentFraction;
              if (presentFraction > 0 && presentFraction < 1) {
                halfDayDays += 1;
              }
            }
          } else if (!isHoliday) {
            rawAbsenceDays += 1;
          }
          if (!isHoliday) {
            rawAbsenceHours += Math.max(0, required - workedHoursCapped);
          }
        } else if (presentFraction > 0) {
          presentDayKeys.add(dayKey);
          addDayHalfPresence(firstHalfPresentKeys, secondHalfPresentKeys, dayKey, {
            present: true,
            halfDay: presentFraction > 0 && presentFraction < 1,
            sortedLogs: sorted,
            shift: dayShift,
          });
          if (presentFraction > 0 && presentFraction < 1) {
            halfDayDays += 1;
          }
        }

        dayDetails.push(
          buildDayDetailRecord({
            date: dayKey,
            status: statusLabel,
            sorted,
            firstInTime: firstInTime ? firstInTime.toISOString() : null,
            totalHoursInside: hoursInside,
            late: isLate,
            minutesLate,
          })
        );
      }

      let monthlyWorkedHours = null;
      let monthlyRequiredHours = null;
      let monthlyBalanceHours = null;

      if (flexibleHoursMode) {
        const defaultRequired = Number(shift.requiredHoursPerDay || 8);
        const monthlyWorked = computeMonthlyRawWorkedHoursFromLogs(logsResult.rows);
        const monthlyRequired = workingDays * defaultRequired;
        const settlement = computeFlexibleMonthlySettlement({
          monthlyWorkedHours: monthlyWorked,
          monthlyRequiredHours: monthlyRequired,
          requiredHoursPerDay: defaultRequired,
          workingDays,
        });
        monthlyWorkedHours = settlement.monthlyWorkedHours;
        monthlyRequiredHours = settlement.monthlyRequiredHours;
        monthlyBalanceHours = settlement.monthlyBalanceHours;
        presentDays = settlement.presentDays;
        presentWorkingDays = settlement.presentDays;
        rawAbsenceHours = settlement.rawAbsenceHours;
        rawAbsenceDays = settlement.rawAbsenceDays;
        overtimeHours = Math.max(0, monthlyWorkedHours - monthlyRequiredHours);
        if (normalizeOvertimePayMode(shift.overtimePayMode) === 'shift_fraction') {
          const need = Number(shift.overtimeQualifyingHours || 0);
          overtimeQualifiedDays = need > 0
            ? Math.floor(Number(overtimeHours) / need)
            : (Number(overtimeHours) > 0 ? 1 : 0);
        }
      }

      const adjacentHolidayAbsentKeys =
        treatHolidayAdjacentAbsenceAsWorking && holidaySet.size > 0
          ? getAdjacentHolidayAbsentKeys(
              holidaySet,
              { firstHalfPresentKeys, secondHalfPresentKeys },
              firstDayStr,
              lastDateToConsider
            )
          : new Set();
      let effectiveWorkingDays = workingDays;
      if (adjacentHolidayAbsentKeys.size > 0) {
        effectiveWorkingDays = workingDays + adjacentHolidayAbsentKeys.size;
        markAdjacentWeeklyOffsAbsent(dayDetails, adjacentHolidayAbsentKeys);
      }

      let paidLeaveDaysAllowed = effectivePaidLeaveDaysAllowed(
        shift.paidLeaveDays,
        rawAbsenceDays,
        plForfeitIfAbsenceGt
      );
      let paidLeaveUsed = Math.min(paidLeaveDaysAllowed, rawAbsenceDays);
      let absenceDays = Math.max(0, rawAbsenceDays - paidLeaveUsed);
      const defaultRequired = Number(shift.requiredHoursPerDay || 8);
      // Hours-based payroll always applies paid leave against shortfall hours.
      const rawAbsenceDaysByHours = defaultRequired > 0 ? rawAbsenceHours / defaultRequired : 0;
      paidLeaveDaysAllowed = effectivePaidLeaveDaysAllowed(
        shift.paidLeaveDays,
        rawAbsenceDaysByHours,
        plForfeitIfAbsenceGt
      );
      const paidLeaveHoursAllowed = Math.max(0, paidLeaveDaysAllowed * defaultRequired);
      const paidLeaveHoursUsed = Math.min(paidLeaveHoursAllowed, rawAbsenceHours);
      paidLeaveUsed = defaultRequired > 0 ? paidLeaveHoursUsed / defaultRequired : 0;
      absenceDays = defaultRequired > 0 ? Math.max(0, rawAbsenceHours - paidLeaveHoursUsed) / defaultRequired : 0;
      rawAbsenceDays = rawAbsenceDaysByHours;
      const unusedPaidLeaveDaysRaw = Math.max(
        0,
        Number(paidLeaveDaysAllowed || 0) - Number(paidLeaveUsed || 0)
      );
      const unusedPaidLeaveHoursRaw = Math.max(0, unusedPaidLeaveDaysRaw * defaultRequired);
      const unusedPaidLeaveDays = Number(unusedPaidLeaveDaysRaw.toFixed(2));
      const unusedPaidLeaveHours = Number(unusedPaidLeaveHoursRaw.toFixed(2));
      const unusedPaidLeaveMinutes = Math.round(unusedPaidLeaveHoursRaw * 60);

      const overtimeHoursFinal = overtimeHours;
      const lateMinutes = totalLateMs / (60 * 1000);

      const hoursBasedSummary = withPayRuleSummaryFields({
        daysInMonth,
        workingDaysUpToDate: lastDateToConsider,
        workingDays,
        workingDaysInMonth,
        effectiveWorkingDays,
        presentDays,
        presentWorkingDays,
        overtimeHours: overtimeHoursFinal,
        lateMinutes,
        lunchOverMinutes: 0,
        lateDays,
        lunchOverDays: 0,
        halfDayDays,
        lateDeductionMinutes: shift.lateDeductionMinutes,
        lateDeductionAmount: shift.lateDeductionAmount,
        lunchOverDeductionMinutes: 0,
        lunchOverDeductionAmount: 0,
        noLeaveIncentiveFromShift: shift.noLeaveIncentive,
        paidLeaveDaysAllowed,
        paidLeaveUsed,
        unusedPaidLeaveDays,
        unusedPaidLeaveHours,
        unusedPaidLeaveMinutes,
        rawAbsenceDays,
        rawAbsenceHours,
        absenceDays,
        attendanceMode: 'hours_based',
        requiredHoursPerDay: defaultRequired,
        flexibleHoursMode,
        monthlyWorkedHours,
        monthlyRequiredHours,
        monthlyBalanceHours,
        dayDetails,
      }, shift, {
        overtimeDays,
        overtimeMinutes: overtimeMinutesAcc,
        overtimeQualifiedDays,
        breakOverstay: Array.from(breakOverstayAcc.values()),
      });
      const overridesMap = await loadOverridesMap(
        client,
        companyId,
        employeeId,
        monthFirstStr,
        monthLastStr
      );
      return applyAttendanceOverridesToSummary(
        hoursBasedSummary,
        overridesMap,
        holidaySet,
        shift,
        plForfeitIfAbsenceGt
      );
    }

    for (const [dayKey, dayLogs] of logsByDay.entries()) {
      if (!dayLogs.length || dayKey > lastDateToConsider) continue;

      const dayShift = await getDayShift(dayKey);

      const sorted = normalizePayrollDayLogs(dayLogs);
      const logsForStatus = sorted.map((l) => ({
        punch_time: l.punchTime.toISOString(),
        punch_type: l.punchType,
      }));

      const isCurrentDateForStatus = dayKey === todayYmd();
      const status = computeDayStatus(
        logsForStatus,
        dayShift,
        dayKey,
        isCurrentDateForStatus,
        Date.now()
      );

      if (!status.present) {
        continue;
      }

      presentDayKeys.add(dayKey);
      addDayHalfPresence(firstHalfPresentKeys, secondHalfPresentKeys, dayKey, {
        present: true,
        halfDay: Boolean(status.halfDay),
        sortedLogs: sorted,
        shift: dayShift,
      });
      const isHoliday = holidaySet.has(dayKey);

      const presentFraction = status.halfDay ? 0.5 : 1;
      presentDays += presentFraction;
      if (!isHoliday) {
        presentWorkingDays += presentFraction;
        if (status.halfDay) {
          halfDayDays += 1;
        }
      }

      if (status.overtimeHours && status.overtimeHours > 0) {
        totalOvertimeMs += status.overtimeHours * 60 * 60 * 1000;
        overtimeDays += 1;
        overtimeQualifiedDays += shiftFractionDayCount(shift, status.overtimeHours);
      }
      accumulateBreakOverstay(breakOverstayAcc, status);

      if (status.late && !isHoliday) {
        const [y2, m2, d2] = dayKey.split('-').map(Number);
        const shiftStartMs = getShiftStartMsForDate(
          y2,
          m2,
          d2,
          dayShift.startHour,
          dayShift.startMinute
        );
        const allowedStartMs = shiftStartMs + dayShift.graceMs;
        const firstInTime = sorted.find((l) => l.punchType === 'in')?.punchTime || null;
        if (firstInTime) {
          const lateMs = Math.max(0, firstInTime.getTime() - allowedStartMs);
          const minutesLate = Math.round(lateMs / 60000);
          if (shouldCountLateDay(dayShift, minutesLate)) {
            totalLateMs += lateMs;
            lateDays += 1;
          }
        }
      }

      if (status.lunchOverMinutes && status.lunchOverMinutes > 0) {
        totalLunchOverMs += status.lunchOverMinutes * 60 * 1000;
        lunchOverDays += 1;
      }
    }

    const adjacentHolidayAbsentKeys =
      treatHolidayAdjacentAbsenceAsWorking && holidaySet.size > 0
        ? getAdjacentHolidayAbsentKeys(
            holidaySet,
            { firstHalfPresentKeys, secondHalfPresentKeys },
            firstDayStr,
            lastDateToConsider
          )
        : new Set();

    let effectiveWorkingDays = workingDays;
    if (adjacentHolidayAbsentKeys.size > 0) {
      effectiveWorkingDays = workingDays + adjacentHolidayAbsentKeys.size;
    }

    const rawAbsenceDays = Math.max(0, effectiveWorkingDays - presentWorkingDays);

    // Apply per-shift paid leave allowance: some companies allow a fixed number of paid leave
    // days per month (no salary loss). Treat up to paidLeaveDays as non-absence for payroll.
    const paidLeaveDaysAllowed = effectivePaidLeaveDaysAllowed(
      shift.paidLeaveDays,
      rawAbsenceDays,
      plForfeitIfAbsenceGt
    );
    const paidLeaveUsed = Math.min(paidLeaveDaysAllowed, rawAbsenceDays);
    const absenceDays = Math.max(0, rawAbsenceDays - paidLeaveUsed);
    const unusedPaidLeaveDaysRaw = Math.max(
      0,
      Number(paidLeaveDaysAllowed || 0) - Number(paidLeaveUsed || 0)
    );
    const unusedPaidLeaveHoursRaw = Math.max(
      0,
      unusedPaidLeaveDaysRaw *
        (shift.attendanceMode === 'hours_based'
          ? Number(shift.requiredHoursPerDay || 8)
          : 24)
    );
    const unusedPaidLeaveDays = Number(unusedPaidLeaveDaysRaw.toFixed(2));
    const unusedPaidLeaveHours = Number(unusedPaidLeaveHoursRaw.toFixed(2));
    const unusedPaidLeaveMinutes = Math.round(unusedPaidLeaveHoursRaw * 60);

    const overtimeHours = totalOvertimeMs / (60 * 60 * 1000);
    const overtimeMinutes = Math.round(overtimeHours * 60);
    const lateMinutes = totalLateMs / (60 * 1000);
    const lunchOverMinutes = totalLunchOverMs / (60 * 1000);

    // Build day-level statuses from the same rules used for payroll math,
    // so payslip "Absent/Half-day/Late dates" stay consistent with deductions.
    const dayDetails = [];
    for (let d = 1; d <= daysInMonth; d += 1) {
      const dayKey = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      if (dayKey > lastDateToConsider) break;
      const isHoliday = holidaySet.has(dayKey);
      const dayLogs = logsByDay.get(dayKey) || [];
      const dayShift = await getDayShift(dayKey);

      if (!dayLogs.length) {
        dayDetails.push(
          buildDayDetailRecord({
            date: dayKey,
            status: isHoliday ? 'weekly_off' : 'absent',
          })
        );
        continue;
      }

      const sorted = normalizePayrollDayLogs(dayLogs);
      const logsForStatus = sorted.map((l) => ({
        punch_time: l.punchTime.toISOString(),
        punch_type: l.punchType,
      }));
      const isCurrentDateForStatus = dayKey === todayYmd();
      const status = computeDayStatus(
        logsForStatus,
        dayShift,
        dayKey,
        isCurrentDateForStatus,
        Date.now()
      );
      const firstInTime = sorted.find((l) => l.punchType === 'in')?.punchTime || null;

      dayDetails.push(
        buildDayDetailRecord({
          date: dayKey,
          status: isHoliday
            ? 'weekly_off'
            : status.present
              ? status.halfDay
                ? 'half_day'
                : 'present'
              : 'absent',
          sorted,
          firstInTime: firstInTime ? firstInTime.toISOString() : null,
          lastOutTime: status.lastOutTime ? status.lastOutTime.toISOString() : null,
          late: Boolean(status.late && !isHoliday),
          minutesLate: !isHoliday ? Number(status.minutesLate || 0) : 0,
        })
      );
    }

    markAdjacentWeeklyOffsAbsent(dayDetails, adjacentHolidayAbsentKeys);

    const shiftBasedSummary = withPayRuleSummaryFields({
      daysInMonth,
      workingDaysUpToDate: lastDateToConsider,
      workingDays,
      workingDaysInMonth,
      effectiveWorkingDays,
      presentDays,
      presentWorkingDays,
      overtimeHours,
      lateMinutes,
      lunchOverMinutes,
      lateDays,
      lunchOverDays,
      halfDayDays,
      lateDeductionMinutes: shift.lateDeductionMinutes,
      lateDeductionAmount: shift.lateDeductionAmount,
      lunchOverDeductionMinutes: shift.lunchOverDeductionMinutes,
      lunchOverDeductionAmount: shift.lunchOverDeductionAmount,
      noLeaveIncentiveFromShift: shift.noLeaveIncentive,
      paidLeaveDaysAllowed,
      paidLeaveUsed,
      unusedPaidLeaveDays,
      unusedPaidLeaveHours,
      unusedPaidLeaveMinutes,
      rawAbsenceDays,
      absenceDays,
      attendanceMode: shift.attendanceMode || 'day_based',
      requiredHoursPerDay: shift.requiredHoursPerDay || 8,
      dayDetails,
    }, shift, {
      overtimeDays,
      overtimeMinutes,
      overtimeQualifiedDays,
      breakOverstay: Array.from(breakOverstayAcc.values()),
    });
    const overridesMap = await loadOverridesMap(
      client,
      companyId,
      employeeId,
      monthFirstStr,
      monthLastStr
    );
    return applyAttendanceOverridesToSummary(
      shiftBasedSummary,
      overridesMap,
      holidaySet,
      shift,
      plForfeitIfAbsenceGt
    );
  } finally {
    client.release();
  }
}

/**
 * Get paid holiday dates (company holidays + weekly off days) for any range.
 * Weekly off days are derived from the employee's shift when available; otherwise fall back to company_weekly_offs.
 */
async function getHolidayDatesForRange(companyId, startDateStr, endDateStr, shiftWeeklyOffDays = null) {
  const start = String(startDateStr).slice(0, 10);
  const end = String(endDateStr).slice(0, 10);

  const [holidaysResult, companyWeeklyOffs, overrideResult] = await Promise.all([
    pool.query(
      `SELECT to_char(holiday_date, 'YYYY-MM-DD') AS holiday_date
       FROM company_holidays
       WHERE company_id = $1
         AND holiday_date >= $2::date
         AND holiday_date <= $3::date`,
      [companyId, start, end]
    ),
    shiftWeeklyOffDays && Array.isArray(shiftWeeklyOffDays) && shiftWeeklyOffDays.length > 0
      ? Promise.resolve([])
      : getWeeklyOffs(companyId),
    pool.query(
      `SELECT to_char(override_date, 'YYYY-MM-DD') AS override_date, effect
       FROM company_day_overrides
       WHERE company_id = $1
         AND override_date >= $2::date
         AND override_date <= $3::date`,
      [companyId, start, end]
    ),
  ]);

  const shiftWeeklyOffs = Array.isArray(shiftWeeklyOffDays) ? shiftWeeklyOffDays : [];
  const weeklyOffDays =
    shiftWeeklyOffs.length > 0
      ? shiftWeeklyOffs
      : companyWeeklyOffs;

  const set = new Set(
    holidaysResult.rows.map((r) => ymdFromDb(r.holiday_date)).filter(Boolean)
  );

  // Add recurring weekly-off days
  let cur = new Date(`${start}T00:00:00Z`);
  const endDate = new Date(`${end}T00:00:00Z`);
  while (cur.getTime() <= endDate.getTime()) {
    const dayKey = cur.toISOString().slice(0, 10);
    const dayOfWeek = cur.getUTCDay(); // 0=Sunday..6=Saturday
    if (weeklyOffDays.includes(dayOfWeek)) set.add(dayKey);
    cur.setUTCDate(cur.getUTCDate() + 1);
  }

  applyHolidayOverrides(set, overrideResult.rows);
  return set;
}

function parseYmd(ymdStr) {
  const [y, m, d] = String(ymdStr).slice(0, 10).split('-').map(Number);
  return { y, m, d };
}

/**
 * Attendance summary for a date range (used for weekly payroll).
 * - Holidays/weekly-offs are treated as *paid* (count as presentDays) so they do not reduce salary.
 * - Weekly payroll uses no paid-leave adjustment by default (paidLeaveDaysAllowed = 0).
 */
async function getAttendanceSummaryForRange(companyId, employeeId, startDateStr, endDateStr, options = {}) {
  const {
    treatHolidayAdjacentAbsenceAsWorking = false,
    asOfDate = null,
    disablePaidLeave = true,
    holidayCountAsPresent = true,
  } = options;

  const client = await pool.connect();
  try {
    const startStr = String(startDateStr).slice(0, 10);
    const endStr = String(endDateStr).slice(0, 10);
    const lastDateToConsider = asOfDate ? String(asOfDate).slice(0, 10) : endStr;

    const shift = await getShiftForEmployee(client, companyId, employeeId);

    const companyPlRangeResult = await client.query(
      `SELECT paid_leave_forfeit_if_absence_gt, shifts_compact_ui FROM companies WHERE id = $1`,
      [companyId]
    );
    const plForfeitIfAbsenceGtRange = companyPlRangeResult.rows[0]?.paid_leave_forfeit_if_absence_gt;
    const shiftsCompactUi = companyPlRangeResult.rows[0]?.shifts_compact_ui === true;

    const needOvernightRange =
      shiftConfigHasOvernight(shift) &&
      (shift.attendanceMode === 'shift_based' || shift.attendanceMode === 'hours_based');
    const rangeStart = needOvernightRange ? addDays(startStr, -1) : startStr;
    const rangeEnd = needOvernightRange ? addDays(endStr, 1) : endStr;

    const [logsResult, holidaySet] = await Promise.all([
      client.query(
        `SELECT punch_time, punch_type, device_id
         FROM attendance_logs
         WHERE company_id = $1
           AND employee_id = $2
           AND ${sqlPunchLocalDate(getActiveCompanyTimezone())} >= $3::date
           AND ${sqlPunchLocalDate(getActiveCompanyTimezone())} <= $4::date
         ORDER BY punch_time ASC`,
        [companyId, employeeId, rangeStart, rangeEnd]
      ),
      getHolidayDatesForRange(companyId, startStr, endStr, shift.weeklyOffDays),
    ]);

    // Build logs by attendance day key
    const logsByDay = new Map();
    for (const row of logsResult.rows) {
      const punchTime = new Date(row.punch_time);
      let key;
      if (shiftsCompactUi && shift.attendanceMode === 'hours_based') {
        key = attributedCompactHoursBasedDateStr(punchTime, shift);
      } else if (
        shift.isOvernightClock &&
        (shift.attendanceMode === 'shift_based' || shift.attendanceMode === 'hours_based')
      ) {
        key = attributedShiftStartDateStr(punchTime, shift);
      } else {
        key = ymdFromDate(punchTime);
      }
      if (key < startStr || key > endStr) continue;
      if (!logsByDay.has(key)) logsByDay.set(key, []);
      logsByDay.get(key).push({
        punchTime,
        punchType: String(row.punch_type || '').toLowerCase(),
        deviceId: row.device_id || null,
      });
    }

    // Count working days (non-holidays) up to lastDateToConsider.
    let workingDays = 0;
    let presentDays = 0;
    let presentWorkingDays = 0;
    let totalLateMs = 0;
    let totalLunchOverMs = 0;
    let lateDays = 0;
    let lunchOverDays = 0;
    let halfDayDays = 0;
    let totalOvertimeMs = 0;
    let overtimeDays = 0;
    let overtimeQualifiedDays = 0;
    const breakOverstayAcc = new Map();
    let rawAbsenceHours = 0;

    const presentDayKeys = new Set();
    const firstHalfPresentKeys = new Set();
    const secondHalfPresentKeys = new Set();
    const dayDetails = [];

    // Iterate day-by-day across the range (inclusive)
    let cur = new Date(`${startStr}T00:00:00Z`);
    const endConsider = new Date(`${lastDateToConsider}T00:00:00Z`);
    while (cur.getTime() <= endConsider.getTime()) {
      const dayKey = cur.toISOString().slice(0, 10);
      const dayShift = applyShiftConfigForDate(shift, dayKey);
      const isHoliday = holidaySet.has(dayKey);
      const dayLogs = logsByDay.get(dayKey) || [];

      if (shift.attendanceMode === 'hours_based') {
        const required = Number(shift.requiredHoursPerDay || 8);

        // Holiday/weekly-off is paid: count as full-day present.
        if (holidayCountAsPresent && isHoliday) {
          presentDayKeys.add(dayKey);
          firstHalfPresentKeys.add(dayKey);
          secondHalfPresentKeys.add(dayKey);
          presentDays += 1;
          dayDetails.push(
            buildDayDetailRecord({
              date: dayKey,
              status: 'present',
              totalHoursInside: 0,
            })
          );
          cur.setUTCDate(cur.getUTCDate() + 1);
          continue;
        }

        if (!dayLogs.length) {
          dayDetails.push(
            buildDayDetailRecord({
              date: dayKey,
              status: isHoliday ? 'weekly_off' : 'absent',
              totalHoursInside: 0,
            })
          );
          if (!isHoliday) workingDays += 1;
          cur.setUTCDate(cur.getUTCDate() + 1);
          continue;
        }

        const sorted = normalizePayrollDayLogs(dayLogs);
        const hoursInside = computeHoursInsideForHoursBasedPayroll(sorted, dayShift, dayKey);
        const workedHoursCapped = Math.min(required, Math.max(0, Number(hoursInside || 0)));

        const presentFraction = required > 0 ? workedHoursCapped / required : 0;
        let statusLabel = 'absent';
        if (hoursInside >= required) {
          totalOvertimeMs += (hoursInside - required) * 60 * 60 * 1000;
        }
        if (hoursInside >= required) {
          statusLabel = 'present';
        } else if (presentFraction > 0) {
          statusLabel = 'half_day';
        }

        // Late detection (non-holiday only)
        let isLate = false;
        let minutesLate = 0;
        const firstInTime = sorted.find((l) => l.punchType === 'in')?.punchTime || null;
        if (firstInTime) {
          const { y, m, d } = parseYmd(dayKey);
          const shiftStartMs = getShiftStartMsForDate(
            y,
            m,
            d,
            dayShift.startHour,
            dayShift.startMinute
          );
          const allowedStartMs = shiftStartMs + dayShift.graceMs;
          if (firstInTime.getTime() > allowedStartMs) {
            isLate = true;
            const diffMs = firstInTime.getTime() - allowedStartMs;
            minutesLate = Math.round(diffMs / (60 * 1000));
            if (shouldCountLateDay(dayShift, minutesLate)) {
              totalLateMs += diffMs;
              lateDays += 1;
            }
          }
        }

        if (presentFraction > 0) {
          presentDayKeys.add(dayKey);
          addDayHalfPresence(firstHalfPresentKeys, secondHalfPresentKeys, dayKey, {
            present: true,
            halfDay: presentFraction > 0 && presentFraction < 1,
            sortedLogs: sorted,
            shift: dayShift,
          });
          presentDays += presentFraction;
          if (!isHoliday) {
            presentWorkingDays += presentFraction;
            if (presentFraction > 0 && presentFraction < 1) {
              halfDayDays += 1;
            }
          }
        } else if (!isHoliday) {
          // full absence => counted in effectiveWorkingDays - presentWorkingDays later
        }

        // Track workingDays for absence math (non-holidays only)
        if (!isHoliday) workingDays += 1;
        if (!isHoliday) {
          rawAbsenceHours += Math.max(0, required - workedHoursCapped);
        }

        dayDetails.push(
          buildDayDetailRecord({
            date: dayKey,
            status: statusLabel,
            sorted,
            firstInTime: firstInTime ? firstInTime.toISOString() : null,
            totalHoursInside: hoursInside,
            late: isLate,
            minutesLate,
          })
        );
      } else {
        // day_based / shift_based
        if (!isHoliday) workingDays += 1;

        if (holidayCountAsPresent && isHoliday && dayLogs.length === 0) {
          presentDayKeys.add(dayKey);
          firstHalfPresentKeys.add(dayKey);
          secondHalfPresentKeys.add(dayKey);
          presentDays += 1;
          dayDetails.push(
            buildDayDetailRecord({
              date: dayKey,
              status: 'present',
            })
          );
          cur.setUTCDate(cur.getUTCDate() + 1);
          continue;
        }

        if (!dayLogs.length) {
          dayDetails.push(
            buildDayDetailRecord({
              date: dayKey,
              status: isHoliday ? 'weekly_off' : 'absent',
            })
          );
          cur.setUTCDate(cur.getUTCDate() + 1);
          continue;
        }

        const sorted = normalizePayrollDayLogs(dayLogs);
        const logsForStatus = sorted.map((l) => ({
          punch_time: l.punchTime.toISOString(),
          punch_type: l.punchType,
        }));

        const status = computeDayStatus(logsForStatus, dayShift, dayKey);

        // If it's a holiday but status says absent (e.g. invalid punch pattern), still pay full day.
        const shouldCountPresent = status.present || (holidayCountAsPresent && isHoliday);
        if (!shouldCountPresent) {
          dayDetails.push(
            buildDayDetailRecord({
              date: dayKey,
              status: isHoliday ? 'weekly_off' : 'absent',
              sorted,
              late: Boolean(status.late && !isHoliday),
              minutesLate: !isHoliday ? Number(status.minutesLate || 0) : 0,
            })
          );
          cur.setUTCDate(cur.getUTCDate() + 1);
          continue;
        }

        const presentFraction = isHoliday ? 1 : status.halfDay ? 0.5 : 1;
        presentDayKeys.add(dayKey);
        addDayHalfPresence(firstHalfPresentKeys, secondHalfPresentKeys, dayKey, {
          present: true,
          halfDay: !isHoliday && Boolean(status.halfDay),
          sortedLogs: sorted,
          shift: dayShift,
        });
        presentDays += presentFraction;
        if (!isHoliday) {
          presentWorkingDays += presentFraction;
          if (status.halfDay) {
            halfDayDays += 1;
          }
        }

        if (status.overtimeHours && status.overtimeHours > 0) {
          totalOvertimeMs += status.overtimeHours * 60 * 60 * 1000;
          overtimeDays += 1;
          overtimeQualifiedDays += shiftFractionDayCount(shift, status.overtimeHours);
        }
        accumulateBreakOverstay(breakOverstayAcc, status);

        if (status.late && !isHoliday) {
          const { y, m, d } = parseYmd(dayKey);
          const shiftStartMs = getShiftStartMsForDate(
            y,
            m,
            d,
            dayShift.startHour,
            dayShift.startMinute
          );
          const allowedStartMs = shiftStartMs + dayShift.graceMs;
          const firstInTime = sorted.find((l) => l.punchType === 'in')?.punchTime || null;
          if (firstInTime) {
            const lateMs = Math.max(0, firstInTime.getTime() - allowedStartMs);
            const minutesLate = Math.round(lateMs / 60000);
            if (shouldCountLateDay(dayShift, minutesLate)) {
              totalLateMs += lateMs;
              lateDays += 1;
            }
          }
        }

        if (status.lunchOverMinutes && status.lunchOverMinutes > 0) {
          totalLunchOverMs += status.lunchOverMinutes * 60 * 1000;
          lunchOverDays += 1;
        }

        dayDetails.push(
          buildDayDetailRecord({
            date: dayKey,
            status: status.present ? (status.halfDay ? 'half_day' : 'present') : 'present',
            sorted,
            firstInTime: status.firstInTime ? status.firstInTime.toISOString() : null,
            lastOutTime: status.lastOutTime ? status.lastOutTime.toISOString() : null,
            late: Boolean(status.late),
            minutesLate: status.minutesLate ?? 0,
          })
        );
      }

      cur.setUTCDate(cur.getUTCDate() + 1);
    }

    const adjacentHolidayAbsentKeys =
      treatHolidayAdjacentAbsenceAsWorking && holidaySet.size > 0
        ? getAdjacentHolidayAbsentKeys(
            holidaySet,
            { firstHalfPresentKeys, secondHalfPresentKeys },
            startStr,
            lastDateToConsider
          )
        : new Set();
    let effectiveWorkingDays = workingDays;
    if (adjacentHolidayAbsentKeys.size > 0) {
      effectiveWorkingDays = workingDays + adjacentHolidayAbsentKeys.size;
      markAdjacentWeeklyOffsAbsent(dayDetails, adjacentHolidayAbsentKeys);
    }

    let rawAbsenceDays = Math.max(0, effectiveWorkingDays - presentWorkingDays);
    let paidLeaveDaysAllowed = disablePaidLeave
      ? 0
      : effectivePaidLeaveDaysAllowed(shift.paidLeaveDays, rawAbsenceDays, plForfeitIfAbsenceGtRange);
    let paidLeaveUsed = disablePaidLeave ? 0 : Math.min(paidLeaveDaysAllowed, rawAbsenceDays);
    let absenceDays = Math.max(0, rawAbsenceDays - paidLeaveUsed);
    if (shift.attendanceMode === 'hours_based' && disablePaidLeave !== true) {
      const required = Number(shift.requiredHoursPerDay || 8);
      const rawAbsenceDaysByHours = required > 0 ? rawAbsenceHours / required : 0;
      paidLeaveDaysAllowed = effectivePaidLeaveDaysAllowed(
        shift.paidLeaveDays,
        rawAbsenceDaysByHours,
        plForfeitIfAbsenceGtRange
      );
      const paidLeaveHoursAllowed = Math.max(0, paidLeaveDaysAllowed * required);
      const paidLeaveHoursUsed = Math.min(paidLeaveHoursAllowed, rawAbsenceHours);
      paidLeaveUsed = required > 0 ? paidLeaveHoursUsed / required : 0;
      absenceDays = required > 0 ? Math.max(0, rawAbsenceHours - paidLeaveHoursUsed) / required : 0;
      rawAbsenceDays = rawAbsenceDaysByHours;
    }
    const unusedPaidLeaveDaysRaw = Math.max(
      0,
      Number(paidLeaveDaysAllowed || 0) - Number(paidLeaveUsed || 0)
    );
    const unusedPaidLeaveHoursRaw = Math.max(
      0,
      unusedPaidLeaveDaysRaw *
        (shift.attendanceMode === 'hours_based'
          ? Number(shift.requiredHoursPerDay || 8)
          : 24)
    );
    const unusedPaidLeaveDays = Number(unusedPaidLeaveDaysRaw.toFixed(2));
    const unusedPaidLeaveHours = Number(unusedPaidLeaveHoursRaw.toFixed(2));
    const unusedPaidLeaveMinutes = Math.round(unusedPaidLeaveHoursRaw * 60);

    const overtimeHours = totalOvertimeMs / (60 * 60 * 1000);
    const overtimeMinutes = Math.round(overtimeHours * 60);
    const lateMinutes = totalLateMs / (60 * 1000);
    const lunchOverMinutes = totalLunchOverMs / (60 * 1000);

    const daysInRange = (() => {
      const a = new Date(`${startStr}T00:00:00Z`).getTime();
      const b = new Date(`${lastDateToConsider}T00:00:00Z`).getTime();
      const diffDays = Math.round((b - a) / (24 * 60 * 60 * 1000));
      return diffDays + 1;
    })();

    const rangeSummary = withPayRuleSummaryFields({
      daysInRange,
      workingDaysUpToDate: lastDateToConsider,
      workingDays,
      effectiveWorkingDays,
      presentDays,
      presentWorkingDays,
      overtimeHours,
      lateMinutes,
      lunchOverMinutes,
      lateDays,
      lunchOverDays,
      halfDayDays,
      lateDeductionMinutes: shift.lateDeductionMinutes,
      lateDeductionAmount: shift.lateDeductionAmount,
      lunchOverDeductionMinutes: shift.lunchOverDeductionMinutes,
      lunchOverDeductionAmount: shift.lunchOverDeductionAmount,
      noLeaveIncentiveFromShift: disablePaidLeave ? 0 : shift.noLeaveIncentive,
      paidLeaveDaysAllowed,
      paidLeaveUsed,
      unusedPaidLeaveDays,
      unusedPaidLeaveHours,
      unusedPaidLeaveMinutes,
      rawAbsenceDays,
      rawAbsenceHours,
      absenceDays,
      attendanceMode: shift.attendanceMode || 'day_based',
      requiredHoursPerDay: shift.requiredHoursPerDay || 8,
      dayDetails,
    }, shift, {
      overtimeDays,
      overtimeMinutes,
      overtimeQualifiedDays,
      breakOverstay: Array.from(breakOverstayAcc.values()),
    });
    const overridesMap = await loadOverridesMap(
      client,
      companyId,
      employeeId,
      startStr,
      endStr
    );
    return applyAttendanceOverridesToSummary(
      rangeSummary,
      overridesMap,
      holidaySet,
      shift,
      plForfeitIfAbsenceGtRange,
      { disablePaidLeave }
    );
  } finally {
    client.release();
  }
}

function getWeekEndDate(weekStartDateStr) {
  return addDays(String(weekStartDateStr).slice(0, 10), 6);
}

function getDaysInMonth(year, month1to12) {
  return new Date(year, month1to12, 0).getDate(); // month1to12: 1=Jan..12=Dec
}

function resolveStatutoryDeductions(payrollRules, employee, { earnedBasic = 0, grossSalary = 0, asOfDate } = {}) {
  return payrollRules.resolveStatutoryDeductions(employee, { earnedBasic, grossSalary, asOfDate });
}

function computeOtherAllowance(employee, summary, options = {}) {
  const monthly = Number(employee.other_allowance || 0);
  if (monthly <= 0) return 0;

  const presentWorkingDays = Number(summary.presentWorkingDays ?? 0);
  const workingDays = Number(summary.workingDays ?? 0);

  if (options.isMonthComplete === true) {
    return monthly;
  }
  if (options.isMonthComplete === false && workingDays > 0) {
    return Math.round((monthly * presentWorkingDays / workingDays) * 100) / 100;
  }

  const daysInMonth = Number(options.daysInMonth || 0);
  if (daysInMonth > 0 && presentWorkingDays > 0) {
    return Math.round((monthly / daysInMonth) * presentWorkingDays * 100) / 100;
  }
  return 0;
}

async function computePayrollWageBasesForRange(
  companyId,
  employeeId,
  employee,
  rangeStart,
  rangeEnd,
  payrollOptions = {}
) {
  const {
    includeOvertime = true,
    treatHolidayAdjacentAbsenceAsWorking = false,
    asOfDate = null,
  } = payrollOptions;

  const { y, m } = parseYmd(rangeStart);
  const basicSalary = Number(employee.basic_salary || 0);
  const daysInMonth = getDaysInMonth(y, m);
  const salaryType = String(employee.salary_type || 'monthly').toLowerCase();
  const dailyRate =
    salaryType === 'per_day'
      ? basicSalary
      : daysInMonth > 0
        ? basicSalary / daysInMonth
        : 0;

  const summary = await getAttendanceSummaryForRange(companyId, employeeId, rangeStart, rangeEnd, {
    treatHolidayAdjacentAbsenceAsWorking,
    asOfDate,
    disablePaidLeave: true,
    holidayCountAsPresent: true,
  });

  const shiftClient = await pool.connect();
  let shiftConfig;
  try {
    shiftConfig = await getShiftForEmployee(shiftClient, companyId, employeeId);
  } finally {
    shiftClient.release();
  }

  const shiftHoursForRate =
    summary.attendanceMode === 'hours_based'
      ? Number(summary.requiredHoursPerDay || 8)
      : Number(shiftConfig.shiftMs || 0) / (60 * 60 * 1000);

  const overtimePay = resolveOvertimePay({
    includeOvertime,
    shiftConfig,
    summary,
    dailyRate,
    shiftHours: shiftHoursForRate,
  });
  const travelAllowance =
    Number(employee.daily_travel_allowance || 0) * (summary.presentWorkingDays ?? 0);
  const otherAllowance = computeOtherAllowance(employee, summary, { daysInMonth });

  const earnedBasic =
    salaryType === 'per_day'
      ? dailyRate * (summary.presentWorkingDays ?? 0)
      : dailyRate * (summary.presentDays ?? 0);

  const grossSalary = earnedBasic + overtimePay + travelAllowance + otherAllowance;

  return { earnedBasic, grossSalary };
}

/**
 * Generate weekly payroll for one employee (Sun–Sat).
 */
async function generateWeeklyPayroll(
  companyId,
  employeeId,
  weekStartDateStr,
  payrollOptions = {}
) {
  const {
    includeOvertime = true,
    treatHolidayAdjacentAbsenceAsWorking = false,
    allowedBranchIds = null,
    apply_salary_advances: applySalaryAdvancesRaw = true,
    apply_advance_repayments: applyAdvanceRepaymentsRaw = true,
    deferKeys = null,
    defer_keys: deferKeysSnake = null,
  } = payrollOptions;

  const applySalaryAdvances = applySalaryAdvancesRaw !== false;
  const applyAdvanceRepayments = applyAdvanceRepaymentsRaw !== false;

  return withCompanyIdTimezone(companyId, async () => {
  const payrollRules = await getPayrollRulesForCompanyId(companyId);
  const weekStart = String(weekStartDateStr).slice(0, 10);
  const weekEnd = getWeekEndDate(weekStart);

  const { y: endYear, m: endMonth } = parseYmd(weekEnd);
  const monthLastDay = getDaysInMonth(endYear, endMonth);
  const monthLastDayStr = `${endYear}-${String(endMonth).padStart(2, '0')}-${String(monthLastDay).padStart(2, '0')}`;
  const shouldDeductStatutory =
    payrollRules.supportsStatutoryDeductions &&
    payrollRules.shouldDeductStatutoryForWeek(weekEnd, monthLastDayStr);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const employeeResult = await client.query(
      `SELECT id, basic_salary, status, daily_travel_allowance, other_allowance,
              esi_amount, esi_mode, esi_percent, pf_amount, pf_mode, pf_percent, salary_type,
              join_date, contract_type, gender, week_off_day
       FROM employees
       WHERE company_id = $1 AND id = $2`,
      [companyId, employeeId]
    );

    if (employeeResult.rowCount === 0) {
      throw new AppError('Employee not found for this company', 404);
    }

    const employee = employeeResult.rows[0];

    await assertEmployeePayrollScope(companyId, employeeId, allowedBranchIds);

    if (employee.status !== 'active') {
      const existingWeek = await client.query(
        `SELECT id
         FROM weekly_payroll_records
         WHERE company_id = $1 AND employee_id = $2 AND week_start_date = $3`,
        [companyId, employeeId, weekStart]
      );
      if (existingWeek.rowCount === 0) {
        throw new AppError('Cannot generate payroll for inactive employee', 400);
      }
    }

    const todayStr = todayYmd();
    const isCurrentWeek = todayStr >= weekStart && todayStr <= weekEnd;
    const asOfDate = isCurrentWeek ? todayStr : null;

    const { y: startYear, m: startMonth } = parseYmd(weekStart);
    const basicSalary = Number(employee.basic_salary || 0);
    const daysInStartMonth = getDaysInMonth(startYear, startMonth);
    const salaryType = String(employee.salary_type || 'monthly').toLowerCase();
    const dailyRate =
      salaryType === 'per_day'
        ? basicSalary
        : daysInStartMonth > 0
          ? basicSalary / daysInStartMonth
          : 0;
    const hourlyRate = dailyRate / 8;

    const summary = await getAttendanceSummaryForRange(companyId, employeeId, weekStart, weekEnd, {
      treatHolidayAdjacentAbsenceAsWorking,
      asOfDate,
      disablePaidLeave: true,
      holidayCountAsPresent: true,
    });

    const shiftConfig = await getShiftForEmployee(client, companyId, employeeId);

    const shiftHoursForRate =
      summary.attendanceMode === 'hours_based'
        ? Number(summary.requiredHoursPerDay || 8)
        : Number(shiftConfig.shiftMs || 0) / (60 * 60 * 1000);

    const overtimePay = resolveOvertimePay({
      includeOvertime,
      shiftConfig,
      summary,
      dailyRate,
      shiftHours: shiftHoursForRate,
    });
    const dailyTravelAllowance = Number(employee.daily_travel_allowance || 0);
    const travelAllowance = dailyTravelAllowance * (summary.presentWorkingDays ?? 0);
    const otherAllowance = computeOtherAllowance(employee, summary, {
      daysInMonth: daysInStartMonth,
    });

    // Weekly payroll ignores paid leave and incentives.
    const earnedBasic =
      salaryType === 'per_day'
        ? dailyRate * (summary.presentWorkingDays ?? 0)
        : dailyRate * (summary.presentDays ?? 0);

    let absenceDeduction = 0;
    if (salaryType !== 'per_day' && summary.attendanceMode === 'hours_based') {
      absenceDeduction = dailyRate * (summary.absenceDays || 0);
    }

    const lateDeduction = resolveLateDeduction(summary, summary.flexibleHoursMode);
    const overstay = resolveOverstayAmounts(summary);
    const lunchOverDeduction = overstay.lunchOverDeduction;
    const otherBreakOverDeduction = overstay.otherBreakOverDeduction;

    let grossSalary = earnedBasic + overtimePay + travelAllowance + otherAllowance;
    let statutoryEarnedBasic = earnedBasic;
    let statutoryGross = grossSalary;
    if (
      shouldDeductStatutory &&
      (normalizeMode(employee.esi_mode) === 'percentage' ||
        normalizeMode(employee.pf_mode) === 'percentage')
    ) {
      const monthStart = `${endYear}-${String(endMonth).padStart(2, '0')}-01`;
      const monthBases = await computePayrollWageBasesForRange(
        companyId,
        employeeId,
        employee,
        monthStart,
        weekEnd,
        {
          includeOvertime,
          treatHolidayAdjacentAbsenceAsWorking,
          asOfDate,
        }
      );
      statutoryEarnedBasic = monthBases.earnedBasic;
      statutoryGross = monthBases.grossSalary;
    }
    const { esiDeduction, pfDeduction, gratuityAccrual = 0, gratuityEstimate = 0 } = shouldDeductStatutory
      ? resolveStatutoryDeductions(payrollRules, employee, {
          earnedBasic: statutoryEarnedBasic,
          grossSalary: statutoryGross,
          asOfDate: weekEnd,
        })
      : { esiDeduction: 0, pfDeduction: 0, gratuityAccrual: 0, gratuityEstimate: 0 };
    let deductions = absenceDeduction + lateDeduction + lunchOverDeduction + otherBreakOverDeduction + esiDeduction + pfDeduction;

    const salaryAdvanceBase = applySalaryAdvances
      ? await getAdvanceForEmployeeMonth(companyId, employeeId, endYear, endMonth)
      : 0;

    const repaymentRowsResult = applyAdvanceRepayments
      ? await client.query(
          `SELECT
             r.id,
             r.loan_id,
             r.repayment_amount,
             r.status,
             r.collected_via
           FROM employee_advance_repayments r
           INNER JOIN employee_advance_loans l
             ON l.id = r.loan_id
            AND l.company_id = r.company_id
           WHERE r.company_id = $1
             AND r.employee_id = $2
             AND r.year = $3
             AND r.month = $4
             AND r.status IN ('pending', 'deducted')
             AND l.status IN ('active', 'on_hold', 'cleared')
           ORDER BY r.id ASC`,
          [companyId, employeeId, endYear, endMonth]
        )
      : { rows: [] };

    const repaymentRows = repaymentRowsResult.rows || [];
    const pendingRepaymentRows = repaymentRows.filter((row) => row.status === 'pending');
    const monthRepaymentAdvance = applyAdvanceRepayments
      ? payrollCollectedAdvanceTotal(repaymentRows)
      : 0;

    const salaryAdvance = salaryAdvanceBase + monthRepaymentAdvance;

    let netSalary = grossSalary - deductions - salaryAdvance;

    const sabariWeek = await settleSriSabari(client, {
      companyId,
      employee,
      rangeStart: weekStart,
      rangeEnd: weekEnd,
      asOfDate,
      deferKeys: deferKeys || deferKeysSnake || [],
    });
    if (sabariWeek) {
      const statutory = shouldDeductStatutory
        ? resolveStatutoryDeductions(payrollRules, employee, {
            earnedBasic: sabariWeek.hourlyPay,
            grossSalary: sabariWeek.grossSalary,
            asOfDate: weekEnd,
          })
        : { esiDeduction: 0, pfDeduction: 0 };
      const merged = mergeSriSabariTotals({ salaryAdvance }, sabariWeek, statutory);
      grossSalary = merged.grossSalary;
      deductions = merged.deductions;
      netSalary = merged.netSalary;
      sabariWeek.breakdown.esiDeduction = merged.esiDeduction;
      sabariWeek.breakdown.pfDeduction = merged.pfDeduction;
    }

    const weeklyOvertimeHoursBillable = sabariWeek
      ? sabariWeek.overtimeHours
      : shiftConfig.allowOvertime
      ? Number(summary.overtimeHours || 0)
      : 0;

    const insertResult = await client.query(
      `INSERT INTO weekly_payroll_records (
         company_id,
         employee_id,
         week_start_date,
         week_end_date,
         total_days,
         present_days,
         absence_days,
         overtime_hours,
         gross_salary,
         deductions,
         salary_advance,
         no_leave_incentive,
         net_salary
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (company_id, employee_id, week_start_date)
       DO UPDATE SET
         week_end_date = EXCLUDED.week_end_date,
         total_days = EXCLUDED.total_days,
         present_days = EXCLUDED.present_days,
         absence_days = EXCLUDED.absence_days,
         overtime_hours = EXCLUDED.overtime_hours,
         gross_salary = EXCLUDED.gross_salary,
         deductions = EXCLUDED.deductions,
         salary_advance = EXCLUDED.salary_advance,
         no_leave_incentive = EXCLUDED.no_leave_incentive,
         net_salary = EXCLUDED.net_salary,
         generated_at = NOW()
       RETURNING *`,
      [
        companyId,
        employeeId,
        weekStart,
        weekEnd,
        summary.daysInRange,
        sabariWeek ? sabariWeek.presentDays : summary.presentDays,
        sabariWeek ? sabariWeek.absentDays : summary.absenceDays,
        weeklyOvertimeHoursBillable,
        grossSalary,
        deductions,
        salaryAdvance,
        0,
        netSalary
      ]
    );

    if (applyAdvanceRepayments) {
      for (const repayment of pendingRepaymentRows) {
        await markRepaymentDeducted(
          companyId,
          repayment.loan_id,
          endYear,
          endMonth,
          Number(repayment.repayment_amount || 0),
          { client }
        );
      }
    }

    if (sabariWeek) {
      await saveRuleBreakdown(client, 'weekly_payroll_records', insertResult.rows[0].id, sabariWeek.breakdown);
      await finalizeSriSabariCarry(client, companyId, employeeId, sabariWeek, {
        kind: 'weekly',
        payrollId: insertResult.rows[0].id,
        originPeriod: weekStart,
      });
      insertResult.rows[0].rule_breakdown = sabariWeek.breakdown;
    }

    await client.query('COMMIT');

    return {
      summary,
      payroll: insertResult.rows[0],
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  });
}

async function generateWeeklyPayrollForAllActive(companyId, weekStartDateStr, payrollOptions = {}) {
  return withCompanyIdTimezone(companyId, async () => {
  const {
    allowedBranchIds = null,
    ...rest
  } = payrollOptions || {};

  const weekStart = String(weekStartDateStr).slice(0, 10);
  const client = await pool.connect();
  let employeeIds = [];
  try {
    if (allowedBranchIds != null && allowedBranchIds.length === 0) {
      employeeIds = [];
    } else if (allowedBranchIds != null) {
      const result = await client.query(
        `SELECT e.id
         FROM employees e
         WHERE e.company_id = $1
           AND e.payroll_frequency = 'weekly'
           AND e.branch_id = ANY($2::bigint[])
           AND (
             e.status = 'active'
             OR EXISTS (
               SELECT 1
               FROM weekly_payroll_records w
               WHERE w.company_id = e.company_id
                 AND w.employee_id = e.id
                 AND w.week_start_date = $3
             )
           )
         ORDER BY e.id`,
        [companyId, allowedBranchIds, weekStart]
      );
      employeeIds = result.rows.map((r) => r.id);
    } else {
      const result = await client.query(
        `SELECT e.id
         FROM employees e
         WHERE e.company_id = $1
           AND e.payroll_frequency = 'weekly'
           AND (
             e.status = 'active'
             OR EXISTS (
               SELECT 1
               FROM weekly_payroll_records w
               WHERE w.company_id = e.company_id
                 AND w.employee_id = e.id
                 AND w.week_start_date = $2
             )
           )
         ORDER BY e.id`,
        [companyId, weekStart]
      );
      employeeIds = result.rows.map((r) => r.id);
    }
  } finally {
    client.release();
  }

  const results = [];
  const errors = [];
  const options = { ...rest, allowedBranchIds };
  for (const employeeId of employeeIds) {
    try {
      const result = await generateWeeklyPayroll(companyId, employeeId, weekStart, options);
      results.push({ employee_id: employeeId, payroll_id: result.payroll?.id });
    } catch (err) {
      errors.push({ employee_id: employeeId, message: err.message || 'Failed to generate weekly payroll' });
    }
  }

  return {
    generated: results.length,
    failed: errors.length,
    results,
    errors,
  };
  });
}

/**
 * List weekly payroll records (Sun–Sat) with optional filters + pagination.
 */
async function listWeeklyPayrollRecords(
  companyId,
  {
    week_start_date: weekStartDate,
    page = 1,
    limit = 20,
    employee_id: employeeId,
    allowedBranchIds = null,
  } = {}
) {
  const pageNum = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(100, Math.max(1, Number(limit) || 20));
  const offset = (pageNum - 1) * limitNum;

  if (allowedBranchIds != null && allowedBranchIds.length === 0) {
    return { data: [], page: pageNum, limit: limitNum, total: 0 };
  }

  const conditions = ['w.company_id = $1'];
  const params = [companyId];
  let paramIndex = 2;

  if (weekStartDate != null && weekStartDate !== '') {
    conditions.push(`w.week_start_date = $${paramIndex}`);
    params.push(String(weekStartDate).slice(0, 10));
    paramIndex += 1;
  }

  if (employeeId != null && employeeId !== '') {
    conditions.push(`w.employee_id = $${paramIndex}`);
    params.push(Number(employeeId));
    paramIndex += 1;
  }

  const bf = employeeBranchFilterSql(allowedBranchIds, paramIndex, 'e.branch_id');
  if (bf.clause) {
    conditions.push(bf.clause.replace(/^ AND /, ''));
  }
  params.push(...bf.params);
  paramIndex = bf.nextIndex;

  const whereClause = conditions.join(' AND ');

  const countResult = await pool.query(
    `SELECT COUNT(*) AS total
     FROM weekly_payroll_records w
     INNER JOIN employees e ON e.id = w.employee_id AND e.company_id = w.company_id
     WHERE ${whereClause}`,
    params
  );
  const total = Number(countResult.rows[0]?.total || 0);

  const listResult = await pool.query(
    `SELECT
       w.id,
       w.company_id,
       w.employee_id,
       w.week_start_date,
       w.week_end_date,
       w.total_days,
       w.present_days,
       w.absence_days,
       w.overtime_hours,
       w.gross_salary,
       w.deductions,
       w.salary_advance,
       w.no_leave_incentive,
       w.net_salary,
       w.generated_at,
       e.name AS employee_name,
       e.employee_code AS employee_code,
       e.branch_id AS branch_id,
       b.name AS branch_name,
       (SELECT COALESCE(SUM(r.repayment_amount), 0)
        FROM employee_advance_repayments r
        WHERE r.company_id = w.company_id
          AND r.employee_id = w.employee_id
          AND r.year = EXTRACT(YEAR FROM w.week_end_date)::int
          AND r.month = EXTRACT(MONTH FROM w.week_end_date)::int
          AND r.status = 'pending') AS pending_loan_repayment,
       (SELECT COALESCE(SUM(r.repayment_amount), 0)
        FROM employee_advance_repayments r
        WHERE r.company_id = w.company_id
          AND r.employee_id = w.employee_id
          AND r.year = EXTRACT(YEAR FROM w.week_end_date)::int
          AND r.month = EXTRACT(MONTH FROM w.week_end_date)::int
          AND r.status = 'deducted'
          AND COALESCE(r.collected_via, 'payroll') = 'payroll') AS deducted_loan_repayment,
       (SELECT COALESCE(
          json_agg(
            json_build_object(
              'id', r.id,
              'loan_id', r.loan_id,
              'repayment_amount', r.repayment_amount,
              'outstanding_balance', l.outstanding_balance,
              'loan_amount', l.loan_amount
            )
            ORDER BY l.loan_date ASC, r.id ASC
          ),
          '[]'::json
        )
        FROM employee_advance_repayments r
        INNER JOIN employee_advance_loans l
          ON l.id = r.loan_id AND l.company_id = r.company_id
        WHERE r.company_id = w.company_id
          AND r.employee_id = w.employee_id
          AND r.year = EXTRACT(YEAR FROM w.week_end_date)::int
          AND r.month = EXTRACT(MONTH FROM w.week_end_date)::int
          AND r.status = 'pending') AS pending_loan_repayments,
       (SELECT COALESCE(SUM(
          CASE
            WHEN l.monthly_installment > 0
              THEN LEAST(l.monthly_installment, l.outstanding_balance)
            ELSE l.outstanding_balance
          END
        ), 0)
        FROM employee_advance_loans l
        WHERE l.company_id = w.company_id
          AND l.employee_id = w.employee_id
          AND l.status IN ('active', 'on_hold')
          AND l.outstanding_balance > 0
          AND l.loan_date <= w.week_end_date) AS active_loan_deduction,
       (SELECT COALESCE(a.amount, 0)
        FROM employee_advances a
        WHERE a.company_id = w.company_id
          AND a.employee_id = w.employee_id
          AND a.year = EXTRACT(YEAR FROM w.week_end_date)::int
          AND a.month = EXTRACT(MONTH FROM w.week_end_date)::int) AS manual_advance_amount,
       (SELECT a.note
        FROM employee_advances a
        WHERE a.company_id = w.company_id
          AND a.employee_id = w.employee_id
          AND a.year = EXTRACT(YEAR FROM w.week_end_date)::int
          AND a.month = EXTRACT(MONTH FROM w.week_end_date)::int) AS manual_advance_note,
       COALESCE((
         SELECT SUM(sp.amount)
         FROM employee_salary_payments sp
         WHERE sp.weekly_payroll_record_id = w.id
       ), 0) AS total_paid,
       w.net_salary - COALESCE((
         SELECT SUM(sp.amount)
         FROM employee_salary_payments sp
         WHERE sp.weekly_payroll_record_id = w.id
       ), 0) AS balance_due,
       CASE
         WHEN COALESCE((
           SELECT SUM(sp.amount)
           FROM employee_salary_payments sp
           WHERE sp.weekly_payroll_record_id = w.id
         ), 0) <= 0 THEN 'unpaid'
         WHEN COALESCE((
           SELECT SUM(sp.amount)
           FROM employee_salary_payments sp
           WHERE sp.weekly_payroll_record_id = w.id
         ), 0) < w.net_salary THEN 'partial'
         ELSE 'paid'
       END AS payment_status
     FROM weekly_payroll_records w
     INNER JOIN employees e ON e.id = w.employee_id AND e.company_id = w.company_id
     LEFT JOIN branches b ON b.id = e.branch_id AND b.company_id = e.company_id
     WHERE ${whereClause}
     ORDER BY w.week_start_date DESC, e.name ASC
     LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
    [...params, limitNum, offset]
  );

  return {
    data: listResult.rows,
    page: pageNum,
    limit: limitNum,
    total,
  };
}

/**
 * Older Sri Sabari payslips stored the totals without the day-by-day working.
 * Attach that working for display. Saved salary amounts stay as they were.
 */
function sabariExplanationNeedsRefresh(sabari) {
  const days = sabari?.explanation?.days;
  if (!Array.isArray(days)) return true;
  return days.some((day) => day.lastPunch === undefined || day.insideMinutes == null);
}

function sabariExplanationNeedsPunchLines(sabari) {
  const days = sabari?.explanation?.days;
  if (!Array.isArray(days) || days.length === 0) return false;
  return days.some((day) => !Array.isArray(day.punches) || !Array.isArray(day.manualPunches));
}

async function withSabariExplanation(companyId, employee, sabari, range) {
  if (!sabari || sabari.error) return sabari;
  const refresh = sabariExplanationNeedsRefresh(sabari);
  const punches = sabariExplanationNeedsPunchLines(sabari);
  if (!refresh && !punches) return sabari;
  try {
    const live = await settleSriSabari(pool, {
      companyId,
      employee,
      rangeStart: range.rangeStart,
      rangeEnd: range.rangeEnd,
      asOfDate: range.asOfDate ?? null,
      deferKeys: [],
    });
    if (!live?.breakdown?.explanation) return sabari;
    if (refresh) return { ...sabari, explanation: live.breakdown.explanation };
    const byDate = new Map(
      (live.breakdown.explanation.days || []).map((day) => [
        day.date,
        { punches: day.punches || [], manualPunches: day.manualPunches || [] },
      ])
    );
    return {
      ...sabari,
      explanation: {
        ...sabari.explanation,
        days: sabari.explanation.days.map((day) => {
          const liveDay = byDate.get(day.date);
          return {
            ...day,
            punches: liveDay?.punches || [],
            manualPunches: liveDay?.manualPunches || [],
          };
        }),
      },
    };
  } catch {
    return sabari;
  }
}

/**
 * Get weekly payroll breakdown for one employee for one week.
 * Used by weekly breakdown modal (no DB writes).
 */
async function getWeeklyPayrollBreakdown(
  companyId,
  employeeId,
  weekStartDateStr,
  options = {}
) {
  const {
    includeOvertime = true,
    treatHolidayAdjacentAbsenceAsWorking = false,
    allowedBranchIds = null,
  } = options;

  await assertEmployeePayrollScope(companyId, employeeId, allowedBranchIds);

  const payrollRules = await getPayrollRulesForCompanyId(companyId);
  const weekStart = String(weekStartDateStr).slice(0, 10);
  const weekEnd = getWeekEndDate(weekStart);
  const { y: startYear, m: startMonth } = parseYmd(weekStart);
  const { y: endYear, m: endMonth } = parseYmd(weekEnd);

  const weekPayrollRowResult = await pool.query(
    `SELECT *
     FROM weekly_payroll_records
     WHERE company_id = $1 AND employee_id = $2 AND week_start_date = $3`,
    [companyId, employeeId, weekStart]
  );
  if (weekPayrollRowResult.rowCount === 0) {
    throw new AppError('Weekly payroll record not found', 404);
  }
  const weekPayrollRow = weekPayrollRowResult.rows[0];

  const todayStr = todayYmd();
  const isCurrentWeek = todayStr >= weekStart && todayStr <= weekEnd;
  const asOfDate = isCurrentWeek ? todayStr : null;
  const isWeekComplete = !isCurrentWeek || todayStr >= weekEnd;

  const employeeResult = await pool.query(
    `SELECT id, name, employee_code, basic_salary, status, daily_travel_allowance, other_allowance,
            esi_amount, esi_mode, esi_percent, pf_amount, pf_mode, pf_percent, salary_type,
            join_date, contract_type, gender, week_off_day
     FROM employees
     WHERE company_id = $1 AND id = $2`,
    [companyId, employeeId]
  );
  if (employeeResult.rowCount === 0) {
    throw new AppError('Employee not found for this company', 404);
  }
  const employee = employeeResult.rows[0];

  const shiftSummary = await getAttendanceSummaryForRange(companyId, employeeId, weekStart, weekEnd, {
    treatHolidayAdjacentAbsenceAsWorking,
    asOfDate,
    disablePaidLeave: true,
    holidayCountAsPresent: true,
  });

  const daysInStartMonth = getDaysInMonth(startYear, startMonth);
  const basicSalary = Number(employee.basic_salary || 0);
  const salaryType = String(employee.salary_type || 'monthly').toLowerCase();
  const dailyRate =
    salaryType === 'per_day'
      ? basicSalary
      : daysInStartMonth > 0
        ? basicSalary / daysInStartMonth
        : 0;
  const hourlyRate = dailyRate / 8;

  const shiftClient = await pool.connect();
  let shiftConfig;
  try {
    shiftConfig = await getShiftForEmployee(shiftClient, companyId, employeeId);
  } finally {
    shiftClient.release();
  }
  const shiftHoursForRate =
    shiftSummary.attendanceMode === 'hours_based'
      ? Number(shiftSummary.requiredHoursPerDay || 8)
      : Number(shiftConfig.shiftMs || 0) / (60 * 60 * 1000);

  const overtimePay = resolveOvertimePay({
    includeOvertime,
    shiftConfig,
    summary: shiftSummary,
    dailyRate,
    shiftHours: shiftHoursForRate,
  });
  const weeklyOvertimeHoursBillable = shiftConfig.allowOvertime
    ? Number(shiftSummary.overtimeHours || 0)
    : 0;
  const travelAllowance =
    Number(employee.daily_travel_allowance || 0) * (shiftSummary.presentWorkingDays ?? 0);
  const otherAllowance = computeOtherAllowance(employee, shiftSummary, {
    daysInMonth: getDaysInMonth(endYear, endMonth),
  });

  const earnedBasic =
    salaryType === 'per_day'
      ? dailyRate * (shiftSummary.presentWorkingDays ?? 0)
      : dailyRate * (shiftSummary.presentDays ?? 0);

  let absenceDeduction = 0;
  if (salaryType !== 'per_day' && shiftSummary.attendanceMode === 'hours_based') {
    absenceDeduction = dailyRate * (shiftSummary.absenceDays || 0);
  }

  const lateDeduction = resolveLateDeduction(shiftSummary, shiftSummary.flexibleHoursMode);
  const overstay = resolveOverstayAmounts(shiftSummary);
  const lunchOverDeduction = overstay.lunchOverDeduction;
  const otherBreakOverDeduction = overstay.otherBreakOverDeduction;

  const monthLastDay = getDaysInMonth(endYear, endMonth);
  const monthLastDayStr = `${endYear}-${String(endMonth).padStart(2, '0')}-${String(monthLastDay).padStart(2, '0')}`;
  const shouldDeductStatutory =
    payrollRules.supportsStatutoryDeductions &&
    payrollRules.shouldDeductStatutoryForWeek(weekEnd, monthLastDayStr);
  const grossSalary = earnedBasic + overtimePay + travelAllowance + otherAllowance;
  let statutoryEarnedBasic = earnedBasic;
  let statutoryGross = grossSalary;
  if (
    shouldDeductStatutory &&
    (normalizeMode(employee.esi_mode) === 'percentage' ||
      normalizeMode(employee.pf_mode) === 'percentage')
  ) {
    const monthStart = `${endYear}-${String(endMonth).padStart(2, '0')}-01`;
    const monthBases = await computePayrollWageBasesForRange(
      companyId,
      employeeId,
      employee,
      monthStart,
      weekEnd,
      {
        includeOvertime,
        treatHolidayAdjacentAbsenceAsWorking,
        asOfDate,
      }
    );
    statutoryEarnedBasic = monthBases.earnedBasic;
    statutoryGross = monthBases.grossSalary;
  }
  const { esiDeduction, pfDeduction, gratuityAccrual = 0, gratuityEstimate = 0 } = shouldDeductStatutory
    ? resolveStatutoryDeductions(payrollRules, employee, {
        earnedBasic: statutoryEarnedBasic,
        grossSalary: statutoryGross,
        asOfDate: weekEnd,
      })
    : payrollRules.supportsGratuityAccrual
      ? resolveStatutoryDeductions(payrollRules, employee, {
          earnedBasic,
          grossSalary,
          asOfDate: weekEnd,
        })
      : { esiDeduction: 0, pfDeduction: 0, gratuityAccrual: 0, gratuityEstimate: 0 };

  const totalDeductions = absenceDeduction + lateDeduction + lunchOverDeduction + otherBreakOverDeduction + esiDeduction + pfDeduction;

  // Weekly payroll records currently don't store permission allocation/offset fields,
  // so for payslip breakdown we show permission offset as zero.
  // (Monthly breakdown uses the permission offset calculation.)
  const permissionHoursAllocated = 0;
  const permissionMinutesUsed = 0;
  const permissionOffsetAmount = 0;

  const pendingAdvanceBalanceResult = await pool.query(
    `SELECT COALESCE(SUM(outstanding_balance), 0) AS balance
     FROM employee_advance_loans
     WHERE company_id = $1
       AND employee_id = $2
       AND status IN ('active', 'on_hold')`,
    [companyId, employeeId]
  );
  const pendingAdvanceBalance = Number(pendingAdvanceBalanceResult.rows[0]?.balance || 0);

  const salaryAdvance = Number(weekPayrollRow.salary_advance || 0);
  const netSalary = Number(weekPayrollRow.net_salary || 0);
  const companyProfile = await getCompanyProfileForPayslip(companyId);
  const sabari = await withSabariExplanation(companyId, employee, weekPayrollRow.rule_breakdown || null, {
    rangeStart: weekStart,
    rangeEnd: weekEnd,
    asOfDate,
  });

  return {
    sabari,
    company: companyProfile,
    employee: {
      id: employee.id,
      name: employee.name,
      employee_code: employee.employee_code,
      basic_salary: basicSalary,
    },
    period: { week_start_date: weekStart, week_end_date: weekEnd },
    attendance: {
      workingDaysUpToDate: shiftSummary.workingDaysUpToDate,
      workingDays: shiftSummary.workingDays,
      daysInRange: shiftSummary.daysInRange,
      presentDays: shiftSummary.presentDays,
      presentWorkingDays: shiftSummary.presentWorkingDays,
      absenceDays: shiftSummary.absenceDays,
      overtimeHours: weeklyOvertimeHoursBillable,
      overtimeHoursRaw: Number(shiftSummary.overtimeHours || 0),
      allowOvertime: Boolean(shiftConfig.allowOvertime),
      lateMinutes: shiftSummary.lateMinutes,
      lunchOverMinutes: shiftSummary.lunchOverMinutes,
      lateDays: shiftSummary.lateDays,
      lunchOverDays: shiftSummary.lunchOverDays,
      halfDayDays: shiftSummary.halfDayDays,
      attendanceMode: shiftSummary.attendanceMode,
      requiredHoursPerDay: shiftSummary.requiredHoursPerDay,
      dayDetails: shiftSummary.dayDetails,
    },
    breakdown: {
      isWeekComplete,
      basicSalary: earnedBasic,
      overtimePay,
      overtimeRatePerHour: Number(shiftConfig.overtimeRatePerHour || 0),
      allowOvertime: Boolean(shiftConfig.allowOvertime),
      travelAllowance,
      otherAllowance,
      noLeaveIncentive: 0,
      presentWorkingDays: shiftSummary.presentWorkingDays,
      grossSalary: sabari && !sabari.error ? Number(weekPayrollRow.gross_salary || 0) : grossSalary,
      absenceDeduction: sabari && !sabari.error ? Number(sabari.absenceDeduction || 0) : absenceDeduction,
      lateDeduction: sabari && !sabari.error ? Number(sabari.lateDeduction || 0) : lateDeduction,
      lunchOverDeduction,
      ...payRuleBreakdownFields(shiftSummary, overstay),
      esiDeduction,
      pfDeduction,
      gratuityAccrual,
      gratuityEstimate,
      permissionHoursAllocated,
      permissionMinutesUsed,
      permissionOffsetAmount,
      totalDeductions: sabari && !sabari.error ? Number(weekPayrollRow.deductions || 0) : totalDeductions,
      salaryAdvance,
      pendingAdvanceBalance,
      netSalary,
    },
    advance_repayments: [],
  };
}

/**
 * Parse request fields (aliases) into service-friendly flags.
 */

/**
 * @param {Object} [payrollOptions]
 * @param {boolean} [payrollOptions.includeOvertime=true] - If false, overtime is not added to gross.
 * @param {boolean} [payrollOptions.treatHolidayAdjacentAbsenceAsWorking=false] - If true, holidays adjacent to an absent day count as working (extra absence).
 */
async function generateMonthlyPayroll(companyId, employeeId, year, month, payrollOptions = {}) {
  const {
    includeOvertime = true,
    treatHolidayAdjacentAbsenceAsWorking = false,
    apply_advance_repayments: applyAdvanceRepaymentsRaw = true,
    noLeaveIncentive = undefined,
    encashUnusedPaidLeave = false,
    allowedBranchIds = null,
    deferKeys = null,
    defer_keys: deferKeysSnake = null,
  } = payrollOptions;
  const applyAdvanceRepayments = applyAdvanceRepaymentsRaw !== false;

  return withCompanyIdTimezone(companyId, async () => {
  const payrollRules = await getPayrollRulesForCompanyId(companyId);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const employeeResult = await client.query(
      `SELECT id, basic_salary, status, join_date, daily_travel_allowance, other_allowance,
              esi_amount, esi_mode, esi_percent, pf_amount, pf_mode, pf_percent,
              payroll_frequency, salary_type, permission_hours_override, contract_type,
              gender, week_off_day
       FROM employees
       WHERE company_id = $1 AND id = $2`,
      [companyId, employeeId]
    );

    if (employeeResult.rowCount === 0) {
      throw new AppError('Employee not found for this company', 404);
    }

    const employee = employeeResult.rows[0];

    await assertEmployeePayrollScope(companyId, employeeId, allowedBranchIds);

    if (employee.status !== 'active') {
      const existingMonth = await client.query(
        `SELECT id
         FROM payroll_records
         WHERE company_id = $1 AND employee_id = $2 AND year = $3 AND month = $4`,
        [companyId, employeeId, year, month]
      );
      if (existingMonth.rowCount === 0) {
        throw new AppError('Cannot generate payroll for inactive employee', 400);
      }
    }

    if (String(employee.payroll_frequency || 'monthly').toLowerCase() !== 'monthly') {
      throw new AppError('This employee is configured for weekly payroll', 400);
    }

    const todayStr = todayYmd();
    const [ty, tm, td] = todayStr.split('-').map(Number);
    const isCurrentMonth = year === ty && month === tm;
    const asOfDate = isCurrentMonth ? todayStr : null;
    const summary = await getAttendanceSummary(companyId, employeeId, year, month, {
      treatHolidayAdjacentAbsenceAsWorking,
      asOfDate,
    });
    const shiftConfig = await getShiftForEmployee(client, companyId, employeeId);

    const basicSalary = Number(employee.basic_salary || 0);
    const daysInMonth = summary.daysInMonth || 30;
    const salaryType = String(employee.salary_type || 'monthly').toLowerCase();
    const dailyRate =
      salaryType === 'per_day'
        ? basicSalary
        : daysInMonth > 0
          ? basicSalary / daysInMonth
          : 0;

    // Money conversions from "hours" should use the shift's configured duration:
    // - day_based / shift_based: use configured shift duration (start_time -> end_time)
    // - hours_based: use required_hours_per_day
    const shiftHoursForHourlyConversion =
      summary.attendanceMode === 'hours_based'
        ? Number(summary.requiredHoursPerDay || 8)
        : Number(shiftConfig.shiftMs || 0) / (60 * 60 * 1000);
    const hourlyRate =
      shiftHoursForHourlyConversion > 0 ? dailyRate / shiftHoursForHourlyConversion : dailyRate / 8;
    const workDayHoursForPermission =
      shiftHoursForHourlyConversion > 0 ? shiftHoursForHourlyConversion : 8;

    const lastDayOfMonth = new Date(year, month, 0).getDate();
    const isMonthComplete = !isCurrentMonth || td >= lastDayOfMonth;

    const allowOvertime = Boolean(shiftConfig.allowOvertime);
    let overtimeHoursBillable = allowOvertime ? Number(summary.overtimeHours || 0) : 0;
    let overtimePay = resolveOvertimePay({
      includeOvertime,
      shiftConfig,
      summary,
      dailyRate,
      shiftHours: shiftHoursForHourlyConversion,
    });
    const presentWorkingDays = summary.presentWorkingDays ?? 0;
    const dailyTravelAllowance = Number(employee.daily_travel_allowance || 0);
    const travelAllowance = dailyTravelAllowance * presentWorkingDays;
    const otherAllowance = computeOtherAllowance(employee, summary, {
      isMonthComplete,
      daysInMonth,
    });

    const paidLeaveDaysAllowed = isMonthComplete ? Number(summary.paidLeaveDaysAllowed || 0) : 0;
    const paidLeaveUsed = isMonthComplete ? Number(summary.paidLeaveUsed || 0) : 0;
    const absenceDaysForPayroll = isMonthComplete
      ? Number(summary.absenceDays || 0)
      : Number(summary.rawAbsenceDays || summary.absenceDays || 0);
    const { unusedPaidLeaveDays, paidLeaveEncashmentAmount } =
      computePaidLeaveEncashment({
        enabled: encashUnusedPaidLeave,
        isMonthComplete,
        paidLeaveDaysAllowed,
        paidLeaveUsed,
        dailyRate,
      });

    let earnedBasic = 0;
    let absenceDeduction = 0;
    if (salaryType === 'per_day') {
      if (isMonthComplete) {
        earnedBasic = dailyRate * Number(summary.workingDaysInMonth || summary.workingDays || 0);
        absenceDeduction = dailyRate * Number(summary.absenceDays || 0);
      } else {
        // Pay only for present working days up to `asOfDate`.
        earnedBasic = dailyRate * Number(summary.presentWorkingDays || 0);
        absenceDeduction = 0;
      }
    } else {
      const computed = computeMonthlyBaseAndAbsence({
        isMonthComplete,
        attendanceMode: summary.attendanceMode,
        basicSalary,
        dailyRate,
        presentDays: summary.presentDays,
        paidLeaveDaysAllowed,
        paidLeaveUsed,
        absenceDays: absenceDaysForPayroll,
      });
      earnedBasic = computed.earnedBasic;
      absenceDeduction = computed.absenceDeduction;
    }

    const lateDeduction = resolveLateDeduction(summary, summary.flexibleHoursMode);
    const overstay = resolveOverstayAmounts(summary);
    const lunchOverDeduction = overstay.lunchOverDeduction;
    const otherBreakOverDeduction = overstay.otherBreakOverDeduction;

    let grossSalary = earnedBasic + overtimePay + travelAllowance + otherAllowance + paidLeaveEncashmentAmount;
    const monthLastDay = summary.daysInMonth || getDaysInMonth(year, month);
    const gratuityAsOf =
      asOfDate || `${year}-${String(month).padStart(2, '0')}-${String(monthLastDay).padStart(2, '0')}`;
    const { esiDeduction, pfDeduction, gratuityAccrual = 0, gratuityEstimate = 0 } =
      resolveStatutoryDeductions(payrollRules, employee, {
        earnedBasic,
        grossSalary,
        asOfDate: gratuityAsOf,
      });
    const deductionsBeforePermission = absenceDeduction + lateDeduction + lunchOverDeduction + otherBreakOverDeduction + esiDeduction + pfDeduction;
    const effectivePermissionHours =
      employee.permission_hours_override != null
        ? Number(employee.permission_hours_override || 0)
        : Number(shiftConfig.monthlyPermissionHours || 0);
    const permissionOffset =
      summary.flexibleHoursMode || !isMonthComplete
        ? { allocatedHours: 0, usedMinutes: 0, offsetAmount: 0 }
        : computePermissionOffset({
          allocatedHours: effectivePermissionHours,
          lateMinutes: summary.lateMinutes,
          absenceDays: absenceDaysForPayroll,
          hourlyRate,
          deductionsBeforeOffset: deductionsBeforePermission,
          workDayHoursForPermission,
        });
    let deductions = deductionsBeforePermission - permissionOffset.offsetAmount;
    const oldSalaryAdvance = await getAdvanceForEmployeeMonth(companyId, employeeId, year, month);
    const repaymentRowsResult = applyAdvanceRepayments
      ? await client.query(
          `SELECT
             r.id,
             r.loan_id,
             r.repayment_amount,
             r.status,
             r.collected_via
           FROM employee_advance_repayments r
           INNER JOIN employee_advance_loans l
             ON l.id = r.loan_id
            AND l.company_id = r.company_id
           WHERE r.company_id = $1
             AND r.employee_id = $2
             AND r.year = $3
             AND r.month = $4
             AND r.status IN ('pending', 'deducted')
             AND l.status IN ('active', 'on_hold', 'cleared')
           ORDER BY r.id ASC`,
          [companyId, employeeId, year, month]
        )
      : { rows: [] };
    const repaymentRows = repaymentRowsResult.rows;
    const pendingRepaymentRows = repaymentRows.filter((row) => row.status === 'pending');
    const monthRepaymentAdvance = applyAdvanceRepayments
      ? payrollCollectedAdvanceTotal(repaymentRows)
      : 0;
    const salaryAdvance = oldSalaryAdvance + monthRepaymentAdvance;
    const shiftIncentive = Number(summary.noLeaveIncentiveFromShift || 0);
    const hasManualNoLeaveIncentive =
      noLeaveIncentive !== undefined && noLeaveIncentive !== null;
    const manualNoLeaveIncentive = hasManualNoLeaveIncentive
      ? Math.max(0, Number(noLeaveIncentive) || 0)
      : 0;
    // Explicit manual value (including 0) overrides shift policy.
    const effectiveNoLeaveIncentive = hasManualNoLeaveIncentive
      ? manualNoLeaveIncentive
      : shiftIncentive;
    /** No unpaid absence days after applying shift paid leave (fractional-safe). */
    let noLeaveIncentiveAmount =
      effectiveNoLeaveIncentive > 0 &&
      isMonthComplete &&
      Number(absenceDaysForPayroll || 0) <= 1e-6
        ? effectiveNoLeaveIncentive
        : 0;
    let netSalary = grossSalary - deductions - salaryAdvance + noLeaveIncentiveAmount;

    const monthStartStr = `${year}-${String(month).padStart(2, '0')}-01`;
    const monthEndStr = `${year}-${String(month).padStart(2, '0')}-${String(lastDayOfMonth).padStart(2, '0')}`;
    const sabari = await settleSriSabari(client, {
      companyId,
      employee,
      rangeStart: monthStartStr,
      rangeEnd: monthEndStr,
      asOfDate,
      deferKeys: deferKeys || deferKeysSnake || [],
    });
    if (sabari) {
      const statutory = resolveStatutoryDeductions(payrollRules, employee, {
        earnedBasic: sabari.hourlyPay,
        grossSalary: sabari.grossSalary,
        asOfDate: gratuityAsOf,
      });
      const merged = mergeSriSabariTotals({ salaryAdvance }, sabari, statutory);
      overtimePay = merged.overtimePay;
      overtimeHoursBillable = merged.overtimeHours;
      grossSalary = merged.grossSalary;
      deductions = merged.deductions;
      noLeaveIncentiveAmount = merged.noLeaveIncentive;
      netSalary = merged.netSalary;
      summary.presentDays = merged.presentDays;
      summary.absenceDays = merged.absenceDays;
      permissionOffset.allocatedHours = 0;
      permissionOffset.usedMinutes = 0;
      permissionOffset.offsetAmount = 0;
      sabari.breakdown.esiDeduction = merged.esiDeduction;
      sabari.breakdown.pfDeduction = merged.pfDeduction;
    }

    const result = await client.query(
      `INSERT INTO payroll_records (
          company_id,
          employee_id,
          month,
          year,
          total_days,
          present_days,
          absence_days,
          overtime_hours,
          gross_salary,
          deductions,
          salary_advance,
          no_leave_incentive,
          treat_holiday_adjacent_absence_as_working,
          permission_hours_allocated,
          permission_minutes_used,
          permission_offset_amount,
          unused_paid_leave_days,
          paid_leave_encashment_amount,
          net_salary
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
       ON CONFLICT (company_id, employee_id, year, month)
       DO UPDATE SET
          total_days = EXCLUDED.total_days,
          present_days = EXCLUDED.present_days,
          absence_days = EXCLUDED.absence_days,
          overtime_hours = EXCLUDED.overtime_hours,
          gross_salary = EXCLUDED.gross_salary,
          deductions = EXCLUDED.deductions,
          salary_advance = EXCLUDED.salary_advance,
          no_leave_incentive = EXCLUDED.no_leave_incentive,
          treat_holiday_adjacent_absence_as_working = EXCLUDED.treat_holiday_adjacent_absence_as_working,
          permission_hours_allocated = EXCLUDED.permission_hours_allocated,
          permission_minutes_used = EXCLUDED.permission_minutes_used,
          permission_offset_amount = EXCLUDED.permission_offset_amount,
          unused_paid_leave_days = EXCLUDED.unused_paid_leave_days,
          paid_leave_encashment_amount = EXCLUDED.paid_leave_encashment_amount,
          net_salary = EXCLUDED.net_salary,
          generated_at = NOW()
       RETURNING *`,
      [
        companyId,
        employeeId,
        month,
        year,
        summary.daysInMonth,
        summary.presentDays,
        summary.absenceDays,
        overtimeHoursBillable,
        grossSalary,
        deductions,
        salaryAdvance,
        noLeaveIncentiveAmount,
        treatHolidayAdjacentAbsenceAsWorking,
        permissionOffset.allocatedHours,
        permissionOffset.usedMinutes,
        permissionOffset.offsetAmount,
        sabari ? 0 : unusedPaidLeaveDays,
        sabari ? 0 : paidLeaveEncashmentAmount,
        netSalary,
      ]
    );

    if (applyAdvanceRepayments) {
      for (const repayment of pendingRepaymentRows) {
        await markRepaymentDeducted(
          companyId,
          repayment.loan_id,
          year,
          month,
          Number(repayment.repayment_amount || 0),
          { client }
        );
      }
    }

    if (sabari) {
      await saveRuleBreakdown(client, 'payroll_records', result.rows[0].id, sabari.breakdown);
      await finalizeSriSabariCarry(client, companyId, employeeId, sabari, {
        kind: 'monthly',
        payrollId: result.rows[0].id,
        originPeriod: `${year}-${String(month).padStart(2, '0')}`,
      });
      result.rows[0].rule_breakdown = sabari.breakdown;
    }

    await client.query('COMMIT');

    return {
      summary,
      payroll: result.rows[0],
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  });
}

/**
 * Get full payroll breakdown for one employee for a month (no DB write).
 * Used for detail modal. Returns attendance summary and salary breakdown.
 */
async function getPayrollBreakdown(companyId, employeeId, year, month, options = {}) {
  const {
    includeOvertime = true,
    treatHolidayAdjacentAbsenceAsWorking = false,
    encashUnusedPaidLeave = false,
    allowedBranchIds = null,
  } = options;

  await assertEmployeePayrollScope(companyId, employeeId, allowedBranchIds);

  const payrollRules = await getPayrollRulesForCompanyId(companyId);

  const existingPayrollResult = await pool.query(
    `SELECT
       id,
       gross_salary,
       deductions,
       net_salary,
       total_days,
       present_days,
       absence_days,
       overtime_hours,
       treat_holiday_adjacent_absence_as_working,
       salary_advance,
       no_leave_incentive,
       permission_hours_allocated,
       permission_minutes_used,
       permission_offset_amount,
       unused_paid_leave_days,
       paid_leave_encashment_amount,
       generated_at,
       rule_breakdown
     FROM payroll_records
     WHERE company_id = $1 AND employee_id = $2 AND year = $3 AND month = $4`,
    [companyId, employeeId, year, month]
  );
  const payrollRecordSnap =
    existingPayrollResult.rowCount > 0 ? existingPayrollResult.rows[0] : null;
  const persistedTreatHoliday =
    payrollRecordSnap
      ? Boolean(payrollRecordSnap.treat_holiday_adjacent_absence_as_working)
      : false;
  const effectiveTreatHolidayAdjacentAbsenceAsWorking =
    options.treatHolidayAdjacentAbsenceAsWorking === true || persistedTreatHoliday;

  const todayStr = todayYmd();
  const [ty, tm, td] = todayStr.split('-').map(Number);
  const isCurrentMonth = year === ty && month === tm;
  const asOfDate = isCurrentMonth ? todayStr : null;

  const employeeResult = await pool.query(
    `SELECT id, name, employee_code, basic_salary, status, join_date, daily_travel_allowance, other_allowance,
            esi_amount, esi_mode, esi_percent, pf_amount, pf_mode, pf_percent,
            shift_id, salary_type, permission_hours_override, contract_type, gender, week_off_day
     FROM employees
     WHERE company_id = $1 AND id = $2`,
    [companyId, employeeId]
  );

  if (employeeResult.rowCount === 0) {
    throw new AppError('Employee not found for this company', 404);
  }

  const employee = employeeResult.rows[0];
  const shiftPermissionResult = await pool.query(
    `SELECT monthly_permission_hours
     FROM shifts
     WHERE company_id = $1 AND id = $2`,
    [companyId, employee.shift_id]
  );
  const shiftPermissionHours =
    shiftPermissionResult.rowCount > 0
      ? Number(shiftPermissionResult.rows[0].monthly_permission_hours || 0)
      : 0;
  const effectivePermissionHours =
    employee.permission_hours_override != null
      ? Number(employee.permission_hours_override || 0)
      : shiftPermissionHours;
  const summary = await getAttendanceSummary(companyId, employeeId, year, month, {
    treatHolidayAdjacentAbsenceAsWorking: effectiveTreatHolidayAdjacentAbsenceAsWorking,
    asOfDate,
  });

  const shiftConfig = await getShiftForEmployee(pool, companyId, employeeId);

  const basicSalary = Number(employee.basic_salary || 0);
  const daysInMonth = summary.daysInMonth || 30;
  const salaryType = String(employee.salary_type || 'monthly').toLowerCase();
  const dailyRate =
    salaryType === 'per_day'
      ? basicSalary
      : daysInMonth > 0
        ? basicSalary / daysInMonth
        : 0;

  // Money conversions from "hours" should use the shift's configured duration:
  // - day_based / shift_based: configured shift duration
  // - hours_based: required_hours_per_day
  const shiftHoursForHourlyConversion =
    summary.attendanceMode === 'hours_based'
      ? Number(summary.requiredHoursPerDay || 8)
      : Number(shiftConfig.shiftMs || 0) / (60 * 60 * 1000);
  const hourlyRate =
    shiftHoursForHourlyConversion > 0
      ? dailyRate / shiftHoursForHourlyConversion
      : dailyRate / 8;
  const workDayHoursForPermission =
    shiftHoursForHourlyConversion > 0 ? shiftHoursForHourlyConversion : 8;

  const lastDayOfMonth = new Date(year, month, 0).getDate();
  const isMonthComplete = !isCurrentMonth || td >= lastDayOfMonth;

  const allowOvertime = Boolean(shiftConfig.allowOvertime);
  const overtimeHoursBillable = allowOvertime ? Number(summary.overtimeHours || 0) : 0;
  const overtimePay = resolveOvertimePay({
    includeOvertime,
    shiftConfig,
    summary,
    dailyRate,
    shiftHours: shiftHoursForHourlyConversion,
  });
  const presentWorkingDays = summary.presentWorkingDays ?? 0;
  const dailyTravelAllowance = Number(employee.daily_travel_allowance || 0);
  const travelAllowance = dailyTravelAllowance * presentWorkingDays;
  const otherAllowance = computeOtherAllowance(employee, summary, {
    isMonthComplete,
    daysInMonth,
  });

  const paidLeaveDaysAllowed = isMonthComplete ? Number(summary.paidLeaveDaysAllowed || 0) : 0;
  const paidLeaveUsed = isMonthComplete ? Number(summary.paidLeaveUsed || 0) : 0;
  const absenceDaysForPayroll = isMonthComplete
    ? Number(summary.absenceDays || 0)
    : Number(summary.rawAbsenceDays || summary.absenceDays || 0);
  const { unusedPaidLeaveDays: unusedPaidLeaveDaysComputed, paidLeaveEncashmentAmount: paidLeaveEncashmentComputed } =
    computePaidLeaveEncashment({
      enabled: encashUnusedPaidLeave,
      isMonthComplete,
      paidLeaveDaysAllowed,
      paidLeaveUsed,
      dailyRate,
    });

  let earnedBasic = 0;
  let absenceDeduction = 0;
  if (salaryType === 'per_day') {
    if (isMonthComplete) {
      earnedBasic = dailyRate * Number(summary.workingDaysInMonth || summary.workingDays || 0);
      absenceDeduction = dailyRate * Number(summary.absenceDays || 0);
    } else {
      earnedBasic = dailyRate * Number(summary.presentWorkingDays || 0);
      absenceDeduction = 0;
    }
  } else {
    const computed = computeMonthlyBaseAndAbsence({
      isMonthComplete,
      attendanceMode: summary.attendanceMode,
      basicSalary,
      dailyRate,
      presentDays: summary.presentDays,
      paidLeaveDaysAllowed,
      paidLeaveUsed,
      absenceDays: absenceDaysForPayroll,
    });
    earnedBasic = computed.earnedBasic;
    absenceDeduction = computed.absenceDeduction;
  }

  const lateDeduction = resolveLateDeduction(summary, summary.flexibleHoursMode);
  const overstay = resolveOverstayAmounts(summary);
  const lunchOverDeduction = overstay.lunchOverDeduction;
  const otherBreakOverDeduction = overstay.otherBreakOverDeduction;

  const grossSalaryComputed = earnedBasic + overtimePay + travelAllowance + otherAllowance + paidLeaveEncashmentComputed;
  const monthLastDay = getDaysInMonth(year, month);
  const gratuityAsOf =
    asOfDate || `${year}-${String(month).padStart(2, '0')}-${String(monthLastDay).padStart(2, '0')}`;
  const { esiDeduction, pfDeduction, gratuityAccrual = 0, gratuityEstimate = 0 } =
    resolveStatutoryDeductions(payrollRules, employee, {
      earnedBasic,
      grossSalary: grossSalaryComputed,
      asOfDate: gratuityAsOf,
    });
  const deductionsBeforePermission = absenceDeduction + lateDeduction + lunchOverDeduction + otherBreakOverDeduction + esiDeduction + pfDeduction;
  const permissionOffsetComputed =
    summary.flexibleHoursMode || !isMonthComplete
      ? { allocatedHours: 0, usedMinutes: 0, offsetAmount: 0 }
      : computePermissionOffset({
          allocatedHours: effectivePermissionHours,
          lateMinutes: summary.lateMinutes,
          absenceDays: absenceDaysForPayroll,
          hourlyRate,
          deductionsBeforeOffset: deductionsBeforePermission,
          workDayHoursForPermission,
        });
  const permissionHoursAllocated =
    !isMonthComplete
      ? 0
      : payrollRecordSnap != null
      ? Number(payrollRecordSnap.permission_hours_allocated || 0)
      : permissionOffsetComputed.allocatedHours;
  const permissionMinutesUsed =
    !isMonthComplete
      ? 0
      : payrollRecordSnap != null
      ? Number(payrollRecordSnap.permission_minutes_used || 0)
      : permissionOffsetComputed.usedMinutes;
  const permissionOffsetAmount =
    !isMonthComplete
      ? 0
      : payrollRecordSnap != null
      ? Number(payrollRecordSnap.permission_offset_amount || 0)
      : permissionOffsetComputed.offsetAmount;
  const unusedPaidLeaveDays =
    payrollRecordSnap != null
      ? Number(payrollRecordSnap.unused_paid_leave_days || 0)
      : unusedPaidLeaveDaysComputed;
  const paidLeaveEncashmentAmount =
    payrollRecordSnap != null
      ? Number(payrollRecordSnap.paid_leave_encashment_amount || 0)
      : paidLeaveEncashmentComputed;
  let grossSalary = grossSalaryComputed;
  let totalDeductions = deductionsBeforePermission - permissionOffsetAmount;
  const oldSalaryAdvance = await getAdvanceForEmployeeMonth(companyId, employeeId, year, month);
  const advanceRepaymentsResult = await pool.query(
    `SELECT
       r.loan_id,
       r.status,
       r.repayment_amount AS this_month_deduction,
       r.collected_via,
       l.loan_amount AS original_loan_amount,
       l.loan_date,
       l.total_repaid AS total_repaid_so_far,
       GREATEST(ROUND((l.outstanding_balance - r.repayment_amount)::numeric, 2), 0) AS outstanding_balance_after
     FROM employee_advance_repayments r
     INNER JOIN employee_advance_loans l ON l.id = r.loan_id AND l.company_id = r.company_id
     WHERE r.company_id = $1
       AND r.employee_id = $2
       AND r.year = $3
       AND r.month = $4
       AND r.status IN ('pending', 'deducted')
     ORDER BY r.loan_id ASC`,
    [companyId, employeeId, year, month]
  );
  const advanceRepayments = advanceRepaymentsResult.rows
    .filter((row) => row.status === 'deducted' && (row.collected_via || 'payroll') === 'payroll')
    .map((row) => ({
    loan_id: row.loan_id,
    original_loan_amount: Number(row.original_loan_amount || 0),
    loan_date: row.loan_date,
    this_month_deduction: Number(row.this_month_deduction || 0),
    total_repaid_so_far: Number(row.total_repaid_so_far || 0),
    outstanding_balance_after: Number(row.outstanding_balance_after || 0),
  }));
  const deductedRepaymentTotal = advanceRepayments.reduce(
    (sum, row) => sum + Number(row.this_month_deduction || 0),
    0
  );
  const syncedSalaryAdvance = await computePayrollSalaryAdvanceFromComponents(
    pool,
    companyId,
    employeeId,
    year,
    month
  );
  const computedSalaryAdvance = oldSalaryAdvance + deductedRepaymentTotal;
  let salaryAdvance =
    payrollRecordSnap != null ? syncedSalaryAdvance : computedSalaryAdvance;
  const noLeaveIncentive =
    payrollRecordSnap != null
      ? Number(payrollRecordSnap.no_leave_incentive || 0)
      : 0;
  const pendingAdvanceBalanceResult = await pool.query(
    `SELECT COALESCE(SUM(outstanding_balance), 0) AS balance
     FROM employee_advance_loans
     WHERE company_id = $1
       AND employee_id = $2
       AND status IN ('active', 'on_hold')`,
    [companyId, employeeId]
  );
  const pendingAdvanceBalance = Number(pendingAdvanceBalanceResult.rows[0]?.balance || 0);
  /** When this month already has payroll_records, freeze numbers to match table + payout (live attendance only for illustration). */
  let payrollGeneratedAtIso = null;
  if (payrollRecordSnap != null) {
    payrollGeneratedAtIso = payrollRecordSnap.generated_at
      ? new Date(payrollRecordSnap.generated_at).toISOString()
      : null;

    grossSalary = Number(payrollRecordSnap.gross_salary ?? grossSalary);
    totalDeductions = Number(payrollRecordSnap.deductions ?? totalDeductions);

    const nonAbsentFixedDeductions =
      lateDeduction + lunchOverDeduction + otherBreakOverDeduction + esiDeduction + pfDeduction;
    absenceDeduction = Math.max(
      0,
      totalDeductions - nonAbsentFixedDeductions + permissionOffsetAmount
    );

    const recomputedDeductionsTotal =
      absenceDeduction + nonAbsentFixedDeductions - permissionOffsetAmount;
    const deductionsDrift = totalDeductions - recomputedDeductionsTotal;
    if (Math.abs(deductionsDrift) > 0.02) {
      absenceDeduction = Math.max(0, absenceDeduction + deductionsDrift);
      totalDeductions =
        absenceDeduction + nonAbsentFixedDeductions - permissionOffsetAmount;
      const fixDrift = Number(payrollRecordSnap.deductions ?? 0) - totalDeductions;
      if (Math.abs(fixDrift) > 0.02) {
        totalDeductions = Number(payrollRecordSnap.deductions);
        absenceDeduction = Math.max(
          0,
          totalDeductions - nonAbsentFixedDeductions + permissionOffsetAmount
        );
      }
    }
  }

  if (payrollRecordSnap != null) {
    const storedAdvance = Number(payrollRecordSnap.salary_advance || 0);
    const healedNet = computeNetSalaryFromPayrollRow(
      {
        gross_salary: grossSalary,
        deductions: totalDeductions,
        no_leave_incentive: noLeaveIncentive,
      },
      salaryAdvance
    );
    if (
      Math.abs(storedAdvance - salaryAdvance) > 0.01 ||
      Math.abs(Number(payrollRecordSnap.net_salary || 0) - healedNet) > 0.01
    ) {
      await pool.query(
        `UPDATE payroll_records
         SET salary_advance = $3,
             net_salary = $4
         WHERE company_id = $1 AND id = $2`,
        [companyId, payrollRecordSnap.id, salaryAdvance, healedNet]
      );
    }
  }

  const netSalary =
    payrollRecordSnap != null
      ? computeNetSalaryFromPayrollRow(
          {
            gross_salary: grossSalary,
            deductions: totalDeductions,
            no_leave_incentive: noLeaveIncentive,
          },
          salaryAdvance
        )
      : grossSalary - totalDeductions - salaryAdvance + noLeaveIncentive;

  const companyProfile = await getCompanyProfileForPayslip(companyId);
  let sabari = payrollRecordSnap?.rule_breakdown || null;
  if (!sabari) {
    const monthStartStr = `${year}-${String(month).padStart(2, '0')}-01`;
    const monthEndStr = `${year}-${String(month).padStart(2, '0')}-${String(summary.daysInMonth || lastDayOfMonth).padStart(2, '0')}`;
    try {
      const live = await settleSriSabari(pool, {
        companyId,
        employee,
        rangeStart: monthStartStr,
        rangeEnd: monthEndStr,
        asOfDate,
        deferKeys: [],
      });
      sabari = live ? live.breakdown : null;
    } catch (err) {
      if (err.statusCode) sabari = { error: err.message };
    }
  }
  if (sabari && !sabari.error) {
    const monthStartStr = `${year}-${String(month).padStart(2, '0')}-01`;
    const monthEndStr = `${year}-${String(month).padStart(2, '0')}-${String(summary.daysInMonth || lastDayOfMonth).padStart(2, '0')}`;
    sabari = await withSabariExplanation(companyId, employee, sabari, {
      rangeStart: monthStartStr,
      rangeEnd: monthEndStr,
      asOfDate,
    });
  }

  /** Attendance numbers shown on payslip: match payroll run when snapshot exists. */
  const presentDaysForDisplay =
    payrollRecordSnap != null
      ? Number(payrollRecordSnap.present_days ?? summary.presentDays)
      : summary.presentDays;
  const absenceDaysForDisplay =
    payrollRecordSnap != null
      ? Number(payrollRecordSnap.absence_days ?? summary.absenceDays)
      : summary.absenceDays;
  let overtimeBillableDisplay = overtimeHoursBillable;
  if (payrollRecordSnap != null) {
    overtimeBillableDisplay = allowOvertime
      ? Number(payrollRecordSnap.overtime_hours || 0)
      : 0;
  }

  return {
    sabari,
    company: companyProfile,
    employee: {
      id: employee.id,
      name: employee.name,
      employee_code: employee.employee_code,
      basic_salary: basicSalary,
    },
    period: { year, month },
    attendance: {
      workingDaysUpToDate: summary.workingDaysUpToDate,
      workingDays: summary.workingDays,
      daysInMonth: summary.daysInMonth,
      presentDays: presentDaysForDisplay,
      presentWorkingDays: summary.presentWorkingDays,
      absenceDays: absenceDaysForDisplay,
      overtimeHours: overtimeBillableDisplay,
      overtimeHoursRaw: Number(summary.overtimeHours || 0),
      allowOvertime,
      lateMinutes: summary.lateMinutes,
      lunchOverMinutes: summary.lunchOverMinutes,
      lateDays: summary.lateDays,
      lunchOverDays: summary.lunchOverDays,
      halfDayDays: summary.halfDayDays,
      attendanceMode: summary.attendanceMode,
      requiredHoursPerDay: summary.requiredHoursPerDay,
      flexibleHoursMode: summary.flexibleHoursMode === true,
      monthlyWorkedHours: summary.monthlyWorkedHours,
      monthlyRequiredHours: summary.monthlyRequiredHours,
      monthlyBalanceHours: summary.monthlyBalanceHours,
      treatHolidayAdjacentAbsenceAsWorking: effectiveTreatHolidayAdjacentAbsenceAsWorking,
      paidLeaveDaysAllowed: summary.paidLeaveDaysAllowed,
      paidLeaveUsed: summary.paidLeaveUsed,
      rawAbsenceDays: summary.rawAbsenceDays,
      dayDetails: summary.dayDetails,
      payrollFrozenToRecord: payrollRecordSnap != null,
      payrollGeneratedAt: payrollGeneratedAtIso,
      liveAttendanceNote:
        payrollRecordSnap != null
          ? 'Day-by-day punches reflect current attendance. Totals below match payroll run.'
          : null,
    },
    breakdown: {
      isMonthComplete,
      basicSalary: earnedBasic,
      overtimePay,
      allowOvertime,
      travelAllowance,
      otherAllowance,
      unusedPaidLeaveDays,
      paidLeaveEncashmentAmount,
      presentWorkingDays: summary.presentWorkingDays,
      grossSalary,
      absenceDeduction,
      lateDeduction,
      lunchOverDeduction,
      ...payRuleBreakdownFields(summary, overstay),
      esiDeduction,
      pfDeduction,
      gratuityAccrual,
      gratuityEstimate,
      permissionHoursAllocated,
      permissionMinutesUsed,
      permissionOffsetAmount,
      monthlyWorkedHours: summary.monthlyWorkedHours,
      monthlyRequiredHours: summary.monthlyRequiredHours,
      monthlyBalanceHours: summary.monthlyBalanceHours,
      totalDeductions,
      salaryAdvance,
      noLeaveIncentive,
      pendingAdvanceBalance,
      netSalary,
    },
    advance_repayments: advanceRepayments,
  };
}

/**
 * List payroll records with optional filters and pagination.
 * @returns { Promise<{ data: Array, page: number, limit: number, total: number }> }
 */
async function listPayrollRecords(
  companyId,
  {
    year,
    month,
    page = 1,
    limit = 20,
    employee_id: employeeId,
    allowedBranchIds = null,
  } = {}
) {
  const pageNum = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(100, Math.max(1, Number(limit) || 20));
  const offset = (pageNum - 1) * limitNum;

  if (allowedBranchIds != null && allowedBranchIds.length === 0) {
    return {
      data: [],
      page: pageNum,
      limit: limitNum,
      total: 0,
    };
  }

  if (year != null && year !== '' && month != null && month !== '') {
    await ensureDueRepaymentsForPayrollMonth(companyId, Number(year), Number(month));
  }

  const conditions = ['p.company_id = $1'];
  const params = [companyId];
  let paramIndex = 2;

  if (year != null && year !== '') {
    conditions.push(`p.year = $${paramIndex}`);
    params.push(Number(year));
    paramIndex += 1;
  }
  if (month != null && month !== '') {
    conditions.push(`p.month = $${paramIndex}`);
    params.push(Number(month));
    paramIndex += 1;
  }
  if (employeeId != null && employeeId !== '') {
    conditions.push(`p.employee_id = $${paramIndex}`);
    params.push(Number(employeeId));
    paramIndex += 1;
  }

  const bf = employeeBranchFilterSql(allowedBranchIds, paramIndex, 'e.branch_id');
  if (bf.clause) {
    conditions.push(bf.clause.replace(/^ AND /, ''));
  }
  params.push(...bf.params);
  paramIndex = bf.nextIndex;

  const whereClause = conditions.join(' AND ');

  const countResult = await pool.query(
    `SELECT COUNT(*) AS total
     FROM payroll_records p
     INNER JOIN employees e ON e.id = p.employee_id AND e.company_id = p.company_id
     WHERE ${whereClause}`,
    params
  );
  const total = Number(countResult.rows[0]?.total || 0);

  const listResult = await pool.query(
    `SELECT
        p.id,
        p.company_id,
        p.employee_id,
        p.year,
        p.month,
        p.total_days,
        p.present_days,
        p.absence_days,
        p.permission_hours_allocated,
        p.permission_minutes_used,
        p.permission_offset_amount,
        p.overtime_hours,
        p.gross_salary,
        p.deductions,
        p.salary_advance,
        p.no_leave_incentive,
        p.net_salary,
        p.generated_at,
        e.name AS employee_name,
        e.employee_code AS employee_code,
        e.branch_id AS branch_id,
        b.name AS branch_name,
        (SELECT COALESCE(SUM(r.repayment_amount), 0)
         FROM employee_advance_repayments r
         WHERE r.company_id = p.company_id
           AND r.employee_id = p.employee_id
           AND r.year = p.year
           AND r.month = p.month
           AND r.status = 'pending') AS pending_loan_repayment,
        (SELECT COALESCE(SUM(r.repayment_amount), 0)
         FROM employee_advance_repayments r
         WHERE r.company_id = p.company_id
           AND r.employee_id = p.employee_id
           AND r.year = p.year
           AND r.month = p.month
           AND r.status = 'deducted'
           AND COALESCE(r.collected_via, 'payroll') = 'payroll') AS deducted_loan_repayment,
        (SELECT COALESCE(
           json_agg(
             json_build_object(
               'id', r.id,
               'loan_id', r.loan_id,
               'repayment_amount', r.repayment_amount,
               'outstanding_balance', l.outstanding_balance,
               'loan_amount', l.loan_amount
             )
             ORDER BY l.loan_date ASC, r.id ASC
           ),
           '[]'::json
         )
         FROM employee_advance_repayments r
         INNER JOIN employee_advance_loans l
           ON l.id = r.loan_id AND l.company_id = r.company_id
         WHERE r.company_id = p.company_id
           AND r.employee_id = p.employee_id
           AND r.year = p.year
           AND r.month = p.month
           AND r.status = 'pending') AS pending_loan_repayments,
        (SELECT COALESCE(SUM(
           CASE
             WHEN l.monthly_installment > 0
               THEN LEAST(l.monthly_installment, l.outstanding_balance)
             ELSE l.outstanding_balance
           END
         ), 0)
         FROM employee_advance_loans l
         WHERE l.company_id = p.company_id
           AND l.employee_id = p.employee_id
           AND l.status IN ('active', 'on_hold')
           AND l.outstanding_balance > 0
           AND l.loan_date <= (MAKE_DATE(p.year, p.month, 1) + INTERVAL '1 month' - INTERVAL '1 day')::date) AS active_loan_deduction,
        (SELECT COALESCE(a.amount, 0)
         FROM employee_advances a
         WHERE a.company_id = p.company_id
           AND a.employee_id = p.employee_id
           AND a.year = p.year
           AND a.month = p.month) AS manual_advance_amount,
        (SELECT a.note
         FROM employee_advances a
         WHERE a.company_id = p.company_id
           AND a.employee_id = p.employee_id
           AND a.year = p.year
           AND a.month = p.month) AS manual_advance_note,
        COALESCE((
          SELECT SUM(sp.amount)
          FROM employee_salary_payments sp
          WHERE sp.payroll_record_id = p.id
        ), 0) AS total_paid,
        p.net_salary - COALESCE((
          SELECT SUM(sp.amount)
          FROM employee_salary_payments sp
          WHERE sp.payroll_record_id = p.id
        ), 0) AS balance_due,
        CASE
          WHEN COALESCE((
            SELECT SUM(sp.amount)
            FROM employee_salary_payments sp
            WHERE sp.payroll_record_id = p.id
          ), 0) <= 0 THEN 'unpaid'
          WHEN COALESCE((
            SELECT SUM(sp.amount)
            FROM employee_salary_payments sp
            WHERE sp.payroll_record_id = p.id
          ), 0) < p.net_salary THEN 'partial'
          ELSE 'paid'
        END AS payment_status
     FROM payroll_records p
     INNER JOIN employees e ON e.id = p.employee_id AND e.company_id = p.company_id
     LEFT JOIN branches b ON b.id = e.branch_id AND b.company_id = e.company_id
     WHERE ${whereClause}
     ORDER BY p.year DESC, p.month DESC, e.name ASC
     LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
    [...params, limitNum, offset]
  );

  return {
    data: listResult.rows,
    page: pageNum,
    limit: limitNum,
    total,
  };
}

/**
 * Generate payroll for all active employees for a given year/month.
 * @param {Object} [payrollOptions] - Same as generateMonthlyPayroll (includeOvertime, treatHolidayAdjacentAbsenceAsWorking).
 * @returns { Promise<{ generated: number, failed: number, results: Array, errors: Array }> }
 */
async function generateMonthlyPayrollForAllActive(companyId, year, month, payrollOptions = {}) {
  return withCompanyIdTimezone(companyId, async () => {
  const { noLeaveIncentive = 0, allowedBranchIds = null, ...rest } = payrollOptions;
  const client = await pool.connect();
  let employeeIds = [];
  try {
    if (allowedBranchIds != null && allowedBranchIds.length === 0) {
      employeeIds = [];
    } else if (allowedBranchIds != null) {
      const result = await client.query(
        `SELECT e.id
         FROM employees e
         WHERE e.company_id = $1
           AND e.payroll_frequency = 'monthly'
           AND e.branch_id = ANY($2::bigint[])
           AND (
             e.status = 'active'
             OR EXISTS (
               SELECT 1
               FROM payroll_records p
               WHERE p.company_id = e.company_id
                 AND p.employee_id = e.id
                 AND p.year = $3
                 AND p.month = $4
             )
           )
         ORDER BY e.id`,
        [companyId, allowedBranchIds, year, month]
      );
      employeeIds = result.rows.map((r) => r.id);
    } else {
      const result = await client.query(
        `SELECT e.id
         FROM employees e
         WHERE e.company_id = $1
           AND e.payroll_frequency = 'monthly'
           AND (
             e.status = 'active'
             OR EXISTS (
               SELECT 1
               FROM payroll_records p
               WHERE p.company_id = e.company_id
                 AND p.employee_id = e.id
                 AND p.year = $2
                 AND p.month = $3
             )
           )
         ORDER BY e.id`,
        [companyId, year, month]
      );
      employeeIds = result.rows.map((r) => r.id);
    }
  } finally {
    client.release();
  }

  const results = [];
  const errors = [];
  const options = { ...rest, noLeaveIncentive, allowedBranchIds };
  for (const employeeId of employeeIds) {
    try {
      const result = await generateMonthlyPayroll(companyId, employeeId, year, month, options);
      results.push({ employee_id: employeeId, payroll_id: result.payroll?.id });
    } catch (err) {
      errors.push({
        employee_id: employeeId,
        message: err.message || 'Failed to generate payroll',
      });
    }
  }

  return {
    generated: results.length,
    failed: errors.length,
    results,
    errors,
  };
  });
}

async function fetchLoanRepaymentsForPeriod(client, companyId, employeeId, year, month, status) {
  const result = await client.query(
    `SELECT
       r.id,
       r.loan_id,
       r.repayment_amount,
       r.status
     FROM employee_advance_repayments r
     INNER JOIN employee_advance_loans l
       ON l.id = r.loan_id
      AND l.company_id = r.company_id
     WHERE r.company_id = $1
       AND r.employee_id = $2
       AND r.year = $3
       AND r.month = $4
       AND r.status = $5
       AND ($5 <> 'deducted' OR COALESCE(r.collected_via, 'payroll') = 'payroll')
       AND l.status IN ('active', 'on_hold', 'cleared')
     ORDER BY r.id ASC`,
    [companyId, employeeId, Number(year), Number(month), status]
  );
  return result.rows;
}

function payrollCollectedAdvanceTotal(rows) {
  return (rows || []).reduce((sum, row) => {
    const amount = Number(row.repayment_amount || 0);
    if (row.status === 'pending') return sum + amount;
    if (row.status === 'deducted' && (row.collected_via || 'payroll') === 'payroll') return sum + amount;
    return sum;
  }, 0);
}

function computeNetSalaryFromPayrollRow(payroll, salaryAdvance) {
  return (
    Number(payroll.gross_salary || 0) -
    Number(payroll.deductions || 0) -
    Number(salaryAdvance || 0) +
    Number(payroll.no_leave_incentive || 0)
  );
}

async function computePayrollSalaryAdvanceFromComponents(
  client,
  companyId,
  employeeId,
  year,
  month
) {
  const manualAdvance = await getAdvanceForEmployeeMonth(companyId, employeeId, year, month);
  const deductedLoanTotal = await getDeductedLoanRepaymentTotal(
    client,
    companyId,
    employeeId,
    year,
    month
  );
  return Number(manualAdvance || 0) + Number(deductedLoanTotal || 0);
}

async function getDeductedLoanRepaymentTotal(client, companyId, employeeId, year, month) {
  const result = await client.query(
    `SELECT COALESCE(SUM(r.repayment_amount), 0) AS total
     FROM employee_advance_repayments r
     INNER JOIN employee_advance_loans l
       ON l.id = r.loan_id
      AND l.company_id = r.company_id
     WHERE r.company_id = $1
       AND r.employee_id = $2
       AND r.year = $3
       AND r.month = $4
       AND r.status = 'deducted'
       AND COALESCE(r.collected_via, 'payroll') = 'payroll'
       AND l.status IN ('active', 'on_hold', 'cleared')`,
    [companyId, employeeId, Number(year), Number(month)]
  );
  return Number(result.rows[0]?.total || 0);
}

async function upsertManualAdvanceInClient(
  client,
  companyId,
  employeeId,
  year,
  month,
  amount,
  note
) {
  const amountNum = Math.max(0, Number(amount) || 0);
  const noteStr = typeof note === 'string' ? note.trim() : null;
  const advanceDate = new Date().toISOString().slice(0, 10);

  if (amountNum <= 0) {
    await client.query(
      `DELETE FROM employee_advances
       WHERE company_id = $1
         AND employee_id = $2
         AND year = $3
         AND month = $4`,
      [companyId, employeeId, Number(year), Number(month)]
    );
    return 0;
  }

  await client.query(
    `INSERT INTO employee_advances (
       company_id,
       employee_id,
       year,
       month,
       amount,
       note,
       advance_date
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (company_id, employee_id, year, month)
     DO UPDATE SET
       amount = EXCLUDED.amount,
       note = EXCLUDED.note,
       advance_date = EXCLUDED.advance_date,
       updated_at = NOW()`,
    [companyId, employeeId, Number(year), Number(month), amountNum, noteStr || null, advanceDate]
  );
  return amountNum;
}

async function applyPayrollSalaryAdvance(
  client,
  tableName,
  companyId,
  payrollId,
  payroll,
  manualAdvance,
  deductedLoanTotal
) {
  const salaryAdvance = manualAdvance + deductedLoanTotal;
  const netSalary = computeNetSalaryFromPayrollRow(payroll, salaryAdvance);
  const updateResult = await client.query(
    `UPDATE ${tableName}
     SET salary_advance = $3,
         net_salary = $4
     WHERE company_id = $1 AND id = $2
     RETURNING *`,
    [companyId, Number(payrollId), salaryAdvance, netSalary]
  );
  return updateResult.rows[0];
}

/**
 * Toggle loan advance deduction on an existing monthly payroll record.
 * @param {boolean} deduct - true to deduct pending repayments; false to revert deducted repayments
 */
async function setMonthlyPayrollAdvanceDeduction(companyId, payrollId, deduct, options = {}) {
  const { allowedBranchIds = null } = options;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const payrollResult = await client.query(
      `SELECT p.*, e.branch_id
       FROM payroll_records p
       INNER JOIN employees e ON e.id = p.employee_id AND e.company_id = p.company_id
       WHERE p.company_id = $1 AND p.id = $2
       FOR UPDATE OF p`,
      [companyId, Number(payrollId)]
    );
    if (payrollResult.rowCount === 0) {
      throw new AppError('Payroll record not found', 404);
    }

    const payroll = payrollResult.rows[0];
    await assertEmployeePayrollScope(companyId, payroll.employee_id, allowedBranchIds);

    const year = Number(payroll.year);
    const month = Number(payroll.month);
    const employeeId = Number(payroll.employee_id);

    if (deduct) {
      await ensureDueRepaymentsForPayrollMonth(companyId, year, month, { client });
      await stageUnscheduledLoanDeduction(client, companyId, employeeId, year, month);
      const pendingRows = await fetchLoanRepaymentsForPeriod(
        client,
        companyId,
        employeeId,
        year,
        month,
        'pending'
      );
      for (const row of pendingRows) {
        await markRepaymentDeducted(
          companyId,
          row.loan_id,
          year,
          month,
          Number(row.repayment_amount || 0),
          { client, repaymentId: row.id }
        );
      }
      const salaryAdvance = await computePayrollSalaryAdvanceFromComponents(
        client,
        companyId,
        employeeId,
        year,
        month
      );
      const netSalary = computeNetSalaryFromPayrollRow(payroll, salaryAdvance);
      const updateResult = await client.query(
        `UPDATE payroll_records
         SET salary_advance = $3,
             net_salary = $4
         WHERE company_id = $1 AND id = $2
         RETURNING *`,
        [companyId, Number(payrollId), salaryAdvance, netSalary]
      );
      await client.query('COMMIT');
      return updateResult.rows[0];
    }

    const deductedRows = await fetchLoanRepaymentsForPeriod(
      client,
      companyId,
      employeeId,
      year,
      month,
      'deducted'
    );
    for (const row of deductedRows) {
      await revertRepaymentDeducted(companyId, row.id, { client });
    }
    const salaryAdvance = await computePayrollSalaryAdvanceFromComponents(
      client,
      companyId,
      employeeId,
      year,
      month
    );
    const netSalary = computeNetSalaryFromPayrollRow(payroll, salaryAdvance);
    const updateResult = await client.query(
      `UPDATE payroll_records
       SET salary_advance = $3,
           net_salary = $4
       WHERE company_id = $1 AND id = $2
       RETURNING *`,
      [companyId, Number(payrollId), salaryAdvance, netSalary]
    );
    await client.query('COMMIT');
    return updateResult.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Toggle loan advance deduction on an existing weekly payroll record.
 * Uses the calendar month of week_end_date for loan repayments.
 */
async function setWeeklyPayrollAdvanceDeduction(companyId, payrollId, deduct, options = {}) {
  const { allowedBranchIds = null } = options;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const payrollResult = await client.query(
      `SELECT w.*, e.branch_id
       FROM weekly_payroll_records w
       INNER JOIN employees e ON e.id = w.employee_id AND e.company_id = w.company_id
       WHERE w.company_id = $1 AND w.id = $2
       FOR UPDATE OF w`,
      [companyId, Number(payrollId)]
    );
    if (payrollResult.rowCount === 0) {
      throw new AppError('Payroll record not found', 404);
    }

    const payroll = payrollResult.rows[0];
    await assertEmployeePayrollScope(companyId, payroll.employee_id, allowedBranchIds);

    const weekEnd = String(payroll.week_end_date).slice(0, 10);
    const { y: year, m: month } = parseYmd(weekEnd);
    const employeeId = Number(payroll.employee_id);

    if (deduct) {
      await ensureDueRepaymentsForPayrollMonth(companyId, year, month, { client });
      await stageUnscheduledLoanDeduction(client, companyId, employeeId, year, month);
      const pendingRows = await fetchLoanRepaymentsForPeriod(
        client,
        companyId,
        employeeId,
        year,
        month,
        'pending'
      );
      for (const row of pendingRows) {
        await markRepaymentDeducted(
          companyId,
          row.loan_id,
          year,
          month,
          Number(row.repayment_amount || 0),
          { client, repaymentId: row.id }
        );
      }
      const salaryAdvance = await computePayrollSalaryAdvanceFromComponents(
        client,
        companyId,
        employeeId,
        year,
        month
      );
      const netSalary = computeNetSalaryFromPayrollRow(payroll, salaryAdvance);
      const updateResult = await client.query(
        `UPDATE weekly_payroll_records
         SET salary_advance = $3,
             net_salary = $4
         WHERE company_id = $1 AND id = $2
         RETURNING *`,
        [companyId, Number(payrollId), salaryAdvance, netSalary]
      );
      await client.query('COMMIT');
      return updateResult.rows[0];
    }

    const deductedRows = await fetchLoanRepaymentsForPeriod(
      client,
      companyId,
      employeeId,
      year,
      month,
      'deducted'
    );
    for (const row of deductedRows) {
      await revertRepaymentDeducted(companyId, row.id, { client });
    }
    const salaryAdvance = await computePayrollSalaryAdvanceFromComponents(
      client,
      companyId,
      employeeId,
      year,
      month
    );
    const netSalary = computeNetSalaryFromPayrollRow(payroll, salaryAdvance);
    const updateResult = await client.query(
      `UPDATE weekly_payroll_records
       SET salary_advance = $3,
           net_salary = $4
       WHERE company_id = $1 AND id = $2
       RETURNING *`,
      [companyId, Number(payrollId), salaryAdvance, netSalary]
    );
    await client.query('COMMIT');
    return updateResult.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Set diary/manual advance amount on an existing monthly payroll record.
 * Stores in employee_advances and recalculates salary_advance + net_salary.
 */
async function setMonthlyPayrollManualAdvance(companyId, payrollId, amount, note, options = {}) {
  const { allowedBranchIds = null } = options;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const payrollResult = await client.query(
      `SELECT p.*, e.branch_id
       FROM payroll_records p
       INNER JOIN employees e ON e.id = p.employee_id AND e.company_id = p.company_id
       WHERE p.company_id = $1 AND p.id = $2
       FOR UPDATE OF p`,
      [companyId, Number(payrollId)]
    );
    if (payrollResult.rowCount === 0) {
      throw new AppError('Payroll record not found', 404);
    }

    const payroll = payrollResult.rows[0];
    await assertEmployeePayrollScope(companyId, payroll.employee_id, allowedBranchIds);

    const year = Number(payroll.year);
    const month = Number(payroll.month);
    const employeeId = Number(payroll.employee_id);

    const manualAdvance = await upsertManualAdvanceInClient(
      client,
      companyId,
      employeeId,
      year,
      month,
      amount,
      note
    );
    const deductedLoanTotal = await getDeductedLoanRepaymentTotal(
      client,
      companyId,
      employeeId,
      year,
      month
    );
    const updated = await applyPayrollSalaryAdvance(
      client,
      'payroll_records',
      companyId,
      payrollId,
      payroll,
      manualAdvance,
      deductedLoanTotal
    );

    await client.query('COMMIT');
    return {
      payroll: updated,
      manual_advance_amount: manualAdvance,
      manual_advance_note: typeof note === 'string' ? note.trim() || null : null,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Set diary/manual advance amount on an existing weekly payroll record.
 */
async function setWeeklyPayrollManualAdvance(companyId, payrollId, amount, note, options = {}) {
  const { allowedBranchIds = null } = options;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const payrollResult = await client.query(
      `SELECT w.*, e.branch_id
       FROM weekly_payroll_records w
       INNER JOIN employees e ON e.id = w.employee_id AND e.company_id = w.company_id
       WHERE w.company_id = $1 AND w.id = $2
       FOR UPDATE OF w`,
      [companyId, Number(payrollId)]
    );
    if (payrollResult.rowCount === 0) {
      throw new AppError('Payroll record not found', 404);
    }

    const payroll = payrollResult.rows[0];
    await assertEmployeePayrollScope(companyId, payroll.employee_id, allowedBranchIds);

    const weekEnd = String(payroll.week_end_date).slice(0, 10);
    const { y: year, m: month } = parseYmd(weekEnd);
    const employeeId = Number(payroll.employee_id);

    const manualAdvance = await upsertManualAdvanceInClient(
      client,
      companyId,
      employeeId,
      year,
      month,
      amount,
      note
    );
    const deductedLoanTotal = await getDeductedLoanRepaymentTotal(
      client,
      companyId,
      employeeId,
      year,
      month
    );
    const updated = await applyPayrollSalaryAdvance(
      client,
      'weekly_payroll_records',
      companyId,
      payrollId,
      payroll,
      manualAdvance,
      deductedLoanTotal
    );

    await client.query('COMMIT');
    return {
      payroll: updated,
      manual_advance_amount: manualAdvance,
      manual_advance_note: typeof note === 'string' ? note.trim() || null : null,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Recalculate existing payroll rows whose period includes this shop-day change. */
async function recalculatePayrollTouchingDate(companyId, dateStr, options = {}) {
  const { allowedBranchIds = null } = options;
  const ymd = String(dateStr || '').slice(0, 10);
  const [y, m] = ymd.split('-').map(Number);
  if (!y || !m) return { updated: 0, failed: 0 };

  const monthlyBranch = employeeBranchFilterSql(allowedBranchIds, 4, 'e.branch_id');
  const monthly = await pool.query(
    `SELECT p.id
     FROM payroll_records p
     JOIN employees e ON e.id = p.employee_id AND e.company_id = p.company_id
     WHERE p.company_id = $1 AND p.year = $2 AND p.month = $3${monthlyBranch.clause}`,
    [companyId, y, m, ...monthlyBranch.params]
  );

  const weeklyBranch = employeeBranchFilterSql(allowedBranchIds, 3, 'e.branch_id');
  const weekly = await pool.query(
    `SELECT p.id
     FROM weekly_payroll_records p
     JOIN employees e ON e.id = p.employee_id AND e.company_id = p.company_id
     WHERE p.company_id = $1
       AND p.week_start_date <= $2::date
       AND p.week_end_date >= $2::date${weeklyBranch.clause}`,
    [companyId, ymd, ...weeklyBranch.params]
  );

  let updated = 0;
  let failed = 0;
  for (const row of monthly.rows) {
    try {
      await recalculateMonthlyPayrollFromAttendance(companyId, row.id, options);
      updated += 1;
    } catch (err) {
      failed += 1;
      console.error('Payroll recalc after shop day failed', row.id, err.message);
    }
  }
  for (const row of weekly.rows) {
    try {
      await recalculateWeeklyPayrollFromAttendance(companyId, row.id, options);
      updated += 1;
    } catch (err) {
      failed += 1;
      console.error('Weekly payroll recalc after shop day failed', row.id, err.message);
    }
  }
  return { updated, failed };
}

/**
 * Re-run payroll math from attendance (including day overrides) while preserving advance + incentive.
 */
async function recalculateMonthlyPayrollFromAttendance(companyId, payrollId, options = {}) {
  const { allowedBranchIds = null } = options;
  const existingResult = await pool.query(
    `SELECT * FROM payroll_records WHERE company_id = $1 AND id = $2`,
    [companyId, Number(payrollId)]
  );
  if (existingResult.rowCount === 0) {
    throw new AppError('Payroll record not found', 404);
  }
  const existing = existingResult.rows[0];
  const preservedIncentive = Number(existing.no_leave_incentive || 0);

  const generated = await generateMonthlyPayroll(
    companyId,
    existing.employee_id,
    existing.year,
    existing.month,
    {
      treatHolidayAdjacentAbsenceAsWorking: existing.treat_holiday_adjacent_absence_as_working === true,
      apply_advance_repayments: false,
      noLeaveIncentive: preservedIncentive,
      encashUnusedPaidLeave: Number(existing.paid_leave_encashment_amount || 0) > 0,
      allowedBranchIds,
    }
  );

  const payroll = generated.payroll;
  const client = await pool.connect();
  try {
    const salaryAdvance = await computePayrollSalaryAdvanceFromComponents(
      client,
      companyId,
      existing.employee_id,
      existing.year,
      existing.month
    );
    const newNet = computeNetSalaryFromPayrollRow(
      {
        gross_salary: payroll.gross_salary,
        deductions: payroll.deductions,
        no_leave_incentive: preservedIncentive,
      },
      salaryAdvance
    );

    const updateResult = await client.query(
      `UPDATE payroll_records
       SET salary_advance = $3,
           no_leave_incentive = $4,
           net_salary = $5
       WHERE company_id = $1 AND id = $2
       RETURNING *`,
      [companyId, Number(payrollId), salaryAdvance, preservedIncentive, newNet]
    );

    return { summary: generated.summary, payroll: updateResult.rows[0] };
  } finally {
    client.release();
  }
}

async function recalculateWeeklyPayrollFromAttendance(companyId, payrollId, options = {}) {
  const { allowedBranchIds = null } = options;
  const existingResult = await pool.query(
    `SELECT * FROM weekly_payroll_records WHERE company_id = $1 AND id = $2`,
    [companyId, Number(payrollId)]
  );
  if (existingResult.rowCount === 0) {
    throw new AppError('Payroll record not found', 404);
  }
  const existing = existingResult.rows[0];
  const preservedIncentive = Number(existing.no_leave_incentive || 0);
  const weekEnd = String(existing.week_end_date).slice(0, 10);
  const { y: year, m: month } = parseYmd(weekEnd);

  const generated = await generateWeeklyPayroll(
    companyId,
    existing.employee_id,
    existing.week_start_date,
    {
      apply_advance_repayments: false,
      apply_salary_advances: true,
      allowedBranchIds,
    }
  );

  const payroll = generated.payroll;
  const client = await pool.connect();
  try {
    const salaryAdvance = await computePayrollSalaryAdvanceFromComponents(
      client,
      companyId,
      existing.employee_id,
      year,
      month
    );
    const newNet = computeNetSalaryFromPayrollRow(
      {
        gross_salary: payroll.gross_salary,
        deductions: payroll.deductions,
        no_leave_incentive: preservedIncentive,
      },
      salaryAdvance
    );

    const updateResult = await client.query(
      `UPDATE weekly_payroll_records
       SET salary_advance = $3,
           no_leave_incentive = $4,
           net_salary = $5
       WHERE company_id = $1 AND id = $2
       RETURNING *`,
      [companyId, Number(payrollId), salaryAdvance, preservedIncentive, newNet]
    );

    return { summary: generated.summary, payroll: updateResult.rows[0] };
  } finally {
    client.release();
  }
}

module.exports = {
  getAdjacentHolidayAbsentKeys,
  getWorkedHalfPresence,
  getAttendanceSummary,
  getPayrollBreakdown,
  getAttendanceSummaryForRange,
  getWeeklyPayrollBreakdown,
  generateMonthlyPayroll,
  generateMonthlyPayrollForAllActive,
  generateWeeklyPayroll,
  generateWeeklyPayrollForAllActive,
  listPayrollRecords,
  listWeeklyPayrollRecords,
  setMonthlyPayrollAdvanceDeduction,
  setWeeklyPayrollAdvanceDeduction,
  setMonthlyPayrollManualAdvance,
  setWeeklyPayrollManualAdvance,
  recalculateMonthlyPayrollFromAttendance,
  recalculateWeeklyPayrollFromAttendance,
  recalculatePayrollTouchingDate,
};

