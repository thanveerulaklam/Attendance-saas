import { useEffect, useMemo, useState } from 'react';
import { authFetch } from '../../utils/api';
import { formatLocalTime, formatYmdDisplay, todayYmdInTimezone } from '../../utils/companyLocalDisplay';
import { formatWorkedHours } from '../../utils/durationFormat';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function getMonthYear(offset = 0) {
  const d = new Date();
  d.setMonth(d.getMonth() + offset);
  return { year: d.getFullYear(), month: d.getMonth() + 1 };
}

function weekdayIndex(ymd) {
  const match = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getDay();
}

function punchLabel(punch, companyTz) {
  const timeStr = formatLocalTime(punch.punch_time, companyTz);
  const punchType = (punch.punch_type || '').toLowerCase();
  const deviceId = String(punch.device_id || '').toLowerCase();
  if (deviceId === 'auto_out' && punchType === 'out') return `${timeStr} OUT (Auto)`;
  if (deviceId === 'kiosk') return `${timeStr} ${punchType.toUpperCase()}`;
  if (deviceId === 'mobile') return `${timeStr} ${punchType.toUpperCase()} (Mobile)`;
  if (deviceId === 'manual') return `${timeStr} ${punchType.toUpperCase()} (Manual)`;
  return `${timeStr} ${punchType.toUpperCase()}`;
}

function punchClass(punch) {
  const deviceId = String(punch.device_id || '').toLowerCase();
  if (deviceId === 'manual') return 'text-orange-600 font-medium';
  if (deviceId === 'kiosk') return 'text-emerald-600 font-medium';
  if (deviceId === 'mobile') return 'text-violet-600 font-medium';
  return 'text-slate-700';
}

function dayStatus(day, isFuture) {
  if (isFuture) return { text: 'Upcoming', cls: 'text-slate-400' };
  if (day.present) {
    if (day.full_day) {
      return {
        text: day.late ? 'Full day (late)' : 'Full day',
        cls: 'text-blue-600',
      };
    }
    return {
      text: day.late ? 'Present (late)' : 'Present',
      cls: 'text-emerald-600',
    };
  }
  return { text: 'Absent', cls: 'text-slate-500' };
}

export default function EmployeeWiseAttendanceModal({
  open,
  onClose,
  employees,
  companyTz,
  refreshKey,
  onEditTimings,
  onChanged,
}) {
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState(null);
  const [monthYear, setMonthYear] = useState(() => getMonthYear(0));
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [markingDate, setMarkingDate] = useState(null);

  const todayStr = useMemo(() => todayYmdInTimezone(companyTz), [companyTz]);
  const { year, month } = monthYear;

  useEffect(() => {
    if (!open) return;
    setSearch('');
    setSelected(null);
    setMonthYear(getMonthYear(0));
    setData(null);
    setError(null);
    setActionError(null);
    setMarkingDate(null);
  }, [open]);

  useEffect(() => {
    if (!open || !selected) return undefined;
    let isMounted = true;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({
      year: String(year),
      month: String(month),
      employee_id: String(selected.id),
    });
    authFetch(`/api/attendance/monthly?${params}`, {
      headers: { 'Content-Type': 'application/json' },
    })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.message || 'Failed to load attendance');
        return json;
      })
      .then((json) => {
        if (isMounted) setData(json.data || null);
      })
      .catch((err) => {
        if (!isMounted) return;
        setData(null);
        setError(err.message || 'Unable to load attendance');
      })
      .finally(() => {
        if (isMounted) setLoading(false);
      });
    return () => {
      isMounted = false;
    };
  }, [open, selected, year, month, refreshKey]);

  const groups = useMemo(() => {
    const query = search.trim().toLowerCase();
    const filtered = (employees || [])
      .filter((emp) => {
        if (!query) return true;
        const haystack = `${emp.name || ''} ${emp.employee_code || ''} ${emp.department || ''} ${emp.branch_name || ''}`.toLowerCase();
        return haystack.includes(query);
      })
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    const map = new Map();
    filtered.forEach((emp) => {
      const branch = String(emp.branch_name || '').trim() || 'Unassigned branch';
      if (!map.has(branch)) map.set(branch, []);
      map.get(branch).push(emp);
    });
    return Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [employees, search]);

  const orderedEmployees = useMemo(() => {
    const sorted = [...(employees || [])].sort((a, b) =>
      String(a.name || '').localeCompare(String(b.name || ''))
    );
    const map = new Map();
    sorted.forEach((emp) => {
      const branch = String(emp.branch_name || '').trim() || 'Unassigned branch';
      if (!map.has(branch)) map.set(branch, []);
      map.get(branch).push(emp);
    });
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([, list]) => list);
  }, [employees]);
  const selectedIndex = selected
    ? orderedEmployees.findIndex((emp) => String(emp.id) === String(selected.id))
    : -1;
  const previousEmployee = selectedIndex > 0 ? orderedEmployees[selectedIndex - 1] : null;
  const nextEmployee =
    selectedIndex >= 0 && selectedIndex < orderedEmployees.length - 1
      ? orderedEmployees[selectedIndex + 1]
      : null;

  const goToEmployee = (emp) => {
    if (!emp) return;
    setSelected(emp);
    setData(null);
    setError(null);
    setActionError(null);
  };

  const employeeMonth = data?.employees?.[0] || null;
  const days = employeeMonth?.days || [];
  const weekOff = selected?.week_off_day == null || selected?.week_off_day === ''
    ? null
    : Number(selected.week_off_day);

  const summary = useMemo(() => {
    const elapsed = days.filter((day) => day.date <= todayStr);
    return {
      present: elapsed.filter((day) => day.present).length,
      absent: elapsed.filter((day) => !day.present).length,
      late: elapsed.filter((day) => day.late).length,
      missing: elapsed.filter((day) => (day.punches || []).length === 0).length,
    };
  }, [days, todayStr]);

  const shiftMonth = (delta) => {
    setMonthYear((current) => {
      const d = new Date(current.year, current.month - 1 + delta, 1);
      return { year: d.getFullYear(), month: d.getMonth() + 1 };
    });
  };

  const markFullDay = async (day) => {
    if (!selected || markingDate) return;
    const label = formatYmdDisplay(day.date, companyTz);
    const ok = window.confirm(
      `Mark a full day for ${selected.name} on ${label}? This adds IN at shift start and OUT at shift end.`
    );
    if (!ok) return;
    setMarkingDate(day.date);
    setActionError(null);
    try {
      const res = await authFetch('/api/attendance/manual-full-day', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ employee_id: Number(selected.id), date: day.date }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.message || 'Failed to mark full day');
      if (Number(json.data?.inserted || 0) === 0) {
        setActionError(`${label}: punches already exist for the shift start and end.`);
      }
      onChanged?.();
    } catch (err) {
      setActionError(err.message || 'Failed to mark full day');
    } finally {
      setMarkingDate(null);
    }
  };

  if (!open) return null;

  const monthLabel = new Date(year, month - 1, 1).toLocaleString('default', {
    month: 'long',
    year: 'numeric',
  });

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/50 p-3 sm:p-6"
      onClick={onClose}
    >
      <div
        className="flex h-full max-h-[92vh] w-full max-w-5xl flex-col rounded-xl border border-slate-200 bg-white shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-100 px-4 py-4 sm:px-5">
          <div className="min-w-0 flex-1">
            {selected ? (
              <button
                type="button"
                onClick={() => {
                  setSelected(null);
                  setData(null);
                  setError(null);
                  setActionError(null);
                }}
                className="mb-2 text-[11px] font-medium text-blue-600 hover:text-blue-800 hover:underline"
              >
                ← All employees
              </button>
            ) : null}
            {selected ? (
              <div className="flex items-stretch gap-2">
                <button
                  type="button"
                  disabled={!previousEmployee}
                  onClick={() => goToEmployee(previousEmployee)}
                  className="flex w-[34%] min-w-0 flex-col items-start rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-left hover:border-primary-200 hover:bg-primary-50 disabled:cursor-default disabled:opacity-40 disabled:hover:border-slate-200 disabled:hover:bg-white"
                >
                  <span className="text-[10px] font-medium text-slate-400">Previous</span>
                  <span className="w-full truncate text-[12px] font-medium text-slate-800">
                    {previousEmployee ? previousEmployee.name : '—'}
                  </span>
                </button>
                <div className="min-w-0 flex-1 px-1 text-center">
                  <h3 className="truncate text-sm font-semibold text-slate-900">{selected.name}</h3>
                  <p className="mt-0.5 truncate text-[11px] text-slate-500">
                    {selected.employee_code || 'No code'}
                    {selected.department ? ` · ${selected.department}` : ''}
                    {selectedIndex >= 0 ? ` · ${selectedIndex + 1} of ${orderedEmployees.length}` : ''}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={!nextEmployee}
                  onClick={() => goToEmployee(nextEmployee)}
                  className="flex w-[34%] min-w-0 flex-col items-end rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-right hover:border-primary-200 hover:bg-primary-50 disabled:cursor-default disabled:opacity-40 disabled:hover:border-slate-200 disabled:hover:bg-white"
                >
                  <span className="text-[10px] font-medium text-slate-400">Next</span>
                  <span className="w-full truncate text-[12px] font-medium text-slate-800">
                    {nextEmployee ? nextEmployee.name : '—'}
                  </span>
                </button>
              </div>
            ) : (
              <>
                <h3 className="text-sm font-semibold text-slate-900">Employee-wise attendance</h3>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  Pick an employee to see every day this month and edit punch timings without changing the date.
                </p>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
          >
            Close
          </button>
        </div>

        {!selected ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="shrink-0 border-b border-slate-100 px-4 py-3 sm:px-5">
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search name, code, or department"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-[12px] text-slate-800 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                autoFocus
              />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 sm:px-5">
              {groups.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50 px-4 py-8 text-center text-[12px] text-slate-500">
                  No employees match this search.
                </div>
              ) : (
                <div className="space-y-4">
                  {groups.map(([branchName, list]) => (
                    <section key={branchName}>
                      <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-indigo-700">
                        {branchName}
                      </h4>
                      <ul className="overflow-hidden rounded-lg border border-slate-100">
                        {list.map((emp) => (
                          <li key={emp.id} className="border-t border-slate-100 first:border-t-0">
                            <button
                              type="button"
                              onClick={() => {
                                setSelected(emp);
                                setActionError(null);
                              }}
                              className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-slate-50"
                            >
                              <span className="min-w-0">
                                <span className="block truncate text-[13px] font-medium text-slate-800">
                                  {emp.name}
                                </span>
                                <span className="block truncate text-[11px] text-slate-500">
                                  {emp.employee_code || '—'}
                                  {emp.department ? ` · ${emp.department}` : ''}
                                </span>
                              </span>
                              <span className="shrink-0 text-[11px] font-medium text-blue-600">View month</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </section>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex shrink-0 flex-col gap-3 border-b border-slate-100 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => shiftMonth(-1)}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-600 hover:border-primary-200 hover:text-primary-700"
                >
                  ← Prev
                </button>
                <span className="min-w-[120px] text-center text-[12px] font-medium text-slate-800">
                  {monthLabel}
                </span>
                <button
                  type="button"
                  onClick={() => shiftMonth(1)}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-600 hover:border-primary-200 hover:text-primary-700"
                >
                  Next →
                </button>
              </div>
              {!loading && employeeMonth ? (
                <p className="text-[11px] text-slate-500">
                  <span className="font-medium text-emerald-700">{summary.present} present</span>
                  {' · '}
                  <span className="font-medium text-slate-700">{summary.absent} absent</span>
                  {' · '}
                  <span className="font-medium text-amber-700">{summary.late} late</span>
                  {' · '}
                  <span className="font-medium text-rose-700">{summary.missing} with no punches</span>
                </p>
              ) : null}
            </div>

            {error ? (
              <div className="mx-4 mt-3 rounded-md border border-rose-100 bg-rose-50 px-3 py-2 text-[11px] text-rose-700 sm:mx-5">
                {error}
              </div>
            ) : null}
            {actionError ? (
              <div className="mx-4 mt-3 rounded-md border border-amber-100 bg-amber-50 px-3 py-2 text-[11px] text-amber-800 sm:mx-5">
                {actionError}
              </div>
            ) : null}

            <div className="min-h-0 flex-1 overflow-auto px-4 py-3 sm:px-5">
              {loading ? (
                <div className="h-64 animate-pulse rounded-lg bg-slate-50" />
              ) : !employeeMonth ? (
                <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50 px-4 py-8 text-center text-[12px] text-slate-500">
                  No attendance record for this employee in {monthLabel}.
                </div>
              ) : (
                <table className="w-full min-w-[720px] text-[11px]">
                  <thead className="sticky top-0 bg-slate-50">
                    <tr>
                      <th className="px-2 py-2 text-left font-medium text-slate-600">Date</th>
                      <th className="px-2 py-2 text-left font-medium text-slate-600">Status</th>
                      <th className="px-2 py-2 text-left font-medium text-slate-600">Punch timings</th>
                      <th className="px-2 py-2 text-right font-medium text-slate-600">Hours</th>
                      <th className="px-2 py-2 text-right font-medium text-slate-600">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {days.map((day) => {
                      const punches = day.punches || [];
                      const isFuture = day.date > todayStr;
                      const isToday = day.date === todayStr;
                      const status = dayStatus(day, isFuture);
                      const weekday = weekdayIndex(day.date);
                      const isWeekOff = weekOff != null && weekday === weekOff;
                      const hoursNum = Number(day.total_hours_from_shift_start ?? 0);
                      const hours =
                        !isFuture && (day.present || hoursNum > 0)
                          ? formatWorkedHours(hoursNum)
                          : '—';
                      const canEdit = !isFuture;
                      const canMarkFullDay = canEdit && punches.length === 0;
                      return (
                        <tr
                          key={day.date}
                          className={`border-t border-slate-100 ${
                            isToday ? 'bg-primary-50/70' : isFuture ? 'bg-slate-50/40' : 'hover:bg-slate-50/70'
                          }`}
                        >
                          <td className="px-2 py-2 align-top text-slate-800">
                            <span className="font-medium">
                              {WEEKDAYS[weekday] || ''} {pad2(day.day)}
                            </span>
                            <span className="mt-0.5 block text-[10px] font-normal text-slate-400">
                              {formatYmdDisplay(day.date, companyTz)}
                              {isWeekOff ? ' · Week off' : ''}
                              {isToday ? ' · Today' : ''}
                            </span>
                          </td>
                          <td className={`px-2 py-2 align-top font-medium ${status.cls}`}>{status.text}</td>
                          <td className="px-2 py-2 align-top text-slate-600">
                            {punches.length === 0 ? (
                              <span className="text-slate-400">—</span>
                            ) : (
                              <span className="flex flex-col gap-0.5">
                                {punches.map((punch, idx) => (
                                  <span
                                    key={punch.id || `${day.date}-${idx}`}
                                    className={punchClass(punch)}
                                  >
                                    {punchLabel(punch, companyTz)}
                                  </span>
                                ))}
                              </span>
                            )}
                          </td>
                          <td className="px-2 py-2 align-top text-right text-slate-700">{hours}</td>
                          <td className="px-2 py-2 align-top text-right">
                            {canEdit ? (
                              <div className="flex flex-col items-end gap-1">
                                <button
                                  type="button"
                                  onClick={() => onEditTimings(selected, day)}
                                  className="text-[11px] font-medium text-blue-600 hover:text-blue-800 hover:underline"
                                >
                                  Edit timings
                                </button>
                                {canMarkFullDay ? (
                                  <button
                                    type="button"
                                    disabled={markingDate === day.date}
                                    onClick={() => markFullDay(day)}
                                    className="text-[11px] font-medium text-slate-600 hover:text-slate-900 hover:underline disabled:opacity-60"
                                  >
                                    {markingDate === day.date ? 'Marking…' : 'Mark full day'}
                                  </button>
                                ) : null}
                              </div>
                            ) : (
                              <span className="text-slate-300">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
