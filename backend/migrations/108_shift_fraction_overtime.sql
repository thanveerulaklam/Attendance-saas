-- Pay a fraction of one day's wage when overtime reaches a configured block
-- (for example 3 hours after shift end pays 0.5 shift = 4 hours of an 8-hour day).

ALTER TABLE shifts
  ADD COLUMN IF NOT EXISTS overtime_shift_fraction NUMERIC(4, 2) NOT NULL DEFAULT 0.50;

ALTER TABLE shifts
  ADD COLUMN IF NOT EXISTS overtime_qualifying_hours NUMERIC(5, 2) NOT NULL DEFAULT 0;

ALTER TABLE shifts DROP CONSTRAINT IF EXISTS shifts_overtime_pay_mode_check;

ALTER TABLE shifts
  ADD CONSTRAINT shifts_overtime_pay_mode_check
  CHECK (overtime_pay_mode IN ('per_hour', 'per_day', 'per_minute', 'shift_fraction'));
