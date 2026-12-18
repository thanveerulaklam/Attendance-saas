import { useEffect, useRef, useState } from 'react';
import { authFetch } from '../utils/api';
import ShiftAssignmentsPanel from '../components/shifts/ShiftAssignmentsPanel';
import ShiftRotationPanel from '../components/shifts/ShiftRotationPanel';
import { overtimeWindowLabel } from '../utils/payrollPayLabels';

const WEEKDAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parseTimeToMinutes(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

function getShiftSpanMinutes(startTime, endTime, attendanceMode) {
  const start = parseTimeToMinutes(startTime);
  const end = parseTimeToMinutes(endTime);
  if (start == null || end == null) return null;
  if (attendanceMode === 'day_based') {
    return Math.max(0, end - start);
  }
  // hours-based / overnight-friendly
  return end >= start ? end - start : 24 * 60 - start + end;
}

function clampNumber(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function buildHoursLunchSummary(form) {
  const spanMinutes = getShiftSpanMinutes(form.start_time, form.end_time, form.attendance_mode);
  if (!Number.isFinite(spanMinutes)) return null;
  const totalShiftHours = spanMinutes / 60;
  const required = Number(form.required_hours_per_day || 0);
  const lunch = Number(form.lunch_minutes || 0);
  return `Total shift: ${totalShiftHours.toFixed(2)}h | Required: ${required.toFixed(2)}h | Lunch: ${Math.round(lunch)}m`;
}

/** @param {boolean} shiftPayloadCompact — Tharagai Readymades (`companies.shifts_compact_ui`): omit manual deduction fields from payload. */
function sanitizeShiftBody(form, shiftPayloadCompact) {
  const body = { ...form };
  const fullDayNum = Number(body.full_day_hours);
  body.full_day_hours = Number.isFinite(fullDayNum) ? fullDayNum : 0;
  const halfDayNum = Number(body.half_day_hours);
  body.half_day_hours = Number.isFinite(halfDayNum) ? halfDayNum : 0;
  const hasLunch = body.has_lunch !== false;
  body.has_lunch = hasLunch;
  if (!hasLunch) {
    body.lunch_minutes = 0;
    body.lunch_over_deduction_minutes = 0;
    body.lunch_over_deduction_amount = 0;
  }
  if (shiftPayloadCompact) {
    // Compact (hours-based focused) companies should not silently inherit a 60-minute lunch default.
    if (body.attendance_mode === 'hours_based' && !Number.isFinite(Number(body.lunch_minutes))) {
      body.lunch_minutes = 0;
    }
    body.weekly_off_days = [];
    body.late_deduction_minutes = 0;
    body.late_deduction_amount = 0;
    body.lunch_over_deduction_minutes = 0;
    body.lunch_over_deduction_amount = 0;
    body.no_leave_incentive = 0;
    body.allow_overtime = false;
    body.overtime_rate_per_hour = 0;
    body.overtime_rate_mode = 'fixed';
    body.late_deduction_mode = 'per_day';
    body.overtime_pay_mode = 'per_hour';
    body.overtime_window = 'total_extra';
  }
  if (Array.isArray(body.breaks)) {
    body.breaks = body.breaks
      .filter((b) => hasLunch || String(b.name || '').toLowerCase() !== 'lunch')
      .map((b, i) => ({
        name: b.name,
        allotted_minutes: Number(b.allotted_minutes || 0),
        window_start: b.window_start || null,
        window_end: b.window_end || null,
        tracking: b.tracking || 'punch',
        paid: b.paid === true,
        over_deduction_mode: shiftPayloadCompact ? 'none' : (b.over_deduction_mode || 'none'),
        over_deduction_amount: shiftPayloadCompact ? 0 : Number(b.over_deduction_amount || 0),
        over_deduction_minutes: shiftPayloadCompact ? 0 : Number(b.over_deduction_minutes || 0),
        sort_order: i,
      }));
  }
  const overrides = body.day_time_overrides && typeof body.day_time_overrides === 'object' ? body.day_time_overrides : {};
  body.day_time_overrides = Object.fromEntries(
    Object.entries(overrides)
      .filter(([k, v]) => {
        const day = Number(k);
        return Number.isInteger(day) && day >= 0 && day <= 6 && v && typeof v === 'object';
      })
      .map(([k, v]) => [
        String(Number(k)),
        {
          start_time: v.start_time || null,
          end_time: v.end_time || null,
        },
      ])
      .filter(([, v]) => v.start_time || v.end_time)
  );
  return body;
}

function emptyBreak(overrides = {}) {
  return {
    name: 'Lunch',
    allotted_minutes: 60,
    window_start: '',
    window_end: '',
    tracking: 'punch',
    paid: false,
    over_deduction_mode: 'none',
    over_deduction_amount: 0,
    over_deduction_minutes: 0,
    ...overrides,
  };
}

function breaksFromShift(shift, compact) {
  if (Array.isArray(shift?.breaks) && shift.breaks.length) {
    return shift.breaks.map((b, i) => ({
      name: b.name || `Break ${i + 1}`,
      allotted_minutes: b.allotted_minutes ?? 0,
      window_start: b.window_start ? String(b.window_start).slice(0, 5) : '',
      window_end: b.window_end ? String(b.window_end).slice(0, 5) : '',
      tracking: b.tracking || 'punch',
      paid: b.paid === true,
      over_deduction_mode: b.over_deduction_mode || 'none',
      over_deduction_amount: b.over_deduction_amount ?? 0,
      over_deduction_minutes: b.over_deduction_minutes ?? 0,
    }));
  }
  return [
    emptyBreak({
      allotted_minutes: shift?.lunch_minutes ?? (compact ? 0 : 60),
      over_deduction_mode:
        Number(shift?.lunch_over_deduction_amount || 0) > 0 &&
        Number(shift?.lunch_over_deduction_minutes || 0) > 0
          ? 'per_day'
          : 'none',
      over_deduction_amount: shift?.lunch_over_deduction_amount ?? 0,
      over_deduction_minutes: shift?.lunch_over_deduction_minutes ?? 0,
    }),
  ];
}

function shiftHasLunch(shift) {
  const breaks = Array.isArray(shift?.breaks) ? shift.breaks : [];
  const lunch = breaks.find((b) => String(b.name || '').toLowerCase() === 'lunch');
  if (lunch) return Number(lunch.allotted_minutes || 0) > 0;
  if (breaks.length > 0) return false;
  return Number(shift?.lunch_minutes || 0) > 0;
}

function normalizeDayTimeOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const day = Number(key);
    if (!Number.isInteger(day) || day < 0 || day > 6 || !value || typeof value !== 'object') continue;
    out[String(day)] = {
      start_time: value.start_time ? String(value.start_time).slice(0, 5) : '',
      end_time: value.end_time ? String(value.end_time).slice(0, 5) : '',
    };
  }
  return out;
}

function formatDayTimeOverrideLines(shift) {
  const ov = normalizeDayTimeOverrides(shift?.day_time_overrides);
  return Object.entries(ov)
    .map(([key, value]) => {
      const d = Number(key);
      const start = (value.start_time || String(shift.start_time || '').slice(0, 5));
      const end = (value.end_time || String(shift.end_time || '').slice(0, 5));
      return `${WEEKDAY_LABELS[d].slice(0, 3)} ${start}–${end}`;
    });
}

function setHasLunch(setForm, enabled, compact) {
  setForm((prev) => {
    if (enabled) {
      const breaks = [...(prev.breaks || [])];
      const hasLunchNamed = breaks.some((b) => String(b.name || '').toLowerCase() === 'lunch');
      const allotted = compact ? Number(prev.lunch_minutes || 0) || 60 : 60;
      if (!hasLunchNamed) {
        breaks.unshift(emptyBreak({ allotted_minutes: allotted }));
      }
      const lunch = breaks.find((b) => String(b.name || '').toLowerCase() === 'lunch');
      const next = {
        ...prev,
        has_lunch: true,
        breaks,
        lunch_minutes: Number(lunch?.allotted_minutes || allotted),
      };
      if (compact && next.attendance_mode === 'hours_based') {
        const spanMinutes = getShiftSpanMinutes(next.start_time, next.end_time, next.attendance_mode);
        if (Number.isFinite(spanMinutes)) {
          const lunchMin = clampNumber(Number(next.lunch_minutes) || 0, 0, spanMinutes);
          next.lunch_minutes = lunchMin;
          next.required_hours_per_day = Number(((spanMinutes - lunchMin) / 60).toFixed(2));
          syncLunchMinutesIntoBreaks(next);
        }
      }
      return next;
    }
    const breaks = (prev.breaks || []).filter((b) => String(b.name || '').toLowerCase() !== 'lunch');
    const next = {
      ...prev,
      has_lunch: false,
      lunch_minutes: 0,
      lunch_over_deduction_minutes: 0,
      lunch_over_deduction_amount: 0,
      breaks,
    };
    if (compact && next.attendance_mode === 'hours_based') {
      const spanMinutes = getShiftSpanMinutes(next.start_time, next.end_time, next.attendance_mode);
      if (Number.isFinite(spanMinutes)) {
        next.required_hours_per_day = Number((spanMinutes / 60).toFixed(2));
      }
    }
    return next;
  });
}

function LunchOption({ form, setForm, compact, disabled }) {
  const hasLunch = form.has_lunch !== false;
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
      <p className="text-[11px] font-medium text-slate-700">Lunch break</p>
      <p className="text-[10px] text-slate-500">
        Choose no lunch if this company does not give a meal break.
      </p>
      <div className="flex flex-col gap-1.5">
        <label className="inline-flex items-start gap-2 cursor-pointer">
          <input
            type="radio"
            checked={hasLunch}
            disabled={disabled}
            onChange={() => setHasLunch(setForm, true, compact)}
            className="mt-0.5 text-primary-600"
          />
          <span className="text-[11px] text-slate-700">
            <span className="font-medium">Has lunch</span>
            <span className="block text-[10px] text-slate-500">Allotted minutes are deducted from worked hours.</span>
          </span>
        </label>
        <label className="inline-flex items-start gap-2 cursor-pointer">
          <input
            type="radio"
            checked={!hasLunch}
            disabled={disabled}
            onChange={() => setHasLunch(setForm, false, compact)}
            className="mt-0.5 text-primary-600"
          />
          <span className="text-[11px] text-slate-700">
            <span className="font-medium">No lunch</span>
            <span className="block text-[10px] text-slate-500">No meal break. Tea or other short breaks can still be added.</span>
          </span>
        </label>
      </div>
    </div>
  );
}

function DayTimeOverridesEditor({ form, setForm, disabled }) {
  const overrides = form.day_time_overrides && typeof form.day_time_overrides === 'object' ? form.day_time_overrides : {};
  const weeklyOff = new Set(form.weekly_off_days || []);
  const toggleDay = (dayNum, enabled) => {
    setForm((prev) => {
      const next = { ...(prev.day_time_overrides || {}) };
      if (enabled) {
        next[String(dayNum)] = {
          start_time: prev.start_time,
          end_time: prev.end_time,
        };
      } else {
        delete next[String(dayNum)];
      }
      return { ...prev, day_time_overrides: next };
    });
  };
  const updateDay = (dayNum, field, value) => {
    setForm((prev) => {
      const next = { ...(prev.day_time_overrides || {}) };
      const cur = {
        start_time: prev.start_time,
        end_time: prev.end_time,
        ...(next[String(dayNum)] || {}),
      };
      cur[field] = value;
      next[String(dayNum)] = cur;
      return { ...prev, day_time_overrides: next };
    });
  };
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
      <p className="text-[11px] font-medium text-slate-700">Different hours on some weekdays</p>
      <p className="text-[10px] text-slate-500">
        Example: a shop that opens 11:00 on Sunday and 09:30 the rest of the week.
      </p>
      <div className="space-y-1.5">
        {WEEKDAY_LABELS.map((label, dayNum) => {
          const key = String(dayNum);
          const enabled = Boolean(overrides[key]);
          const row = overrides[key] || {};
          const isOff = weeklyOff.has(dayNum);
          return (
            <div
              key={dayNum}
              className={`rounded-md border px-2 py-1.5 ${
                enabled ? 'border-primary-200 bg-primary-50/40' : 'border-slate-100 bg-slate-50/50'
              }`}
            >
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enabled}
                  disabled={disabled}
                  onChange={(e) => toggleDay(dayNum, e.target.checked)}
                  className="rounded border-slate-300 text-primary-600"
                />
                <span className="text-[11px] font-medium text-slate-700">{label}</span>
                {isOff && <span className="text-[10px] text-slate-400">(weekly off)</span>}
              </label>
              {enabled && (
                <div className="mt-1 grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[10px] text-slate-500">Start</label>
                    <input
                      type="time"
                      value={row.start_time || form.start_time}
                      disabled={disabled}
                      onChange={(e) => updateDay(dayNum, 'start_time', e.target.value)}
                      className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-500">End</label>
                    <input
                      type="time"
                      value={row.end_time || form.end_time}
                      disabled={disabled}
                      onChange={(e) => updateDay(dayNum, 'end_time', e.target.value)}
                      className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function shiftBreaksForDisplay(shift) {
  if (Array.isArray(shift?.breaks) && shift.breaks.length) return shift.breaks;
  if (!shiftHasLunch(shift)) return [];
  return [
    {
      name: 'Lunch',
      allotted_minutes: shift?.lunch_minutes ?? 0,
      window_start: null,
      window_end: null,
      tracking: 'punch',
      paid: false,
      over_deduction_mode:
        Number(shift?.lunch_over_deduction_amount || 0) > 0 &&
        Number(shift?.lunch_over_deduction_minutes || 0) > 0
          ? 'per_day'
          : 'none',
      over_deduction_amount: shift?.lunch_over_deduction_amount ?? 0,
      over_deduction_minutes: shift?.lunch_over_deduction_minutes ?? 0,
    },
  ];
}

function formatBreakDetailLine(b) {
  const mins = Number(b.allotted_minutes ?? b.allottedMinutes ?? 0);
  const start = b.window_start || b.windowStart;
  const end = b.window_end || b.windowEnd;
  const parts = [`${mins}m`];
  if (start && end) {
    parts.push(`${String(start).slice(0, 5)}–${String(end).slice(0, 5)}`);
  }
  if (String(b.tracking || 'punch') === 'scheduled') parts.push('scheduled');
  if (b.paid === true) parts.push('paid');
  const overMode = String(b.over_deduction_mode || b.overDeductionMode || 'none');
  if (overMode === 'per_day' || overMode === 'per_minute') {
    const amt = Number(b.over_deduction_amount ?? b.overDeductionAmount ?? 0);
    parts.push(overMode === 'per_minute' ? `₹${amt}/min over` : `₹${amt}/day over`);
  }
  return parts.join(' · ');
}

function BreaksEditor({ form, setForm, disabled, compact }) {
  const breaks = Array.isArray(form.breaks) ? form.breaks : [];
  const updateBreak = (idx, patch) => {
    setForm((prev) => {
      const next = [...(prev.breaks || [])];
      next[idx] = { ...next[idx], ...patch };
      const lunch = next.find((b) => String(b.name).toLowerCase() === 'lunch');
      const noLunch = prev.has_lunch === false;
      return {
        ...prev,
        breaks: next,
        lunch_minutes: noLunch ? 0 : lunch ? Number(lunch.allotted_minutes || 0) : prev.lunch_minutes,
        lunch_over_deduction_minutes: noLunch ? 0 : lunch ? Number(lunch.over_deduction_minutes || 0) : prev.lunch_over_deduction_minutes,
        lunch_over_deduction_amount: noLunch ? 0 : lunch ? Number(lunch.over_deduction_amount || 0) : prev.lunch_over_deduction_amount,
      };
    });
  };
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-[11px] font-medium text-slate-700">Breaks</p>
          <p className="text-[10px] text-slate-500">
            {form.has_lunch === false
              ? 'Optional short breaks (tea, prayer). This shift has no lunch.'
              : 'Name the break and how long it is allowed. Set a time window so an OUT at shift end is checkout, not this break.'}
          </p>
        </div>
        <button
          type="button"
          disabled={disabled}
          onClick={() =>
            setForm((prev) => ({
              ...prev,
              breaks: [...(prev.breaks || []), emptyBreak({ name: 'Tea', allotted_minutes: 15 })],
            }))
          }
          className="rounded-md border border-slate-200 px-2 py-1 text-[10px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          + Add break
        </button>
      </div>
      {breaks.map((b, idx) => (
        <div key={idx} className="rounded-md border border-slate-100 bg-slate-50/70 p-2 space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] font-medium text-slate-500">Name</label>
              <input
                value={b.name}
                disabled={disabled}
                onChange={(e) => updateBreak(idx, { name: e.target.value })}
                className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
                placeholder="Lunch, Tea, Prayer…"
              />
            </div>
            <div>
              <label className="text-[10px] font-medium text-slate-500">Allotted minutes</label>
              <input
                type="number"
                min={0}
                value={b.allotted_minutes}
                disabled={disabled}
                onChange={(e) => updateBreak(idx, { allotted_minutes: e.target.value })}
                className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
                placeholder="Minutes allowed"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] font-medium text-slate-500">Window start (optional)</label>
              <input
                type="time"
                value={b.window_start || ''}
                disabled={disabled}
                onChange={(e) => updateBreak(idx, { window_start: e.target.value })}
                className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
              />
            </div>
            <div>
              <label className="text-[10px] font-medium text-slate-500">Window end (optional)</label>
              <input
                type="time"
                value={b.window_end || ''}
                disabled={disabled}
                onChange={(e) => updateBreak(idx, { window_end: e.target.value })}
                className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] font-medium text-slate-500">How it is tracked</label>
              <select
                value={b.tracking || 'punch'}
                disabled={disabled}
                onChange={(e) => updateBreak(idx, { tracking: e.target.value })}
                className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
              >
                <option value="punch">Punch tracked (OUT then IN)</option>
                <option value="scheduled">Scheduled (no extra punch)</option>
              </select>
            </div>
            <label className="mt-4 inline-flex items-center gap-1.5 text-[11px] text-slate-700">
              <input
                type="checkbox"
                checked={b.paid === true}
                disabled={disabled}
                onChange={(e) => updateBreak(idx, { paid: e.target.checked })}
              />
              Paid (counts as work)
            </label>
          </div>
          {!compact && (
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="text-[10px] font-medium text-slate-500">If they stay longer</label>
                <select
                  value={b.over_deduction_mode || 'none'}
                  disabled={disabled}
                  onChange={(e) => updateBreak(idx, { over_deduction_mode: e.target.value })}
                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
                >
                  <option value="none">No overstay pay cut</option>
                  <option value="per_day">Fixed amount that day</option>
                  <option value="per_minute">Per extra minute</option>
                </select>
              </div>
              <div>
                <label className="text-[10px] font-medium text-slate-500">Min extra minutes</label>
                <input
                  type="number"
                  min={0}
                  value={b.over_deduction_minutes}
                  disabled={disabled}
                  onChange={(e) => updateBreak(idx, { over_deduction_minutes: e.target.value })}
                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
                  placeholder="0 = any over"
                />
              </div>
              <div>
                <label className="text-[10px] font-medium text-slate-500">Amount (₹)</label>
                <input
                  type="number"
                  min={0}
                  value={b.over_deduction_amount}
                  disabled={disabled}
                  onChange={(e) => updateBreak(idx, { over_deduction_amount: e.target.value })}
                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
                  placeholder="0"
                />
              </div>
            </div>
          )}
          {(() => {
            const isLunchRow = String(b.name || '').toLowerCase() === 'lunch';
            const canRemove = form.has_lunch === false ? true : !isLunchRow;
            if (!canRemove) return null;
            return (
            <button
              type="button"
              disabled={disabled}
              onClick={() =>
                setForm((prev) => ({
                  ...prev,
                  breaks: (prev.breaks || []).filter((_, i) => i !== idx),
                }))
              }
              className="text-[10px] text-red-600 hover:underline disabled:opacity-50"
            >
              Remove
            </button>
            );
          })()}
        </div>
      ))}
    </div>
  );
}

function overtimeAmountLabel(form) {
  const mode = form?.overtime_pay_mode || 'per_hour';
  if (mode === 'per_day') return 'Amount per overtime day (₹)';
  if (mode === 'per_minute') return 'Amount per extra minute (₹)';
  return 'Overtime rate per hour (₹)';
}

function overtimeSummaryText(shift) {
  if (shift.allow_overtime === false) return 'Disabled';
  if (shift.overtime_pay_mode === 'shift_fraction') {
    const fraction = Number(shift.overtime_shift_fraction || 0.5);
    const hours = Number(shift.overtime_qualifying_hours || 0);
    const block = hours > 0 ? ` after ${hours}h` : '';
    return `${fraction} shift${block} · ${overtimeWindowLabel(shift.overtime_window)}`;
  }
  const rate = shift.overtime_rate_mode === 'auto'
    ? 'Auto'
    : `₹${shift.overtime_rate_per_hour ?? 0}/hr`;
  return `${rate} · ${overtimeWindowLabel(shift.overtime_window)}`;
}

function ShiftFractionFields({ form, onChange, disabled }) {
  if ((form.overtime_pay_mode || 'per_hour') !== 'shift_fraction') return null;
  const fraction = Number(form.overtime_shift_fraction || 0.5);
  const need = Number(form.overtime_qualifying_hours || 0);
  const dayHours = Number(form.required_hours_per_day || 8) || 8;
  const paidHours = Math.round(fraction * dayHours * 100) / 100;
  const extra = Math.round((paidHours - need) * 100) / 100;
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <label className="text-[11px] font-medium text-slate-700">Shift paid as OT</label>
          <select
            value={String(form.overtime_shift_fraction ?? '0.5')}
            onChange={onChange('overtime_shift_fraction')}
            disabled={disabled}
            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs disabled:bg-slate-100"
          >
            <option value="0.5">0.5 shift (half day)</option>
            <option value="0.75">0.75 shift</option>
            <option value="1">1 shift (full day)</option>
          </select>
        </div>
        <div className="space-y-1">
          <label className="text-[11px] font-medium text-slate-700">OT hours needed</label>
          <input
            type="number"
            min={0.5}
            max={24}
            step={0.5}
            value={form.overtime_qualifying_hours ?? 3}
            onChange={onChange('overtime_qualifying_hours')}
            disabled={disabled}
            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs disabled:bg-slate-100"
          />
        </div>
      </div>
      <p className="text-[10px] text-slate-500">
        Work at least {need || 0} overtime hours in a day and that day pays {fraction} of one day&apos;s wage
        ({paidHours} hours on a {dayHours}-hour shift
        {extra > 0 ? `, ${extra} hour${extra === 1 ? '' : 's'} more than the time worked` : ''}).
        Longer overtime the same day still pays this once.
      </p>
    </div>
  );
}

function syncLunchMinutesIntoBreaks(next) {
  const lunchMin = Number(next.lunch_minutes || 0);
  const breaks = Array.isArray(next.breaks) ? next.breaks.map((b) => ({ ...b })) : [];
  const idx = breaks.findIndex((b) => String(b.name).toLowerCase() === 'lunch');
  if (idx >= 0) {
    breaks[idx].allotted_minutes = lunchMin;
  } else if (breaks.length) {
    breaks[0].allotted_minutes = lunchMin;
  } else {
    breaks.push(emptyBreak({ allotted_minutes: lunchMin }));
  }
  next.breaks = breaks;
  return next;
}

/** @param {boolean} compact — matches `companies.shifts_compact_ui` (Tharagai-style simplified shifts). */
function getEmptyForm(compact) {
  return {
    shift_name: '',
    start_time: '09:00',
    end_time: '18:00',
    grace_minutes: 0,
    lunch_minutes: compact ? 0 : 60,
    weekly_off_days: [],
    has_lunch: !compact,
    day_time_overrides: {},
    late_deduction_minutes: 0,
    late_deduction_amount: 0,
    late_deduction_mode: 'per_day',
    lunch_over_deduction_minutes: 0,
    lunch_over_deduction_amount: 0,
    no_leave_incentive: 0,
    paid_leave_days: compact ? 3 : 0,
    attendance_mode: 'day_based',
    required_hours_per_day: 8,
    half_day_hours: 4,
    full_day_hours: 8,
    monthly_permission_hours: 0,
    allow_overtime: true,
    overtime_rate_per_hour: 0,
    overtime_rate_mode: 'fixed',
    overtime_pay_mode: 'per_hour',
    overtime_window: 'total_extra',
    overtime_shift_fraction: '0.5',
    overtime_qualifying_hours: 3,
    breaks: compact ? [] : [emptyBreak({ allotted_minutes: 60 })],
  };
}

export default function ShiftsPage() {
  const [shifts, setShifts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [creating, setCreating] = useState(false);
  const [editingShift, setEditingShift] = useState(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [form, setForm] = useState(() => getEmptyForm(false));
  const [company, setCompany] = useState(null);
  const hoursBasedOnly = company?.hours_based_shifts_only === true;
  /** Tharagai Readymades (and any company with `shifts_compact_ui`): simplified shifts + neutral legacy columns server-side. */
  const shiftsCompactUi = company?.shifts_compact_ui === true;
  const flexibleHoursMode = company?.flexible_hours_mode === true;
  const factoryMode = company?.enable_shift_rotation === true && !flexibleHoursMode;
  const [activeTab, setActiveTab] = useState('templates');
  /** Company policy: absent days above this → paid leave from shift not applied (editable). */
  const [plForfeitGt, setPlForfeitGt] = useState('');
  const [savingPlPolicy, setSavingPlPolicy] = useState(false);
  const syncedDefaultPaidLeaveForCompanyId = useRef(null);
  const hoursLunchSummary = buildHoursLunchSummary(form);

  const loadShifts = async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await authFetch('/api/shifts', {
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) throw new Error('Unable to load shifts');
      const json = await res.json();
      setShifts(json.data || []);
    } catch (err) {
      setError(err.message || 'Unable to load shifts');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadShifts();
  }, []);

  useEffect(() => {
    let mounted = true;
    authFetch('/api/company', { headers: { 'Content-Type': 'application/json' } })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (mounted && json?.data) setCompany(json.data);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    syncedDefaultPaidLeaveForCompanyId.current = null;
  }, [company?.id]);

  useEffect(() => {
    if (hoursBasedOnly && !editingShift) {
      setForm((prev) => ({ ...prev, attendance_mode: 'hours_based' }));
    }
  }, [hoursBasedOnly, editingShift]);

  useEffect(() => {
    if (!company?.id || editingShift) return;
    if (syncedDefaultPaidLeaveForCompanyId.current === company.id) return;
    syncedDefaultPaidLeaveForCompanyId.current = company.id;
    setForm((prev) => ({ ...prev, paid_leave_days: shiftsCompactUi ? 3 : 0 }));
  }, [company?.id, shiftsCompactUi, editingShift]);

  useEffect(() => {
    if (!company) return;
    const v = company.paid_leave_forfeit_if_absence_gt;
    if (v === null || v === undefined || v === '') {
      setPlForfeitGt('6');
    } else {
      setPlForfeitGt(String(v));
    }
  }, [company]);

  const savePaidLeaveCompanyPolicy = async () => {
    try {
      setSavingPlPolicy(true);
      setError(null);
      const raw = String(plForfeitGt).trim();
      const body =
        raw === ''
          ? { paid_leave_forfeit_if_absence_gt: null }
          : { paid_leave_forfeit_if_absence_gt: Number(raw) };
      const res = await authFetch('/api/company', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.message || 'Failed to save policy');
      }
      const json = await res.json();
      if (json?.data) setCompany(json.data);
    } catch (err) {
      setError(err.message || 'Failed to save policy');
    } finally {
      setSavingPlPolicy(false);
    }
  };

  const toggleFormWeeklyOff = (dayNum) => {
    const current = form.weekly_off_days || [];
    const next = current.includes(dayNum)
      ? current.filter((d) => d !== dayNum)
      : [...current, dayNum].sort((a, b) => a - b);
    setForm((prev) => ({ ...prev, weekly_off_days: next }));
  };

  const handleChange = (field) => (event) => {
    const numericFields = [
      'grace_minutes',
      'lunch_minutes',
      'late_deduction_minutes',
      'late_deduction_amount',
      'lunch_over_deduction_minutes',
      'lunch_over_deduction_amount',
      'no_leave_incentive',
      'paid_leave_days',
      'required_hours_per_day',
      'half_day_hours',
      'monthly_permission_hours',
      'overtime_rate_per_hour',
    ];
    const value = numericFields.includes(field)
      ? Number(event.target.value || 0)
      : event.target.value;
    setForm((prev) => {
      const next = { ...prev, [field]: value };

      // Tharagai compact logic: in hours-based mode, lunch and required-hours are linked.
      if (shiftsCompactUi && next.attendance_mode === 'hours_based') {
        const spanMinutes = getShiftSpanMinutes(next.start_time, next.end_time, next.attendance_mode);
        if (Number.isFinite(spanMinutes) && spanMinutes >= 0) {
          if (field === 'lunch_minutes') {
            const lunch = clampNumber(Number(next.lunch_minutes) || 0, 0, spanMinutes);
            next.lunch_minutes = lunch;
            next.required_hours_per_day = Number(((spanMinutes - lunch) / 60).toFixed(2));
            syncLunchMinutesIntoBreaks(next);
          } else if (field === 'required_hours_per_day') {
            const required = clampNumber(Number(next.required_hours_per_day) || 0, 0, spanMinutes / 60);
            next.required_hours_per_day = Number(required.toFixed(2));
            next.lunch_minutes = Math.round(spanMinutes - required * 60);
            syncLunchMinutesIntoBreaks(next);
          } else if (field === 'start_time' || field === 'end_time') {
            const lunch = clampNumber(Number(next.lunch_minutes) || 0, 0, spanMinutes);
            next.lunch_minutes = lunch;
            next.required_hours_per_day = Number(((spanMinutes - lunch) / 60).toFixed(2));
            syncLunchMinutesIntoBreaks(next);
          }
        }
      }

      return next;
    });
  };

  const handleCreate = async (event) => {
    event.preventDefault();
    if (!form.shift_name.trim()) return;
    try {
      setCreating(true);
      setError(null);
      const res = await authFetch('/api/shifts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sanitizeShiftBody(form, shiftsCompactUi)),
      });
      if (!res.ok) throw new Error('Failed to create shift');
      setForm(getEmptyForm(shiftsCompactUi));
      await loadShifts();
    } catch (err) {
      setError(err.message || 'Failed to create shift');
    } finally {
      setCreating(false);
    }
  };

  const startEdit = (shift) => {
    const resolvedMode = company?.hours_based_shifts_only
      ? 'hours_based'
      : shift.attendance_mode || 'day_based';
    setForm({
      shift_name: shift.shift_name || '',
      start_time: (shift.start_time || '09:00').slice(0, 5),
      end_time: (shift.end_time || '18:00').slice(0, 5),
      grace_minutes: shift.grace_minutes ?? 0,
      lunch_minutes: shiftHasLunch(shift) ? (shift.lunch_minutes ?? (shiftsCompactUi ? 0 : 60)) : 0,
      weekly_off_days: Array.isArray(shift.weekly_off_days) ? [...shift.weekly_off_days] : [],
      has_lunch: shiftHasLunch(shift),
      day_time_overrides: normalizeDayTimeOverrides(shift.day_time_overrides),
      late_deduction_minutes: shift.late_deduction_minutes ?? 0,
      late_deduction_amount: shift.late_deduction_amount ?? 0,
      lunch_over_deduction_minutes: shift.lunch_over_deduction_minutes ?? 0,
      lunch_over_deduction_amount: shift.lunch_over_deduction_amount ?? 0,
      no_leave_incentive: shift.no_leave_incentive ?? 0,
      paid_leave_days: shift.paid_leave_days ?? 0,
      attendance_mode: resolvedMode,
      required_hours_per_day: shift.required_hours_per_day ?? 8,
      half_day_hours: shift.half_day_hours ?? 0,
      full_day_hours: shift.full_day_hours ?? 0,
      monthly_permission_hours: shift.monthly_permission_hours ?? 0,
      allow_overtime: shift.allow_overtime !== false,
      overtime_rate_per_hour: shift.overtime_rate_per_hour ?? 0,
      overtime_rate_mode: shift.overtime_rate_mode || 'fixed',
      late_deduction_mode: shift.late_deduction_mode || 'per_day',
      overtime_pay_mode: shift.overtime_pay_mode || 'per_hour',
      overtime_window: shift.overtime_window || 'total_extra',
      overtime_shift_fraction: String(shift.overtime_shift_fraction ?? '0.5'),
      overtime_qualifying_hours: shift.overtime_qualifying_hours ?? 3,
      breaks: (() => {
        const list = breaksFromShift(shift, shiftsCompactUi);
        return shiftHasLunch(shift)
          ? list
          : list.filter((b) => String(b.name || '').toLowerCase() !== 'lunch');
      })(),
    });
    setEditingShift(shift);
    setError(null);
  };

  const cancelEdit = () => {
    setEditingShift(null);
    setForm(getEmptyForm(shiftsCompactUi));
  };

  const handleUpdate = async (e) => {
    e.preventDefault();
    if (!editingShift || !form.shift_name.trim()) return;
    try {
      setSavingEdit(true);
      setError(null);
      const res = await authFetch(`/api/shifts/${editingShift.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sanitizeShiftBody(form, shiftsCompactUi)),
      });
      if (!res.ok) throw new Error('Failed to update shift');
      setEditingShift(null);
      setForm(getEmptyForm(shiftsCompactUi));
      await loadShifts();
    } catch (err) {
      setError(err.message || 'Failed to update shift');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDelete = async (shift) => {
    if (!window.confirm(`Delete shift "${shift.shift_name}"? This cannot be undone.`)) return;
    try {
      setDeletingId(shift.id);
      setError(null);
      const res = await authFetch(`/api/shifts/${shift.id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Failed to delete shift');
      await loadShifts();
      if (editingShift?.id === shift.id) cancelEdit();
    } catch (err) {
      setError(err.message || 'Failed to delete shift');
    } finally {
      setDeletingId(null);
    }
  };

  const applyShiftPreset = (preset) => {
    if (preset === 'day') {
      setForm((prev) => ({
        ...prev,
        shift_name: prev.shift_name || 'Day Shift',
        start_time: '09:00',
        end_time: '21:00',
        attendance_mode: hoursBasedOnly ? 'hours_based' : 'day_based',
        required_hours_per_day: 11,
        full_day_hours: 11,
        half_day_hours: 5.5,
      }));
    } else if (preset === 'night') {
      setForm((prev) => ({
        ...prev,
        shift_name: prev.shift_name || 'Night Shift',
        start_time: '21:00',
        end_time: '09:00',
        attendance_mode: 'hours_based',
        required_hours_per_day: 11,
        full_day_hours: 11,
        half_day_hours: 5.5,
      }));
    } else if (preset === 'hospital') {
      setForm((prev) => ({
        ...prev,
        shift_name: prev.shift_name || 'Hospital — Flexible',
        start_time: '00:00',
        end_time: '23:59',
        attendance_mode: 'hours_based',
        required_hours_per_day: 8,
        full_day_hours: 8,
        half_day_hours: 4,
        grace_minutes: 0,
        lunch_minutes: 0,
        has_lunch: false,
        weekly_off_days: [],
        allow_overtime: false,
      }));
    }
  };

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-lg font-semibold text-slate-900">Shifts</h1>
        <p className="text-xs text-slate-500">
          {flexibleHoursMode
            ? 'Flexible hours: daily minimum is for tracking; payroll uses monthly total hours worked.'
            : factoryMode
            ? 'Factory mode: create Day/Night templates, assign staff, then optionally set up automatic rotation.'
            : 'Define standard working hours and grace time for your factory.'}
        </p>
        {flexibleHoursMode && (
          <div className="mt-3 max-w-2xl rounded-lg border border-emerald-100 bg-emerald-50 px-4 py-3 text-[11px] text-emerald-900">
            <p className="font-semibold">Hospital / flexible hours guide</p>
            <ol className="mt-1.5 list-decimal space-y-1 pl-4">
              <li>
                Use <strong>Hospital flexible</strong> preset — set daily minimum hours (e.g. 8 or 12).
              </li>
              <li>Assign all clinical staff to this shift on the Employees page.</li>
              <li>Leave weekly off empty for 24/7 operations; use Holidays for planned closures only.</li>
              <li>Extra hours on one day automatically offset short days within the same month.</li>
            </ol>
          </div>
        )}
        {factoryMode && (
          <div className="mt-3 max-w-2xl rounded-lg border border-blue-100 bg-blue-50 px-4 py-3 text-[11px] text-blue-900">
            <p className="font-semibold">Quick guide</p>
            <ol className="mt-1.5 list-decimal space-y-1 pl-4">
              <li>
                <strong>Templates</strong> — Use &quot;Day 9–21&quot; / &quot;Night 21–9&quot; buttons, then save.
                Night shift should use <strong>Hours based</strong> (spans midnight).
              </li>
              <li>
                <strong>Assignments</strong> — Select employees and assign them to Day or Night with a start date.
              </li>
              <li>
                <strong>Rotation</strong> — Only if you swap teams every few weeks automatically; otherwise use Assignments only.
              </li>
            </ol>
          </div>
        )}
        {shiftsCompactUi && (
          <p className="mt-1 text-[10px] text-slate-500 max-w-xl">
            Compact shifts for this company (e.g. Tharagai Readymades): weekly-off, late, no-leave incentive, and
            lunch-over deductions are hidden and not saved—payroll follows worked hours. Other companies still see the
            full shift form.
          </p>
        )}
      </header>

      {factoryMode && (
        <div className="flex flex-wrap gap-2 border-b border-slate-100 pb-1">
          {[
            { id: 'templates', label: 'Templates' },
            { id: 'assignments', label: 'Assignments' },
            { id: 'rotation', label: 'Rotation' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`rounded-t-lg px-4 py-2 text-xs font-medium ${
                activeTab === tab.id
                  ? 'bg-white text-blue-700 shadow-sm border border-b-0 border-slate-100'
                  : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}

      {factoryMode && activeTab === 'assignments' && (
        <ShiftAssignmentsPanel shifts={shifts} />
      )}

      {factoryMode && activeTab === 'rotation' && <ShiftRotationPanel shifts={shifts} />}

      {( !factoryMode || activeTab === 'templates') && (
      <section className="rounded-xl border border-slate-100 bg-white px-5 py-4 shadow-soft transition-shadow duration-200 hover:shadow-md">
        {error && (
          <div className="mb-3 rounded-md border border-rose-100 bg-rose-50 px-3 py-2 text-[11px] text-rose-700">
            {error}
          </div>
        )}

        <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
          <form
            onSubmit={handleCreate}
            className="w-full max-w-md space-y-3 rounded-lg border border-slate-100 bg-slate-50/60 px-4 py-3"
          >
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-medium text-slate-700">Add shift</p>
              {factoryMode && (
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => applyShiftPreset('day')}
                    className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[10px] text-slate-600 hover:bg-slate-50"
                  >
                    Day 9–21
                  </button>
                  <button
                    type="button"
                    onClick={() => applyShiftPreset('night')}
                    className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[10px] text-slate-600 hover:bg-slate-50"
                  >
                    Night 21–9
                  </button>
                </div>
              )}
              {flexibleHoursMode && (
                <button
                  type="button"
                  onClick={() => applyShiftPreset('hospital')}
                  className="rounded border border-emerald-200 bg-white px-2 py-0.5 text-[10px] text-emerald-700 hover:bg-emerald-50"
                >
                  Hospital flexible
                </button>
              )}
            </div>
            <div className="space-y-2">
              <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
                <p className="text-[11px] font-medium text-slate-700">Attendance Mode</p>
                <p className="text-[10px] text-slate-500">Choose how attendance is calculated for this shift.</p>
                {hoursBasedOnly && (
                  <p className="text-[10px] text-amber-800 bg-amber-50 border border-amber-100 rounded px-2 py-1">
                    This company uses <strong>hours-based</strong> shifts only.
                  </p>
                )}
                <div className="flex flex-col gap-1.5">
                  {!hoursBasedOnly && (
                    <label className="inline-flex items-start gap-2 cursor-pointer">
                      <input
                        type="radio"
                        name="attendance_mode_create"
                        value="day_based"
                        checked={form.attendance_mode === 'day_based'}
                        onChange={() => setForm((prev) => ({ ...prev, attendance_mode: 'day_based' }))}
                        disabled={creating}
                        className="mt-0.5 text-primary-600"
                      />
                      <span className="text-[11px] text-slate-700">
                        <span className="font-medium">Day based</span>
                        <span className="block text-[10px] text-slate-500">
                          Same calendar day: start and end fall on one IST date (e.g. 09:00–18:00).{' '}
                          {shiftsCompactUi
                            ? 'Lunch and full-day rules use that day.'
                            : 'Late, lunch, and full-day rules use that day.'}
                        </span>
                      </span>
                    </label>
                  )}
                  <label className="inline-flex items-start gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="attendance_mode_create"
                      value="hours_based"
                      checked={form.attendance_mode === 'hours_based'}
                      onChange={() => setForm((prev) => ({ ...prev, attendance_mode: 'hours_based' }))}
                      disabled={creating}
                      className="mt-0.5 text-primary-600"
                    />
                    <span className="text-[11px] text-slate-700">
                      <span className="font-medium">Hours based</span>
                      <span className="block text-[10px] text-slate-500">
                        Flexible mode. Employee must spend minimum required hours inside the premises. Suitable for long shifts with multiple breaks.
                      </span>
                    </span>
                  </label>
                </div>
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-700">Name</label>
                <input
                  value={form.shift_name}
                  onChange={handleChange('shift_name')}
                  disabled={creating}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                  placeholder="General shift"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">Start time</label>
                  <input
                    type="time"
                    value={form.start_time}
                    onChange={handleChange('start_time')}
                    disabled={creating}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                  />
                  <p className="text-[10px] text-slate-500">Used on most days.</p>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">End time</label>
                  <input
                    type="time"
                    value={form.end_time}
                    onChange={handleChange('end_time')}
                    disabled={creating}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                  />
                </div>
              </div>
              <DayTimeOverridesEditor form={form} setForm={setForm} disabled={creating} />

              {form.attendance_mode === 'day_based' && (
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">Minimum half-day required hours</label>
                  <input
                    type="number"
                    min={0.5}
                    max={24}
                    step={0.5}
                    value={form.half_day_hours}
                    onChange={handleChange('half_day_hours')}
                    disabled={creating}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                    placeholder="0"
                  />
                  <p className="text-[10px] text-slate-500">Worked hours at or above this value count as half-day.</p>
                </div>
              )}

              {form.attendance_mode === 'day_based' && (
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">Minimum full-day required hours</label>
                  <input
                    type="number"
                    min={0.5}
                    max={24}
                    step={0.25}
                    value={form.full_day_hours}
                    onChange={handleChange('full_day_hours')}
                    disabled={creating}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                    placeholder="e.g. 8"
                  />
                  <p className="text-[10px] text-slate-500">Worked hours at or above this value count as full-day.</p>
                </div>
              )}

              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-700">
                  Monthly permission hours (optional)
                </label>
                <input
                  type="number"
                  min={0}
                  step={0.5}
                  value={form.monthly_permission_hours}
                  onChange={handleChange('monthly_permission_hours')}
                  disabled={creating}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                  placeholder="e.g. 5"
                />
                <p className="text-[10px] text-slate-500">
                  Paid permission pool per employee per month for this shift. Set 0 to disable.
                </p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">
                    Grace minutes (optional)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.grace_minutes}
                    onChange={handleChange('grace_minutes')}
                    disabled={creating}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                  />
                </div>
              </div>

              <LunchOption form={form} setForm={setForm} compact={shiftsCompactUi} disabled={creating} />
              <BreaksEditor form={form} setForm={setForm} disabled={creating} compact={shiftsCompactUi} />

              {form.attendance_mode === 'hours_based' && (
                <div className="space-y-2">
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-slate-700">
                      Required Hours Per Day
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={24}
                      step={0.5}
                      value={form.required_hours_per_day}
                      onChange={handleChange('required_hours_per_day')}
                      disabled={creating}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                      placeholder="10"
                    />
                    <p className="text-[10px] text-slate-500">
                      Employee must be inside for at least this many hours to be marked present.
                    </p>
                  </div>
                  {shiftsCompactUi && form.has_lunch !== false && (
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-slate-700">Lunch minutes (auto-linked)</label>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={form.lunch_minutes}
                        onChange={handleChange('lunch_minutes')}
                        disabled={creating}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                        placeholder="60"
                      />
                      <p className="text-[10px] text-slate-500">
                        Lunch = total shift time − required hours. Changing lunch updates required hours.
                      </p>
                      {hoursLunchSummary && (
                        <p className="text-[10px] text-slate-600 bg-slate-50 border border-slate-200 rounded px-2 py-1">
                          {hoursLunchSummary}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
              {!shiftsCompactUi && (
              <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
                <p className="text-[11px] font-medium text-slate-700">
                  Overtime configuration
                </p>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.allow_overtime === true}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, allow_overtime: e.target.checked }))
                    }
                    disabled={creating}
                    className="rounded border-slate-300 text-primary-600 focus:ring-primary-300"
                  />
                  <span className="text-[11px] text-slate-700">Allow overtime pay</span>
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-slate-700">When OT counts</label>
                    <select
                      value={form.overtime_window || 'total_extra'}
                      onChange={handleChange('overtime_window')}
                      disabled={creating || form.allow_overtime !== true}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs disabled:bg-slate-100"
                    >
                      <option value="total_extra">Extra hours vs shift length (current)</option>
                      <option value="after_end">After shift end only</option>
                      <option value="before_start">Before shift start only</option>
                      <option value="both">Before start and after end</option>
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-slate-700">OT pay mode</label>
                    <select
                      value={form.overtime_pay_mode || 'per_hour'}
                      onChange={handleChange('overtime_pay_mode')}
                      disabled={creating || form.allow_overtime !== true}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs disabled:bg-slate-100"
                    >
                      <option value="per_hour">Per extra hour</option>
                      <option value="per_day">Fixed per overtime day</option>
                      <option value="per_minute">Per extra minute</option>
                      <option value="shift_fraction">Shift fraction (0.5 / 0.75 / 1)</option>
                    </select>
                  </div>
                </div>
                {(form.overtime_pay_mode || 'per_hour') === 'per_hour' && (
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">
                    Overtime rate mode
                  </label>
                  <select
                    value={form.overtime_rate_mode || 'fixed'}
                    onChange={handleChange('overtime_rate_mode')}
                    disabled={creating || form.allow_overtime !== true}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-100 disabled:bg-slate-100"
                  >
                    <option value="fixed">Fixed (set ₹/hr)</option>
                    <option value="auto">Auto (daily wage ÷ shift hours)</option>
                  </select>
                  <p className="text-[10px] text-slate-500">
                    If set to Auto, overtime is paid using the employee’s daily wage divided by the shift working hours.
                  </p>
                </div>
                )}
                <ShiftFractionFields
                  form={form}
                  onChange={handleChange}
                  disabled={creating || form.allow_overtime !== true}
                />
                {(form.overtime_pay_mode || 'per_hour') !== 'shift_fraction' && (
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">
                    {overtimeAmountLabel(form)}
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={0.01}
                    value={form.overtime_rate_per_hour}
                    onChange={handleChange('overtime_rate_per_hour')}
                    disabled={
                      creating ||
                      form.allow_overtime !== true ||
                      ((form.overtime_pay_mode || 'per_hour') === 'per_hour' &&
                        (form.overtime_rate_mode || 'fixed') === 'auto')
                    }
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300 disabled:bg-slate-100"
                    placeholder="e.g. 100"
                  />
                </div>
                )}
              </div>
              )}

              {shiftsCompactUi ? (
                <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-3">
                  <div>
                    <p className="text-[11px] font-medium text-slate-700">Paid leave</p>
                    <p className="text-[10px] text-slate-500 mt-0.5">
                      Payroll follows worked hours. Prescribed days apply when absence rules are met; company policy below
                      controls when paid leave is forfeited for high absence.
                    </p>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-slate-700">
                      Prescribed paid leave (days/month)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={31}
                      value={form.paid_leave_days}
                      onChange={handleChange('paid_leave_days')}
                      disabled={creating}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                      placeholder="3"
                    />
                    <p className="text-[10px] text-slate-500">Saved with this shift. Default 3.</p>
                  </div>
                  <div className="space-y-1 border-t border-slate-100 pt-2">
                    <label className="text-[11px] font-medium text-slate-700">
                      Paid leave forfeit — if absent days in a month exceed this number
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={31}
                      value={plForfeitGt}
                      onChange={(e) => setPlForfeitGt(e.target.value)}
                      disabled={creating || savingPlPolicy}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                      placeholder="6"
                    />
                    <p className="text-[10px] text-slate-500">
                      Company-wide: paid leave from the shift is not applied when total absent days are above this (e.g. 6).
                      Default 6. Save separately from the shift.
                    </p>
                    <button
                      type="button"
                      onClick={savePaidLeaveCompanyPolicy}
                      disabled={creating || savingPlPolicy}
                      className="mt-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[10px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                    >
                      {savingPlPolicy ? 'Saving…' : 'Save company policy'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
                    <p className="text-[11px] font-medium text-slate-700">
                      Holidays (weekly off) — paid, no loss of pay
                    </p>
                    <p className="text-[10px] text-slate-500">
                      Select which weekdays are off for this shift (e.g. Sunday).
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {WEEKDAY_LABELS.map((label, dayNum) => (
                        <label
                          key={dayNum}
                          className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 py-1.5 cursor-pointer hover:border-primary-200 hover:bg-primary-50/50 has-[:checked]:border-primary-300 has-[:checked]:bg-primary-50"
                        >
                          <input
                            type="checkbox"
                            checked={(form.weekly_off_days || []).includes(dayNum)}
                            onChange={() => toggleFormWeeklyOff(dayNum)}
                            disabled={creating}
                            className="rounded border-slate-300 text-primary-600 focus:ring-primary-300"
                          />
                          <span className="text-[11px] font-medium text-slate-700">{label}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div className="mt-2 rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
                    <p className="text-[11px] font-medium text-slate-700">
                      Late arrival deduction (optional)
                    </p>
                    <p className="text-[10px] text-slate-500">
                      After grace: fixed amount per late day, or amount × late minutes (e.g. ₹1 per minute).
                    </p>
                    <div className="grid grid-cols-3 gap-3">
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium text-slate-700">Mode</label>
                        <select value={form.late_deduction_mode || 'per_day'} onChange={handleChange('late_deduction_mode')} disabled={creating} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs">
                          <option value="per_day">Fixed per late day</option>
                          <option value="per_minute">Per late minute</option>
                        </select>
                      </div>
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium text-slate-700">{(form.late_deduction_mode || 'per_day') === 'per_minute' ? 'Min minutes (optional)' : 'Enable minutes'}</label>
                        <input type="number" min={0} value={form.late_deduction_minutes} onChange={handleChange('late_deduction_minutes')} disabled={creating} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300" placeholder="e.g. 15" />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium text-slate-700">Amount</label>
                        <input type="number" min={0} value={form.late_deduction_amount} onChange={handleChange('late_deduction_amount')} disabled={creating} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300" placeholder="e.g. 50" />
                      </div>
                    </div>
                  </div>

                  <div className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50/60 px-3 py-2 space-y-2">
                    <p className="text-[11px] font-medium text-slate-700">
                      No-leave incentive (optional)
                    </p>
                    <p className="text-[10px] text-slate-500">
                      Fixed incentive amount for staff who have zero absences in this shift for the month.
                    </p>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-slate-700">Incentive amount</label>
                      <input
                        type="number"
                        min={0}
                        value={form.no_leave_incentive}
                        onChange={handleChange('no_leave_incentive')}
                        disabled={creating}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                        placeholder="e.g. 500"
                      />
                    </div>
                  </div>

                  <div className="mt-2 rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
                    <p className="text-[11px] font-medium text-slate-700">
                      Paid leave allowance (optional)
                    </p>
                    <p className="text-[10px] text-slate-500">
                      For companies without a fixed weekly off, set how many days per month staff can
                      take as paid leave (with salary). For example, set 4 to allow 4 paid leave days.
                    </p>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-slate-700">
                        Paid leave days per month
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={form.paid_leave_days}
                        onChange={handleChange('paid_leave_days')}
                        disabled={creating}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                        placeholder="e.g. 4"
                      />
                    </div>
                  </div>

                  {form.attendance_mode === 'day_based' && form.has_lunch !== false && (
                    <div className="mt-2 rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
                      <p className="text-[11px] font-medium text-slate-700">
                        Lunch over deduction (optional)
                      </p>
                      <p className="text-[10px] text-slate-500">
                        If staff take more than allotted lunch minutes, deduct this fixed amount per day (e.g. 3 days over = 3 × amount).
                      </p>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <label className="text-[11px] font-medium text-slate-700">Lunch over minutes</label>
                          <input type="number" min={0} value={form.lunch_over_deduction_minutes} onChange={handleChange('lunch_over_deduction_minutes')} disabled={creating} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300" placeholder="e.g. 15" />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[11px] font-medium text-slate-700">Deduction amount</label>
                          <input type="number" min={0} value={form.lunch_over_deduction_amount} onChange={handleChange('lunch_over_deduction_amount')} disabled={creating} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300" placeholder="e.g. 50" />
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={creating}
                className="inline-flex items-center rounded-lg bg-blue-600 px-3 py-1.5 text-[11px] font-medium text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
              >
                {creating ? 'Saving...' : '+ Add shift'}
              </button>
            </div>
          </form>

          <div className="flex-1 min-w-0">
            {loading ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div
                    key={i}
                    className="h-28 rounded-xl border border-slate-100 bg-slate-50/80 animate-pulse"
                  />
                ))}
              </div>
            ) : shifts.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-6 py-10 text-center">
                <div className="mx-auto mb-3 h-14 w-14 rounded-2xl bg-slate-100 flex items-center justify-center">
                  <span className="text-2xl text-slate-400">🕐</span>
                </div>
                <h3 className="text-sm font-semibold text-slate-800">No shifts yet</h3>
                <p className="mt-1 text-xs text-slate-500 max-w-xs mx-auto">
                  Create your first shift to start tracking attendance and overtime correctly.
                </p>
                <p className="mt-3 text-[11px] text-slate-400">Use the form on the left to add one.</p>
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {shifts.map((shift) => (
                  <article
                    key={shift.id}
                    className="rounded-xl border border-slate-100 bg-slate-50/60 px-4 py-3 transition-all duration-200 hover:border-primary-100 hover:shadow-sm"
                  >
                    <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">{shift.shift_name}</h3>
                    <div className="mt-1 flex flex-wrap gap-1">
                      <span className="inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-700">
                        {shift.attendance_mode === 'hours_based' ? 'Hours based' : 'Day based'}
                      </span>
                      {shift.attendance_mode === 'hours_based' && (
                        <span className="inline-flex items-center rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                          {(shift.required_hours_per_day ?? 8)}h / day
                        </span>
                      )}
                      {!shiftsCompactUi && (
                      <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        shift.allow_overtime === false
                          ? 'bg-slate-100 text-slate-600'
                          : 'bg-violet-50 text-violet-700'
                      }`}>
                        {shift.allow_overtime === false
                          ? 'OT disabled'
                          : shift.overtime_pay_mode === 'shift_fraction'
                            ? `OT ${Number(shift.overtime_shift_fraction || 0.5)} shift`
                            : shift.overtime_rate_mode === 'auto'
                            ? 'OT Auto'
                            : `OT ₹${shift.overtime_rate_per_hour ?? 0}/hr`}
                      </span>
                      )}
                      {shift.attendance_mode === 'day_based' &&
                        Number(shift.half_day_hours || 0) > 0 && (
                          <span className="inline-flex items-center rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-700">
                            Half-day min {shift.half_day_hours}h
                          </span>
                        )}
                      {Number(shift.monthly_permission_hours || 0) > 0 && (
                        <span className="inline-flex items-center rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-medium text-blue-700">
                          Permission {shift.monthly_permission_hours}h/month
                        </span>
                      )}
                    </div>
                  </div>
                      <div className="flex items-center gap-1 flex-shrink-0">
                        <button
                          type="button"
                          onClick={() => startEdit(shift)}
                          className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200 hover:text-slate-700 focus:outline-none focus:ring-2 focus:ring-primary-200"
                          title="Edit shift"
                        >
                          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelete(shift)}
                          disabled={deletingId === shift.id}
                          className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-100 hover:text-rose-600 focus:outline-none focus:ring-2 focus:ring-rose-200 disabled:opacity-50"
                          title="Delete shift"
                        >
                          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                          </svg>
                        </button>
                      </div>
                    </div>
                    <dl className="mt-2 space-y-1 text-[11px]">
                      <div className="flex justify-between">
                        <dt className="text-slate-500">Start</dt>
                        <dd className="font-medium text-slate-800">{shift.start_time}</dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-500">End</dt>
                        <dd className="font-medium text-slate-800">{shift.end_time}</dd>
                      </div>
                      {formatDayTimeOverrideLines(shift).length > 0 && (
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">By weekday</dt>
                          <dd className="font-medium text-slate-800 text-right">
                            {formatDayTimeOverrideLines(shift).join(' · ')}
                          </dd>
                        </div>
                      )}
                      {!shiftHasLunch(shift) && shiftBreaksForDisplay(shift).length === 0 && (
                        <div className="flex justify-between">
                          <dt className="text-slate-500">Lunch</dt>
                          <dd className="font-medium text-slate-800">None</dd>
                        </div>
                      )}
                      <div className="flex justify-between">
                        <dt className="text-slate-500">Grace</dt>
                        <dd className="font-medium text-slate-800">
                          {shift.grace_minutes != null ? shift.grace_minutes : 0} min
                        </dd>
                      </div>
                      {shiftBreaksForDisplay(shift).map((b, i) => (
                        <div key={`${b.name || 'break'}-${i}`} className="flex justify-between gap-2">
                          <dt className="text-slate-500">{b.name || 'Break'}</dt>
                          <dd className="font-medium text-slate-800 text-right">
                            {formatBreakDetailLine(b)}
                          </dd>
                        </div>
                      ))}
                      {shift.attendance_mode === 'day_based' && (
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Full-day worked min</dt>
                          <dd className="font-medium text-slate-800 text-right">
                            {shift.full_day_hours ?? 0} h
                          </dd>
                        </div>
                      )}
                      {shiftsCompactUi ? (
                        <>
                          {shift.paid_leave_days != null && Number(shift.paid_leave_days) >= 0 ? (
                            <div className="flex justify-between">
                              <dt className="text-slate-500">Prescribed paid leave</dt>
                              <dd className="font-medium text-slate-800">
                                {shift.paid_leave_days} day
                                {Number(shift.paid_leave_days) === 1 ? '' : 's'} / month
                              </dd>
                            </div>
                          ) : null}
                          {company?.paid_leave_forfeit_if_absence_gt != null &&
                          company.paid_leave_forfeit_if_absence_gt !== '' ? (
                            <div className="flex justify-between gap-2">
                              <dt className="text-slate-500">PL forfeit if absent &gt;</dt>
                              <dd className="font-medium text-slate-800 text-right">
                                {company.paid_leave_forfeit_if_absence_gt} days
                              </dd>
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <>
                          {Array.isArray(shift.weekly_off_days) && shift.weekly_off_days.length > 0 ? (
                            <div className="flex justify-between gap-2">
                              <dt className="text-slate-500">Weekly off</dt>
                              <dd className="font-medium text-slate-800 text-right">
                                {shift.weekly_off_days.filter((d) => d >= 0 && d <= 6).map((d) => WEEKDAY_LABELS[d]).join(', ')}
                              </dd>
                            </div>
                          ) : null}
                          {shift.no_leave_incentive != null && Number(shift.no_leave_incentive) > 0 ? (
                            <div className="flex justify-between">
                              <dt className="text-slate-500">No-leave incentive</dt>
                              <dd className="font-medium text-emerald-700">
                                {shift.no_leave_incentive}
                              </dd>
                            </div>
                          ) : null}
                          {(shift.late_deduction_minutes != null && shift.late_deduction_minutes > 0) ||
                          (shift.late_deduction_amount != null && shift.late_deduction_amount > 0) ? (
                            <div className="flex justify-between">
                              <dt className="text-slate-500">Late deduction</dt>
                              <dd className="font-medium text-slate-800">
                                {shift.late_deduction_mode === 'per_minute' ? 'per min · ' : 'per day · '}
                                {shift.late_deduction_minutes ?? 0} min → {shift.late_deduction_amount ?? 0}
                              </dd>
                            </div>
                          ) : null}
                          {shift.paid_leave_days != null && Number(shift.paid_leave_days) > 0 ? (
                            <div className="flex justify-between">
                              <dt className="text-slate-500">Paid leave allowance</dt>
                              <dd className="font-medium text-slate-800">
                                {shift.paid_leave_days} day
                                {Number(shift.paid_leave_days) === 1 ? '' : 's'} / month
                              </dd>
                            </div>
                          ) : null}
                        </>
                      )}
                      {!shiftsCompactUi && (
                      <div className="flex justify-between">
                        <dt className="text-slate-500">Overtime</dt>
                        <dd className="font-medium text-slate-800">
                          {overtimeSummaryText(shift)}
                        </dd>
                      </div>
                      )}
                    </dl>
                  </article>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>
      )}

      {editingShift && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40" role="dialog" aria-modal="true" aria-labelledby="edit-shift-title">
          <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white shadow-xl max-h-[90vh] overflow-y-auto">
            <div className="sticky top-0 bg-white border-b border-slate-100 px-5 py-3 flex items-center justify-between">
              <h2 id="edit-shift-title" className="text-sm font-semibold text-slate-900">Edit shift</h2>
              <button
                type="button"
                onClick={cancelEdit}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                aria-label="Close"
              >
                <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <form onSubmit={handleUpdate} className="p-5 space-y-3">
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-700">Name</label>
                <input
                  value={form.shift_name}
                  onChange={handleChange('shift_name')}
                  disabled={savingEdit}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                  placeholder="General shift"
                />
              </div>
              <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
                <p className="text-[11px] font-medium text-slate-700">Attendance mode</p>
                {hoursBasedOnly && (
                  <p className="text-[10px] text-amber-800 bg-amber-50 border border-amber-100 rounded px-2 py-1">
                    Hours-based only for this company.
                  </p>
                )}
                <div className="flex flex-col gap-1.5">
                  {!hoursBasedOnly && (
                    <label className="inline-flex items-start gap-2 cursor-pointer">
                      <input
                        type="radio"
                        name="attendance_mode_edit"
                        value="day_based"
                        checked={form.attendance_mode === 'day_based'}
                        onChange={() => setForm((prev) => ({ ...prev, attendance_mode: 'day_based' }))}
                        disabled={savingEdit}
                        className="mt-0.5 text-primary-600"
                      />
                      <span className="text-[11px] text-slate-700">Day based</span>
                    </label>
                  )}
                  <label className="inline-flex items-start gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="attendance_mode_edit"
                      value="hours_based"
                      checked={form.attendance_mode === 'hours_based'}
                      onChange={() => setForm((prev) => ({ ...prev, attendance_mode: 'hours_based' }))}
                      disabled={savingEdit}
                      className="mt-0.5 text-primary-600"
                    />
                    <span className="text-[11px] text-slate-700">Hours based</span>
                  </label>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">Start time</label>
                  <input type="time" value={form.start_time} onChange={handleChange('start_time')} disabled={savingEdit} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs" />
                  <p className="text-[10px] text-slate-500">Used on most days.</p>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">End time</label>
                  <input type="time" value={form.end_time} onChange={handleChange('end_time')} disabled={savingEdit} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs" />
                </div>
              </div>
              <DayTimeOverridesEditor form={form} setForm={setForm} disabled={savingEdit} />
              {form.attendance_mode === 'hours_based' && (
                <div className="space-y-2">
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-slate-700">Required hours per day</label>
                    <input
                      type="number"
                      min={1}
                      max={24}
                      step={0.5}
                      value={form.required_hours_per_day}
                      onChange={handleChange('required_hours_per_day')}
                      disabled={savingEdit}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs"
                    />
                  </div>
                  {shiftsCompactUi && form.has_lunch !== false && (
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-slate-700">Lunch minutes (auto-linked)</label>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={form.lunch_minutes}
                        onChange={handleChange('lunch_minutes')}
                        disabled={savingEdit}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs"
                      />
                      <p className="text-[10px] text-slate-500">
                        Lunch = total shift time − required hours. Changing lunch updates required hours.
                      </p>
                      {hoursLunchSummary && (
                        <p className="text-[10px] text-slate-600 bg-slate-50 border border-slate-200 rounded px-2 py-1">
                          {hoursLunchSummary}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
              {!shiftsCompactUi && (
              <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
                <p className="text-[11px] font-medium text-slate-700">Overtime configuration</p>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.allow_overtime === true}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, allow_overtime: e.target.checked }))
                    }
                    disabled={savingEdit}
                    className="rounded border-slate-300 text-primary-600"
                  />
                  <span className="text-[11px] text-slate-700">Allow overtime pay</span>
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-slate-700">When OT counts</label>
                    <select
                      value={form.overtime_window || 'total_extra'}
                      onChange={handleChange('overtime_window')}
                      disabled={savingEdit || form.allow_overtime !== true}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs disabled:bg-slate-100"
                    >
                      <option value="total_extra">Extra hours vs shift length (current)</option>
                      <option value="after_end">After shift end only</option>
                      <option value="before_start">Before shift start only</option>
                      <option value="both">Before start and after end</option>
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-slate-700">OT pay mode</label>
                    <select
                      value={form.overtime_pay_mode || 'per_hour'}
                      onChange={handleChange('overtime_pay_mode')}
                      disabled={savingEdit || form.allow_overtime !== true}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs disabled:bg-slate-100"
                    >
                      <option value="per_hour">Per extra hour</option>
                      <option value="per_day">Fixed per overtime day</option>
                      <option value="per_minute">Per extra minute</option>
                      <option value="shift_fraction">Shift fraction (0.5 / 0.75 / 1)</option>
                    </select>
                  </div>
                </div>
                {(form.overtime_pay_mode || 'per_hour') === 'per_hour' && (
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">
                    Overtime rate mode
                  </label>
                  <select
                    value={form.overtime_rate_mode || 'fixed'}
                    onChange={handleChange('overtime_rate_mode')}
                    disabled={savingEdit || form.allow_overtime !== true}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-100 disabled:bg-slate-100"
                  >
                    <option value="fixed">Fixed (set ₹/hr)</option>
                    <option value="auto">Auto (daily wage ÷ shift hours)</option>
                  </select>
                  <p className="text-[10px] text-slate-500">
                    If set to Auto, overtime is paid using the employee’s daily wage divided by the shift working hours.
                  </p>
                </div>
                )}
                <ShiftFractionFields
                  form={form}
                  onChange={handleChange}
                  disabled={savingEdit || form.allow_overtime !== true}
                />
                {(form.overtime_pay_mode || 'per_hour') !== 'shift_fraction' && (
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">{overtimeAmountLabel(form)}</label>
                  <input
                    type="number"
                    min={0}
                    step={0.01}
                    value={form.overtime_rate_per_hour}
                    onChange={handleChange('overtime_rate_per_hour')}
                    disabled={
                      savingEdit ||
                      form.allow_overtime !== true ||
                      ((form.overtime_pay_mode || 'per_hour') === 'per_hour' &&
                        (form.overtime_rate_mode || 'fixed') === 'auto')
                    }
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs disabled:bg-slate-100"
                  />
                </div>
                )}
              </div>
              )}
              {form.attendance_mode === 'day_based' && (
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">Minimum half-day required hours</label>
                  <input
                    type="number"
                    min={0.5}
                    max={24}
                    step={0.5}
                    value={form.half_day_hours}
                    onChange={handleChange('half_day_hours')}
                    disabled={savingEdit}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs"
                  />
                </div>
              )}
              {form.attendance_mode === 'day_based' && (
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">
                    Minimum full-day required hours
                  </label>
                  <input
                    type="number"
                    min={0.5}
                    max={24}
                    step={0.25}
                    value={form.full_day_hours}
                    onChange={handleChange('full_day_hours')}
                    disabled={savingEdit}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs"
                    placeholder="e.g. 8"
                  />
                  <p className="text-[10px] text-slate-500">Worked hours at or above this value count as full-day.</p>
                </div>
              )}
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-700">Monthly permission hours</label>
                <input
                  type="number"
                  min={0}
                  step={0.5}
                  value={form.monthly_permission_hours}
                  onChange={handleChange('monthly_permission_hours')}
                  disabled={savingEdit}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs"
                />
              </div>
              {shiftsCompactUi ? (
                <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-3">
                  <div>
                    <p className="text-[11px] font-medium text-slate-700">Paid leave</p>
                    <p className="text-[10px] text-slate-500 mt-0.5">
                      Prescribed days save with this shift. Forfeit threshold is company-wide (same as add form).
                    </p>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-slate-700">
                      Prescribed paid leave (days/month)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={31}
                      value={form.paid_leave_days}
                      onChange={handleChange('paid_leave_days')}
                      disabled={savingEdit}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                    />
                  </div>
                  <div className="space-y-1 border-t border-slate-100 pt-2">
                    <label className="text-[11px] font-medium text-slate-700">
                      Paid leave forfeit — if absent days exceed
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={31}
                      value={plForfeitGt}
                      onChange={(e) => setPlForfeitGt(e.target.value)}
                      disabled={savingEdit || savingPlPolicy}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs"
                    />
                    <button
                      type="button"
                      onClick={savePaidLeaveCompanyPolicy}
                      disabled={savingEdit || savingPlPolicy}
                      className="mt-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[10px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                    >
                      {savingPlPolicy ? 'Saving…' : 'Save company policy'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 px-3 py-2 space-y-2">
                    <p className="text-[11px] font-medium text-slate-700">No-leave incentive (optional)</p>
                    <p className="text-[10px] text-slate-500">
                      Fixed incentive for staff with zero absences on this shift for the month.
                    </p>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-slate-700">Incentive amount</label>
                      <input
                        type="number"
                        min={0}
                        value={form.no_leave_incentive}
                        onChange={handleChange('no_leave_incentive')}
                        disabled={savingEdit}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                        placeholder="e.g. 500"
                      />
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
                    <p className="text-[11px] font-medium text-slate-700">Paid leave allowance (optional)</p>
                    <p className="text-[10px] text-slate-500">
                      Days per month that can count as paid (with salary) when the employee would otherwise be absent.
                      Use 0 if you do not offer shift-level paid leave.
                    </p>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-slate-700">Paid leave days per month</label>
                      <input
                        type="number"
                        min={0}
                        value={form.paid_leave_days}
                        onChange={handleChange('paid_leave_days')}
                        disabled={savingEdit}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs focus:border-primary-300 focus:outline-none focus:ring-1 focus:ring-primary-300"
                        placeholder="e.g. 4"
                      />
                    </div>
                  </div>
                </>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-700">Grace min</label>
                  <input type="number" min={0} value={form.grace_minutes} onChange={handleChange('grace_minutes')} disabled={savingEdit} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs" />
                </div>
              </div>
              <LunchOption form={form} setForm={setForm} compact={shiftsCompactUi} disabled={savingEdit} />
              <BreaksEditor form={form} setForm={setForm} disabled={savingEdit} compact={shiftsCompactUi} />
              {!shiftsCompactUi && (
                <>
                  <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
                    <p className="text-[11px] font-medium text-slate-700">Holidays (weekly off)</p>
                    <div className="flex flex-wrap gap-2">
                      {WEEKDAY_LABELS.map((label, dayNum) => (
                        <label key={dayNum} className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 py-1.5 cursor-pointer hover:border-primary-200 has-[:checked]:border-primary-300 has-[:checked]:bg-primary-50">
                          <input type="checkbox" checked={(form.weekly_off_days || []).includes(dayNum)} onChange={() => toggleFormWeeklyOff(dayNum)} disabled={savingEdit} className="rounded border-slate-300 text-primary-600" />
                          <span className="text-[11px] font-medium text-slate-700">{label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-3">
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-slate-700">Late mode</label>
                      <select value={form.late_deduction_mode || 'per_day'} onChange={handleChange('late_deduction_mode')} disabled={savingEdit} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs">
                        <option value="per_day">Fixed per day</option>
                        <option value="per_minute">Per minute</option>
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-slate-700">Late min</label>
                      <input type="number" min={0} value={form.late_deduction_minutes} onChange={handleChange('late_deduction_minutes')} disabled={savingEdit} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs" />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-slate-700">Late amount</label>
                      <input type="number" min={0} value={form.late_deduction_amount} onChange={handleChange('late_deduction_amount')} disabled={savingEdit} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs" />
                    </div>
                  </div>
                </>
              )}
              <div className="flex gap-2 pt-2">
                <button type="button" onClick={cancelEdit} disabled={savingEdit} className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50">
                  Cancel
                </button>
                <button type="submit" disabled={savingEdit} className="rounded-lg bg-blue-600 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-blue-700 disabled:opacity-50">
                  {savingEdit ? 'Saving...' : 'Save changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
