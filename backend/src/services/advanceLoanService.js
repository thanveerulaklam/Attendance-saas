const { pool } = require('../config/database');
const { AppError } = require('../utils/AppError');
const { todayYmd } = require('../utils/companyDate');

function toMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

/**
 * Apply one cash amount across an employee's pending installments.
 * Oldest rows are reduced first. A partial slice leaves the remainder pending.
 */
function allocateAgainstPending(rows, amount) {
  const paid = toMoney(amount);
  const normalized = (rows || []).map((row) => ({
    ...row,
    repayment_amount: toMoney(row.repayment_amount),
  }));
  const pendingTotal = toMoney(normalized.reduce((sum, row) => sum + row.repayment_amount, 0));
  if (!(paid > 0)) {
    return { error: 'invalid', pendingTotal, pendingAfter: pendingTotal, parts: [] };
  }
  if (paid > pendingTotal) {
    return { error: 'exceeds', pendingTotal, pendingAfter: pendingTotal, parts: [] };
  }

  let remaining = paid;
  const parts = [];
  for (const row of normalized) {
    if (remaining <= 0) break;
    const apply = toMoney(Math.min(remaining, row.repayment_amount));
    if (apply <= 0) continue;
    const remainder = toMoney(row.repayment_amount - apply);
    parts.push({
      id: row.id,
      loan_id: row.loan_id,
      employee_id: row.employee_id,
      year: row.year,
      month: row.month,
      pay: apply,
      remainder,
      full: remainder === 0,
    });
    remaining = toMoney(remaining - apply);
  }

  return {
    error: null,
    pendingTotal,
    pendingAfter: toMoney(pendingTotal - paid),
    parts,
  };
}

function parseDateOnly(value) {
  if (!value) return new Date().toISOString().slice(0, 10);
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new AppError('loan_date must be a valid date', 400);
    return value.toISOString().slice(0, 10);
  }
  const str = String(value).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) throw new AppError('loan_date must be YYYY-MM-DD', 400);
  const parsed = new Date(`${str}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) throw new AppError('loan_date must be a valid date', 400);
  return str;
}

function addCalendarMonths(year, month, deltaMonths = 1) {
  let y = Number(year);
  let m = Number(month) + Number(deltaMonths);
  while (m > 12) {
    m -= 12;
    y += 1;
  }
  while (m < 1) {
    m += 12;
    y -= 1;
  }
  return { year: y, month: m };
}

function isOnOrBeforeMonth(year, month, compareYear, compareMonth) {
  const y = Number(year);
  const m = Number(month);
  const cy = Number(compareYear);
  const cm = Number(compareMonth);
  return y < cy || (y === cy && m <= cm);
}

function isBeforeMonth(year, month, compareYear, compareMonth) {
  const y = Number(year);
  const m = Number(month);
  const cy = Number(compareYear);
  const cm = Number(compareMonth);
  return y < cy || (y === cy && m < cm);
}

function isAfterMonth(year, month, compareYear, compareMonth) {
  const y = Number(year);
  const m = Number(month);
  const cy = Number(compareYear);
  const cm = Number(compareMonth);
  return y > cy || (y === cy && m > cm);
}

function isFlexibleLoan(loan) {
  return Number(loan.total_installments || 1) === 1;
}

function repaymentWasAutoRolled(row) {
  const notes = String(row?.notes || '');
  return /Rolled forward to \d+\/\d+ for payroll/.test(notes)
    || /Moved to \d+\/\d+ for payroll/.test(notes);
}

function monthOfInstant(value, timeZone = 'Asia/Kolkata') {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone || 'Asia/Kolkata',
    year: 'numeric',
    month: 'numeric',
  }).formatToParts(date);
  const year = Number(parts.find((part) => part.type === 'year')?.value);
  const month = Number(parts.find((part) => part.type === 'month')?.value);
  if (!year || !month) return null;
  return { year, month };
}

function repaymentWasAutoMovedTo(row, year, month) {
  return String(row?.notes || '').includes(
    `Moved to ${Number(month)}/${Number(year)} for payroll`
  );
}

/**
 * A flexible loan given this month can be dragged onto an older unpaid payroll
 * just by opening that older month. That installment belongs on the later month.
 */
function flexibleInstallmentWasDraggedBackward(row, year, month, loan, timeZone) {
  if (!repaymentWasAutoMovedTo(row, year, month)) return false;
  const created = monthOfInstant(loan?.created_at, timeZone);
  if (!created) return false;
  return isAfterMonth(created.year, created.month, Number(year), Number(month));
}

/** Payroll for this month still has an unpaid balance, so its loan installment should stay here. */
async function payrollMonthIsStillOpen(client, companyId, employeeId, year, month) {
  const result = await client.query(
    `SELECT p.net_salary,
            COALESCE((
              SELECT SUM(sp.amount)
              FROM employee_salary_payments sp
              WHERE sp.payroll_record_id = p.id
            ), 0) AS paid
     FROM payroll_records p
     WHERE p.company_id = $1
       AND p.employee_id = $2
       AND p.year = $3
       AND p.month = $4
     LIMIT 1`,
    [companyId, Number(employeeId), Number(year), Number(month)]
  );
  if (result.rowCount === 0) return false;
  return Number(result.rows[0].paid || 0) < Number(result.rows[0].net_salary || 0);
}

/**
 * Put an installment back on an unpaid payroll month after it was auto-moved to a later month.
 */
async function restoreRolledInstallmentToOpenPayroll(client, loan, companyId, year, month, pending) {
  if (!(await payrollMonthIsStillOpen(client, companyId, loan.employee_id, year, month))) {
    return;
  }

  const occupied = await client.query(
    `SELECT id
     FROM employee_advance_repayments
     WHERE company_id = $1 AND loan_id = $2 AND year = $3 AND month = $4
     LIMIT 1`,
    [companyId, loan.id, Number(year), Number(month)]
  );
  if (occupied.rowCount > 0) return;

  const laterRolled = (pending || [])
    .filter((row) => isAfterMonth(row.year, row.month, year, month) && repaymentWasAutoRolled(row))
    .sort((a, b) => (Number(a.year) - Number(b.year)) || (Number(a.month) - Number(b.month)));
  if (laterRolled.length === 0) return;

  const row = laterRolled[0];
  const note = `Kept on ${month}/${year} because that payroll is still unpaid`;
  await client.query(
    `UPDATE employee_advance_repayments
     SET year = $3,
         month = $4,
         notes = CASE
           WHEN notes IS NULL OR notes = '' THEN $5
           ELSE notes || E'\n' || $5
         END,
         updated_at = NOW()
     WHERE company_id = $1 AND id = $2 AND status = 'pending'`,
    [companyId, row.id, Number(year), Number(month), note]
  );
}

async function getCompanyCalendarMonth(companyId, queryable = pool) {
  const result = await queryable.query(
    `SELECT timezone FROM companies WHERE id = $1`,
    [companyId]
  );
  const tz = result.rows[0]?.timezone?.trim() || 'Asia/Kolkata';
  const today = todayYmd(tz);
  const [year, month] = today.split('-').map(Number);
  return { year, month, timezone: tz };
}

async function insertPendingRepayment(client, loan, companyId, year, month, amount, notes = null) {
  const repaymentAmount = toMoney(amount);
  if (repaymentAmount <= 0) return null;

  const existing = await client.query(
    `SELECT id, status, repayment_amount
     FROM employee_advance_repayments
     WHERE company_id = $1 AND loan_id = $2 AND year = $3 AND month = $4`,
    [companyId, Number(loan.id), Number(year), Number(month)]
  );

  if (existing.rowCount > 0) {
    const pending = existing.rows.find((row) => row.status === 'pending');
    if (pending) return pending;
    const row = existing.rows.find((item) => item.status === 'skipped');
    if (row && row.status === 'skipped') {
      const result = await client.query(
        `UPDATE employee_advance_repayments
         SET status = 'pending',
             repayment_amount = $3,
             suggested_amount = $3,
             notes = CASE
               WHEN $4 IS NULL THEN notes
               WHEN notes IS NULL OR notes = '' THEN $4
               ELSE notes || E'\n' || $4
             END,
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2
         RETURNING *`,
        [companyId, row.id, repaymentAmount, notes]
      );
      return result.rows[0];
    }
    return null;
  }

  const result = await client.query(
    `INSERT INTO employee_advance_repayments (
       company_id, employee_id, loan_id, year, month,
       repayment_amount, suggested_amount, status, notes
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)
     RETURNING *`,
    [
      companyId,
      loan.employee_id,
      Number(loan.id),
      Number(year),
      Number(month),
      repaymentAmount,
      repaymentAmount,
      notes,
    ]
  );
  return result.rows[0];
}

/**
 * Single-installment loans track one "next deduction" month at a time.
 * Default to the payroll/current month; roll forward only when that month passes unpaid.
 */
async function syncFlexibleLoanDeduction(
  client,
  loan,
  companyId,
  payrollYear,
  payrollMonth,
  currentYm,
  payrollIsFuture
) {
  const targetYear = payrollIsFuture ? currentYm.year : payrollYear;
  const targetMonth = payrollIsFuture ? currentYm.month : payrollMonth;
  const amount = toMoney(
    Math.min(
      Number(loan.monthly_installment || 0),
      Number(loan.outstanding_balance || 0)
    )
  );
  if (amount <= 0) return;

  const pendingResult = await client.query(
    `SELECT id, year, month, repayment_amount, notes
     FROM employee_advance_repayments
     WHERE company_id = $1 AND loan_id = $2 AND status = 'pending'
     ORDER BY year ASC, month ASC`,
    [companyId, loan.id]
  );
  const pending = pendingResult.rows;
  const rollNote = `Moved to ${targetMonth}/${targetYear} for payroll`;

  if (pending.length === 0) {
    await insertPendingRepayment(
      client,
      loan,
      companyId,
      targetYear,
      targetMonth,
      amount,
      'Auto-scheduled from outstanding balance'
    );
    return;
  }

  const consolidatedAmount = toMoney(
    Math.min(
      pending.reduce((sum, row) => sum + Number(row.repayment_amount || 0), 0),
      Number(loan.outstanding_balance || 0)
    )
  );
  const primary = pending[0];
  const primaryYear = Number(primary.year);
  const primaryMonth = Number(primary.month);
  const ty = Number(targetYear);
  const tm = Number(targetMonth);
  const needsMove =
    pending.length > 1 ||
    isBeforeMonth(primaryYear, primaryMonth, ty, tm) ||
    isAfterMonth(primaryYear, primaryMonth, ty, tm);

  // Opening an older payroll month must not pull this month's loan deduction backward.
  if (pending.length === 1 && isAfterMonth(primaryYear, primaryMonth, ty, tm)) {
    return;
  }

  if (
    needsMove
    && pending.length === 1
    && isBeforeMonth(primaryYear, primaryMonth, ty, tm)
    && !flexibleInstallmentWasDraggedBackward(
      primary,
      primaryYear,
      primaryMonth,
      loan,
      currentYm.timezone
    )
    && await payrollMonthIsStillOpen(client, companyId, loan.employee_id, primaryYear, primaryMonth)
  ) {
    return;
  }

  if (!needsMove) {
    if (consolidatedAmount !== Number(primary.repayment_amount || 0)) {
      await client.query(
        `UPDATE employee_advance_repayments
         SET repayment_amount = $3,
             suggested_amount = $3,
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2`,
        [companyId, primary.id, consolidatedAmount]
      );
    }
    return;
  }

  for (let i = 1; i < pending.length; i += 1) {
    await client.query(
      `UPDATE employee_advance_repayments
       SET status = 'skipped',
           notes = CASE
             WHEN notes IS NULL OR notes = '' THEN 'Consolidated into next deduction'
             ELSE notes || E'\nConsolidated into next deduction'
           END,
           updated_at = NOW()
       WHERE company_id = $1 AND id = $2`,
      [companyId, pending[i].id]
    );
  }

  if (primaryYear === ty && primaryMonth === tm) {
    await client.query(
      `UPDATE employee_advance_repayments
       SET repayment_amount = $3,
           suggested_amount = $3,
           updated_at = NOW()
       WHERE company_id = $1 AND id = $2`,
      [companyId, primary.id, consolidatedAmount]
    );
    return;
  }

  const targetExists = await client.query(
    `SELECT id, status, repayment_amount
     FROM employee_advance_repayments
     WHERE company_id = $1 AND loan_id = $2 AND year = $3 AND month = $4`,
    [companyId, loan.id, ty, tm]
  );

  if (targetExists.rowCount > 0 && targetExists.rows[0].id !== primary.id) {
    const targetRow = targetExists.rows[0];
    if (targetRow.status === 'pending') {
      const mergedAmount = toMoney(
        Number(targetRow.repayment_amount || 0) + consolidatedAmount
      );
      await client.query(
        `UPDATE employee_advance_repayments
         SET repayment_amount = $3,
             suggested_amount = $3,
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2`,
        [companyId, targetRow.id, mergedAmount]
      );
    } else if (targetRow.status === 'skipped') {
      await client.query(
        `UPDATE employee_advance_repayments
         SET status = 'pending',
             repayment_amount = $3,
             suggested_amount = $3,
             notes = $4,
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2`,
        [companyId, targetRow.id, consolidatedAmount, rollNote]
      );
    }
    await client.query(
      `UPDATE employee_advance_repayments
       SET status = 'skipped',
           notes = CASE WHEN notes IS NULL OR notes = '' THEN $3 ELSE notes || E'\n' || $3 END,
           updated_at = NOW()
       WHERE company_id = $1 AND id = $2`,
      [companyId, primary.id, rollNote]
    );
    return;
  }

  await client.query(
    `UPDATE employee_advance_repayments
     SET year = $3,
         month = $4,
         repayment_amount = $5,
         suggested_amount = $5,
         notes = CASE WHEN notes IS NULL OR notes = '' THEN $6 ELSE notes || E'\n' || $6 END,
         updated_at = NOW()
     WHERE company_id = $1 AND id = $2`,
    [companyId, primary.id, ty, tm, consolidatedAmount, rollNote]
  );
}

/**
 * Pending installments must not add up to more than the loan still owed.
 * Moving a partial deduction used to stack the leftover onto the next installment
 * until the schedule was larger than the balance.
 */
async function clampPendingInstallmentsToOutstanding(client, companyId, loanId, outstandingBalance) {
  const outstanding = toMoney(outstandingBalance);
  const pendingResult = await client.query(
    `SELECT id, repayment_amount
     FROM employee_advance_repayments
     WHERE company_id = $1 AND loan_id = $2 AND status = 'pending'
     ORDER BY year DESC, month DESC, id DESC
     FOR UPDATE`,
    [companyId, loanId]
  );
  const pending = pendingResult.rows;
  const pendingTotal = toMoney(
    pending.reduce((sum, row) => sum + Number(row.repayment_amount || 0), 0)
  );
  let excess = toMoney(pendingTotal - outstanding);
  if (excess <= 0) return;

  for (const row of pending) {
    if (excess <= 0) break;
    const amount = toMoney(row.repayment_amount);
    const cut = toMoney(Math.min(amount, excess));
    const left = toMoney(amount - cut);
    const note = 'Reduced to the outstanding loan balance';
    if (left <= 0) {
      await client.query(
        `UPDATE employee_advance_repayments
         SET status = 'skipped',
             notes = CASE WHEN notes IS NULL OR notes = '' THEN $3 ELSE notes || E'\n' || $3 END,
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2 AND status = 'pending'`,
        [companyId, row.id, note]
      );
    } else {
      await client.query(
        `UPDATE employee_advance_repayments
         SET repayment_amount = $3,
             suggested_amount = $3,
             notes = CASE WHEN notes IS NULL OR notes = '' THEN $4 ELSE notes || E'\n' || $4 END,
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2 AND status = 'pending'`,
        [companyId, row.id, left, note]
      );
    }
    excess = toMoney(excess - cut);
  }
}

/**
 * Active loans with outstanding balance must always have a due pending installment
 * for the payroll month (or rolled forward from overdue months).
 */
async function ensureDueRepaymentsForPayrollMonth(companyId, payrollYear, payrollMonth, opts = {}) {
  const client = opts.client || await pool.connect();
  const ownClient = !opts.client;
  const py = Number(payrollYear);
  const pm = Number(payrollMonth);

  try {
    if (ownClient) await client.query('BEGIN');

    const currentYm = await getCompanyCalendarMonth(companyId, client);
    const payrollIsFuture = isAfterMonth(py, pm, currentYm.year, currentYm.month);

    const loansResult = await client.query(
      `SELECT id, employee_id, monthly_installment, outstanding_balance, total_installments, created_at
       FROM employee_advance_loans
       WHERE company_id = $1
         AND status IN ('active', 'on_hold')
         AND outstanding_balance > 0`,
      [companyId]
    );

    for (const loan of loansResult.rows) {
      await clampPendingInstallmentsToOutstanding(
        client,
        companyId,
        loan.id,
        loan.outstanding_balance
      );
      if (isFlexibleLoan(loan)) {
        await syncFlexibleLoanDeduction(
          client,
          loan,
          companyId,
          py,
          pm,
          currentYm,
          payrollIsFuture
        );
        continue;
      }

      if (payrollIsFuture) {
        continue;
      }

      const pendingResult = await client.query(
        `SELECT id, year, month, repayment_amount, notes
         FROM employee_advance_repayments
         WHERE company_id = $1 AND loan_id = $2 AND status = 'pending'
         ORDER BY year ASC, month ASC`,
        [companyId, loan.id]
      );
      const pending = pendingResult.rows;
      const duePending = pending.filter((row) => isOnOrBeforeMonth(row.year, row.month, py, pm));

      if (pending.length === 0) {
        const amount = Math.min(
          Number(loan.monthly_installment || 0),
          Number(loan.outstanding_balance || 0)
        );
        await insertPendingRepayment(
          client,
          loan,
          companyId,
          py,
          pm,
          amount,
          'Auto-scheduled from outstanding balance'
        );
        continue;
      }

      if (duePending.length === 0) {
        await restoreRolledInstallmentToOpenPayroll(client, loan, companyId, py, pm, pending);
        continue;
      }

      const exactPayrollRow = duePending.find(
        (row) => Number(row.year) === py && Number(row.month) === pm
      );
      const overdueRows = [];
      for (const row of duePending) {
        if (Number(row.year) === py && Number(row.month) === pm) continue;
        const stillOpen = await payrollMonthIsStillOpen(
          client,
          companyId,
          loan.employee_id,
          row.year,
          row.month
        );
        if (!stillOpen) overdueRows.push(row);
      }

      if (overdueRows.length === 0) {
        continue;
      }

      const rolledAmount = overdueRows.reduce(
        (sum, row) => sum + Number(row.repayment_amount || 0),
        0
      );
      const rollNote = `Rolled forward to ${pm}/${py} for payroll`;

      if (exactPayrollRow) {
        const newAmount = toMoney(Number(exactPayrollRow.repayment_amount || 0) + rolledAmount);
        await client.query(
          `UPDATE employee_advance_repayments
           SET repayment_amount = $3,
               suggested_amount = $3,
               updated_at = NOW()
           WHERE company_id = $1 AND id = $2`,
          [companyId, exactPayrollRow.id, newAmount]
        );
      } else if (overdueRows.length === 1) {
        const targetExists = await client.query(
          `SELECT id FROM employee_advance_repayments
           WHERE company_id = $1 AND loan_id = $2 AND year = $3 AND month = $4`,
          [companyId, loan.id, py, pm]
        );
        if (targetExists.rowCount === 0) {
          await client.query(
            `UPDATE employee_advance_repayments
             SET year = $3,
                 month = $4,
                 notes = CASE WHEN notes IS NULL OR notes = '' THEN $5 ELSE notes || E'\n' || $5 END,
                 updated_at = NOW()
             WHERE company_id = $1 AND id = $2`,
            [companyId, overdueRows[0].id, py, pm, rollNote]
          );
          continue;
        }
        await insertPendingRepayment(client, loan, companyId, py, pm, rolledAmount, rollNote);
      } else {
        await insertPendingRepayment(client, loan, companyId, py, pm, rolledAmount, rollNote);
      }

      for (const row of overdueRows) {
        await client.query(
          `UPDATE employee_advance_repayments
           SET status = 'skipped',
               notes = CASE WHEN notes IS NULL OR notes = '' THEN $3 ELSE notes || E'\n' || $3 END,
               updated_at = NOW()
           WHERE company_id = $1 AND id = $2`,
          [companyId, row.id, rollNote]
        );
      }
    }

    if (ownClient) await client.query('COMMIT');
  } catch (err) {
    if (ownClient) await client.query('ROLLBACK');
    throw err;
  } finally {
    if (ownClient) client.release();
  }
}

async function createRepaymentSchedule(client, loan, loanDateStr, installments, monthlyInstallment) {
  if (Number(installments) <= 1) {
    return;
  }

  const loanDate = new Date(`${loanDateStr}T00:00:00Z`);
  if (Number.isNaN(loanDate.getTime())) {
    throw new AppError('Invalid loan date provided', 400);
  }

  // Repayments start from the same month as the loan date by default.
  let repaymentYear = loanDate.getFullYear();
  let repaymentMonth = loanDate.getMonth() + 1;
  if (repaymentMonth > 12) {
    repaymentMonth = 1;
    repaymentYear += 1;
  }

  for (let i = 0; i < installments; i += 1) {
    let scheduleMonth = repaymentMonth + i;
    let scheduleYear = repaymentYear;
    while (scheduleMonth > 12) {
      scheduleMonth -= 12;
      scheduleYear += 1;
    }

    if (Number.isNaN(scheduleYear) || Number.isNaN(scheduleMonth)) {
      throw new AppError(`Invalid schedule month calculated for installment ${i + 1}`, 400);
    }

    await client.query(
      `INSERT INTO employee_advance_repayments (
         company_id, employee_id, loan_id, year, month,
         repayment_amount, suggested_amount, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')`,
      [
        loan.company_id,
        loan.employee_id,
        loan.id,
        scheduleYear,
        scheduleMonth,
        monthlyInstallment,
        monthlyInstallment,
      ]
    );
  }
}

async function createAdvanceLoan(companyId, data, opts = {}) {
  const client = opts.client || await pool.connect();
  const ownClient = !opts.client;
  try {
    if (ownClient) await client.query('BEGIN');

    const employeeId = Number(data.employee_id);
    const loanAmountParsed = parseFloat(data.loan_amount);
    const installmentsParsed = parseInt(data.total_installments, 10);
    const monthlyInstallmentParsed = parseFloat(data.monthly_installment);
    const loanAmount = toMoney(loanAmountParsed);
    const totalInstallments = installmentsParsed;
    const monthlyInstallment = toMoney(monthlyInstallmentParsed);
    const loanDate = parseDateOnly(data.loan_date);
    const reason = data.reason ? String(data.reason).trim() : null;
    const notes = data.notes ? String(data.notes).trim() : null;

    if (!employeeId) {
      throw new AppError('employee_id is required', 400);
    }
    if (Number.isNaN(loanAmountParsed) || loanAmount <= 0) {
      throw new AppError('Invalid loan amount', 400);
    }
    if (Number.isNaN(installmentsParsed) || totalInstallments < 1) {
      throw new AppError('Invalid number of installments', 400);
    }
    if (Number.isNaN(monthlyInstallmentParsed) || monthlyInstallment <= 0) {
      throw new AppError('Invalid monthly installment', 400);
    }

    const coverageAmount = toMoney(monthlyInstallment * totalInstallments);

    const loanResult = await client.query(
      `INSERT INTO employee_advance_loans (
         company_id, employee_id, loan_amount, loan_date, reason,
         total_installments, monthly_installment, total_repaid,
         outstanding_balance, status, notes
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $3, 'active', $8)
       RETURNING *`,
      [companyId, employeeId, loanAmount, loanDate, reason, totalInstallments, monthlyInstallment, notes]
    );
    const loan = loanResult.rows[0];

    await createRepaymentSchedule(client, loan, loanDate, totalInstallments, monthlyInstallment);
    if (totalInstallments <= 1) {
      const currentYm = await getCompanyCalendarMonth(companyId, client);
      await ensureDueRepaymentsForPayrollMonth(companyId, currentYm.year, currentYm.month, {
        client,
      });
    }

    if (ownClient) await client.query('COMMIT');

    return {
      ...loan,
      warnings: coverageAmount < loanAmount
        ? [`Monthly installment plan total (${coverageAmount}) is lower than loan amount (${loanAmount}).`]
        : [],
    };
  } catch (err) {
    if (ownClient) await client.query('ROLLBACK');
    throw err;
  } finally {
    if (ownClient) client.release();
  }
}

async function getCompanyLoans(companyId, filters = {}) {
  const currentYm = await getCompanyCalendarMonth(companyId);
  await ensureDueRepaymentsForPayrollMonth(
    companyId,
    filters.year ? Number(filters.year) : currentYm.year,
    filters.month ? Number(filters.month) : currentYm.month
  );

  const conditions = ['l.company_id = $1'];
  const params = [companyId];
  let idx = 2;

  if (filters.status) {
    conditions.push(`l.status = $${idx}`);
    params.push(filters.status);
    idx += 1;
  }
  if (filters.employee_id) {
    conditions.push(`l.employee_id = $${idx}`);
    params.push(Number(filters.employee_id));
    idx += 1;
  }
  if (filters.year && filters.month) {
    conditions.push(`EXISTS (
      SELECT 1 FROM employee_advance_repayments r2
      WHERE r2.loan_id = l.id AND r2.year = $${idx} AND r2.month = $${idx + 1}
    )`);
    params.push(Number(filters.year), Number(filters.month));
    idx += 2;
  }

  const result = await pool.query(
    `SELECT
       l.*,
       e.name AS employee_name,
       e.employee_code,
       nr.id AS next_repayment_id,
       nr.year AS next_repayment_year,
       nr.month AS next_repayment_month,
       nr.repayment_amount AS next_repayment_amount,
       nr.status AS next_repayment_status
     FROM employee_advance_loans l
     INNER JOIN employees e ON e.id = l.employee_id AND e.company_id = l.company_id
     LEFT JOIN LATERAL (
       SELECT r.id, r.year, r.month, r.repayment_amount, r.status
       FROM employee_advance_repayments r
       WHERE r.loan_id = l.id AND r.status = 'pending'
       ORDER BY r.year ASC, r.month ASC
       LIMIT 1
     ) nr ON true
     WHERE ${conditions.join(' AND ')}
     ORDER BY
       CASE WHEN l.status = 'active' THEN 0 ELSE 1 END ASC,
       l.loan_date DESC, l.id DESC`,
    params
  );

  return result.rows;
}

async function getLoanById(companyId, loanId) {
  const loanResult = await pool.query(
    `SELECT l.*, e.name AS employee_name, e.employee_code
     FROM employee_advance_loans l
     INNER JOIN employees e ON e.id = l.employee_id AND e.company_id = l.company_id
     WHERE l.company_id = $1 AND l.id = $2`,
    [companyId, loanId]
  );
  if (loanResult.rowCount === 0) throw new AppError('Loan not found', 404);

  const scheduleResult = await pool.query(
    `SELECT *
     FROM employee_advance_repayments
     WHERE company_id = $1 AND loan_id = $2
     ORDER BY year ASC, month ASC`,
    [companyId, loanId]
  );

  return {
    ...loanResult.rows[0],
    repayments: scheduleResult.rows,
  };
}

async function getEmployeeLoans(companyId, employeeId) {
  const loans = await pool.query(
    `SELECT l.*, e.name AS employee_name, e.employee_code
     FROM employee_advance_loans l
     INNER JOIN employees e ON e.id = l.employee_id AND e.company_id = l.company_id
     WHERE l.company_id = $1 AND l.employee_id = $2
     ORDER BY l.loan_date DESC, l.id DESC`,
    [companyId, Number(employeeId)]
  );
  const loanIds = loans.rows.map((r) => r.id);
  if (loanIds.length === 0) return [];

  const repayments = await pool.query(
    `SELECT *
     FROM employee_advance_repayments
     WHERE company_id = $1 AND loan_id = ANY($2::bigint[])
     ORDER BY year ASC, month ASC`,
    [companyId, loanIds]
  );
  const byLoan = new Map();
  for (const r of repayments.rows) {
    if (!byLoan.has(r.loan_id)) byLoan.set(r.loan_id, []);
    byLoan.get(r.loan_id).push(r);
  }

  return loans.rows.map((loan) => ({ ...loan, repayments: byLoan.get(loan.id) || [] }));
}

async function getMonthlyRepayments(companyId, year, month) {
  const currentYm = await getCompanyCalendarMonth(companyId);
  const y = Number(year);
  const m = Number(month);
  if (!isAfterMonth(y, m, currentYm.year, currentYm.month)) {
    await ensureDueRepaymentsForPayrollMonth(companyId, y, m);
  }

  const result = await pool.query(
    `SELECT
       r.*,
       l.loan_amount AS original_loan_amount,
       l.loan_date,
       l.total_repaid AS loan_total_repaid,
       l.outstanding_balance AS loan_outstanding_balance,
       l.status AS loan_status,
       e.name AS employee_name,
       e.employee_code,
       COALESCE(paid.month_repaid, 0) AS month_repaid
     FROM employee_advance_repayments r
     INNER JOIN employee_advance_loans l ON l.id = r.loan_id AND l.company_id = r.company_id
     INNER JOIN employees e ON e.id = r.employee_id AND e.company_id = r.company_id
     LEFT JOIN (
       SELECT employee_id, SUM(repayment_amount)::numeric AS month_repaid
       FROM employee_advance_repayments
       WHERE company_id = $1
         AND year = $2
         AND month = $3
         AND status = 'deducted'
       GROUP BY employee_id
     ) paid ON paid.employee_id = r.employee_id
     WHERE r.company_id = $1
       AND r.year = $2
       AND r.month = $3
       AND r.status = 'pending'
     ORDER BY e.name ASC, r.id ASC`,
    [companyId, Number(year), Number(month)]
  );
  return result.rows;
}

async function updateRepayment(companyId, repaymentId, data) {
  const current = await pool.query(
    `SELECT *
     FROM employee_advance_repayments
     WHERE company_id = $1 AND id = $2`,
    [companyId, Number(repaymentId)]
  );
  if (current.rowCount === 0) throw new AppError('Repayment not found', 404);
  const row = current.rows[0];

  const updatedAmount = data.repayment_amount != null ? toMoney(data.repayment_amount) : Number(row.repayment_amount);
  const amountChanged = updatedAmount !== Number(row.repayment_amount);
  const status = data.status || row.status;
  const notes = data.notes != null ? String(data.notes).trim() : row.notes;
  const overrideReason = data.override_reason != null ? String(data.override_reason).trim() : row.override_reason;

  const result = await pool.query(
    `UPDATE employee_advance_repayments
     SET repayment_amount = $3,
         status = $4,
         notes = $5,
         override_reason = $6,
         is_overridden = CASE WHEN $7 THEN true ELSE is_overridden END,
         updated_at = NOW()
     WHERE company_id = $1 AND id = $2
     RETURNING *`,
    [companyId, Number(repaymentId), updatedAmount, status, notes, overrideReason, amountChanged]
  );
  return result.rows[0];
}

/**
 * Reduce or change a pending installment for this payroll month.
 * When the new amount is lower than scheduled, the difference is rescheduled to the next month.
 */
async function adjustPendingRepaymentAmount(companyId, repaymentId, data) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const current = await client.query(
      `SELECT r.*, l.outstanding_balance, l.loan_amount, l.status AS loan_status
       FROM employee_advance_repayments r
       INNER JOIN employee_advance_loans l
         ON l.id = r.loan_id AND l.company_id = r.company_id
       WHERE r.company_id = $1 AND r.id = $2
       FOR UPDATE OF r`,
      [companyId, Number(repaymentId)]
    );
    if (current.rowCount === 0) throw new AppError('Repayment not found', 404);

    const row = current.rows[0];
    if (row.status !== 'pending') {
      throw new AppError(
        'Only pending installments can be adjusted. Uncheck the payroll loan deduction first if it was already deducted.',
        400
      );
    }
    if (!['active', 'on_hold'].includes(row.loan_status)) {
      throw new AppError('Loan must be active or on hold to adjust installments', 400);
    }

    const oldAmount = toMoney(row.repayment_amount);
    const newAmount = toMoney(data.repayment_amount);
    if (newAmount <= 0) throw new AppError('repayment_amount must be greater than 0', 400);
    if (newAmount > toMoney(row.outstanding_balance)) {
      throw new AppError(
        `Amount cannot exceed outstanding loan balance (${toMoney(row.outstanding_balance)})`,
        400
      );
    }

    const overrideReason =
      data.override_reason != null
        ? String(data.override_reason).trim() || null
        : data.note != null
          ? String(data.note).trim() || null
          : row.override_reason;

    let reschedule = null;

    if (newAmount < oldAmount) {
      const remainder = toMoney(oldAmount - newAmount);
      const note = `Partial repayment ₹${newAmount} this month; ₹${remainder} rescheduled`;
      await client.query(
        `UPDATE employee_advance_repayments
         SET repayment_amount = $3,
             is_overridden = true,
             override_reason = $4,
             notes = CASE
               WHEN notes IS NULL OR notes = '' THEN $5
               ELSE notes || E'\n' || $5
             END,
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2`,
        [companyId, Number(repaymentId), newAmount, overrideReason, note]
      );
      reschedule = await rescheduleSkippedAmount(
        client,
        row,
        remainder,
        overrideReason || `Balance from ${row.month}/${row.year}`
      );
    } else {
      const amountChanged = newAmount !== oldAmount;
      await client.query(
        `UPDATE employee_advance_repayments
         SET repayment_amount = $3,
             is_overridden = CASE WHEN $5 THEN true ELSE is_overridden END,
             override_reason = COALESCE($4, override_reason),
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2`,
        [companyId, Number(repaymentId), newAmount, overrideReason, amountChanged]
      );
    }

    const updatedResult = await client.query(
      `SELECT * FROM employee_advance_repayments WHERE company_id = $1 AND id = $2`,
      [companyId, Number(repaymentId)]
    );

    await client.query('COMMIT');

    return {
      repayment: updatedResult.rows[0],
      reschedule,
      previous_amount: oldAmount,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function markRepaymentDeducted(companyId, loanId, year, month, actualAmount, opts = {}) {
  const client = opts.client || await pool.connect();
  const ownClient = !opts.client;
  try {
    if (ownClient) await client.query('BEGIN');

    const repaymentAmount = toMoney(actualAmount);
    const repaymentResult = opts.repaymentId
      ? await client.query(
          `UPDATE employee_advance_repayments
           SET status = 'deducted',
               collected_via = 'payroll',
               repayment_amount = $3,
               updated_at = NOW()
           WHERE company_id = $1
             AND id = $2
             AND status = 'pending'
           RETURNING *`,
          [companyId, Number(opts.repaymentId), repaymentAmount]
        )
      : await client.query(
          `UPDATE employee_advance_repayments
           SET status = 'deducted',
               collected_via = 'payroll',
               repayment_amount = $5,
               updated_at = NOW()
           WHERE company_id = $1
             AND loan_id = $2
             AND year = $3
             AND month = $4
             AND status = 'pending'
           RETURNING *`,
          [companyId, Number(loanId), Number(year), Number(month), repaymentAmount]
        );
    if (repaymentResult.rowCount === 0) {
      if (ownClient) await client.query('COMMIT');
      return null;
    }
    const repayment = repaymentResult.rows[0];

    const loanIdToUpdate = Number(repayment.loan_id);
    const loanUpdateResult = await client.query(
      `WITH repaid AS (
         SELECT
           l.id,
           l.company_id,
           l.loan_amount,
           l.status AS current_status,
           COALESCE(SUM(r.repayment_amount) FILTER (WHERE r.status = 'deducted'), 0)::numeric AS deducted_total
         FROM employee_advance_loans l
         LEFT JOIN employee_advance_repayments r
           ON r.company_id = l.company_id
          AND r.loan_id = l.id
         WHERE l.company_id = $1 AND l.id = $2
         GROUP BY l.id, l.company_id, l.loan_amount, l.status
       )
       UPDATE employee_advance_loans l
       SET total_repaid = ROUND(repaid.deducted_total, 2),
           outstanding_balance = GREATEST(ROUND((l.loan_amount - repaid.deducted_total)::numeric, 2), 0),
           status = CASE
             WHEN l.status = 'waived' THEN 'waived'
             WHEN repaid.deducted_total >= l.loan_amount THEN 'cleared'
             WHEN l.status = 'on_hold' THEN 'on_hold'
             ELSE 'active'
           END,
           updated_at = NOW()
       FROM repaid
       WHERE l.company_id = repaid.company_id
         AND l.id = repaid.id
       RETURNING l.*`,
      [companyId, loanIdToUpdate]
    );

    const updatedLoan = loanUpdateResult.rows[0];
    if (
      updatedLoan &&
      Number(updatedLoan.outstanding_balance || 0) > 0 &&
      ['active', 'on_hold'].includes(updatedLoan.status)
    ) {
      const nextMonth = addCalendarMonths(Number(year), Number(month), 1);
      await ensureDueRepaymentsForPayrollMonth(
        companyId,
        nextMonth.year,
        nextMonth.month,
        { client }
      );
    }

    if (ownClient) await client.query('COMMIT');
    return { repayment, loan: updatedLoan };
  } catch (err) {
    if (ownClient) await client.query('ROLLBACK');
    throw err;
  } finally {
    if (ownClient) client.release();
  }
}

async function revertRepaymentDeducted(companyId, repaymentId, opts = {}) {
  const client = opts.client || await pool.connect();
  const ownClient = !opts.client;
  try {
    if (ownClient) await client.query('BEGIN');

    const repaymentResult = await client.query(
      `UPDATE employee_advance_repayments
       SET status = 'pending',
           updated_at = NOW()
       WHERE company_id = $1
         AND id = $2
         AND status = 'deducted'
       RETURNING *`,
      [companyId, Number(repaymentId)]
    );
    if (repaymentResult.rowCount === 0) {
      if (ownClient) await client.query('COMMIT');
      return null;
    }
    const repayment = repaymentResult.rows[0];

    const loanIdToUpdate = Number(repayment.loan_id);
    const loanUpdateResult = await client.query(
      `WITH repaid AS (
         SELECT
           l.id,
           l.company_id,
           l.loan_amount,
           l.status AS current_status,
           COALESCE(SUM(r.repayment_amount) FILTER (WHERE r.status = 'deducted'), 0)::numeric AS deducted_total
         FROM employee_advance_loans l
         LEFT JOIN employee_advance_repayments r
           ON r.company_id = l.company_id
          AND r.loan_id = l.id
         WHERE l.company_id = $1 AND l.id = $2
         GROUP BY l.id, l.company_id, l.loan_amount, l.status
       )
       UPDATE employee_advance_loans l
       SET total_repaid = ROUND(repaid.deducted_total, 2),
           outstanding_balance = GREATEST(ROUND((l.loan_amount - repaid.deducted_total)::numeric, 2), 0),
           status = CASE
             WHEN l.status = 'waived' THEN 'waived'
             WHEN repaid.deducted_total >= l.loan_amount THEN 'cleared'
             WHEN l.status = 'on_hold' THEN 'on_hold'
             ELSE 'active'
           END,
           updated_at = NOW()
       FROM repaid
       WHERE l.company_id = repaid.company_id
         AND l.id = repaid.id
       RETURNING l.*`,
      [companyId, loanIdToUpdate]
    );

    if (ownClient) await client.query('COMMIT');
    return { repayment, loan: loanUpdateResult.rows[0] };
  } catch (err) {
    if (ownClient) await client.query('ROLLBACK');
    throw err;
  } finally {
    if (ownClient) client.release();
  }
}

async function loanOutstandingBalance(client, companyId, loanId) {
  const result = await client.query(
    `SELECT outstanding_balance
     FROM employee_advance_loans
     WHERE company_id = $1 AND id = $2`,
    [companyId, loanId]
  );
  return toMoney(result.rows[0]?.outstanding_balance || 0);
}

async function pendingInstallmentTotal(client, companyId, loanId) {
  const result = await client.query(
    `SELECT COALESCE(SUM(repayment_amount), 0) AS total
     FROM employee_advance_repayments
     WHERE company_id = $1 AND loan_id = $2 AND status = 'pending'`,
    [companyId, loanId]
  );
  return toMoney(result.rows[0]?.total || 0);
}

async function rescheduleSkippedAmount(client, skippedRepayment, skippedAmount, note) {
  const companyId = skippedRepayment.company_id;
  const loanId = Number(skippedRepayment.loan_id);

  const nextPendingResult = await client.query(
    `SELECT id, year, month, repayment_amount, suggested_amount
     FROM employee_advance_repayments
     WHERE company_id = $1
       AND loan_id = $2
       AND status = 'pending'
       AND (
         year > $3
         OR (year = $3 AND month > $4)
       )
     ORDER BY year ASC, month ASC
     LIMIT 1`,
    [companyId, loanId, Number(skippedRepayment.year), Number(skippedRepayment.month)]
  );

  if (nextPendingResult.rowCount > 0) {
    const next = nextPendingResult.rows[0];
    const outstanding = await loanOutstandingBalance(client, companyId, loanId);
    const pendingSum = await pendingInstallmentTotal(client, companyId, loanId);
    const room = toMoney(Math.max(0, outstanding - pendingSum));
    const add = toMoney(Math.min(skippedAmount, room));
    if (add <= 0) {
      return {
        rescheduled_to: {
          year: next.year,
          month: next.month,
          repayment_amount: toMoney(next.repayment_amount),
        },
        created_installment: null,
      };
    }
    const newAmount = toMoney(Number(next.repayment_amount || 0) + add);
    const rescheduleNote = `Rescheduled ₹${add} from ${skippedRepayment.month}/${skippedRepayment.year}`;
    await client.query(
      `UPDATE employee_advance_repayments
       SET repayment_amount = $3,
           suggested_amount = $4,
           notes = CASE WHEN notes IS NULL OR notes = '' THEN $5 ELSE notes || E'\n' || $5 END,
           updated_at = NOW()
       WHERE company_id = $1 AND id = $2`,
      [
        companyId,
        next.id,
        newAmount,
        toMoney(Number(next.suggested_amount || 0) + add),
        rescheduleNote,
      ]
    );
    return {
      rescheduled_to: { year: next.year, month: next.month, repayment_amount: newAmount },
      created_installment: null,
    };
  }

  const lastScheduledResult = await client.query(
    `SELECT year, month
     FROM employee_advance_repayments
     WHERE company_id = $1 AND loan_id = $2
     ORDER BY year DESC, month DESC
     LIMIT 1`,
    [companyId, loanId]
  );
  const lastScheduled = lastScheduledResult.rows[0] || skippedRepayment;
  const target = addCalendarMonths(lastScheduled.year, lastScheduled.month, 1);
  const outstanding = await loanOutstandingBalance(client, companyId, loanId);
  const pendingSum = await pendingInstallmentTotal(client, companyId, loanId);
  const insertAmount = toMoney(Math.min(skippedAmount, Math.max(0, outstanding - pendingSum)));
  if (insertAmount <= 0) {
    return { rescheduled_to: null, created_installment: null };
  }

  const inserted = await client.query(
    `INSERT INTO employee_advance_repayments (
       company_id, employee_id, loan_id, year, month,
       repayment_amount, suggested_amount, status, notes
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)
     RETURNING *`,
    [
      companyId,
      skippedRepayment.employee_id,
      loanId,
      target.year,
      target.month,
      insertAmount,
      insertAmount,
      note ? `Rescheduled from ${skippedRepayment.month}/${skippedRepayment.year}: ${note}` : `Rescheduled from ${skippedRepayment.month}/${skippedRepayment.year}`,
    ]
  );

  await client.query(
    `UPDATE employee_advance_loans
     SET total_installments = total_installments + 1,
         updated_at = NOW()
     WHERE company_id = $1 AND id = $2`,
    [companyId, loanId]
  );

  return {
    rescheduled_to: { year: target.year, month: target.month, repayment_amount: skippedAmount },
    created_installment: inserted.rows[0],
  };
}

async function skipRepayment(companyId, repaymentId, reason) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const current = await client.query(
      `SELECT r.*, l.status AS loan_status
       FROM employee_advance_repayments r
       INNER JOIN employee_advance_loans l
         ON l.id = r.loan_id AND l.company_id = r.company_id
       WHERE r.company_id = $1 AND r.id = $2
       FOR UPDATE OF r`,
      [companyId, Number(repaymentId)]
    );
    if (current.rowCount === 0) throw new AppError('Repayment not found', 404);

    const row = current.rows[0];
    if (row.status !== 'pending') {
      throw new AppError('Only pending repayments can be skipped', 400);
    }
    if (!['active', 'on_hold'].includes(row.loan_status)) {
      throw new AppError('Repayment can only be skipped when the loan is active or on hold', 400);
    }

    const skippedAmount = toMoney(row.repayment_amount);
    const note = reason ? `Skipped: ${String(reason).trim()}` : 'Skipped by admin';

    const skippedResult = await client.query(
      `UPDATE employee_advance_repayments
       SET status = 'skipped',
           notes = CASE WHEN notes IS NULL OR notes = '' THEN $3 ELSE notes || E'\n' || $3 END,
           updated_at = NOW()
       WHERE company_id = $1 AND id = $2
       RETURNING *`,
      [companyId, Number(repaymentId), note]
    );

    const reschedule =
      skippedAmount > 0
        ? await rescheduleSkippedAmount(client, row, skippedAmount, note)
        : { rescheduled_to: null, created_installment: null };

    await client.query('COMMIT');

    return {
      ...skippedResult.rows[0],
      reschedule,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getEmployeeLoanSummary(companyId, employeeId, year = null, month = null) {
  const activeResult = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'active') AS active_loans_count,
       COALESCE(SUM(outstanding_balance) FILTER (WHERE status = 'active'), 0) AS total_outstanding_balance
     FROM employee_advance_loans
     WHERE company_id = $1 AND employee_id = $2`,
    [companyId, Number(employeeId)]
  );

  let thisMonthRepaymentAmount = 0;
  if (year && month) {
    const monthlyResult = await pool.query(
      `SELECT COALESCE(SUM(repayment_amount), 0) AS amount
       FROM employee_advance_repayments
       WHERE company_id = $1
         AND employee_id = $2
         AND year = $3
         AND month = $4
         AND status = 'pending'`,
      [companyId, Number(employeeId), Number(year), Number(month)]
    );
    thisMonthRepaymentAmount = Number(monthlyResult.rows[0]?.amount || 0);
  }

  const historyResult = await pool.query(
    `SELECT *
     FROM employee_advance_loans
     WHERE company_id = $1
       AND employee_id = $2
       AND status IN ('cleared', 'waived')
     ORDER BY updated_at DESC, id DESC`,
    [companyId, Number(employeeId)]
  );

  return {
    active_loans_count: Number(activeResult.rows[0]?.active_loans_count || 0),
    total_outstanding_balance: Number(activeResult.rows[0]?.total_outstanding_balance || 0),
    this_month_repayment_amount: thisMonthRepaymentAmount,
    loan_history: historyResult.rows,
  };
}

async function addLoanToEmployee(companyId, data) {
  const employeeId = Number(data.employee_id);
  if (!employeeId) throw new AppError('employee_id is required', 400);

  const existingResult = await pool.query(
    `SELECT id, loan_amount, outstanding_balance, loan_date, status
     FROM employee_advance_loans
     WHERE company_id = $1 AND employee_id = $2 AND status = 'active'
     ORDER BY loan_date DESC`,
    [companyId, employeeId]
  );

  const loan = await createAdvanceLoan(companyId, data);
  return {
    ...loan,
    warning: existingResult.rowCount > 0
      ? {
          message: 'Employee already has active loan(s)',
          existing_loans: existingResult.rows,
        }
      : null,
  };
}

async function waiveLoan(companyId, loanId, reason) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const loanResult = await client.query(
      `UPDATE employee_advance_loans
       SET outstanding_balance = 0,
           status = 'waived',
           notes = CASE
             WHEN $3 IS NULL OR $3 = '' THEN notes
             WHEN notes IS NULL OR notes = '' THEN $3
             ELSE notes || E'\n' || $3
           END,
           updated_at = NOW()
       WHERE company_id = $1 AND id = $2
       RETURNING *`,
      [companyId, Number(loanId), reason ? `Waived: ${String(reason).trim()}` : null]
    );
    if (loanResult.rowCount === 0) throw new AppError('Loan not found', 404);

    await client.query(
      `UPDATE employee_advance_repayments
       SET status = 'skipped',
           notes = CASE WHEN notes IS NULL OR notes = '' THEN 'Skipped due to loan waiver' ELSE notes || E'\nSkipped due to loan waiver' END,
           updated_at = NOW()
       WHERE company_id = $1 AND loan_id = $2 AND status = 'pending'`,
      [companyId, Number(loanId)]
    );

    await client.query('COMMIT');
    return loanResult.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Mark a pending repayment as deducted manually (same effect as payroll deduction).
 */
async function markRepaymentPaidManually(companyId, repaymentId, data = {}) {
  const result = await pool.query(
    `SELECT
       r.id,
       r.loan_id,
       r.year,
       r.month,
       r.repayment_amount,
       r.status,
       l.status AS loan_status
     FROM employee_advance_repayments r
     INNER JOIN employee_advance_loans l ON l.id = r.loan_id AND l.company_id = r.company_id
     WHERE r.company_id = $1 AND r.id = $2`,
    [companyId, Number(repaymentId)]
  );
  if (result.rowCount === 0) throw new AppError('Repayment not found', 404);
  const row = result.rows[0];
  if (row.status !== 'pending') {
    throw new AppError('Only pending repayments can be marked as paid', 400);
  }
  if (!['active', 'on_hold'].includes(row.loan_status)) {
    throw new AppError('Repayment can only be marked paid when the loan is active or on hold', 400);
  }
  const paidAmountRaw = data.repayment_amount;
  const paidAmount = paidAmountRaw != null ? toMoney(paidAmountRaw) : Number(row.repayment_amount || 0);
  if (!(paidAmount > 0)) {
    throw new AppError('repayment_amount must be greater than 0', 400);
  }
  const out = await markRepaymentDeducted(
    companyId,
    row.loan_id,
    row.year,
    row.month,
    paidAmount,
    { repaymentId: row.id }
  );
  if (!out) {
    throw new AppError('Could not mark repayment as paid', 400);
  }
  return out;
}

async function updateAdvanceLoan(companyId, loanId, data) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const loanResult = await client.query(
      `SELECT *
       FROM employee_advance_loans
       WHERE company_id = $1 AND id = $2
       FOR UPDATE`,
      [companyId, Number(loanId)]
    );
    if (loanResult.rowCount === 0) throw new AppError('Loan not found', 404);
    const loan = loanResult.rows[0];

    if (!['active', 'on_hold'].includes(loan.status)) {
      throw new AppError('Only active or on-hold loans can be edited', 400);
    }

    const repaymentsResult = await client.query(
      `SELECT id, status, repayment_amount
       FROM employee_advance_repayments
       WHERE company_id = $1 AND loan_id = $2
       ORDER BY year ASC, month ASC`,
      [companyId, Number(loanId)]
    );
    const repayments = repaymentsResult.rows;
    const hasDeducted = repayments.some((row) => row.status === 'deducted');
    const totalRepaid = toMoney(loan.total_repaid);

    const reason =
      data.reason !== undefined
        ? (data.reason ? String(data.reason).trim() : null)
        : loan.reason;
    const notes =
      data.notes !== undefined
        ? (data.notes ? String(data.notes).trim() : null)
        : loan.notes;

    const loanAmount =
      data.loan_amount != null ? toMoney(data.loan_amount) : toMoney(loan.loan_amount);
    if (loanAmount <= 0) throw new AppError('Invalid loan amount', 400);
    if (loanAmount < totalRepaid) {
      throw new AppError(`Loan amount cannot be less than total repaid (${totalRepaid})`, 400);
    }

    const monthlyInstallment =
      data.monthly_installment != null
        ? toMoney(data.monthly_installment)
        : toMoney(loan.monthly_installment);
    if (monthlyInstallment <= 0) throw new AppError('Invalid monthly installment', 400);

    const totalInstallments =
      data.total_installments != null
        ? parseInt(data.total_installments, 10)
        : Number(loan.total_installments);
    if (Number.isNaN(totalInstallments) || totalInstallments < 1) {
      throw new AppError('Invalid number of installments', 400);
    }

    const existingLoanDate = parseDateOnly(loan.loan_date);
    const loanDate = data.loan_date != null ? parseDateOnly(data.loan_date) : existingLoanDate;

    if (hasDeducted) {
      if (data.loan_date != null && loanDate !== existingLoanDate) {
        throw new AppError('Loan date cannot be changed after repayments have been deducted', 400);
      }
      if (data.total_installments != null && totalInstallments !== Number(loan.total_installments)) {
        throw new AppError('Installments cannot be changed after repayments have been deducted', 400);
      }
    }

    const outstandingBalance = toMoney(loanAmount - totalRepaid);

    if (!hasDeducted) {
      await client.query(
        `DELETE FROM employee_advance_repayments
         WHERE company_id = $1 AND loan_id = $2`,
        [companyId, Number(loanId)]
      );

      const updateResult = await client.query(
        `UPDATE employee_advance_loans
         SET loan_amount = $3,
             loan_date = $4,
             reason = $5,
             notes = $6,
             total_installments = $7,
             monthly_installment = $8,
             outstanding_balance = $9,
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2
         RETURNING *`,
        [
          companyId,
          Number(loanId),
          loanAmount,
          loanDate,
          reason,
          notes,
          totalInstallments,
          monthlyInstallment,
          outstandingBalance,
        ]
      );
      const updatedLoan = updateResult.rows[0];
      await createRepaymentSchedule(
        client,
        updatedLoan,
        loanDate,
        totalInstallments,
        monthlyInstallment
      );
      if (totalInstallments <= 1) {
        const currentYm = await getCompanyCalendarMonth(companyId, client);
        await ensureDueRepaymentsForPayrollMonth(companyId, currentYm.year, currentYm.month, {
          client,
        });
      }
      await client.query('COMMIT');
      return getLoanById(companyId, loanId);
    }

    await client.query(
      `UPDATE employee_advance_loans
       SET loan_amount = $3,
           reason = $4,
           notes = $5,
           monthly_installment = $6,
           outstanding_balance = $7,
           updated_at = NOW()
       WHERE company_id = $1 AND id = $2`,
      [
        companyId,
        Number(loanId),
        loanAmount,
        reason,
        notes,
        monthlyInstallment,
        outstandingBalance,
      ]
    );

    let remainingOutstanding = outstandingBalance;
    for (const row of repayments.filter((r) => r.status === 'pending')) {
      const amount = toMoney(Math.min(monthlyInstallment, remainingOutstanding));
      if (amount <= 0) {
        await client.query(
          `UPDATE employee_advance_repayments
           SET status = 'skipped',
               notes = CASE
                 WHEN notes IS NULL OR notes = '' THEN 'Skipped after loan edit'
                 ELSE notes || E'\nSkipped after loan edit'
               END,
               updated_at = NOW()
           WHERE company_id = $1 AND id = $2`,
          [companyId, row.id]
        );
        continue;
      }
      await client.query(
        `UPDATE employee_advance_repayments
         SET repayment_amount = $3,
             suggested_amount = $3,
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2`,
        [companyId, row.id, amount]
      );
      remainingOutstanding = toMoney(remainingOutstanding - amount);
    }

    await client.query('COMMIT');
    return getLoanById(companyId, loanId);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function deleteLoan(companyId, loanId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(
      `SELECT id
       FROM employee_advance_loans
       WHERE company_id = $1 AND id = $2`,
      [companyId, Number(loanId)]
    );
    if (existing.rowCount === 0) throw new AppError('Loan not found', 404);

    const deducted = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM employee_advance_repayments
       WHERE company_id = $1 AND loan_id = $2 AND status = 'deducted'`,
      [companyId, Number(loanId)]
    );
    if (Number(deducted.rows[0]?.count || 0) > 0) {
      throw new AppError('Cannot delete loan with deducted repayments', 400);
    }

    await client.query(
      `DELETE FROM employee_advance_repayments
       WHERE company_id = $1 AND loan_id = $2`,
      [companyId, Number(loanId)]
    );

    const removed = await client.query(
      `DELETE FROM employee_advance_loans
       WHERE company_id = $1 AND id = $2
       RETURNING id`,
      [companyId, Number(loanId)]
    );

    await client.query('COMMIT');
    return { id: removed.rows[0].id, deleted: true };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function syncLoanRepaidTotals(client, companyId, loanId) {
  const loanUpdateResult = await client.query(
    `WITH repaid AS (
       SELECT
         l.id,
         l.company_id,
         l.loan_amount,
         COALESCE(SUM(r.repayment_amount) FILTER (WHERE r.status = 'deducted'), 0)::numeric AS deducted_total
       FROM employee_advance_loans l
       LEFT JOIN employee_advance_repayments r
         ON r.company_id = l.company_id
        AND r.loan_id = l.id
       WHERE l.company_id = $1 AND l.id = $2
       GROUP BY l.id, l.company_id, l.loan_amount
     )
     UPDATE employee_advance_loans l
     SET total_repaid = ROUND(repaid.deducted_total, 2),
         outstanding_balance = GREATEST(ROUND((l.loan_amount - repaid.deducted_total)::numeric, 2), 0),
         status = CASE
           WHEN l.status = 'waived' THEN 'waived'
           WHEN repaid.deducted_total >= l.loan_amount THEN 'cleared'
           WHEN l.status = 'on_hold' THEN 'on_hold'
           ELSE 'active'
         END,
         updated_at = NOW()
     FROM repaid
     WHERE l.company_id = repaid.company_id
       AND l.id = repaid.id
     RETURNING l.*`,
    [companyId, Number(loanId)]
  );
  return loanUpdateResult.rows[0] || null;
}

/**
 * Record one amount against an employee's combined pending deductions for a month.
 * The amount is applied to the oldest loan first. Anything unpaid stays pending.
 */
async function recordEmployeeMonthRepayment(companyId, employeeId, year, month, amount) {
  const employee = Number(employeeId);
  const y = Number(year);
  const m = Number(month);
  if (!employee) throw new AppError('employee_id is required', 400);
  if (!y || !m) throw new AppError('year and month are required', 400);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensureDueRepaymentsForPayrollMonth(companyId, y, m, { client });

    const pendingResult = await client.query(
      `SELECT
         r.id,
         r.loan_id,
         r.employee_id,
         r.year,
         r.month,
         r.repayment_amount
       FROM employee_advance_repayments r
       INNER JOIN employee_advance_loans l
         ON l.id = r.loan_id AND l.company_id = r.company_id
       WHERE r.company_id = $1
         AND r.employee_id = $2
         AND r.year = $3
         AND r.month = $4
         AND r.status = 'pending'
         AND l.status IN ('active', 'on_hold')
       ORDER BY l.loan_date ASC, l.id ASC, r.id ASC
       FOR UPDATE OF r`,
      [companyId, employee, y, m]
    );

    const allocation = allocateAgainstPending(pendingResult.rows, amount);
    if (allocation.error === 'invalid') {
      throw new AppError('Amount must be greater than 0', 400);
    }
    if (pendingResult.rowCount === 0) {
      throw new AppError('No pending deduction for this employee this month', 400);
    }
    if (allocation.error === 'exceeds') {
      throw new AppError(
        `Amount cannot exceed the pending total (${allocation.pendingTotal})`,
        400
      );
    }

    const note = `Repayment of ₹${toMoney(amount)} recorded against the employee's pending total`;
    for (const part of allocation.parts) {
      if (part.full) {
        const updated = await client.query(
          `UPDATE employee_advance_repayments
           SET status = 'deducted',
               collected_via = 'cash',
               repayment_amount = $3,
               notes = CASE
                 WHEN notes IS NULL OR notes = '' THEN $4
                 ELSE notes || E'\n' || $4
               END,
               updated_at = NOW()
           WHERE company_id = $1
             AND id = $2
             AND status = 'pending'
           RETURNING id`,
          [companyId, Number(part.id), part.pay, note]
        );
        if (updated.rowCount === 0) {
          throw new AppError('Could not record repayment', 400);
        }
      } else {
        await client.query(
          `INSERT INTO employee_advance_repayments (
             company_id, employee_id, loan_id, year, month,
             repayment_amount, suggested_amount, status, notes, collected_via
           )
           VALUES ($1, $2, $3, $4, $5, $6, $6, 'deducted', $7, 'cash')`,
          [companyId, employee, Number(part.loan_id), y, m, part.pay, note]
        );
        const reduced = await client.query(
          `UPDATE employee_advance_repayments
           SET repayment_amount = $3,
               notes = CASE
                 WHEN notes IS NULL OR notes = '' THEN $4
                 ELSE notes || E'\n' || $4
               END,
               updated_at = NOW()
           WHERE company_id = $1
             AND id = $2
             AND status = 'pending'
           RETURNING id`,
          [companyId, Number(part.id), part.remainder, note]
        );
        if (reduced.rowCount === 0) {
          throw new AppError('Could not record repayment', 400);
        }
      }
      await syncLoanRepaidTotals(client, companyId, part.loan_id);
    }

    await client.query('COMMIT');
    return {
      employee_id: employee,
      year: y,
      month: m,
      paid: toMoney(amount),
      pending_before: allocation.pendingTotal,
      pending_after: allocation.pendingAfter,
      applied: allocation.parts.map((part) => ({
        loan_id: part.loan_id,
        repayment_id: part.id,
        amount: part.pay,
        pending_left_on_loan: part.remainder,
      })),
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function outstandingForEmployee(client, companyId, employeeId) {
  const result = await client.query(
    `SELECT COALESCE(SUM(outstanding_balance), 0) AS total
     FROM employee_advance_loans
     WHERE company_id = $1
       AND employee_id = $2
       AND status IN ('active', 'on_hold')`,
    [companyId, Number(employeeId)]
  );
  return toMoney(result.rows[0]?.total || 0);
}

/**
 * Bring later installments into this payroll month, oldest loan first.
 * Future pending rows are reduced by the same amount so the balance is not collected twice.
 */
async function pullOutstandingIntoMonth(client, companyId, employeeId, year, month, extra, reason) {
  let remaining = toMoney(extra);
  if (remaining <= 0) return 0;

  const loans = await client.query(
    `SELECT id, employee_id, outstanding_balance
     FROM employee_advance_loans
     WHERE company_id = $1
       AND employee_id = $2
       AND status IN ('active', 'on_hold')
       AND outstanding_balance > 0
     ORDER BY loan_date ASC, id ASC
     FOR UPDATE`,
    [companyId, Number(employeeId)]
  );

  const note = reason
    ? `Brought into this payroll month: ${reason}`
    : 'Brought into this payroll month from the outstanding balance';

  for (const loan of loans.rows) {
    if (remaining <= 0) break;
    const pendingRows = await client.query(
      `SELECT id, year, month, repayment_amount
       FROM employee_advance_repayments
       WHERE company_id = $1 AND loan_id = $2 AND status = 'pending'
       ORDER BY year ASC, month ASC
       FOR UPDATE`,
      [companyId, loan.id]
    );
    const thisMonth = pendingRows.rows.find((row) => (
      Number(row.year) === Number(year) && Number(row.month) === Number(month)
    ));
    const thisAmount = toMoney(thisMonth?.repayment_amount || 0);
    const room = toMoney(Number(loan.outstanding_balance) - thisAmount);
    const add = toMoney(Math.min(remaining, Math.max(0, room)));
    if (add <= 0) continue;

    if (thisMonth) {
      await client.query(
        `UPDATE employee_advance_repayments
         SET repayment_amount = $3,
             is_overridden = true,
             notes = CASE WHEN notes IS NULL OR notes = '' THEN $4 ELSE notes || E'\n' || $4 END,
             updated_at = NOW()
         WHERE company_id = $1 AND id = $2`,
        [companyId, thisMonth.id, toMoney(thisAmount + add), note]
      );
    } else {
      const occupied = await client.query(
        `SELECT id, status
         FROM employee_advance_repayments
         WHERE company_id = $1 AND loan_id = $2 AND year = $3 AND month = $4
         FOR UPDATE`,
        [companyId, loan.id, Number(year), Number(month)]
      );
      if (occupied.rowCount > 0 && occupied.rows[0].status === 'skipped') {
        await client.query(
          `UPDATE employee_advance_repayments
           SET status = 'pending',
               repayment_amount = $3,
               suggested_amount = $3,
               is_overridden = true,
               notes = CASE WHEN notes IS NULL OR notes = '' THEN $4 ELSE notes || E'\n' || $4 END,
               updated_at = NOW()
           WHERE company_id = $1 AND id = $2`,
          [companyId, occupied.rows[0].id, add, note]
        );
      } else if (occupied.rowCount > 0) {
        continue;
      } else {
        await client.query(
          `INSERT INTO employee_advance_repayments (
             company_id, employee_id, loan_id, year, month,
             repayment_amount, suggested_amount, status, notes, is_overridden
           )
           VALUES ($1, $2, $3, $4, $5, $6, $6, 'pending', $7, true)`,
          [companyId, loan.employee_id, loan.id, Number(year), Number(month), add, note]
        );
      }
    }

    let toReduce = add;
    for (const future of pendingRows.rows) {
      if (toReduce <= 0) break;
      const isLater = Number(future.year) > Number(year)
        || (Number(future.year) === Number(year) && Number(future.month) > Number(month));
      if (!isLater) continue;
      const futureAmount = toMoney(future.repayment_amount);
      const cut = toMoney(Math.min(futureAmount, toReduce));
      const left = toMoney(futureAmount - cut);
      if (left <= 0) {
        await client.query(
          `UPDATE employee_advance_repayments
           SET status = 'skipped',
               notes = CASE WHEN notes IS NULL OR notes = '' THEN $3 ELSE notes || E'\n' || $3 END,
               updated_at = NOW()
           WHERE company_id = $1 AND id = $2 AND status = 'pending'`,
          [companyId, future.id, note]
        );
      } else {
        await client.query(
          `UPDATE employee_advance_repayments
           SET repayment_amount = $3,
               updated_at = NOW()
           WHERE company_id = $1 AND id = $2 AND status = 'pending'`,
          [companyId, future.id, left]
        );
      }
      toReduce = toMoney(toReduce - cut);
    }
    remaining = toMoney(remaining - add);
  }

  if (remaining > 0) {
    throw new AppError('Amount cannot exceed the outstanding balance', 400);
  }
  return toMoney(extra);
}

/**
 * Payroll month has an active loan but no installment sitting on it yet.
 * Stage one installment (or the remaining balance) so the checkbox can deduct it.
 * The box stays unchecked until payroll asks for the deduction.
 */
async function stageUnscheduledLoanDeduction(client, companyId, employeeId, year, month) {
  const pending = await client.query(
    `SELECT COALESCE(SUM(repayment_amount), 0) AS total
     FROM employee_advance_repayments
     WHERE company_id = $1
       AND employee_id = $2
       AND year = $3
       AND month = $4
       AND status = 'pending'`,
    [companyId, Number(employeeId), Number(year), Number(month)]
  );
  if (toMoney(pending.rows[0]?.total || 0) > 0) return 0;

  const suggested = await client.query(
    `SELECT COALESCE(SUM(
       CASE
         WHEN monthly_installment > 0
           THEN LEAST(monthly_installment, outstanding_balance)
         ELSE outstanding_balance
       END
     ), 0) AS total
     FROM employee_advance_loans
     WHERE company_id = $1
       AND employee_id = $2
       AND status IN ('active', 'on_hold')
       AND outstanding_balance > 0
       AND loan_date <= (MAKE_DATE($3::int, $4::int, 1) + INTERVAL '1 month' - INTERVAL '1 day')::date`,
    [companyId, Number(employeeId), Number(year), Number(month)]
  );
  const amount = toMoney(suggested.rows[0]?.total || 0);
  if (amount <= 0) return 0;

  await pullOutstandingIntoMonth(
    client,
    companyId,
    employeeId,
    year,
    month,
    amount,
    'Checked on payroll'
  );
  return amount;
}

/**
 * Set how much of an employee's combined pending installments stays due this month.
 * The oldest loans are kept first. Anything above the new amount is moved to a later month.
 * An amount above this month's schedule is taken from the remaining outstanding balance.
 */
async function adjustEmployeeMonthDeduction(companyId, employeeId, year, month, amount, reason) {
  const employee = Number(employeeId);
  const y = Number(year);
  const m = Number(month);
  if (!employee) throw new AppError('employee_id is required', 400);
  if (!y || !m) throw new AppError('year and month are required', 400);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensureDueRepaymentsForPayrollMonth(companyId, y, m, { client });
    const pendingResult = await client.query(
      `SELECT
         r.*,
         l.outstanding_balance,
         l.loan_amount,
         l.loan_date,
         l.status AS loan_status
       FROM employee_advance_repayments r
       INNER JOIN employee_advance_loans l
         ON l.id = r.loan_id AND l.company_id = r.company_id
       WHERE r.company_id = $1
         AND r.employee_id = $2
         AND r.year = $3
         AND r.month = $4
         AND r.status = 'pending'
         AND l.status IN ('active', 'on_hold')
       ORDER BY l.loan_date ASC, l.id ASC, r.id ASC
       FOR UPDATE OF r`,
      [companyId, employee, y, m]
    );

    const allocation = allocateAgainstPending(pendingResult.rows, amount);
    if (allocation.error === 'invalid') {
      throw new AppError('Amount must be greater than 0', 400);
    }
    const outstandingTotal = await outstandingForEmployee(client, companyId, employee);
    if (toMoney(amount) > outstandingTotal) {
      throw new AppError(
        `Amount cannot exceed the outstanding balance (${outstandingTotal})`,
        400
      );
    }
    if (allocation.error === 'exceeds') {
      const broughtForward = toMoney(toMoney(amount) - allocation.pendingTotal);
      await pullOutstandingIntoMonth(
        client,
        companyId,
        employee,
        y,
        m,
        broughtForward,
        reason
      );
      await client.query('COMMIT');
      return {
        employee_id: employee,
        year: y,
        month: m,
        pending_before: allocation.pendingTotal,
        pending_after: toMoney(amount),
        moved: 0,
        brought_forward: broughtForward,
        outstanding: outstandingTotal,
        reschedule: null,
      };
    }

    const keptById = new Map(allocation.parts.map((part) => [String(part.id), part]));
    const overrideReason = reason ? String(reason).trim() || null : null;
    let moved = 0;
    let reschedule = null;

    for (const row of pendingResult.rows) {
      const part = keptById.get(String(row.id));
      const oldAmount = toMoney(row.repayment_amount);
      const keep = part ? part.pay : 0;
      const remainder = toMoney(oldAmount - keep);
      if (remainder <= 0) continue;

      if (keep <= 0) {
        const note = overrideReason
          ? `Moved off this month: ${overrideReason}`
          : 'Moved off this month so the employee total could be deducted';
        await client.query(
          `UPDATE employee_advance_repayments
           SET status = 'skipped',
               is_overridden = true,
               override_reason = $3,
               notes = CASE WHEN notes IS NULL OR notes = '' THEN $4 ELSE notes || E'\n' || $4 END,
               updated_at = NOW()
           WHERE company_id = $1 AND id = $2 AND status = 'pending'`,
          [companyId, row.id, overrideReason, note]
        );
        reschedule = await rescheduleSkippedAmount(client, row, remainder, note);
      } else {
        const note = `₹${keep} stays this month; ₹${remainder} moved to a later month`;
        await client.query(
          `UPDATE employee_advance_repayments
           SET repayment_amount = $3,
               is_overridden = true,
               override_reason = $4,
               notes = CASE WHEN notes IS NULL OR notes = '' THEN $5 ELSE notes || E'\n' || $5 END,
               updated_at = NOW()
           WHERE company_id = $1 AND id = $2 AND status = 'pending'`,
          [companyId, row.id, keep, overrideReason, note]
        );
        reschedule = await rescheduleSkippedAmount(
          client,
          row,
          remainder,
          overrideReason || `Balance from ${row.month}/${row.year}`
        );
      }
      moved = toMoney(moved + remainder);
    }

    await client.query('COMMIT');
    return {
      employee_id: employee,
      year: y,
      month: m,
      pending_before: allocation.pendingTotal,
      pending_after: toMoney(amount),
      moved,
      outstanding: outstandingTotal,
      reschedule: reschedule?.rescheduled_to || null,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  allocateAgainstPending,
  createAdvanceLoan,
  getCompanyLoans,
  getLoanById,
  getEmployeeLoans,
  getMonthlyRepayments,
  updateRepayment,
  adjustPendingRepaymentAmount,
  markRepaymentDeducted,
  revertRepaymentDeducted,
  markRepaymentPaidManually,
  skipRepayment,
  getEmployeeLoanSummary,
  addLoanToEmployee,
  waiveLoan,
  updateAdvanceLoan,
  deleteLoan,
  recordEmployeeMonthRepayment,
  adjustEmployeeMonthDeduction,
  stageUnscheduledLoanDeduction,
  addCalendarMonths,
  isBeforeMonth,
  isAfterMonth,
  isFlexibleLoan,
  flexibleInstallmentWasDraggedBackward,
  ensureDueRepaymentsForPayrollMonth,
};
