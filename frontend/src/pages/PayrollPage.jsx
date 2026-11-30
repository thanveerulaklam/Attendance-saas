import { useEffect, useMemo, useRef, useState } from 'react';
import { useAutoDismiss } from '../hooks/useAutoDismiss';
import { authFetch } from '../utils/api';
import { getSubscriptionStatus } from '../utils/subscription';
import PayslipModal from '../components/payroll/PayslipModal';
import RecordPaymentModal from '../components/payroll/RecordPaymentModal';
import { createPdf, addReportHeader, addAutoTable, savePdf } from '../utils/pdfGenerator';
import { buildBulkPayslipsDoc, openBulkPayslipsForPrint } from '../utils/payslipPdf';
import { formatMoneyAmount, formatMoneyWithSymbol, currencySymbol } from '../utils/formatMoney';
import { formatWorkedHours } from '../utils/durationFormat';
import { regionFeaturesForCountry } from '../utils/regionFeatures';
import { lateDeductionLabel, overtimePayLabel } from '../utils/payrollPayLabels';
import ShopDayOverrides, {
  fetchShopDayOverrides,
  periodBoundsForPayroll,
  saveShopDayOverride,
  shopDayResultMessage,
} from '../components/payroll/ShopDayOverrides';

const PAGE_SIZE = 50;
const PAYROLL_COLUMN_STORAGE_KEY = 'payroll.visibleColumns.v1';
const PAYROLL_COLUMNS = [
  { key: 'employee', label: 'Employee' },
  { key: 'period', label: 'Period' },
  { key: 'present', label: 'Present' },
  { key: 'lateArrivals', label: 'Late arrivals' },
  { key: 'overtime', label: 'Overtime (hrs)' },
  { key: 'absent', label: 'Absent days' },
  { key: 'deductions', label: 'Deductions' },
  { key: 'permissionUsed', label: 'Permission used' },
  { key: 'permissionOffset', label: 'Permission offset' },
  { key: 'advance', label: 'Advance' },
  { key: 'incentive', label: 'Incentive' },
  { key: 'netSalary', label: 'Net salary' },
  { key: 'totalPaid', label: 'Paid' },
  { key: 'balanceDue', label: 'Balance' },
  { key: 'paymentStatus', label: 'Payment status' },
  { key: 'paymentAction', label: 'Payment' },
];
const DEFAULT_VISIBLE_COLUMNS = PAYROLL_COLUMNS.reduce((acc, col) => {
  acc[col.key] = true;
  return acc;
}, {});
const MONTHS = [
  { value: '', label: 'All months' },
  ...Array.from({ length: 12 }, (_, i) => ({
    value: String(i + 1),
    label: new Date(2000, i, 1).toLocaleString('default', { month: 'long' }),
  })),
];

function currentYear() {
  return new Date().getFullYear();
}

/** Payroll is reviewed after the period ends, so the page opens on the last finished month. */
function previousMonthState(date = new Date()) {
  const previous = new Date(date.getFullYear(), date.getMonth() - 1, 1);
  return { year: previous.getFullYear(), month: String(previous.getMonth() + 1) };
}

function previousWeekSundayYmd(date = new Date()) {
  const previous = new Date(date);
  previous.setDate(previous.getDate() - 7);
  return getSundayYmd(previous);
}

function normalizeBranchesPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.branches)) return payload.branches;
  return [];
}

function branchesFromEmployees(employees) {
  const map = new Map();
  for (const emp of employees || []) {
    if (emp?.branch_id == null || emp.branch_id === '') continue;
    const id = Number(emp.branch_id);
    if (!Number.isFinite(id) || id <= 0) continue;
    if (!map.has(id)) {
      map.set(id, {
        id,
        name: emp.branch_name || `Branch #${id}`,
      });
    }
  }
  return Array.from(map.values()).sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || ''))
  );
}

function mergeBranchLists(...lists) {
  const map = new Map();
  for (const list of lists) {
    for (const branch of list || []) {
      if (branch?.id == null) continue;
      const id = Number(branch.id);
      if (!Number.isFinite(id) || id <= 0) continue;
      const existing = map.get(id);
      map.set(id, {
        id,
        name: branch.name || existing?.name || `Branch #${id}`,
      });
    }
  }
  return Array.from(map.values()).sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || ''))
  );
}

function hasLoanAdvanceRepayment(row) {
  const pending = Number(row?.pending_loan_repayment || 0);
  const deducted = Number(row?.deducted_loan_repayment || 0);
  return pending > 0 || deducted > 0;
}

function activeLoanDeduction(row) {
  return Number(row?.active_loan_deduction || 0);
}

function hasLoanDeductionOption(row) {
  return hasLoanAdvanceRepayment(row) || activeLoanDeduction(row) > 0;
}

function loanOptionAmount(row) {
  if (isLoanAdvanceDeducted(row)) return Number(row?.deducted_loan_repayment || 0);
  const pending = Number(row?.pending_loan_repayment || 0);
  if (pending > 0) return pending;
  return activeLoanDeduction(row);
}

function getPendingLoanRepayments(row) {
  const raw = row?.pending_loan_repayments;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function isLoanAdvanceDeducted(row) {
  return Number(row?.deducted_loan_repayment || 0) > 0;
}

function getManualAdvanceAmount(row) {
  return Number(row?.manual_advance_amount || 0);
}

function getAppliedAdvanceTotal(row) {
  const manual = getManualAdvanceAmount(row);
  const loan = isLoanAdvanceDeducted(row) ? Number(row?.deducted_loan_repayment || 0) : 0;
  return manual + loan;
}

function paymentStatusBadge(status) {
  const map = {
    unpaid: 'bg-rose-50 text-rose-700 border-rose-100',
    partial: 'bg-amber-50 text-amber-700 border-amber-100',
    paid: 'bg-emerald-50 text-emerald-700 border-emerald-100',
  };
  const label = status === 'partial' ? 'Partial' : status === 'paid' ? 'Paid' : 'Unpaid';
  return (
    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${map[status] || map.unpaid}`}>
      {label}
    </span>
  );
}

function attendanceStatusLabel(status) {
  switch (status) {
    case 'on_duty':
      return 'On duty (OD)';
    case 'half_day':
      return 'Half day';
    case 'absent':
      return 'Absent / Leave';
    case 'present':
      return 'Present';
    case 'weekly_off':
      return 'Weekly off';
    default:
      return status || '—';
  }
}

function attendanceStatusClass(status) {
  switch (status) {
    case 'on_duty':
    case 'present':
      return 'font-medium text-emerald-700';
    case 'half_day':
      return 'font-medium text-amber-700';
    case 'absent':
      return 'font-medium text-rose-700';
    case 'weekly_off':
      return 'text-slate-500';
    default:
      return 'text-slate-600';
  }
}

function sortDayDetails(details) {
  return [...(details || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

function canAlterAttendanceDay(status) {
  return status === 'absent' || status === 'half_day' || status === 'on_duty';
}

function formatPunchSummary(day) {
  const punches = Array.isArray(day?.punches) ? day.punches : [];
  if (punches.length === 0) {
    if (day?.firstInTime) {
      const parts = [`IN ${formatTimeAmPm(day.firstInTime)}`];
      if (day.lastOutTime) parts.push(`OUT ${formatTimeAmPm(day.lastOutTime)}`);
      return parts.join(' · ');
    }
    return null;
  }
  const parts = punches.map((p) =>
    `${p.punch_type === 'in' ? 'IN' : 'OUT'} ${formatTimeAmPm(p.punch_time)}`
  );
  if (parts.length <= 4) {
    return parts.join(' · ');
  }
  const mid = Math.ceil(parts.length / 2);
  return { line1: parts.slice(0, mid).join(' · '), line2: parts.slice(mid).join(' · ') };
}

function formatPermissionUsedHours(minutes) {
  const m = Number(minutes || 0);
  if (!Number.isFinite(m) || m <= 0) return '0';
  const hours = m / 60;
  return Number.isInteger(hours) ? String(hours) : hours.toFixed(2);
}

function formatDateShort(ymd) {
  if (!ymd) return '—';
  const d = new Date(`${String(ymd).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(d.getTime())) return String(ymd).slice(0, 10);
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function formatTimeAmPm(isoLike) {
  if (!isoLike) return '—';
  const d = new Date(isoLike);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

function buildWeeklyOffDateSet(year, month, weeklyOffDays) {
  const y = Number(year);
  const m = Number(month);
  const days = Array.isArray(weeklyOffDays)
    ? [...new Set(weeklyOffDays.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))]
    : [];
  if (!y || !m || m < 1 || m > 12 || days.length === 0) {
    return new Set();
  }

  const result = new Set();
  const daysInMonth = new Date(y, m, 0).getDate();
  for (let d = 1; d <= daysInMonth; d += 1) {
    const utcDate = new Date(Date.UTC(y, m - 1, d));
    if (days.includes(utcDate.getUTCDay())) {
      const key = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      result.add(key);
    }
  }
  return result;
}

function escapeCsvCell(value) {
  const str = value == null ? '' : String(value);
  if (/[,"\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function payrollRowsToCsv(rows, payrollMode) {
  const headers =
    payrollMode === 'monthly'
      ? [
          'Employee',
          'Code',
          'Period',
          'Present days',
          'Total days',
          'Absent days',
          'Overtime (hrs)',
          'Gross',
          'Deductions',
          'Permission used (hrs)',
          'Permission offset',
          'Advance',
          'Incentive',
          'Net salary',
        ]
      : [
          'Employee',
          'Code',
          'Week',
          'Present days',
          'Total days',
          'Absent days',
          'Overtime (hrs)',
          'Gross',
          'Deductions',
          'Permission used (hrs)',
          'Permission offset',
          'Advance',
          'Incentive',
          'Net salary',
        ];
  const lines = [headers.map(escapeCsvCell).join(',')];
  rows.forEach((row) => {
    const period =
      payrollMode === 'monthly'
        ? new Date(row.year, row.month - 1, 1).toLocaleString('default', {
            month: 'long',
            year: 'numeric',
          })
        : formatWeekLabel(row.week_start_date, row.week_end_date);
    lines.push(
      [
        row.employee_name,
        row.employee_code,
        period,
        row.present_days,
        row.total_days,
        row.absence_days ?? Math.max(0, Number(row.total_days || 0) - Number(row.present_days || 0)),
        row.overtime_hours,
        row.gross_salary,
        row.deductions,
        formatPermissionUsedHours(row.permission_minutes_used),
        row.permission_offset_amount ?? 0,
        row.salary_advance,
        row.no_leave_incentive,
        row.net_salary,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  });
  return lines.join('\r\n');
}

function triggerDownloadCsv(content, filename) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function buildPayrollPrintDocument(rows, payrollMode, companyName, currency = 'INR') {
  const fmt = (n) => formatMoneyAmount(n, currency);
  const title = companyName ? `${companyName} — Payroll` : 'Payroll';
  const rowsHtml = rows
    .map((row) => {
      const period =
        payrollMode === 'monthly'
          ? new Date(row.year, row.month - 1, 1).toLocaleString('default', {
              month: 'short',
              year: 'numeric',
            })
          : formatWeekLabel(row.week_start_date, row.week_end_date);
      return `<tr>
        <td>${escapeHtml(row.employee_name || '')}</td>
        <td>${escapeHtml(row.employee_code || '')}</td>
        <td>${escapeHtml(period)}</td>
        <td class="num">${row.present_days ?? ''} / ${row.total_days ?? ''}</td>
        <td class="num">${
          row.absence_days != null
            ? row.absence_days
            : Math.max(0, Number(row.total_days || 0) - Number(row.present_days || 0))
        }</td>
        <td class="num">${row.overtime_hours ?? ''}</td>
        <td class="num">${fmt(row.gross_salary)}</td>
        <td class="num">${fmt(row.deductions)}</td>
        <td class="num">${formatPermissionUsedHours(row.permission_minutes_used)}</td>
        <td class="num">${fmt(row.permission_offset_amount)}</td>
        <td class="num">${fmt(row.salary_advance)}</td>
        <td class="num">${fmt(row.no_leave_incentive)}</td>
        <td class="num"><strong>${fmt(row.net_salary)}</strong></td>
      </tr>`;
    })
    .join('');
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, sans-serif; font-size: 12px; color: #0f172a; padding: 24px; }
    h1 { font-size: 16px; margin: 0 0 16px; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border: 1px solid #e2e8f0; padding: 6px 8px; text-align: left; }
    th { background: #f8fafc; font-weight: 600; font-size: 11px; }
    td.num { text-align: right; }
    @media print { body { padding: 12px; } }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <table>
    <thead>
      <tr>
        <th>Employee</th>
        <th>Code</th>
        <th>${payrollMode === 'monthly' ? 'Period' : 'Week'}</th>
        <th>Present</th>
        <th>Absent</th>
        <th>OT (hrs)</th>
        <th>Gross</th>
        <th>Deductions</th>
        <th>Permission (hrs)</th>
        <th>Permission offset</th>
        <th>Advance</th>
        <th>Incentive</th>
        <th>Net</th>
      </tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function payrollRowsToPdfData(rows, payrollMode, currency = 'INR') {
  const fmt = (n) => formatMoneyAmount(n, currency);
  const header = [
    'Employee',
    'Code',
    payrollMode === 'monthly' ? 'Period' : 'Week',
    'Present / Total',
    'Absent days',
    'OT (hrs)',
    'Gross',
    'Deductions',
    'Permission (hrs)',
    'Permission offset',
    'Advance',
    'Incentive',
    'Net salary',
  ];
  const body = rows.map((row) => {
    const period =
      payrollMode === 'monthly'
        ? new Date(row.year, row.month - 1, 1).toLocaleString('default', {
            month: 'long',
            year: 'numeric',
          })
        : formatWeekLabel(row.week_start_date, row.week_end_date);
    return [
      String(row.employee_name ?? ''),
      String(row.employee_code ?? ''),
      period,
      `${row.present_days ?? ''} / ${row.total_days ?? ''}`,
      String(
        row.absence_days != null
          ? row.absence_days
          : Math.max(0, Number(row.total_days || 0) - Number(row.present_days || 0))
      ),
      String(row.overtime_hours ?? ''),
      fmt(row.gross_salary),
      fmt(row.deductions),
      formatPermissionUsedHours(row.permission_minutes_used),
      fmt(row.permission_offset_amount),
      fmt(row.salary_advance),
      fmt(row.no_leave_incentive),
      fmt(row.net_salary),
    ];
  });
  const netTotal = rows.reduce((s, r) => s + (Number(r.net_salary) || 0), 0);
  return { header, body, netTotal };
}

function buildPayrollPdfDocument(rows, payrollMode, company, periodLabel) {
  const currency = company?.currency || 'INR';
  const { header, body, netTotal } = payrollRowsToPdfData(rows, payrollMode, currency);
  const doc = createPdf({ orientation: 'landscape' });
  const startY = addReportHeader(doc, {
    companyName: company?.name,
    companyPhone: company?.phone,
    companyAddress: company?.address,
    title: 'Payroll',
    periodLabel,
    generatedAt: new Date().toLocaleString(),
    totalEmployees: rows.length,
  });
  addAutoTable(doc, [header], body, {
    startY,
    margin: { left: 24, right: 24 },
    styles: { fontSize: 7 },
  });
  const pageWidth = doc.internal.pageSize.getWidth();
  const y = doc.internal.pageSize.getHeight() - 44;
  doc.setFontSize(18);
  doc.setFont(undefined, 'bold');
  const label = `${currency}: ${formatMoneyAmount(netTotal, currency)}`;
  doc.text(label, pageWidth * 0.75, y, { align: 'center' });
  return doc;
}

function toYmdLocal(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getSundayYmd(date = new Date()) {
  const d = new Date(date);
  const day = d.getDay(); // 0=Sun..6=Sat
  d.setDate(d.getDate() - day);
  return toYmdLocal(d);
}

function snapToSundayYmd(ymdStr) {
  const raw = String(ymdStr || '').slice(0, 10);
  if (!raw) return getSundayYmd(new Date());
  const d = new Date(`${raw}T00:00:00`);
  if (Number.isNaN(d.getTime())) return getSundayYmd(new Date());
  return getSundayYmd(d);
}

function formatWeekLabel(weekStartDate, weekEndDate) {
  if (!weekStartDate || !weekEndDate) return '—';
  const s = new Date(`${weekStartDate}T00:00:00`);
  const e = new Date(`${weekEndDate}T00:00:00`);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return '—';

  const sLabel = s.toLocaleString('default', { day: '2-digit', month: 'short' });
  const eLabel = e.toLocaleString('default', { day: '2-digit', month: 'short' });
  const sYear = s.getFullYear();
  const eYear = e.getFullYear();
  if (sYear !== eYear) {
    return `${sLabel} ${sYear} — ${eLabel} ${eYear}`;
  }
  return `${sLabel} — ${eLabel} ${sYear}`;
}

function toYmdDateString(value) {
  if (!value) return '';
  if (value instanceof Date) return toYmdLocal(value);
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s.slice(0, 10);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return toYmdLocal(d);
}

/** ISO date strings compare lexicographically; use for payroll "as of" vs calendar day keys. */
function filterYmdOnOrBefore(asOfYmd, dateValues) {
  const cap = String(asOfYmd || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cap)) return dateValues || [];
  return (dateValues || []).filter((d) => String(d).slice(0, 10) <= cap);
}

function formatPayslipPeriodLabel(row, payrollMode) {
  if (payrollMode === 'weekly') {
    return formatWeekLabel(row.week_start_date, row.week_end_date);
  }
  return new Date(row.year, row.month - 1, 1).toLocaleString('default', {
    month: 'long',
    year: 'numeric',
  });
}

export default function PayrollPage() {
  const [records, setRecords] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [payrollMode, setPayrollMode] = useState('monthly'); // 'monthly' | 'weekly'
  const [year, setYear] = useState(() => previousMonthState().year);
  const [month, setMonth] = useState(() => previousMonthState().month);
  const [weekStartDate, setWeekStartDate] = useState(() => previousWeekSundayYmd());
  const [employeeId, setEmployeeId] = useState('');
  const [employees, setEmployees] = useState([]);
  const [branches, setBranches] = useState([]);
  const [branchFilter, setBranchFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [sabariPreview, setSabariPreview] = useState({ deferrable: [], pending: [] });
  const [sabariHoldKeys, setSabariHoldKeys] = useState([]);
  const [generateForm, setGenerateForm] = useState(() => {
    const opening = previousMonthState();
    return {
    year: opening.year,
    month: opening.month,
    branch_id: '',
    employee_id: '',
    includeOvertime: false,
    treatHolidayAdjacentAbsenceAsWorking: false,
    applyAdvanceRepayments: false,
    encashUnusedPaidLeave: false,
    noLeaveIncentive: '',
    };
  });
  const [weeklyGenerateForm, setWeeklyGenerateForm] = useState({
    branch_id: '',
    employee_id: '',
    includeOvertime: false,
    treatHolidayAdjacentAbsenceAsWorking: false,
    applyAdvanceRepayments: false,
  });
  const [generating, setGenerating] = useState(false);
  const [toast, setToast] = useAutoDismiss(null);
  const [generationFailures, setGenerationFailures] = useState([]);
  const [failureModalOpen, setFailureModalOpen] = useState(false);
  const [company, setCompany] = useState(null);
  const [detailModalOpen, setDetailModalOpen] = useState(false);
  const [detailRow, setDetailRow] = useState(null);
  const [breakdown, setBreakdown] = useState(null);
  const [attendanceMeta, setAttendanceMeta] = useState(null);
  const [selectedPayroll, setSelectedPayroll] = useState(() => new Map());
  const [exporting, setExporting] = useState(false);
  const [advanceUpdatingId, setAdvanceUpdatingId] = useState(null);
  const [manualAdvanceModal, setManualAdvanceModal] = useState({
    open: false,
    row: null,
    amount: '',
    note: '',
  });
  const [manualAdvanceSaving, setManualAdvanceSaving] = useState(false);
  const [loanAdjustModal, setLoanAdjustModal] = useState({
    open: false,
    row: null,
    repayments: [],
    loans: [],
    loansLoading: false,
    selectedRepaymentId: null,
    amount: '',
    note: '',
  });
  const [loanAdjustSaving, setLoanAdjustSaving] = useState(false);
  const [attendanceAlterModal, setAttendanceAlterModal] = useState({
    open: false,
    row: null,
    periodLabel: '',
    days: [],
    summary: null,
    savingDate: null,
    shopOverrides: {},
    savingShopDate: null,
  });
  const [shopDaysReloadKey, setShopDaysReloadKey] = useState(0);
  const [recordPaymentModal, setRecordPaymentModal] = useState({ open: false, row: null });
  const [reloadKey, setReloadKey] = useState(0);
  const selectAllHeaderRef = useRef(null);
  const columnMenuRef = useRef(null);
  const [columnMenuOpen, setColumnMenuOpen] = useState(false);
  const [lateCountByEmployeeId, setLateCountByEmployeeId] = useState({});
  const [lateDetailsByEmployeeId, setLateDetailsByEmployeeId] = useState({});
  const [monthlyDaysByEmployeeId, setMonthlyDaysByEmployeeId] = useState({});
  const [breakdownCache, setBreakdownCache] = useState({});
  const [lateModal, setLateModal] = useState({
    open: false,
    employeeName: '',
    employeeCode: '',
    periodLabel: '',
    rows: [],
  });
  const [metricModal, setMetricModal] = useState({
    open: false,
    title: '',
    subtitle: '',
    headers: [],
    rows: [],
  });
  const [visibleColumns, setVisibleColumns] = useState(() => {
    try {
      const raw = window.localStorage.getItem(PAYROLL_COLUMN_STORAGE_KEY);
      if (!raw) return DEFAULT_VISIBLE_COLUMNS;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return DEFAULT_VISIBLE_COLUMNS;
      return PAYROLL_COLUMNS.reduce((acc, col) => {
        acc[col.key] = parsed[col.key] !== false;
        return acc;
      }, {});
    } catch {
      return DEFAULT_VISIBLE_COLUMNS;
    }
  });

  const subscription = getSubscriptionStatus(company);
  // Company loads async; don't block generate until we know subscription is expired.
  const subscriptionAllowed = company == null ? true : subscription.allowed;
  const monthlyOnlyPayroll = company?.shifts_compact_ui === true;
  const companyCurrency = company?.currency || 'INR';
  const moneySym = currencySymbol(companyCurrency);
  const showIndiaStatutory = regionFeaturesForCountry(company?.country_code).esi;
  const fmt = (n) => formatMoneyAmount(n, companyCurrency);
  const fmtSym = (n) => formatMoneyWithSymbol(n, companyCurrency);
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const employeesForBranch = useMemo(() => {
    if (!branchFilter) return employees;
    const bid = Number(branchFilter);
    if (!Number.isFinite(bid)) return employees;
    return (employees || []).filter((e) => Number(e.branch_id) === bid);
  }, [employees, branchFilter]);

  const employeeBranchById = useMemo(() => {
    const map = new Map();
    for (const emp of employees || []) {
      if (emp?.id != null) map.set(Number(emp.id), Number(emp.branch_id));
    }
    return map;
  }, [employees]);

  const branchOptions = useMemo(
    () => mergeBranchLists(branches, branchesFromEmployees(employees)),
    [branches, employees]
  );

  const displayRecords = useMemo(() => {
    if (!branchFilter) return records;
    const bid = Number(branchFilter);
    if (!Number.isFinite(bid)) return records;
    return (records || []).filter((row) => {
      if (row.branch_id != null && row.branch_id !== '') {
        return Number(row.branch_id) === bid;
      }
      return employeeBranchById.get(Number(row.employee_id)) === bid;
    });
  }, [records, branchFilter, employeeBranchById]);

  const modalBranchId =
    payrollMode === 'monthly' ? generateForm.branch_id : weeklyGenerateForm.branch_id;

  const employeesForGenerate = useMemo(() => {
    if (!modalBranchId) return employees;
    const bid = Number(modalBranchId);
    if (!Number.isFinite(bid)) return employees;
    return (employees || []).filter((e) => Number(e.branch_id) === bid);
  }, [employees, modalBranchId]);

  const generateBranchLabel = useMemo(() => {
    if (!modalBranchId) {
      return branchOptions.length > 1 ? 'all branches' : 'all employees';
    }
    const branch = branchOptions.find((b) => String(b.id) === String(modalBranchId));
    return branch?.name || `branch #${modalBranchId}`;
  }, [modalBranchId, branchOptions]);

  const modalEmployeeId =
    payrollMode === 'monthly' ? generateForm.employee_id : weeklyGenerateForm.employee_id;

  const employeesEligibleForGenerate = useMemo(() => {
    const frequency = payrollMode === 'monthly' ? 'monthly' : 'weekly';
    return (employeesForGenerate || []).filter(
      (e) => e.status === 'active' && (e.payroll_frequency || 'monthly') === frequency
    );
  }, [employeesForGenerate, payrollMode]);

  const selectedGenerateEmployee = useMemo(
    () =>
      employeesEligibleForGenerate.find((e) => String(e.id) === String(modalEmployeeId)) || null,
    [employeesEligibleForGenerate, modalEmployeeId]
  );

  useEffect(() => {
    if (!modalOpen || company?.payroll_profile !== 'sri_sabari_v1' || !modalEmployeeId) {
      setSabariPreview({ deferrable: [], pending: [] });
      setSabariHoldKeys([]);
      return;
    }
    const params = new URLSearchParams({ employee_id: String(modalEmployeeId) });
    if (payrollMode === 'monthly') {
      params.set('year', generateForm.year);
      params.set('month', generateForm.month);
    } else {
      params.set('week_start_date', weekStartDate);
    }
    let cancelled = false;
    authFetch(`/api/payroll/sabari-lines?${params}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (cancelled) return;
        setSabariPreview({
          deferrable: json?.data?.deferrable || [],
          pending: json?.data?.pending || [],
        });
        setSabariHoldKeys([]);
      })
      .catch(() => {
        if (!cancelled) setSabariPreview({ deferrable: [], pending: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [
    modalOpen,
    company?.payroll_profile,
    modalEmployeeId,
    payrollMode,
    generateForm.year,
    generateForm.month,
    weekStartDate,
  ]);

  useEffect(() => {
    if (monthlyOnlyPayroll && payrollMode !== 'monthly') {
      setPayrollMode('monthly');
      setPage(1);
    }
  }, [monthlyOnlyPayroll, payrollMode]);

  useEffect(() => {
    let isMounted = true;
    authFetch('/api/company', { headers: { 'Content-Type': 'application/json' } })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!isMounted || !json?.data) return;
        setCompany(json.data);
        const fromCompany = normalizeBranchesPayload(json.data);
        if (fromCompany.length > 0) {
          setBranches((prev) => mergeBranchLists(prev, fromCompany));
        }
      })
      .catch(() => {});
    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    let isMounted = true;

    async function loadFilterOptions() {
      try {
        const [branchRes, employeeRes] = await Promise.all([
          authFetch('/api/company/branches', { headers: { 'Content-Type': 'application/json' } }),
          authFetch('/api/employees?limit=500', { headers: { 'Content-Type': 'application/json' } }),
        ]);

        const branchJson = branchRes.ok ? await branchRes.json() : null;
        const employeeJson = employeeRes.ok ? await employeeRes.json() : null;

        if (!isMounted) return;

        const fromBranchesApi = normalizeBranchesPayload(branchJson?.data);
        const employeeList = employeeJson?.data?.data || [];
        setEmployees(employeeList);
        setBranches((prev) =>
          mergeBranchLists(prev, fromBranchesApi, branchesFromEmployees(employeeList))
        );
      } catch {
        if (!isMounted) return;
      }
    }

    loadFilterOptions();
    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    let isMounted = true;
    const params = new URLSearchParams({ limit: '500' });
    if (branchFilter) params.set('branch_id', branchFilter);
    authFetch(`/api/employees?${params.toString()}`, {
      headers: { 'Content-Type': 'application/json' },
    })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error('Failed to load employees'))))
      .then((json) => {
        if (!isMounted) return;
        const employeeList = json.data?.data || [];
        setEmployees(employeeList);
        setBranches((prev) => mergeBranchLists(prev, branchesFromEmployees(employeeList)));
      })
      .catch(() => {});
    return () => { isMounted = false; };
  }, [branchFilter]);

  useEffect(() => {
    if (!branchFilter || !employeeId) return;
    const bid = Number(branchFilter);
    const eid = Number(employeeId);
    const stillValid = employeesForBranch.some((e) => e.id === eid && Number(e.branch_id) === bid);
    if (!stillValid) setEmployeeId('');
  }, [branchFilter, employeeId, employeesForBranch]);

  useEffect(() => {
    let isMounted = true;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams();
    if (payrollMode === 'monthly') {
      params.set('year', String(year));
      if (month) params.set('month', month);
    } else {
      params.set('week_start_date', String(weekStartDate));
    }
    params.set('page', String(page));
    params.set('limit', String(PAGE_SIZE));
    if (employeeId) params.set('employee_id', employeeId);
    if (branchFilter) params.set('branch_id', branchFilter);

    const url = payrollMode === 'monthly' ? `/api/payroll?${params}` : `/api/payroll/weekly?${params}`;
    authFetch(url, {
      headers: { 'Content-Type': 'application/json' },
    })
      .then((res) => {
        if (!res.ok) throw new Error('Failed to load payroll');
        return res.json();
      })
      .then((json) => {
        if (!isMounted) return;
        const d = json.data;
        setRecords(Array.isArray(d?.data) ? d.data : []);
        setTotal(Number(d?.total ?? 0));
        const recordBranches = (d?.data || [])
          .filter((row) => row?.branch_id != null)
          .map((row) => ({
            id: Number(row.branch_id),
            name: row.branch_name || `Branch #${row.branch_id}`,
          }));
        if (recordBranches.length > 0) {
          setBranches((prev) => mergeBranchLists(prev, recordBranches));
        }
      })
      .catch((err) => {
        if (isMounted) {
          setError(err.message || 'Unable to load payroll');
          setRecords([]);
        }
      })
      .finally(() => {
        if (isMounted) setLoading(false);
      });
    return () => { isMounted = false; };
  }, [payrollMode, year, month, weekStartDate, page, employeeId, branchFilter, reloadKey]);

  useEffect(() => {
    setSelectedPayroll(new Map());
  }, [payrollMode, year, month, weekStartDate, employeeId, branchFilter]);

  useEffect(() => {
    if (payrollMode !== 'monthly' || !month) {
      setLateCountByEmployeeId({});
      setLateDetailsByEmployeeId({});
      setMonthlyDaysByEmployeeId({});
      return;
    }

    let isMounted = true;
    const params = new URLSearchParams({
      year: String(year),
      month: String(month),
    });
    if (employeeId) params.set('employee_id', String(employeeId));
    if (branchFilter) params.set('branch_id', String(branchFilter));

    authFetch(`/api/attendance/monthly?${params}`, {
      headers: { 'Content-Type': 'application/json' },
    })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error('Failed to load attendance summary'))))
      .then((json) => {
        if (!isMounted) return;
        const employeesData = Array.isArray(json?.data?.employees) ? json.data.employees : [];
        const nextMap = {};
        const nextDetails = {};
        const nextDayMap = {};
        for (const emp of employeesData) {
          const days = Array.isArray(emp?.days) ? emp.days : [];
          nextDayMap[emp.employee_id] = days;
          const lateRows = days
            .filter((d) => d?.late === true)
            .map((d) => ({
              date: d?.date || null,
              firstInTime: d?.first_in_time || null,
            }));
          nextMap[emp.employee_id] = lateRows.length;
          nextDetails[emp.employee_id] = lateRows;
        }
        setLateCountByEmployeeId(nextMap);
        setLateDetailsByEmployeeId(nextDetails);
        setMonthlyDaysByEmployeeId(nextDayMap);
      })
      .catch(() => {
        if (isMounted) {
          setLateCountByEmployeeId({});
          setLateDetailsByEmployeeId({});
          setMonthlyDaysByEmployeeId({});
        }
      });

    return () => {
      isMounted = false;
    };
  }, [payrollMode, year, month, employeeId, branchFilter, reloadKey]);

  const allOnPageSelected =
    displayRecords.length > 0 && displayRecords.every((r) => selectedPayroll.has(r.id));
  const someOnPageSelected = displayRecords.some((r) => selectedPayroll.has(r.id));

  useEffect(() => {
    const el = selectAllHeaderRef.current;
    if (el) {
      el.indeterminate = someOnPageSelected && !allOnPageSelected;
    }
  }, [someOnPageSelected, allOnPageSelected, displayRecords]);

  useEffect(() => {
    try {
      window.localStorage.setItem(PAYROLL_COLUMN_STORAGE_KEY, JSON.stringify(visibleColumns));
    } catch {
      // Ignore storage errors (private mode, quota limits, etc.)
    }
  }, [visibleColumns]);

  useEffect(() => {
    if (!columnMenuOpen) return undefined;
    const handleOutsideClick = (event) => {
      if (columnMenuRef.current && !columnMenuRef.current.contains(event.target)) {
        setColumnMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
    };
  }, [columnMenuOpen]);

  const isColumnVisible = (key) => visibleColumns[key] !== false;

  const toggleColumnVisibility = (key) => {
    const currentlyVisible = isColumnVisible(key);
    if (currentlyVisible) {
      const visibleCount = PAYROLL_COLUMNS.reduce(
        (count, col) => count + (isColumnVisible(col.key) ? 1 : 0),
        0
      );
      if (visibleCount <= 1) return;
    }
    setVisibleColumns((prev) => ({
      ...prev,
      [key]: !currentlyVisible,
    }));
  };

  const openLateArrivalsModal = (row) => {
    if (payrollMode !== 'monthly') return;
    const lateRows = lateDetailsByEmployeeId[row.employee_id] || [];
    if (!lateRows.length) return;
    const periodLabel = new Date(row.year, row.month - 1, 1).toLocaleString('default', {
      month: 'long',
      year: 'numeric',
    });
    setLateModal({
      open: true,
      employeeName: row.employee_name || 'Employee',
      employeeCode: row.employee_code || '—',
      periodLabel,
      rows: lateRows,
    });
  };

  const closeLateArrivalsModal = () => {
    setLateModal({
      open: false,
      employeeName: '',
      employeeCode: '',
      periodLabel: '',
      rows: [],
    });
  };

  const closeMetricModal = () => {
    setMetricModal({
      open: false,
      title: '',
      subtitle: '',
      headers: [],
      rows: [],
    });
  };

  const getMonthlyBreakdown = async (row) => {
    const cacheKey = `${row.employee_id}-${row.year}-${row.month}`;
    if (breakdownCache[cacheKey]) return breakdownCache[cacheKey];
    const params = new URLSearchParams({
      employee_id: String(row.employee_id),
      year: String(row.year),
      month: String(row.month),
    });
    const res = await authFetch(`/api/payroll/breakdown?${params}`, {
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.message || 'Failed to load payroll details');
    }
    const json = await res.json();
    const data = json?.data || null;
    setBreakdownCache((prev) => ({ ...prev, [cacheKey]: data }));
    return data;
  };

  const getPayrollBreakdownForRow = async (row) => {
    if (payrollMode === 'monthly') {
      return getMonthlyBreakdown(row);
    }
    const cacheKey = `w-${row.employee_id}-${row.week_start_date}`;
    if (breakdownCache[cacheKey]) return breakdownCache[cacheKey];
    const params = new URLSearchParams({
      employee_id: String(row.employee_id),
      week_start_date: String(row.week_start_date),
    });
    const res = await authFetch(`/api/payroll/weekly/breakdown?${params}`, {
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.message || 'Failed to load payroll details');
    }
    const json = await res.json();
    const data = json?.data || null;
    setBreakdownCache((prev) => ({ ...prev, [cacheKey]: data }));
    return data;
  };

  const openOvertimeModal = (row) => {
    const periodLabel = new Date(row.year, row.month - 1, 1).toLocaleString('default', {
      month: 'long',
      year: 'numeric',
    });
    const dayRows = Array.isArray(monthlyDaysByEmployeeId[row.employee_id])
      ? monthlyDaysByEmployeeId[row.employee_id]
      : [];
    const overtimeRows = dayRows
      .filter((d) => Number(d?.overtime_hours || 0) > 0)
      .map((d) => [formatDateShort(d?.date), `${Number(d?.overtime_hours || 0).toFixed(2)} hrs`]);
    if (!overtimeRows.length) return;
    setMetricModal({
      open: true,
      title: 'Overtime Details',
      subtitle: `${row.employee_name} (${row.employee_code}) — ${periodLabel}`,
      headers: ['Date', 'Overtime'],
      rows: overtimeRows,
    });
  };

  const openAbsentModal = async (row) => {
    if (!subscriptionAllowed) return;
    try {
      setBreakdownCache((prev) => {
        const next = { ...prev };
        if (payrollMode === 'monthly') {
          delete next[`${row.employee_id}-${row.year}-${row.month}`];
        } else {
          delete next[`w-${row.employee_id}-${row.week_start_date}`];
        }
        return next;
      });
      const periodLabel =
        payrollMode === 'monthly'
          ? new Date(row.year, row.month - 1, 1).toLocaleString('default', {
              month: 'long',
              year: 'numeric',
            })
          : formatWeekLabel(row.week_start_date, row.week_end_date);
      const data = await getPayrollBreakdownForRow(row);
      const details = Array.isArray(data?.attendance?.dayDetails) ? data.attendance.dayDetails : [];
      const bounds = payrollMode === 'monthly'
        ? periodBoundsForPayroll('monthly', { year: row.year, month: row.month })
        : {
            from: String(row.week_start_date || '').slice(0, 10),
            to: String(row.week_end_date || '').slice(0, 10),
          };
      const shopOverrides = bounds?.from && bounds?.to
        ? await fetchShopDayOverrides(bounds.from, bounds.to).catch(() => ({}))
        : {};
      setAttendanceAlterModal({
        open: true,
        row,
        periodLabel,
        days: sortDayDetails(details),
        summary: data?.attendance || null,
        savingDate: null,
        shopOverrides,
        savingShopDate: null,
      });
    } catch (err) {
      setToast({
        type: 'error',
        message: err?.message || 'Failed to load attendance details',
      });
    }
  };

  const closeAttendanceAlterModal = () => {
    setAttendanceAlterModal({
      open: false,
      row: null,
      periodLabel: '',
      days: [],
      summary: null,
      savingDate: null,
      shopOverrides: {},
      savingShopDate: null,
    });
  };

  const applyShopDay = async (date, effect) => {
    const row = attendanceAlterModal.row;
    if (!row || !subscriptionAllowed || attendanceAlterModal.savingShopDate) return;
    setAttendanceAlterModal((m) => ({ ...m, savingShopDate: date }));
    setToast(null);
    try {
      const data = await saveShopDayOverride(date, effect);
      setBreakdownCache({});
      const fresh = await getPayrollBreakdownForRow(row);
      const details = Array.isArray(fresh?.attendance?.dayDetails) ? fresh.attendance.dayDetails : [];
      const bounds = payrollMode === 'monthly'
        ? periodBoundsForPayroll('monthly', { year: row.year, month: row.month })
        : {
            from: String(row.week_start_date || '').slice(0, 10),
            to: String(row.week_end_date || '').slice(0, 10),
          };
      const shopOverrides = bounds?.from && bounds?.to
        ? await fetchShopDayOverrides(bounds.from, bounds.to).catch(() => ({}))
        : {};
      setAttendanceAlterModal((m) => ({
        ...m,
        days: sortDayDetails(details),
        summary: fresh?.attendance || null,
        shopOverrides,
        savingShopDate: null,
      }));
      setShopDaysReloadKey((k) => k + 1);
      setReloadKey((k) => k + 1);
      setToast({
        type: 'success',
        message: shopDayResultMessage(date, effect, data),
      });
    } catch (err) {
      setAttendanceAlterModal((m) => ({ ...m, savingShopDate: null }));
      setToast({
        type: 'error',
        message: err.message || 'Failed to update this day',
      });
    }
  };

  const applyAttendanceOverride = async (date, action) => {
    const row = attendanceAlterModal.row;
    if (!row || !subscriptionAllowed || attendanceAlterModal.savingDate) return;
    const url =
      payrollMode === 'monthly'
        ? `/api/payroll/${row.id}/attendance-override`
        : `/api/payroll/weekly/${row.id}/attendance-override`;
    setAttendanceAlterModal((m) => ({ ...m, savingDate: date }));
    setToast(null);
    try {
      const res = await authFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: String(date).slice(0, 10), action }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.message || 'Failed to update attendance');
      }
      const json = await res.json();
      const updatedPayroll = json.data?.payroll;
      setRecords((prev) =>
        prev.map((r) =>
          r.id === row.id
            ? {
                ...r,
                present_days: updatedPayroll?.present_days ?? r.present_days,
                absence_days: updatedPayroll?.absence_days ?? r.absence_days,
                gross_salary: updatedPayroll?.gross_salary ?? r.gross_salary,
                deductions: updatedPayroll?.deductions ?? r.deductions,
                net_salary: updatedPayroll?.net_salary ?? r.net_salary,
                overtime_hours: updatedPayroll?.overtime_hours ?? r.overtime_hours,
              }
            : r
        )
      );
      setBreakdownCache({});
      const data = await getPayrollBreakdownForRow(row);
      const details = Array.isArray(data?.attendance?.dayDetails) ? data.attendance.dayDetails : [];
      setAttendanceAlterModal((m) => ({
        ...m,
        row: { ...m.row, ...updatedPayroll },
        days: sortDayDetails(details),
        summary: data?.attendance || null,
        savingDate: null,
      }));
      setReloadKey((k) => k + 1);
      setToast({
        type: 'success',
        message:
          action === 'set_on_duty'
            ? `Marked ${formatDateShort(date)} as on duty. Payroll updated.`
            : `Removed on-duty override for ${formatDateShort(date)}. Payroll updated.`,
      });
    } catch (err) {
      setAttendanceAlterModal((m) => ({ ...m, savingDate: null }));
      setToast({
        type: 'error',
        message: err.message || 'Failed to update attendance',
      });
    }
  };

  const openDeductionsModal = async (row) => {
    try {
      const periodLabel = new Date(row.year, row.month - 1, 1).toLocaleString('default', {
        month: 'long',
        year: 'numeric',
      });
      const data = await getMonthlyBreakdown(row);
      const b = data?.breakdown || {};
      const extraBreakRows =
        Array.isArray(b.breakOverstayLines) &&
        b.breakOverstayLines.some((line) => Number(line?.amount || 0) > 0)
          ? b.breakOverstayLines
              .filter(
                (line) =>
                  String(line?.name || '').toLowerCase() !== 'lunch' && Number(line?.amount || 0) > 0
              )
              .map((line) => [`${line.name} overstay`, fmt(line.amount)])
          : Number(b.otherBreakOverDeduction || 0) > 0
            ? [['Other breaks', fmt(b.otherBreakOverDeduction)]]
            : [];
      const deductionRows = [
        ['Absent Deduction', fmt(b.absenceDeduction)],
        [lateDeductionLabel(b.lateDeductionMode), fmt(b.lateDeduction)],
        ['Lunch Deduction', fmt(b.lunchOverDeduction)],
        ...extraBreakRows,
        ...(showIndiaStatutory
          ? [
              ['ESI Deduction', fmt(b.esiDeduction)],
              ['PF Deduction', fmt(b.pfDeduction)],
            ]
          : []),
        ['Permission Offset', `-${fmt(b.permissionOffsetAmount)}`],
        ['Total Deductions', fmt(b.totalDeductions)],
      ];
      setMetricModal({
        open: true,
        title: 'Deductions Breakdown',
        subtitle: `${row.employee_name} (${row.employee_code}) — ${periodLabel}`,
        headers: ['Component', 'Amount'],
        rows: deductionRows,
      });
    } catch {
      setToast({ type: 'error', message: 'Failed to load deductions details' });
    }
  };

  const openPermissionModal = async (row) => {
    try {
      const periodLabel = new Date(row.year, row.month - 1, 1).toLocaleString('default', {
        month: 'long',
        year: 'numeric',
      });
      const data = await getMonthlyBreakdown(row);
      const b = data?.breakdown || {};
      const permissionRows = [
        ['Allocated', `${formatPermissionUsedHours(Number(b.permissionHoursAllocated || 0) * 60)} hrs`],
        ['Used', `${formatPermissionUsedHours(b.permissionMinutesUsed)} hrs`],
        ['Offset Amount', fmt(b.permissionOffsetAmount)],
      ];
      setMetricModal({
        open: true,
        title: 'Permission Usage',
        subtitle: `${row.employee_name} (${row.employee_code}) — ${periodLabel}`,
        headers: ['Metric', 'Value'],
        rows: permissionRows,
      });
    } catch {
      setToast({ type: 'error', message: 'Failed to load permission details' });
    }
  };

  async function fetchAllPayrollRecordsForExport() {
    const all = [];
    let pageNum = 1;
    const limit = 500;
    let totalCount = null;
    while (true) {
      const params = new URLSearchParams();
      if (payrollMode === 'monthly') {
        params.set('year', String(year));
        if (month) params.set('month', month);
      } else {
        params.set('week_start_date', String(weekStartDate));
      }
      params.set('page', String(pageNum));
      params.set('limit', String(limit));
      if (employeeId) params.set('employee_id', employeeId);
      if (branchFilter) params.set('branch_id', branchFilter);

      const url = payrollMode === 'monthly' ? `/api/payroll?${params}` : `/api/payroll/weekly?${params}`;
      const res = await authFetch(url, { headers: { 'Content-Type': 'application/json' } });
      if (!res.ok) throw new Error('Failed to load payroll');
      const json = await res.json();
      const chunk = json.data?.data || [];
      if (totalCount == null) totalCount = Number(json.data?.total ?? 0);
      all.push(...chunk);
      if (chunk.length === 0 || chunk.length < limit || all.length >= totalCount) break;
      pageNum += 1;
    }
    return all;
  }

  function toggleSelectRow(row, checked) {
    setSelectedPayroll((prev) => {
      const next = new Map(prev);
      if (checked) next.set(row.id, row);
      else next.delete(row.id);
      return next;
    });
  }

  function toggleSelectAllOnPage(checked) {
    setSelectedPayroll((prev) => {
      const next = new Map(prev);
      if (checked) {
        displayRecords.forEach((r) => next.set(r.id, r));
      } else {
        displayRecords.forEach((r) => next.delete(r.id));
      }
      return next;
    });
  }

  function handleDownloadPayrollCsv(allRows) {
    const periodSlug =
      payrollMode === 'monthly'
        ? month
          ? `${year}-${String(month).padStart(2, '0')}`
          : `${year}-all-months`
        : weekStartDate;
    const csv = payrollRowsToCsv(allRows, payrollMode);
    triggerDownloadCsv(csv, `payroll-${payrollMode}-${periodSlug}.csv`);
    setToast({ type: 'success', message: 'Payroll CSV downloaded' });
  }

  async function handleExportAllCsv() {
    try {
      setExporting(true);
      setToast(null);
      const rows = await fetchAllPayrollRecordsForExport();
      if (rows.length === 0) {
        setToast({ type: 'error', message: 'No payroll records to export' });
        return;
      }
      await handleDownloadPayrollCsv(rows);
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Export failed' });
    } finally {
      setExporting(false);
    }
  }

  function handleExportSelectedCsv() {
    const rows = Array.from(selectedPayroll.values());
    if (rows.length === 0) {
      setToast({ type: 'error', message: 'Select at least one row' });
      return;
    }
    setToast(null);
    handleDownloadPayrollCsv(rows);
  }

  function getPayrollExportPeriodLabel() {
    if (payrollMode === 'monthly') {
      if (month) {
        return `${new Date(2000, Number(month) - 1, 1).toLocaleString('default', {
          month: 'long',
        })} ${year}`;
      }
      return `Year ${year} (all months)`;
    }
    return `Week starting ${weekStartDate}`;
  }

  function payrollPdfFilename() {
    return payrollMode === 'monthly'
      ? month
        ? `payroll-${payrollMode}-${year}-${String(month).padStart(2, '0')}.pdf`
        : `payroll-${payrollMode}-${year}-all-months.pdf`
      : `payroll-${payrollMode}-${weekStartDate}.pdf`;
  }

  function savePayrollPdf(rows) {
    if (rows.length === 0) {
      setToast({ type: 'error', message: 'No payroll records to export' });
      return;
    }
    const doc = buildPayrollPdfDocument(
      rows,
      payrollMode,
      company,
      getPayrollExportPeriodLabel()
    );
    savePdf(doc, payrollPdfFilename());
    setToast({ type: 'success', message: 'Payroll PDF downloaded' });
  }

  async function handleExportAllPdf() {
    try {
      setExporting(true);
      setToast(null);
      const rows = await fetchAllPayrollRecordsForExport();
      savePayrollPdf(rows);
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'PDF export failed' });
    } finally {
      setExporting(false);
    }
  }

  function handleExportSelectedPdf() {
    const rows = Array.from(selectedPayroll.values());
    if (rows.length === 0) {
      setToast({ type: 'error', message: 'Select at least one row' });
      return;
    }
    setToast(null);
    savePayrollPdf(rows);
  }

  async function fetchPayslipPayload(row) {
    if (payrollMode === 'weekly') {
      const params = new URLSearchParams({
        employee_id: String(row.employee_id),
        // Re-snap to Sunday (IST) to avoid any driver/UTC date-shift mismatches.
        week_start_date: snapToSundayYmd(toYmdDateString(row.week_start_date)),
      });
      const [breakdownRes, employeeRes] = await Promise.all([
        authFetch(`/api/payroll/weekly/breakdown?${params}`, { headers: { 'Content-Type': 'application/json' } }),
        authFetch(`/api/employees/${row.employee_id}`, { headers: { 'Content-Type': 'application/json' } }),
      ]);
      if (!breakdownRes.ok) throw new Error(`Failed payslip for ${row.employee_name}`);
      const breakdownJson = await breakdownRes.json();
      const employeeJson = employeeRes.ok ? await employeeRes.json() : null;
      const e = employeeJson?.data || null;
      return {
        breakdown: breakdownJson.data,
        attendanceMeta: {
          basic_salary: e?.basic_salary ?? null,
          department: e?.department || null,
          join_date: e?.join_date || null,
          shift_name: e?.shift_name || null,
        },
      };
    }

    const params = new URLSearchParams({
      employee_id: String(row.employee_id),
      year: String(row.year),
      month: String(row.month),
    });
    const [breakdownRes, employeeRes, shiftsRes] = await Promise.all([
      authFetch(`/api/payroll/breakdown?${params}`, { headers: { 'Content-Type': 'application/json' } }),
      authFetch(`/api/employees/${row.employee_id}`, { headers: { 'Content-Type': 'application/json' } }),
      authFetch('/api/shifts?limit=200', { headers: { 'Content-Type': 'application/json' } }),
    ]);
    if (!breakdownRes.ok) throw new Error(`Failed payslip for ${row.employee_name}`);

    const [breakdownJson, employeeJson, shiftsJson] = await Promise.all([
      breakdownRes.json(),
      employeeRes.ok ? employeeRes.json() : Promise.resolve(null),
      shiftsRes.ok ? shiftsRes.json() : Promise.resolve(null),
    ]);

    const e = employeeJson?.data || null;
    const shifts = Array.isArray(shiftsJson?.data) ? shiftsJson.data : [];
    const shift = shifts.find((s) => Number(s.id) === Number(e?.shift_id));

    return {
      breakdown: breakdownJson.data,
      attendanceMeta: {
        basic_salary: e?.basic_salary ?? null,
        department: e?.department || null,
        join_date: e?.join_date || null,
        shift_name: shift?.shift_name || null,
      },
    };
  }

  async function ensureCompanyForPayslipExport() {
    if (company?.name) return company;
    try {
      const res = await authFetch('/api/company', { headers: { 'Content-Type': 'application/json' } });
      if (res.ok) {
        const json = await res.json();
        if (json?.data) {
          setCompany(json.data);
          return json.data;
        }
      }
    } catch (_) {}
    return company;
  }

  async function downloadPayslipsPdf(rows) {
    if (!rows.length) {
      setToast({ type: 'error', message: 'No payroll records selected' });
      return;
    }
    setExporting(true);
    setToast(null);
    try {
      const chunkSize = 5;
      const payloadByIndex = new Array(rows.length);
      for (let start = 0; start < rows.length; start += chunkSize) {
        const chunk = rows.slice(start, start + chunkSize);
        const chunkPayloads = await Promise.all(
          chunk.map((row) => fetchPayslipPayload(row))
        );
        chunkPayloads.forEach((payload, idx) => {
          payloadByIndex[start + idx] = payload;
        });
      }

      const exportCompany = await ensureCompanyForPayslipExport();

      const doc = buildBulkPayslipsDoc(
        exportCompany,
        rows,
        payloadByIndex,
        payrollMode,
        formatPayslipPeriodLabel
      );
      const periodSlug =
        payrollMode === 'monthly'
          ? month
            ? `${year}-${String(month).padStart(2, '0')}`
            : `${year}-all-months`
          : weekStartDate;
      savePdf(doc, `payslips-${payrollMode}-${periodSlug}.pdf`);
      setToast({ type: 'success', message: `Downloaded ${rows.length} payslip${rows.length > 1 ? 's' : ''}` });
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Failed to download payslips' });
    } finally {
      setExporting(false);
    }
  }

  async function handleDownloadAllPayslipsPdf() {
    try {
      const rows = await fetchAllPayrollRecordsForExport();
      await downloadPayslipsPdf(rows);
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Failed to load payroll records' });
    }
  }

  async function handleDownloadSelectedPayslipsPdf() {
    const rows = Array.from(selectedPayroll.values());
    await downloadPayslipsPdf(rows);
  }

  async function printPayslipsPdf(rows) {
    if (!rows.length) {
      setToast({ type: 'error', message: 'No payroll records to print' });
      return;
    }
    setExporting(true);
    setToast(null);
    try {
      const chunkSize = 5;
      const payloadByIndex = new Array(rows.length);
      for (let start = 0; start < rows.length; start += chunkSize) {
        const chunk = rows.slice(start, start + chunkSize);
        const chunkPayloads = await Promise.all(
          chunk.map((row) => fetchPayslipPayload(row))
        );
        chunkPayloads.forEach((payload, idx) => {
          payloadByIndex[start + idx] = payload;
        });
      }

      const exportCompany = await ensureCompanyForPayslipExport();

      const doc = buildBulkPayslipsDoc(
        exportCompany,
        rows,
        payloadByIndex,
        payrollMode,
        formatPayslipPeriodLabel
      );
      if (!openBulkPayslipsForPrint(doc)) {
        setToast({ type: 'error', message: 'Allow pop-ups to print payslips' });
        return;
      }
      setToast({
        type: 'success',
        message: `Opened print preview for ${rows.length} payslip${rows.length > 1 ? 's' : ''} (2 per A4 page)`,
      });
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Failed to print payslips' });
    } finally {
      setExporting(false);
    }
  }

  async function handlePrintAll() {
    setToast(null);
    try {
      const rows = await fetchAllPayrollRecordsForExport();
      await printPayslipsPdf(rows);
    } catch (err) {
      setToast({ type: 'error', message: err.message || 'Failed to load payroll' });
    }
  }

  async function handlePrintSelected() {
    setToast(null);
    await printPayslipsPdf(Array.from(selectedPayroll.values()));
  }

  useEffect(() => {
    if (!detailModalOpen || !detailRow) return;
    let isMounted = true;
    setBreakdown(null);
    (async () => {
      try {
        if (payrollMode === 'weekly') {
          const params = new URLSearchParams({
            employee_id: String(detailRow.employee_id),
            // Re-snap to Sunday (IST) to avoid any driver/UTC date-shift mismatches.
            week_start_date: snapToSundayYmd(toYmdDateString(detailRow.week_start_date)),
          });

          const res = await authFetch(`/api/payroll/weekly/breakdown?${params}`, {
            headers: { 'Content-Type': 'application/json' },
          });
          if (!res.ok) throw new Error('Failed to load details');
          const json = await res.json();
          if (!isMounted) return;
          setBreakdown(json.data);

          // Minimal attendance metadata for the payslip modal (no weekly attendance/holiday endpoint yet)
          const empRes = await authFetch(`/api/employees/${detailRow.employee_id}`, {
            headers: { 'Content-Type': 'application/json' },
          });
          const empJson = empRes.ok ? await empRes.json() : null;
          const e = empJson?.data || null;
          const att = json.data?.attendance || {};

          setAttendanceMeta({
            basic_salary: e?.basic_salary ?? null,
            designation: e?.designation || null,
            department: e?.department || null,
            join_date: e?.join_date || null,
            shift_name: e?.shift_name || null,
            phone: e?.phone_number || null,
            absentDates: [],
            halfDayDates: [],
            lateDetails: [],
            lateCount: att.lateDays ?? 0,
            halfDayCount: undefined,
          });
        } else {
          const params = new URLSearchParams({
            employee_id: String(detailRow.employee_id),
            year: String(detailRow.year),
            month: String(detailRow.month),
          });

          const res = await authFetch(`/api/payroll/breakdown?${params}`, {
            headers: { 'Content-Type': 'application/json' },
          });
          if (!res.ok) throw new Error('Failed to load details');
          const json = await res.json();
          if (!isMounted) return;
          setBreakdown(json.data);

          try {
            const monthlyParams = new URLSearchParams({
              year: String(detailRow.year),
              month: String(detailRow.month),
              employee_id: String(detailRow.employee_id),
            });
            const monthlyRes = await authFetch(`/api/attendance/monthly?${monthlyParams}`, {
              headers: { 'Content-Type': 'application/json' },
            });
            const holidayParams = new URLSearchParams({
              year: String(detailRow.year),
              month: String(detailRow.month),
            });
            const payslipBounds = periodBoundsForPayroll('monthly', {
              year: detailRow.year,
              month: detailRow.month,
            });
            const [holidaysRes, weeklyOffRes, empRes, shiftsRes, shopOverrideMap] = await Promise.all([
              authFetch(`/api/holidays?${holidayParams}`, {
                headers: { 'Content-Type': 'application/json' },
              }),
              authFetch('/api/holidays/weekly-off', {
                headers: { 'Content-Type': 'application/json' },
              }),
              authFetch(`/api/employees/${detailRow.employee_id}`, {
                headers: { 'Content-Type': 'application/json' },
              }),
              authFetch('/api/shifts?limit=200', {
                headers: { 'Content-Type': 'application/json' },
              }),
              payslipBounds
                ? fetchShopDayOverrides(payslipBounds.from, payslipBounds.to).catch(() => ({}))
                : Promise.resolve({}),
            ]);
            const empMeta = {
              basic_salary: null,
              designation: null,
              department: null,
              join_date: null,
              shift_name: null,
              phone: null,
              absentDates: [],
              halfDayDates: [],
              lateDetails: [],
              lateCount: 0,
              halfDayCount: 0,
            };
            if (monthlyRes.ok) {
              const monthlyJson = await monthlyRes.json();
              const data = monthlyJson.data;
              const employee = Array.isArray(data?.employees) ? data.employees[0] : null;
              const empJson = empRes.ok ? await empRes.json() : null;
              const employeeRecord = empJson?.data || null;
              const shiftsJson = shiftsRes.ok ? await shiftsRes.json() : null;
              const shifts = Array.isArray(shiftsJson?.data) ? shiftsJson.data : [];
              const employeeShift = shifts.find((s) => Number(s.id) === Number(employeeRecord?.shift_id));
              const shiftWeeklyOffDays = Array.isArray(employeeShift?.weekly_off_days)
                ? employeeShift.weekly_off_days
                : [];
              const companyWeeklyOffJson = weeklyOffRes.ok ? await weeklyOffRes.json() : null;
              const companyWeeklyOffDays = Array.isArray(companyWeeklyOffJson?.data?.days)
                ? companyWeeklyOffJson.data.days
                : [];
              const effectiveWeeklyOffDays =
                shiftWeeklyOffDays.length > 0 ? shiftWeeklyOffDays : companyWeeklyOffDays;
              const holidayJson = holidaysRes.ok ? await holidaysRes.json() : { data: [] };
              const explicitHolidaySet = new Set(
                (holidayJson.data || [])
                  .map((h) => (h?.holiday_date || h?.date || '').slice(0, 10))
                  .filter(Boolean)
              );
              const weeklyOffDateSet = buildWeeklyOffDateSet(
                detailRow.year,
                detailRow.month,
                effectiveWeeklyOffDays
              );
              const holidayDateSet = new Set([...explicitHolidaySet, ...weeklyOffDateSet]);
              Object.entries(shopOverrideMap || {}).forEach(([date, effect]) => {
                if (effect === 'holiday') holidayDateSet.add(date);
                if (effect === 'working') holidayDateSet.delete(date);
              });
              const payrollAsOfYmd = (json?.data?.attendance?.workingDaysUpToDate || '').slice(
                0,
                10
              );
              if (employee) {
                const days = employee.days || [];
                const baseAbsentDates = days
                  .filter((d) => !d.present && !holidayDateSet.has(d.date))
                  .map((d) => d.date);
                const adjustedAbsentDates = [...baseAbsentDates];
                const treatAdjacentHolidayAsAbsent =
                  json?.data?.attendance?.treatHolidayAdjacentAbsenceAsWorking === true;
                if (treatAdjacentHolidayAsAbsent) {
                  const absentSet = new Set(baseAbsentDates);
                  for (const holidayDate of holidayDateSet) {
                    const prev = new Date(`${holidayDate}T00:00:00Z`);
                    prev.setUTCDate(prev.getUTCDate() - 1);
                    const next = new Date(`${holidayDate}T00:00:00Z`);
                    next.setUTCDate(next.getUTCDate() + 1);
                    const prevKey = prev.toISOString().slice(0, 10);
                    const nextKey = next.toISOString().slice(0, 10);
                    if (absentSet.has(prevKey) || absentSet.has(nextKey)) {
                      adjustedAbsentDates.push(holidayDate);
                    }
                  }
                }
                empMeta.absentDates = filterYmdOnOrBefore(
                  payrollAsOfYmd,
                  [...new Set(adjustedAbsentDates)]
                ).sort();
                empMeta.halfDayDates = filterYmdOnOrBefore(
                  payrollAsOfYmd,
                  days
                    .filter((d) => d.half_day && !holidayDateSet.has(d.date))
                    .map((d) => d.date)
                );
                empMeta.halfDayCount = empMeta.halfDayDates.length;
                empMeta.lateDetails = days
                  .filter((d) => d.late && !holidayDateSet.has(d.date))
                  .map((d) => ({
                    date: d.date,
                    minutes: d.minutes_late || null,
                  }))
                  .filter((row) => {
                    if (!/^\d{4}-\d{2}-\d{2}$/.test(payrollAsOfYmd)) return true;
                    return String(row.date).slice(0, 10) <= payrollAsOfYmd;
                  });
                empMeta.lateCount = empMeta.lateDetails.length;
              }
              if (employeeRecord) {
                empMeta.basic_salary = employeeRecord.basic_salary ?? null;
                empMeta.designation = employeeRecord.designation || null;
                empMeta.department = employeeRecord.department || null;
                empMeta.join_date = employeeRecord.join_date || null;
                empMeta.phone = employeeRecord.phone_number || null;
              }
              if (employeeShift) {
                empMeta.shift_name = employeeShift.shift_name || null;
              }
            }
            if (isMounted) {
              setAttendanceMeta(empMeta);
            }
          } catch {
            if (isMounted) {
              setAttendanceMeta(null);
            }
          }
        }
      } catch {
        if (isMounted) setAttendanceMeta(null);
      } finally {
        // nothing to do: modal rendering is driven by `breakdown` existence
      }
    })();
    return () => { isMounted = false; };
  }, [detailModalOpen, detailRow, payrollMode]);

  const openDetailModal = (row) => {
    setDetailRow(row);
    setDetailModalOpen(true);
  };

  const closeDetailModal = () => {
    setDetailModalOpen(false);
    setDetailRow(null);
    setBreakdown(null);
    setAttendanceMeta(null);
  };

  const toggleAdvanceDeduction = async (row, deduct) => {
    if (!subscriptionAllowed || advanceUpdatingId != null) return;
    const url =
      payrollMode === 'monthly'
        ? `/api/payroll/${row.id}/advance-deduction`
        : `/api/payroll/weekly/${row.id}/advance-deduction`;
    setAdvanceUpdatingId(row.id);
    setToast(null);
    try {
      const res = await authFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deduct }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const msg =
          errData.code === 'SUBSCRIPTION_EXPIRED'
            ? errData.message
            : errData.message || 'Failed to update advance deduction';
        throw new Error(msg);
      }
      const json = await res.json();
      const updated = json.data;
      setRecords((prev) =>
        prev.map((r) =>
          r.id === row.id
            ? {
                ...r,
                salary_advance: updated?.salary_advance ?? r.salary_advance,
                net_salary: updated?.net_salary ?? r.net_salary,
              }
            : r
        )
      );
      setReloadKey((k) => k + 1);
      setToast({
        type: 'success',
        message: deduct
          ? `Advance deducted for ${row.employee_name || 'employee'}.`
          : `Advance deduction removed for ${row.employee_name || 'employee'}.`,
      });
    } catch (err) {
      setToast({
        type: 'error',
        message: err.message || 'Failed to update advance deduction',
      });
    } finally {
      setAdvanceUpdatingId(null);
    }
  };

  const openManualAdvanceModal = (row) => {
    if (!subscriptionAllowed) return;
    setManualAdvanceModal({
      open: true,
      row,
      amount:
        getManualAdvanceAmount(row) > 0 ? String(getManualAdvanceAmount(row)) : '',
      note: row.manual_advance_note || '',
    });
  };

  const closeManualAdvanceModal = () => {
    setManualAdvanceModal({ open: false, row: null, amount: '', note: '' });
  };

  const saveManualAdvance = async (overrideAmount) => {
    const row = manualAdvanceModal.row;
    if (!row || !subscriptionAllowed || manualAdvanceSaving) return;
    const rawAmount =
      overrideAmount !== undefined ? overrideAmount : manualAdvanceModal.amount;
    const amount = Math.max(0, Number(rawAmount) || 0);
    const url =
      payrollMode === 'monthly'
        ? `/api/payroll/${row.id}/manual-advance`
        : `/api/payroll/weekly/${row.id}/manual-advance`;
    setManualAdvanceSaving(true);
    setToast(null);
    try {
      const res = await authFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount,
          note: manualAdvanceModal.note?.trim() || null,
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const msg =
          errData.code === 'SUBSCRIPTION_EXPIRED'
            ? errData.message
            : errData.message || 'Failed to save advance deduction';
        throw new Error(msg);
      }
      const json = await res.json();
      const updated = json.data?.payroll;
      setRecords((prev) =>
        prev.map((r) =>
          r.id === row.id
            ? {
                ...r,
                salary_advance: updated?.salary_advance ?? r.salary_advance,
                net_salary: updated?.net_salary ?? r.net_salary,
                manual_advance_amount: json.data?.manual_advance_amount ?? amount,
                manual_advance_note: json.data?.manual_advance_note ?? manualAdvanceModal.note,
              }
            : r
        )
      );
      closeManualAdvanceModal();
      setReloadKey((k) => k + 1);
      setToast({
        type: 'success',
        message:
          amount > 0
            ? `Diary advance of ${fmtSym(amount)} deducted for ${row.employee_name || 'employee'}.`
            : `Diary advance removed for ${row.employee_name || 'employee'}.`,
      });
    } catch (err) {
      setToast({
        type: 'error',
        message: err.message || 'Failed to save advance deduction',
      });
    } finally {
      setManualAdvanceSaving(false);
    }
  };

  const openLoanAdjustModal = async (row) => {
    if (!subscriptionAllowed || isLoanAdvanceDeducted(row)) return;
    const repayments = getPendingLoanRepayments(row);
    const scheduled = repayments.reduce((sum, repayment) => sum + Number(repayment.repayment_amount || 0), 0);
    const suggested = scheduled > 0 ? scheduled : activeLoanDeduction(row);
    if (suggested <= 0) return;
    setLoanAdjustModal({
      open: true,
      row,
      repayments,
      loans: [],
      loansLoading: true,
      selectedRepaymentId: null,
      amount: String(suggested),
      note: '',
    });
    try {
      const res = await authFetch(`/api/advance-loans/employee/${row.employee_id}`, {
        headers: { 'Content-Type': 'application/json' },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.message || 'Failed to load loans');
      const loans = (Array.isArray(json.data) ? json.data : []).filter((loan) => (
        loan.status === 'active' || loan.status === 'on_hold'
      ));
      setLoanAdjustModal((current) => (
        current.open && String(current.row?.employee_id) === String(row.employee_id)
          ? { ...current, loans, loansLoading: false }
          : current
      ));
    } catch (err) {
      setLoanAdjustModal((current) => (
        current.open ? { ...current, loansLoading: false } : current
      ));
      setToast({ type: 'error', message: err.message || 'Failed to load loans' });
    }
  };

  const closeLoanAdjustModal = () => {
    setLoanAdjustModal({
      open: false,
      row: null,
      repayments: [],
      loans: [],
      loansLoading: false,
      selectedRepaymentId: null,
      amount: '',
      note: '',
    });
  };

  const saveLoanAdjust = async () => {
    const { row, amount, note, repayments } = loanAdjustModal;
    if (!row || !subscriptionAllowed || loanAdjustSaving) return;
    const repaymentAmount = Number(amount);
    const outstanding = (loanAdjustModal.loans || []).reduce(
      (sum, loan) => sum + Number(loan.outstanding_balance || 0),
      0
    );
    const scheduled = repayments.reduce((sum, repayment) => sum + Number(repayment.repayment_amount || 0), 0);
    const cap = outstanding > 0 ? outstanding : scheduled;
    if (loanAdjustModal.loansLoading) return;
    if (!Number.isFinite(repaymentAmount) || repaymentAmount <= 0) {
      setToast({ type: 'error', message: 'Enter a valid amount greater than 0' });
      return;
    }
    if (repaymentAmount > cap + 0.001) {
      setToast({
        type: 'error',
        message: `Amount cannot exceed the outstanding balance (${fmt(cap)})`,
      });
      return;
    }
    const period = payrollMode === 'monthly'
      ? { year: Number(row.year), month: Number(row.month) }
      : (() => {
          const [year, month] = String(row.week_end_date || '').slice(0, 10).split('-').map(Number);
          return { year, month };
        })();
    setLoanAdjustSaving(true);
    setToast(null);
    try {
      const res = await authFetch(`/api/advance-loans/employee/${row.employee_id}/adjust-month`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          year: period.year,
          month: period.month,
          amount: repaymentAmount,
          override_reason: note?.trim() || null,
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.message || 'Failed to adjust loan repayment');
      }
      const json = await res.json();
      const moved = Number(json.data?.moved || 0);
      const broughtForward = Number(json.data?.brought_forward || 0);
      closeLoanAdjustModal();
      setReloadKey((k) => k + 1);
      setToast({
        type: 'success',
        message: broughtForward > 0
          ? `This month is now ${fmtSym(repaymentAmount)}, taken from the outstanding balance.`
          : moved > 0
            ? `This month is now ${fmtSym(repaymentAmount)}. ${fmtSym(moved)} moved to a later month.`
            : `Loan deduction set to ${fmtSym(repaymentAmount)} for ${row.employee_name || 'employee'}.`,
      });
    } catch (err) {
      setToast({
        type: 'error',
        message: err.message || 'Failed to adjust loan repayment',
      });
    } finally {
      setLoanAdjustSaving(false);
    }
  };

  const activeCount = employeesEligibleForGenerate.length;
  const canGeneratePayroll = modalEmployeeId ? Boolean(selectedGenerateEmployee) : activeCount > 0;

  const openGenerateModal = () => {
    const presetBranch = branchFilter || '';
    const presetEmployee = employeeId || '';
    setGenerateForm((f) => ({
      ...f,
      year,
      month: month || f.month,
      branch_id: presetBranch,
      employee_id: presetEmployee,
    }));
    setWeeklyGenerateForm((f) => ({
      ...f,
      branch_id: presetBranch,
      employee_id: presetEmployee,
    }));
    setModalOpen(true);
  };

  const formatEmployeeOption = (emp) => `${emp.name} (${emp.employee_code || emp.id})`;

  const handleGenerateAll = async (e) => {
    e.preventDefault();
    if (payrollMode === 'monthly') {
      const { year: y, month: m, employee_id: selectedEmployeeId } = generateForm;
      if (!y || !m) {
        setToast({ type: 'error', message: 'Select year and month' });
        return;
      }

      const monthLabel = new Date(2000, Number(m) - 1, 1).toLocaleString('default', {
        month: 'long',
      });
      const isSingle = Boolean(selectedEmployeeId);
      const employeeLabel = selectedGenerateEmployee
        ? formatEmployeeOption(selectedGenerateEmployee)
        : 'selected employee';

      const confirmed = window.confirm(
        isSingle
          ? `Generate payroll for ${employeeLabel} for ${monthLabel} ${y}? This will create or update the record from current attendance.`
          : `Generate payroll for ${activeCount} active employee${activeCount !== 1 ? 's' : ''} (${generateBranchLabel}) for ${monthLabel} ${y}? This will create or update records from current attendance.`
      );
      if (!confirmed) return;

      try {
        setGenerating(true);
        setToast(null);
        const noLeaveIncentiveRaw = String(generateForm.noLeaveIncentive ?? '').trim();
        const payload = {
          year: Number(y),
          month: Number(m),
          include_overtime: generateForm.includeOvertime !== false,
          treat_holiday_adjacent_absence_as_working:
            generateForm.treatHolidayAdjacentAbsenceAsWorking === true,
          encash_unused_paid_leave: generateForm.encashUnusedPaidLeave === true,
          apply_advance_repayments: generateForm.applyAdvanceRepayments === true,
        };
        if (noLeaveIncentiveRaw !== '') {
          payload.no_leave_incentive = Math.max(0, Number(noLeaveIncentiveRaw) || 0);
        }
        if (isSingle) {
          payload.employee_id = Number(selectedEmployeeId);
          if (company?.payroll_profile === 'sri_sabari_v1' && sabariHoldKeys.length) {
            payload.defer_keys = sabariHoldKeys;
          }
        } else if (generateForm.branch_id) {
          payload.branch_id = Number(generateForm.branch_id);
        }

        const res = await authFetch(
          isSingle ? '/api/payroll/generate' : '/api/payroll/generate-all',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }
        );
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          const msg =
            errData.code === 'SUBSCRIPTION_EXPIRED'
              ? errData.message
              : errData.message || 'Failed to generate payroll';
          throw new Error(msg);
        }
        const json = await res.json();
        setModalOpen(false);
        if (isSingle) {
          setGenerationFailures([]);
          setToast({ type: 'success', message: `Payroll generated for ${employeeLabel}.` });
        } else {
          const data = json.data || {};
          const generated = data.generated ?? 0;
          const failed = data.failed ?? 0;
          const errors = Array.isArray(data.errors) ? data.errors : [];
          setGenerationFailures(errors);
          const successMsg =
            failed > 0
              ? `Payroll generated for ${generated} employees. ${failed} failed.`
              : `Payroll generated for ${generated} employee${
                  generated !== 1 ? 's' : ''
                }.`;
          setToast({ type: 'success', message: successMsg });
        }
        setPage(1);
        setYear(Number(y));
        setMonth(m);
        setEmployeeId(isSingle ? String(selectedEmployeeId) : '');
        setReloadKey((k) => k + 1);
      } catch (err) {
        setToast({
          type: 'error',
          message: err.message || 'Failed to generate payroll',
        });
      } finally {
        setGenerating(false);
      }
      return;
    }

    // weekly
    const selectedEmployeeId = weeklyGenerateForm.employee_id;
    const isSingle = Boolean(selectedEmployeeId);
    const employeeLabel = selectedGenerateEmployee
      ? formatEmployeeOption(selectedGenerateEmployee)
      : 'selected employee';

    const confirmed = window.confirm(
      isSingle
        ? `Generate weekly payroll for ${employeeLabel} for week starting ${weekStartDate}? This will create or update the record from current attendance.`
        : `Generate weekly payroll for ${activeCount} active employee${activeCount !== 1 ? 's' : ''} (${generateBranchLabel}) for week starting ${weekStartDate}? This will create or update records from current attendance.`
    );
    if (!confirmed) return;

    try {
      setGenerating(true);
      setToast(null);
      const payload = {
        week_start_date: weekStartDate,
        include_overtime: weeklyGenerateForm.includeOvertime !== false,
        treat_holiday_adjacent_absence_as_working:
          weeklyGenerateForm.treatHolidayAdjacentAbsenceAsWorking === true,
        apply_advance_repayments: weeklyGenerateForm.applyAdvanceRepayments === true,
      };
      if (isSingle) {
        payload.employee_id = Number(selectedEmployeeId);
        if (company?.payroll_profile === 'sri_sabari_v1' && sabariHoldKeys.length) {
          payload.defer_keys = sabariHoldKeys;
        }
      } else if (weeklyGenerateForm.branch_id) {
        payload.branch_id = Number(weeklyGenerateForm.branch_id);
      }

      const res = await authFetch(
        isSingle ? '/api/payroll/generate-weekly' : '/api/payroll/generate-all-weekly',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const msg =
          errData.code === 'SUBSCRIPTION_EXPIRED'
            ? errData.message
            : errData.message || 'Failed to generate weekly payroll';
        throw new Error(msg);
      }
      const json = await res.json();
      setModalOpen(false);
      if (isSingle) {
        setGenerationFailures([]);
        setToast({ type: 'success', message: `Weekly payroll generated for ${employeeLabel}.` });
      } else {
        const data = json.data || {};
        const generated = data.generated ?? 0;
        const failed = data.failed ?? 0;
        const errors = Array.isArray(data.errors) ? data.errors : [];
        setGenerationFailures(errors);
        const successMsg =
          failed > 0
            ? `Weekly payroll generated for ${generated} employees. ${failed} failed.`
            : `Weekly payroll generated for ${generated} employee${
                generated !== 1 ? 's' : ''
              }.`;
        setToast({ type: 'success', message: successMsg });
      }
      setPage(1);
      setEmployeeId(isSingle ? String(selectedEmployeeId) : '');
      setReloadKey((k) => k + 1);
    } catch (err) {
      setToast({
        type: 'error',
        message: err.message || 'Failed to generate weekly payroll',
      });
    } finally {
      setGenerating(false);
    }
  };

  const shopPeriod = periodBoundsForPayroll(payrollMode, { year, month, weekStartDate });

  return (
    <div className="space-y-6">
      {toast && (
        <div className="fixed inset-x-3 top-20 z-30 sm:inset-x-auto sm:right-6">
          <div
            className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs shadow-soft ${
              toast.type === 'error'
                ? 'border-rose-100 bg-rose-50 text-rose-700'
                : 'border-emerald-100 bg-emerald-50 text-emerald-700'
            }`}
          >
            <span className="mt-0.5 text-sm">{toast.type === 'error' ? '⚠️' : '✅'}</span>
            <div>
              <p className="font-medium">{toast.type === 'error' ? 'Error' : 'Success'}</p>
              <p className="mt-0.5">{toast.message}</p>
              {toast.type !== 'error' && generationFailures.length > 0 && (
                <button
                  type="button"
                  onClick={() => setFailureModalOpen(true)}
                  className="mt-1 text-[11px] font-medium text-amber-700 underline hover:text-amber-800"
                >
                  View all failures
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                setToast(null);
              }}
              className="ml-2 text-[11px] text-slate-400 hover:text-slate-600"
            >
              Close
            </button>
          </div>
        </div>
      )}

      <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-lg font-semibold text-slate-900">Payroll</h1>
          <p className="text-xs text-slate-500">
            View and generate salary runs based on attendance and overtime.
          </p>
        </div>
        <button
          type="button"
          onClick={openGenerateModal}
          disabled={!subscriptionAllowed}
          className="inline-flex items-center rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          + Generate payroll
        </button>
      </header>

      {!subscriptionAllowed && company && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          Payroll generation is unavailable because your subscription has expired. Please renew to generate payroll.
        </div>
      )}

      <section className="rounded-xl border border-slate-100 bg-white px-4 sm:px-5 py-4 shadow-soft">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setPayrollMode('monthly');
                setPage(1);
              }}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium ${
                payrollMode === 'monthly'
                  ? 'border-blue-200 bg-blue-50 text-blue-700'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              Monthly
            </button>
            {!monthlyOnlyPayroll && (
              <button
                type="button"
                onClick={() => {
                  setPayrollMode('weekly');
                  setPage(1);
                }}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium ${
                  payrollMode === 'weekly'
                    ? 'border-blue-200 bg-blue-50 text-blue-700'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                Weekly
              </button>
            )}
          </div>

          {payrollMode === 'monthly' ? (
            <>
              <div className="flex w-full sm:w-auto items-center gap-2">
                <label className="text-[11px] font-medium text-slate-600">Year</label>
                <select
                  value={year}
                  onChange={(e) => {
                    setYear(Number(e.target.value));
                    setPage(1);
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-800"
                >
                  {[currentYear(), currentYear() - 1, currentYear() - 2].map((y) => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex w-full sm:w-auto items-center gap-2">
                <label className="text-[11px] font-medium text-slate-600">Month</label>
                <select
                  value={month}
                  onChange={(e) => {
                    setMonth(e.target.value);
                    setPage(1);
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-800"
                >
                  {MONTHS.map((m) => (
                    <option key={m.value || 'all'} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
            </>
          ) : (
            <div className="flex w-full sm:w-auto items-center gap-2">
              <label className="text-[11px] font-medium text-slate-600">Week start</label>
              <input
                type="date"
                value={weekStartDate}
                onChange={(e) => {
                  setWeekStartDate(snapToSundayYmd(e.target.value));
                  setPage(1);
                }}
                className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-800"
              />
            </div>
          )}
          <div className="flex w-full sm:w-auto items-center gap-2">
            <label className="text-[11px] font-medium text-slate-600">Employee</label>
            <select
              value={employeeId}
              onChange={(e) => { setEmployeeId(e.target.value); setPage(1); }}
              className="w-full sm:w-auto rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-800 min-w-[140px]"
            >
              <option value="">All employees</option>
              {employeesForBranch.map((emp) => (
                <option key={emp.id} value={emp.id}>{emp.name} ({emp.employee_code})</option>
              ))}
            </select>
          </div>
          <div className="flex w-full sm:w-auto items-center gap-2">
            <label className="text-[11px] font-medium text-slate-600">Branch</label>
            <select
              value={branchFilter}
              onChange={(e) => {
                setBranchFilter(e.target.value);
                setPage(1);
              }}
              className="w-full sm:w-auto rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-800 min-w-[140px]"
            >
              <option value="">All branches</option>
              {(branchOptions || []).map((b) => (
                <option key={String(b.id)} value={String(b.id)}>
                  {b.name || `Branch #${b.id}`}
                </option>
              ))}
            </select>
          </div>
          <div className="relative ml-auto" ref={columnMenuRef}>
            <button
              type="button"
              onClick={() => setColumnMenuOpen((v) => !v)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Columns
            </button>
            {columnMenuOpen && (
              <div className="absolute right-0 z-20 mt-2 w-52 rounded-lg border border-slate-200 bg-white p-2 shadow-lg">
                <p className="px-2 pb-1 text-[10px] font-medium text-slate-500 uppercase tracking-wide">
                  Show Columns
                </p>
                <div className="max-h-64 overflow-y-auto">
                  {PAYROLL_COLUMNS.map((col) => (
                    <label
                      key={col.key}
                      className="flex items-center gap-2 rounded px-2 py-1 text-xs text-slate-700 hover:bg-slate-50 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={isColumnVisible(col.key)}
                        onChange={() => toggleColumnVisibility(col.key)}
                        className="rounded border-slate-300 text-blue-600"
                      />
                      <span>{col.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-medium text-slate-500">Active filters:</span>
          <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700">
            Mode: {payrollMode === 'monthly' ? 'Monthly' : 'Weekly'}
          </span>
          {payrollMode === 'monthly' ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700">
              Period:{' '}
              {month
                ? `${new Date(2000, Number(month) - 1, 1).toLocaleString('default', { month: 'long' })} ${year}`
                : `Year ${year} (all months)`}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700">
              Week: {weekStartDate}
            </span>
          )}
          <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700">
            Branch:{' '}
            {branchFilter
              ? branchOptions.find((b) => String(b.id) === String(branchFilter))?.name || `#${branchFilter}`
              : 'All'}
            {branchFilter && (
              <button
                type="button"
                onClick={() => {
                  setBranchFilter('');
                  setPage(1);
                }}
                className="ml-1 text-slate-400 hover:text-slate-700"
                title="Clear branch filter"
              >
                ×
              </button>
            )}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700">
            Employee:{' '}
            {employeeId
              ? `${employees.find((e) => String(e.id) === String(employeeId))?.name || employeeId}`
              : 'All'}
            {employeeId && (
              <button
                type="button"
                onClick={() => {
                  setEmployeeId('');
                  setPage(1);
                }}
                className="ml-1 text-slate-400 hover:text-slate-700"
                title="Clear employee filter"
              >
                ×
              </button>
            )}
          </span>
        </div>

        {error && (
          <div className="mb-3 rounded-md border border-rose-100 bg-rose-50 px-3 py-2 text-[11px] text-rose-700">
            {error}
          </div>
        )}

        <ShopDayOverrides
          from={shopPeriod?.from}
          to={shopPeriod?.to}
          disabled={!subscriptionAllowed}
          reloadKey={shopDaysReloadKey}
          onSaved={(message) => {
            setToast({ type: 'success', message });
            setBreakdownCache({});
            setReloadKey((k) => k + 1);
          }}
          onError={(message) => setToast({ type: 'error', message })}
        />

        {!loading && total > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-2 border-b border-slate-100 pb-3">
            <span className="text-[11px] font-medium text-slate-600">Export</span>
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleExportAllCsv()}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:border-primary-200 hover:bg-primary-50 disabled:opacity-50"
            >
              {exporting ? 'Loading...' : 'Download CSV (all)'}
            </button>
            <button
              type="button"
              disabled={exporting || selectedPayroll.size === 0}
              onClick={handleExportSelectedCsv}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:border-primary-200 hover:bg-primary-50 disabled:opacity-50"
            >
              Download CSV (selected)
            </button>
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleExportAllPdf()}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:border-primary-200 hover:bg-primary-50 disabled:opacity-50"
            >
              {exporting ? 'Loading...' : 'Download PDF (all)'}
            </button>
            <button
              type="button"
              disabled={exporting || selectedPayroll.size === 0}
              onClick={handleExportSelectedPdf}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:border-primary-200 hover:bg-primary-50 disabled:opacity-50"
            >
              Download PDF (selected)
            </button>
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleDownloadAllPayslipsPdf()}
              className="rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-[11px] font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50"
            >
              {exporting ? 'Loading...' : 'Download Payslips PDF (all)'}
            </button>
            <button
              type="button"
              disabled={exporting || selectedPayroll.size === 0}
              onClick={() => void handleDownloadSelectedPayslipsPdf()}
              className="rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-[11px] font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50"
            >
              Download Payslips PDF (selected)
            </button>
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handlePrintAll()}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:border-primary-200 hover:bg-primary-50 disabled:opacity-50"
            >
              {exporting ? 'Loading...' : 'Print (all)'}
            </button>
            <button
              type="button"
              disabled={exporting || selectedPayroll.size === 0}
              onClick={() => void handlePrintSelected()}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:border-primary-200 hover:bg-primary-50 disabled:opacity-50"
            >
              Print (selected)
            </button>
            {selectedPayroll.size > 0 && (
              <span className="text-[11px] text-slate-500">
                {selectedPayroll.size} selected
              </span>
            )}
          </div>
        )}

        {loading ? (
          <div className="space-y-2">
            {Array.from({ length: 5 }).map((_, i) => (
              <div
                key={i}
                className="h-14 rounded-lg bg-slate-50 animate-pulse"
              />
            ))}
          </div>
        ) : displayRecords.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/60 px-4 py-8 text-center text-xs text-slate-500">
            No payroll records for this period. Use &quot;Generate payroll&quot; to create records from attendance.
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1080px] text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-600">
                    <th className="w-10 pb-2 pr-2 font-medium">
                      <input
                        ref={selectAllHeaderRef}
                        type="checkbox"
                        checked={allOnPageSelected}
                        onChange={(e) => toggleSelectAllOnPage(e.target.checked)}
                        className="rounded border-slate-300 text-blue-600"
                        aria-label="Select all on this page"
                      />
                    </th>
                    {isColumnVisible('employee') && (
                      <th className="pb-2 pr-3 font-medium">Employee</th>
                    )}
                    {isColumnVisible('period') && (
                      <th className="pb-2 pr-3 font-medium">Period</th>
                    )}
                    {isColumnVisible('present') && (
                      <th className="pb-2 pr-3 font-medium text-right">Present</th>
                    )}
                    {isColumnVisible('lateArrivals') && (
                      <th className="pb-2 pr-3 font-medium text-right">Late arrivals</th>
                    )}
                    {isColumnVisible('overtime') && (
                      <th className="pb-2 pr-3 font-medium text-right">Overtime (hrs)</th>
                    )}
                    {isColumnVisible('absent') && (
                      <th className="pb-2 pr-3 font-medium text-right">Absent days</th>
                    )}
                    {isColumnVisible('deductions') && (
                      <th className="pb-2 pr-3 font-medium text-right">Deductions</th>
                    )}
                    {isColumnVisible('permissionUsed') && (
                      <th className="pb-2 pr-3 font-medium text-right">Permission used</th>
                    )}
                    {isColumnVisible('permissionOffset') && (
                      <th className="pb-2 pr-3 font-medium text-right">Permission offset</th>
                    )}
                    {isColumnVisible('advance') && (
                      <th className="pb-2 pr-3 font-medium text-right">
                        Advance
                        <span className="block text-[10px] font-normal text-slate-400">
                          Diary + loan
                        </span>
                      </th>
                    )}
                    {isColumnVisible('incentive') && (
                      <th className="pb-2 pr-3 font-medium text-right">Incentive</th>
                    )}
                    {isColumnVisible('netSalary') && (
                      <th className="pb-2 pr-3 font-medium text-right">Net salary</th>
                    )}
                    {isColumnVisible('totalPaid') && (
                      <th className="pb-2 pr-3 font-medium text-right">Paid</th>
                    )}
                    {isColumnVisible('balanceDue') && (
                      <th className="pb-2 pr-3 font-medium text-right">Balance</th>
                    )}
                    {isColumnVisible('paymentStatus') && (
                      <th className="pb-2 pr-3 font-medium">Payment status</th>
                    )}
                    {isColumnVisible('paymentAction') && (
                      <th className="pb-2 pr-3 font-medium">Payment</th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {displayRecords.map((row) => (
                    <tr
                      key={row.id}
                      onClick={() => openDetailModal(row)}
                      className="border-b border-slate-100 hover:bg-slate-50/50 cursor-pointer"
                    >
                      <td
                        className="py-3 pr-2 align-middle"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={selectedPayroll.has(row.id)}
                          onChange={(e) => toggleSelectRow(row, e.target.checked)}
                          className="rounded border-slate-300 text-blue-600"
                          aria-label={`Select ${row.employee_name || 'row'}`}
                        />
                      </td>
                      {isColumnVisible('employee') && (
                        <td className="py-3 pr-3">
                          <span className="font-medium text-slate-900">{row.employee_name}</span>
                          <span className="ml-1 text-slate-500">({row.employee_code})</span>
                        </td>
                      )}
                      {isColumnVisible('period') && (
                        <td className="py-3 pr-3 text-slate-700">
                          {payrollMode === 'monthly'
                            ? new Date(row.year, row.month - 1, 1).toLocaleString('default', {
                                month: 'short',
                                year: 'numeric',
                              })
                            : formatWeekLabel(row.week_start_date, row.week_end_date)}
                        </td>
                      )}
                      {isColumnVisible('present') && (
                        <td className="py-3 pr-3 text-right text-slate-700">
                          <div className="flex flex-col items-end gap-0.5">
                            <span>
                              {row.present_days} / {row.total_days}
                            </span>
                            {subscriptionAllowed && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void openAbsentModal(row);
                                }}
                                className="text-[10px] font-medium text-blue-700 underline decoration-dotted underline-offset-2 hover:text-blue-800"
                              >
                                Alter attendance
                              </button>
                            )}
                          </div>
                        </td>
                      )}
                      {isColumnVisible('lateArrivals') && (
                        <td className="py-3 pr-3 text-right text-slate-700">
                          {(() => {
                            const lateCount = Number(lateCountByEmployeeId[row.employee_id]);
                            if (!Number.isFinite(lateCount)) return '—';
                            if (lateCount <= 0) return '0';
                            return (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openLateArrivalsModal(row);
                                }}
                                className="font-semibold text-amber-700 underline decoration-dotted underline-offset-2 hover:text-amber-800"
                                title="View late arrival dates"
                              >
                                {lateCount}
                              </button>
                            );
                          })()}
                        </td>
                      )}
                      {isColumnVisible('overtime') && (
                        <td className="py-3 pr-3 text-right">
                          {Number(row.overtime_hours) > 0 ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openOvertimeModal(row);
                              }}
                              className="font-semibold text-emerald-700 underline decoration-dotted underline-offset-2 hover:text-emerald-800"
                              title="View overtime details"
                            >
                              +{row.overtime_hours}
                            </button>
                          ) : (
                            <span className="text-slate-600">{row.overtime_hours}</span>
                          )}
                        </td>
                      )}
                      {isColumnVisible('absent') && (
                        <td className="py-3 pr-3 text-right text-slate-800">
                          {(() => {
                            const absentDaysRaw = row.absence_days;
                            const fallback = Math.max(
                              0,
                              Number(row.total_days || 0) - Number(row.present_days || 0)
                            );
                            const value = absentDaysRaw != null ? Number(absentDaysRaw) : fallback;
                            if (!Number.isFinite(value)) return '0';
                            const display = Number.isInteger(value) ? String(value) : value.toFixed(2);
                            if (value <= 0) return <span className="text-slate-600">{display}</span>;
                            return (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void openAbsentModal(row);
                                }}
                                className="font-semibold text-rose-700 underline decoration-dotted underline-offset-2 hover:text-rose-800"
                                title="View absent days"
                              >
                                {display}
                              </button>
                            );
                          })()}
                        </td>
                      )}
                      {isColumnVisible('deductions') && (
                        <td className="py-3 pr-3 text-right text-amber-700 font-medium">
                          {Number(row.deductions) > 0 ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void openDeductionsModal(row);
                              }}
                              className="font-semibold text-amber-700 underline decoration-dotted underline-offset-2 hover:text-amber-800"
                              title="View deductions breakdown"
                            >
                              −{fmt(row.deductions)}
                            </button>
                          ) : (
                            <span>−{fmt(row.deductions)}</span>
                          )}
                        </td>
                      )}
                      {isColumnVisible('permissionUsed') && (
                        <td className="py-3 pr-3 text-right text-slate-700">
                          {Number(row.permission_minutes_used || 0) > 0 ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void openPermissionModal(row);
                              }}
                              className="font-semibold text-blue-700 underline decoration-dotted underline-offset-2 hover:text-blue-800"
                              title="View permission details"
                            >
                              {formatPermissionUsedHours(row.permission_minutes_used)}h
                            </button>
                          ) : (
                            <span>{formatPermissionUsedHours(row.permission_minutes_used)}h</span>
                          )}
                        </td>
                      )}
                      {isColumnVisible('permissionOffset') && (
                        <td className="py-3 pr-3 text-right text-emerald-700 font-medium">
                          −{fmt(row.permission_offset_amount)}
                        </td>
                      )}
                      {isColumnVisible('advance') && (
                        <td
                          className="py-3 pr-3 text-right align-middle"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="flex flex-col items-end gap-1">
                            <button
                              type="button"
                              disabled={!subscriptionAllowed || manualAdvanceSaving}
                              onClick={() => openManualAdvanceModal(row)}
                              className={`text-[11px] font-medium underline decoration-dotted underline-offset-2 ${
                                getManualAdvanceAmount(row) > 0
                                  ? 'text-amber-700 hover:text-amber-800'
                                  : 'text-blue-700 hover:text-blue-800'
                              } disabled:opacity-50`}
                              title="Enter advance amount from your diary"
                            >
                              {getManualAdvanceAmount(row) > 0
                                ? `Diary −${fmt(getManualAdvanceAmount(row))}`
                                : '+ Diary advance'}
                            </button>
                            {hasLoanDeductionOption(row) && (
                              <label
                                className={`inline-flex items-center justify-end gap-1.5 ${
                                  subscriptionAllowed && advanceUpdatingId !== row.id
                                    ? 'cursor-pointer'
                                    : 'cursor-default'
                                }`}
                                title={
                                  isLoanAdvanceDeducted(row)
                                    ? 'Loan advance deducted from net salary'
                                    : 'Check to deduct this loan from net salary'
                                }
                              >
                                <input
                                  type="checkbox"
                                  checked={isLoanAdvanceDeducted(row)}
                                  disabled={
                                    !subscriptionAllowed ||
                                    advanceUpdatingId === row.id
                                  }
                                  onChange={(e) => void toggleAdvanceDeduction(row, e.target.checked)}
                                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                                  aria-label={`Deduct loan advance for ${row.employee_name || 'employee'}`}
                                />
                                <span
                                  className={`text-[11px] font-medium ${
                                    isLoanAdvanceDeducted(row)
                                      ? 'text-amber-700'
                                      : 'text-slate-500'
                                  }`}
                                >
                                  {isLoanAdvanceDeducted(row) ? (
                                    <>Loan −{fmt(loanOptionAmount(row))}</>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={!subscriptionAllowed || advanceUpdatingId === row.id}
                                      onClick={() => openLoanAdjustModal(row)}
                                      className="underline decoration-dotted underline-offset-2 hover:text-amber-700 disabled:opacity-50"
                                      title="Click to set how much of the loan to deduct this month"
                                    >
                                      Loan −{fmt(loanOptionAmount(row))}
                                    </button>
                                  )}
                                </span>
                              </label>
                            )}
                            {getAppliedAdvanceTotal(row) > 0 && (
                              <span className="text-[10px] font-semibold text-amber-800">
                                Total −{fmt(getAppliedAdvanceTotal(row))}
                              </span>
                            )}
                          </div>
                        </td>
                      )}
                      {isColumnVisible('incentive') && (
                        <td className="py-3 pr-3 text-right text-emerald-600 font-medium">
                          +{fmt(row.no_leave_incentive)}
                        </td>
                      )}
                      {isColumnVisible('netSalary') && (
                        <td className="py-3 pr-3 text-right font-semibold text-slate-900">
                          {fmt(row.net_salary)}
                        </td>
                      )}
                      {isColumnVisible('totalPaid') && (
                        <td className="py-3 pr-3 text-right text-emerald-700">
                          {fmt(row.total_paid)}
                        </td>
                      )}
                      {isColumnVisible('balanceDue') && (
                        <td className="py-3 pr-3 text-right font-medium text-amber-700">
                          {fmt(row.balance_due)}
                        </td>
                      )}
                      {isColumnVisible('paymentStatus') && (
                        <td className="py-3 pr-3">
                          {paymentStatusBadge(row.payment_status || 'unpaid')}
                        </td>
                      )}
                      {isColumnVisible('paymentAction') && (
                        <td className="py-3 pr-3" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            disabled={!subscriptionAllowed}
                            onClick={() => setRecordPaymentModal({ open: true, row })}
                            className="text-[11px] font-medium text-emerald-700 underline decoration-dotted underline-offset-2 hover:text-emerald-800 disabled:opacity-50"
                          >
                            Record payment
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {totalPages > 1 && (
              <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between border-t border-slate-100 pt-3 text-[11px] text-slate-500">
                <p>
                  Showing {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, total)} of {total}
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="rounded border border-slate-200 px-2 py-1 font-medium disabled:opacity-50 hover:border-primary-200 hover:text-primary-700"
                  >
                    Prev
                  </button>
                  <span>Page {page} of {totalPages}</span>
                  <button
                    type="button"
                    disabled={page >= totalPages}
                    onClick={() => setPage((p) => p + 1)}
                    className="rounded border border-slate-200 px-2 py-1 font-medium disabled:opacity-50 hover:border-primary-200 hover:text-primary-700"
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {modalOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center overflow-y-auto bg-slate-900/40 p-3">
          <div className="flex w-full max-w-sm max-h-[90vh] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-soft">
            <div className="shrink-0 border-b border-slate-100 px-4 py-4">
              <h2 className="text-sm font-semibold text-slate-900">
                {modalEmployeeId
                  ? 'Generate payroll'
                  : payrollMode === 'monthly'
                    ? 'Generate payroll for all'
                    : 'Generate weekly payroll for all'}
              </h2>
              <p className="mt-1 text-[11px] text-slate-500">
                {modalEmployeeId && selectedGenerateEmployee
                  ? payrollMode === 'monthly'
                    ? `Create or update payroll for ${formatEmployeeOption(selectedGenerateEmployee)} for the selected month.`
                    : `Create or update weekly payroll for ${formatEmployeeOption(selectedGenerateEmployee)} starting from ${weekStartDate}.`
                  : modalEmployeeId
                    ? 'Selected employee is not eligible. Choose another employee or clear the selection.'
                  : activeCount > 0
                    ? payrollMode === 'monthly'
                      ? `Create or update payroll for ${activeCount} active employee${activeCount !== 1 ? 's' : ''} (${generateBranchLabel}) for the selected month. Uses current attendance data.`
                      : `Create or update weekly payroll for ${activeCount} active employee${activeCount !== 1 ? 's' : ''} (${generateBranchLabel}) starting from ${weekStartDate}. Uses current attendance data.`
                    : modalBranchId
                      ? 'No eligible employees in the selected branch. Choose another branch or add employees.'
                      : 'No eligible employees. Add active employees to generate payroll.'}
              </p>
            </div>
            <form onSubmit={handleGenerateAll} className="flex min-h-0 flex-1 flex-col">
              <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
              <div>
                <label className="text-[11px] font-medium text-slate-700">Branch</label>
                <select
                  value={modalBranchId}
                  onChange={(e) => {
                    const branch_id = e.target.value;
                    if (payrollMode === 'monthly') {
                      setGenerateForm((f) => ({ ...f, branch_id, employee_id: '' }));
                    } else {
                      setWeeklyGenerateForm((f) => ({ ...f, branch_id, employee_id: '' }));
                    }
                  }}
                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800"
                >
                  <option value="">All branches</option>
                  {(branchOptions || []).map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[10px] text-slate-500">
                  Narrow employees by branch, or leave as all branches for company-wide payroll.
                </p>
              </div>
              <div>
                <label className="text-[11px] font-medium text-slate-700">Employee</label>
                <select
                  value={modalEmployeeId}
                  onChange={(e) => {
                    const employee_id = e.target.value;
                    if (payrollMode === 'monthly') {
                      setGenerateForm((f) => ({ ...f, employee_id }));
                    } else {
                      setWeeklyGenerateForm((f) => ({ ...f, employee_id }));
                    }
                  }}
                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800"
                >
                  <option value="">
                    {modalBranchId ? 'All employees in branch' : 'All employees'}
                  </option>
                  {employeesEligibleForGenerate.map((emp) => (
                    <option key={emp.id} value={emp.id}>
                      {formatEmployeeOption(emp)}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[10px] text-slate-500">
                  Pick one employee for individual payroll, or leave blank to generate for everyone in scope.
                </p>
              </div>
              {payrollMode === 'monthly' ? (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-[11px] font-medium text-slate-700">Year</label>
                    <select
                      value={generateForm.year}
                      onChange={(e) =>
                        setGenerateForm((f) => ({ ...f, year: e.target.value }))
                      }
                      className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800"
                    >
                      {[currentYear(), currentYear() - 1].map((y) => (
                        <option key={y} value={y}>
                          {y}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-700">Month</label>
                    <select
                      value={generateForm.month}
                      onChange={(e) =>
                        setGenerateForm((f) => ({ ...f, month: e.target.value }))
                      }
                      className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800"
                    >
                      {MONTHS.filter((m) => m.value).map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3">
                  <div>
                    <label className="text-[11px] font-medium text-slate-700">Week start (Sunday)</label>
                    <input
                      type="date"
                      value={weekStartDate}
                      onChange={(e) => setWeekStartDate(snapToSundayYmd(e.target.value))}
                      className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800"
                    />
                  </div>
                </div>
              )}
              <div className="space-y-2 border-t border-slate-100 pt-3">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={
                      payrollMode === 'monthly'
                        ? generateForm.includeOvertime
                        : weeklyGenerateForm.includeOvertime
                    }
                    onChange={(e) => {
                      const checked = e.target.checked;
                      if (payrollMode === 'monthly') {
                        setGenerateForm((f) => ({ ...f, includeOvertime: checked }));
                      } else {
                        setWeeklyGenerateForm((f) => ({ ...f, includeOvertime: checked }));
                      }
                    }}
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                  <span className="text-[11px] text-slate-700">Include overtime in pay</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={
                      payrollMode === 'monthly'
                        ? generateForm.treatHolidayAdjacentAbsenceAsWorking
                        : weeklyGenerateForm.treatHolidayAdjacentAbsenceAsWorking
                    }
                    onChange={(e) => {
                      const checked = e.target.checked;
                      if (payrollMode === 'monthly') {
                        setGenerateForm((f) => ({
                          ...f,
                          treatHolidayAdjacentAbsenceAsWorking: checked,
                        }));
                      } else {
                        setWeeklyGenerateForm((f) => ({
                          ...f,
                          treatHolidayAdjacentAbsenceAsWorking: checked,
                        }));
                      }
                    }}
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                  <span className="text-[11px] text-slate-700">Treat holiday as working day when adjacent day is absent</span>
                </label>
                <p className="text-[10px] text-slate-500">
                  If enabled, e.g. Sunday is holiday and staff is absent Monday, both Sunday and Monday count as absent (2 days). Also applies when the second half of the previous day or the first half of the next day is missed (weekly off + that half day count as absent).
                </p>
              </div>
              {payrollMode === 'monthly' ? (
                <div className="space-y-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={generateForm.applyAdvanceRepayments === true}
                      onChange={(e) =>
                        setGenerateForm((f) => ({
                          ...f,
                          applyAdvanceRepayments: e.target.checked,
                        }))
                      }
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    <span className="text-[11px] text-slate-700">
                      Deduct advances now
                    </span>
                  </label>
                  <p className="text-[10px] text-slate-500">
                    Deducts each employee’s pending advance for this month, across all their loans. Money already recorded on the Advance page is not deducted again. If unchecked, the pending amount stays due and can be deducted per employee from the payroll table.
                  </p>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={generateForm.encashUnusedPaidLeave === true}
                      onChange={(e) =>
                        setGenerateForm((f) => ({
                          ...f,
                          encashUnusedPaidLeave: e.target.checked,
                        }))
                      }
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    <span className="text-[11px] text-slate-700">
                      Encash unused paid leave (full month only)
                    </span>
                  </label>
                  <p className="text-[10px] text-slate-500">
                    Adds unused shift paid leave to salary only when this is ticked. Full absent days and half days both count as leave taken. Applies only when the month is complete.
                  </p>
                  <label className="text-[11px] font-medium text-slate-700">
                    Incentive for no leave ({moneySym})
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    placeholder="0"
                    value={generateForm.noLeaveIncentive}
                    onChange={(e) =>
                      setGenerateForm((f) => ({ ...f, noLeaveIncentive: e.target.value }))
                    }
                    className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800"
                  />
                  <p className="text-[10px] text-slate-500 mt-0.5">
                    Blank = use shift policy. 0 = disable incentive. Any other value = manual override in rupees.
                    Applies when month is complete and there are no unpaid absence days after shift paid leave.
                  </p>
                </div>
              ) : (
                <div className="space-y-2 border-t border-slate-100 pt-3">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={weeklyGenerateForm.applyAdvanceRepayments === true}
                      onChange={(e) =>
                        setWeeklyGenerateForm((f) => ({
                          ...f,
                          applyAdvanceRepayments: e.target.checked,
                        }))
                      }
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    <span className="text-[11px] text-slate-700">
                      Deduct advances now
                    </span>
                  </label>
                  <p className="text-[10px] text-slate-500">
                    Deducts each employee’s pending advance for this month, across all their loans. Money already recorded on the Advance page is not deducted again. If unchecked, the pending amount stays due and can be deducted per employee from the payroll table.
                  </p>
                </div>
              )}
              {company?.payroll_profile === 'sri_sabari_v1' && modalEmployeeId && (
                <div className="space-y-2 border-t border-slate-100 pt-3">
                  <p className="text-[11px] font-medium text-slate-800">
                    Deductions on this salary
                  </p>
                  <p className="text-[10px] text-slate-500">
                    Untick a line to hold it for the next salary instead of deducting it now.
                  </p>
                  {[
                    ...sabariPreview.deferrable,
                    ...sabariPreview.pending.map((row) => ({
                      key: `carry:${row.id}`,
                      label: row.note ? `Brought forward — ${row.note}` : 'Brought forward',
                      amount: row.amount,
                    })),
                  ].map((line) => (
                    <label key={line.key} className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={!sabariHoldKeys.includes(line.key)}
                        onChange={(e) => {
                          setSabariHoldKeys((keys) =>
                            e.target.checked ? keys.filter((key) => key !== line.key) : [...keys, line.key]
                          );
                        }}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                      />
                      <span className="text-[11px] text-slate-700">
                        {line.label} · ₹{line.amount}
                      </span>
                    </label>
                  ))}
                  {sabariPreview.deferrable.length === 0 && sabariPreview.pending.length === 0 && (
                    <p className="text-[10px] text-slate-500">No deductions to hold for this period.</p>
                  )}
                </div>
              )}
              </div>
              <div className="flex shrink-0 justify-end gap-2 border-t border-slate-100 bg-white px-4 py-3">
                <button
                  type="button"
                  disabled={generating}
                  onClick={() => setModalOpen(false)}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-medium text-slate-600 hover:border-slate-300"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={generating || !canGeneratePayroll}
                  className="rounded-lg bg-blue-600 px-3 py-1.5 text-[11px] font-medium text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
                >
                  {generating
                    ? 'Generating...'
                    : modalEmployeeId
                      ? 'Generate payroll'
                      : payrollMode === 'monthly'
                        ? 'Generate for all'
                        : 'Generate weekly for all'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {detailModalOpen && detailRow && (
        <PayslipModal
          open={detailModalOpen}
          onClose={closeDetailModal}
          company={company}
          payrollRow={detailRow}
          breakdown={breakdown}
          attendanceDetails={attendanceMeta}
          payrollMode={payrollMode}
          onPaymentRecorded={() => setReloadKey((k) => k + 1)}
        />
      )}

      <RecordPaymentModal
        open={recordPaymentModal.open}
        onClose={() => setRecordPaymentModal({ open: false, row: null })}
        payrollRow={recordPaymentModal.row}
        payrollMode={payrollMode}
        onSaved={() => {
          setRecordPaymentModal({ open: false, row: null });
          setReloadKey((k) => k + 1);
        }}
      />

      {manualAdvanceModal.open && manualAdvanceModal.row && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3">
          <div className="w-full max-w-md rounded-xl bg-white p-4 shadow-soft">
            <h2 className="text-sm font-semibold text-slate-900">Diary advance deduction</h2>
            <p className="mt-1 text-xs text-slate-600">
              {manualAdvanceModal.row.employee_name} ({manualAdvanceModal.row.employee_code})
              {' — '}
              {payrollMode === 'monthly'
                ? new Date(
                    manualAdvanceModal.row.year,
                    manualAdvanceModal.row.month - 1,
                    1
                  ).toLocaleString('default', { month: 'long', year: 'numeric' })
                : formatWeekLabel(
                    manualAdvanceModal.row.week_start_date,
                    manualAdvanceModal.row.week_end_date
                  )}
            </p>
            <p className="mt-2 text-[11px] text-slate-500">
              Enter the advance amount noted in your diary. It will be deducted from net salary for this payroll.
            </p>
            <div className="mt-4 space-y-3">
              <div>
                <label className="text-[11px] font-medium text-slate-700">Amount ({moneySym})</label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={manualAdvanceModal.amount}
                  onChange={(e) =>
                    setManualAdvanceModal((m) => ({ ...m, amount: e.target.value }))
                  }
                  placeholder="0"
                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800"
                />
              </div>
              <div>
                <label className="text-[11px] font-medium text-slate-700">
                  Note <span className="font-normal text-slate-400">(optional)</span>
                </label>
                <input
                  type="text"
                  value={manualAdvanceModal.note}
                  onChange={(e) =>
                    setManualAdvanceModal((m) => ({ ...m, note: e.target.value }))
                  }
                  placeholder="e.g. Diary ref, date given"
                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800"
                />
              </div>
            </div>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              {getManualAdvanceAmount(manualAdvanceModal.row) > 0 && (
                <button
                  type="button"
                  disabled={manualAdvanceSaving}
                  onClick={() => void saveManualAdvance(0)}
                  className="mr-auto rounded-lg border border-rose-200 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                >
                  Remove advance
                </button>
              )}
              <button
                type="button"
                onClick={closeManualAdvanceModal}
                disabled={manualAdvanceSaving}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void saveManualAdvance()}
                disabled={manualAdvanceSaving}
                className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {manualAdvanceSaving ? 'Saving…' : 'Save & deduct'}
              </button>
            </div>
          </div>
        </div>
      )}

      {loanAdjustModal.open && loanAdjustModal.row && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3">
          <div className="w-full max-w-md rounded-xl bg-white p-4 shadow-soft">
            <h2 className="text-sm font-semibold text-slate-900">Adjust loan repayment</h2>
            <p className="mt-1 text-xs text-slate-600">
              {loanAdjustModal.row.employee_name} ({loanAdjustModal.row.employee_code})
              {' — '}
              {payrollMode === 'monthly'
                ? new Date(
                    loanAdjustModal.row.year,
                    loanAdjustModal.row.month - 1,
                    1
                  ).toLocaleString('default', { month: 'long', year: 'numeric' })
                : formatWeekLabel(
                    loanAdjustModal.row.week_start_date,
                    loanAdjustModal.row.week_end_date
                  )}
            </p>
            <p className="mt-2 text-[11px] text-slate-500">
              Outstanding is everything still owed on all loans. Deduct this month can be any amount up to that balance.
            </p>
            {(() => {
              const repayments = loanAdjustModal.repayments;
              const loans = loanAdjustModal.loans || [];
              const scheduled = repayments.reduce((sum, repayment) => sum + Number(repayment.repayment_amount || 0), 0);
              const dueByLoan = new Map();
              repayments.forEach((repayment) => {
                const key = String(repayment.loan_id);
                dueByLoan.set(key, (dueByLoan.get(key) || 0) + Number(repayment.repayment_amount || 0));
              });
              const loanTotal = loans.reduce((sum, loan) => sum + Number(loan.loan_amount || 0), 0);
              const outstanding = loans.reduce((sum, loan) => sum + Number(loan.outstanding_balance || 0), 0);
              return (
                <div className="mt-3 rounded-lg border border-slate-100 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
                  <div className="flex justify-between gap-2">
                    <span>Due this month</span>
                    <span className="font-medium text-slate-800">{fmt(scheduled)}</span>
                  </div>
                  <div className="mt-1 flex justify-between gap-2">
                    <span>Total given ({loanAdjustModal.loansLoading ? '…' : loans.length} loan{loans.length === 1 ? '' : 's'})</span>
                    <span>{loanAdjustModal.loansLoading ? '…' : fmt(loanTotal)}</span>
                  </div>
                  <div className="mt-1 flex justify-between gap-2">
                    <span>Outstanding balance</span>
                    <span className="font-medium text-amber-800">{loanAdjustModal.loansLoading ? '…' : fmt(outstanding)}</span>
                  </div>
                  {loans.length > 0 && (
                    <div className="mt-2 space-y-1 border-t border-slate-200 pt-2">
                      {loans.map((loan) => {
                        const due = dueByLoan.get(String(loan.id)) || 0;
                        return (
                          <div key={loan.id} className="flex justify-between gap-2 text-slate-500">
                            <span>Loan #{loan.id}</span>
                            <span>
                              {fmt(loan.outstanding_balance)} left
                              {due > 0 ? ` · ${fmt(due)} this month` : ''}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })()}
            <div className="mt-4 space-y-3">
              <div>
                <label className="text-[11px] font-medium text-slate-700">
                  Deduct this month ({moneySym})
                </label>
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={loanAdjustModal.amount}
                  onChange={(e) =>
                    setLoanAdjustModal((m) => ({ ...m, amount: e.target.value }))
                  }
                  placeholder="e.g. 1500"
                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800"
                />
              </div>
              <div>
                <label className="text-[11px] font-medium text-slate-700">
                  Note <span className="font-normal text-slate-400">(optional)</span>
                </label>
                <input
                  type="text"
                  value={loanAdjustModal.note}
                  onChange={(e) =>
                    setLoanAdjustModal((m) => ({ ...m, note: e.target.value }))
                  }
                  placeholder="e.g. Employee requested partial payment"
                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800"
                />
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={closeLoanAdjustModal}
                disabled={loanAdjustSaving}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void saveLoanAdjust()}
                disabled={loanAdjustSaving || loanAdjustModal.loansLoading}
                className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {loanAdjustSaving ? 'Saving…' : 'Save amount'}
              </button>
            </div>
          </div>
        </div>
      )}

      {attendanceAlterModal.open && attendanceAlterModal.row && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3">
          <div className="w-full max-w-4xl rounded-xl bg-white p-4 shadow-soft">
            <h2 className="text-sm font-semibold text-slate-900">Alter attendance</h2>
            <p className="mt-1 text-xs text-slate-600">
              {attendanceAlterModal.row.employee_name} ({attendanceAlterModal.row.employee_code})
              {' — '}
              {attendanceAlterModal.periodLabel}
            </p>
            {attendanceAlterModal.summary && (
              <p className="mt-2 text-[11px] text-slate-500">
                Present: {Number(attendanceAlterModal.summary.presentDays || 0).toFixed(2)} days
                {' · '}
                Absent (unpaid): {Number(attendanceAlterModal.summary.absenceDays || 0).toFixed(2)} days
                {' · '}
                Paid leave used: {Number(attendanceAlterModal.summary.paidLeaveUsed || 0).toFixed(2)} days
                {attendanceAlterModal.summary.flexibleHoursMode &&
                  attendanceAlterModal.summary.monthlyWorkedHours != null && (
                    <>
                      {' · '}
                      Monthly: {Number(attendanceAlterModal.summary.monthlyWorkedHours).toFixed(1)}h /{' '}
                      {Number(attendanceAlterModal.summary.monthlyRequiredHours).toFixed(1)}h
                    </>
                  )}
              </p>
            )}
            <p className="mt-1 text-[11px] text-slate-500">
              Full {payrollMode === 'monthly' ? 'month' : 'week'} attendance below. Mark an absent or
              leave day as <strong>On duty (OD)</strong> when the employee worked off-site. Open a
              holiday or mark a working day as a paid holiday for the whole shop. Payroll
              recalculates automatically.
            </p>
            <div className="mt-3 max-h-[min(480px,60vh)] overflow-y-auto rounded-lg border border-slate-200">
              {attendanceAlterModal.days.length === 0 ? (
                <p className="px-3 py-6 text-center text-xs text-slate-500">
                  No attendance days found for this period.
                </p>
              ) : (
                <table className="w-full text-xs">
                  <thead className="sticky top-0 z-10 bg-slate-50 shadow-sm">
                    <tr className="text-left text-slate-600">
                      <th className="px-3 py-2 w-[110px]">Date</th>
                      <th className="px-3 py-2 w-[120px]">Status</th>
                      <th className="px-3 py-2">Punch details</th>
                      <th className="px-3 py-2 text-right w-[90px]">Alter</th>
                    </tr>
                  </thead>
                  <tbody>
                    {attendanceAlterModal.days.map((day) => {
                      const punchSummary = formatPunchSummary(day);
                      return (
                      <tr
                        key={day.date}
                        className={`border-t border-slate-100 ${
                          canAlterAttendanceDay(day.status) ? 'bg-white' : 'bg-slate-50/40'
                        }`}
                      >
                        <td className="px-3 py-2 font-medium text-slate-800 align-top">
                          {formatDateShort(day.date)}
                        </td>
                        <td className="px-3 py-2 align-top">
                          <span className={attendanceStatusClass(day.status)}>
                            {attendanceStatusLabel(day.status)}
                          </span>
                          {day.late && Number(day.minutesLate || 0) > 0 && (
                            <span className="block text-[10px] text-amber-600">
                              Late {day.minutesLate}m
                            </span>
                          )}
                          {day.totalHoursInside != null && Number(day.totalHoursInside) > 0 && (
                            <span className="block text-[10px] text-slate-500">
                              {formatWorkedHours(day.totalHoursInside)} worked
                            </span>
                          )}
                          {day.override_note && (
                            <span className="block text-[10px] text-slate-400">{day.override_note}</span>
                          )}
                        </td>
                        <td className="px-3 py-2 align-top">
                          {punchSummary && typeof punchSummary === 'object' ? (
                            <div className="text-[10px] leading-snug text-slate-700">
                              <div>{punchSummary.line1}</div>
                              <div>{punchSummary.line2}</div>
                            </div>
                          ) : punchSummary ? (
                            <span className="text-[10px] leading-snug text-slate-700">{punchSummary}</span>
                          ) : (
                            <span className="text-[10px] text-slate-400">No punches</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right align-top">
                          <div className="flex flex-col items-end gap-1">
                            {day.status === 'on_duty' ? (
                              <button
                                type="button"
                                disabled={attendanceAlterModal.savingDate === day.date}
                                onClick={() => void applyAttendanceOverride(day.date, 'clear')}
                                className="rounded border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                              >
                                {attendanceAlterModal.savingDate === day.date ? 'Saving…' : 'Undo OD'}
                              </button>
                            ) : day.status === 'absent' || day.status === 'half_day' ? (
                              <button
                                type="button"
                                disabled={attendanceAlterModal.savingDate === day.date}
                                onClick={() => void applyAttendanceOverride(day.date, 'set_on_duty')}
                                className="rounded border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
                              >
                                {attendanceAlterModal.savingDate === day.date ? 'Saving…' : 'Mark OD'}
                              </button>
                            ) : null}
                            {(() => {
                              const effect = attendanceAlterModal.shopOverrides?.[String(day.date).slice(0, 10)];
                              const shopAction = effect === 'working' || effect === 'holiday'
                                ? { effect: null, label: 'Undo shop day' }
                                : day.status === 'weekly_off'
                                  ? { effect: 'working', label: 'Open this day' }
                                  : { effect: 'holiday', label: 'Mark as holiday' };
                              return (
                                <button
                                  type="button"
                                  title="Applies to every employee for this date"
                                  disabled={!subscriptionAllowed || attendanceAlterModal.savingShopDate === day.date}
                                  onClick={() => void applyShopDay(day.date, shopAction.effect)}
                                  className="rounded border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                                >
                                  {attendanceAlterModal.savingShopDate === day.date ? 'Saving…' : shopAction.label}
                                </button>
                              );
                            })()}
                          </div>
                        </td>
                      </tr>
                    );
                    })}
                  </tbody>
                </table>
              )}
            </div>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={closeAttendanceAlterModal}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {failureModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3">
          <div className="w-full max-w-2xl rounded-xl bg-white p-4 shadow-soft">
            <h2 className="text-sm font-semibold text-slate-900">Payroll Generation Failures</h2>
            <p className="mt-1 text-xs text-slate-600">
              {generationFailures.length} employee{generationFailures.length !== 1 ? 's' : ''} failed in the last generation.
            </p>
            <div className="mt-3 max-h-[360px] overflow-y-auto rounded-lg border border-slate-200">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-slate-50">
                  <tr className="text-left text-slate-600">
                    <th className="px-3 py-2">Employee ID</th>
                    <th className="px-3 py-2">Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {generationFailures.map((f, idx) => (
                    <tr key={`${f.employee_id}-${idx}`} className="border-t border-slate-100">
                      <td className="px-3 py-2 font-medium text-slate-800">#{f.employee_id}</td>
                      <td className="px-3 py-2 text-slate-700">{f.message || 'Generation failed'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setFailureModalOpen(false)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {lateModal.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3">
          <div className="w-full max-w-lg rounded-xl bg-white p-4 shadow-soft">
            <h2 className="text-sm font-semibold text-slate-900">Late Arrival Details</h2>
            <p className="mt-1 text-xs text-slate-600">
              {lateModal.employeeName} ({lateModal.employeeCode}) — {lateModal.periodLabel}
            </p>
            <div className="mt-3 max-h-[360px] overflow-y-auto rounded-lg border border-slate-200">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-slate-50">
                  <tr className="text-left text-slate-600">
                    <th className="px-3 py-2">Date</th>
                    <th className="px-3 py-2">First IN</th>
                  </tr>
                </thead>
                <tbody>
                  {lateModal.rows.map((item, idx) => (
                    <tr key={`${item.date || 'date'}-${idx}`} className="border-t border-slate-100">
                      <td className="px-3 py-2 font-medium text-slate-800">
                        {formatDateShort(item.date)}
                      </td>
                      <td className="px-3 py-2 text-slate-700">
                        {formatTimeAmPm(item.firstInTime)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={closeLateArrivalsModal}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {metricModal.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3">
          <div className="w-full max-w-lg rounded-xl bg-white p-4 shadow-soft">
            <h2 className="text-sm font-semibold text-slate-900">{metricModal.title}</h2>
            <p className="mt-1 text-xs text-slate-600">{metricModal.subtitle}</p>
            <div className="mt-3 max-h-[360px] overflow-y-auto rounded-lg border border-slate-200">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-slate-50">
                  <tr className="text-left text-slate-600">
                    {metricModal.headers.map((h) => (
                      <th key={h} className="px-3 py-2">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {metricModal.rows.map((row, idx) => (
                    <tr key={`metric-row-${idx}`} className="border-t border-slate-100">
                      {row.map((cell, cellIdx) => (
                        <td
                          key={`metric-cell-${idx}-${cellIdx}`}
                          className={`px-3 py-2 ${cellIdx === 0 ? 'font-medium text-slate-800' : 'text-slate-700'}`}
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={closeMetricModal}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
