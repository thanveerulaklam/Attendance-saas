const { pool } = require('../config/database');
const { AppError } = require('../utils/AppError');
const { getCompanyCountryCode } = require('./companyService');
const { isShiftRotationEnabled } = require('./shiftRotationPolicyService');
const { assignShiftBulk, resolveShiftIdsForEmployeesOnDate } = require('./shiftAssignmentService');
const { todayIstYmd, pgDateToYmd } = require('../utils/istDate');
const { resolveNewSalary } = require('../utils/salaryChange');
const { insertSalaryIncrement } = require('./salaryIncrementService');
const { assertStorePayRulesPassword } = require('./payrollProfiles/sriSabariPayroll');
const {
  validateCreateEmployee,
  validateUpdateEmployee,
} = require('../validators/employeeValidator');
const { replayWrongBranchPunchesForEmployee } = require('./deviceService');

async function requireSabariRatePassword(companyId, password, branchContext = {}) {
  if (branchContext.skipRatePassword) return;
  const result = await pool.query(
    `SELECT payroll_profile FROM companies WHERE id = $1`,
    [companyId]
  );
  if (result.rows[0]?.payroll_profile !== 'sri_sabari_v1') return;
  await assertStorePayRulesPassword(password);
}

// Employee limits per plan (aligned with landing-page pricing). Null = no default cap.
const PLAN_EMPLOYEE_LIMITS = {
  micro: 5, // New yearly/3-year: up to 5
  base: 10, // Base / up to 10
  starter: 25, // Basic
  growth: 50, // Growth
  business: 100, // Business
  professional: 200, // Professional
  pepm: 10, // Legacy monthly PEPM
  enterprise: null, // Enterprise 200+
  custom: null,
};

const EMPLOYEE_SELECT_FIELDS = `
        id,
        company_id,
        branch_id,
        name,
        employee_code,
        department,
        gender,
        week_off_day,
        phone_number,
        aadhar_number,
        esi_number,
        pf_number,
        basic_salary,
        join_date,
        status,
        payroll_frequency,
        salary_type,
        shift_id,
        daily_travel_allowance,
        other_allowance,
        esi_amount,
        esi_mode,
        esi_percent,
        pf_amount,
        pf_mode,
        pf_percent,
        permission_hours_override,
        labour_card_number,
        iban,
        contract_type,
        attendance_channel,
        multi_branch_punch,
        created_at`;

const EMPLOYEE_LIST_SELECT_FIELDS = `
        e.id,
        e.company_id,
        e.branch_id,
        b.name AS branch_name,
        e.name,
        e.employee_code,
        e.department,
        e.gender,
        e.week_off_day,
        e.phone_number,
        e.aadhar_number,
        e.esi_number,
        e.pf_number,
        e.basic_salary,
        e.join_date,
        e.status,
        e.payroll_frequency,
        e.salary_type,
        e.shift_id,
        e.daily_travel_allowance,
        e.other_allowance,
        e.esi_amount,
        e.esi_mode,
        e.esi_percent,
        e.pf_amount,
        e.pf_mode,
        e.pf_percent,
        e.permission_hours_override,
        e.labour_card_number,
        e.iban,
        e.contract_type,
        e.attendance_channel,
        e.multi_branch_punch,
        e.created_at`;

function stripIndiaStatutoryForNonIn(payload, countryCode, { isCreate = false } = {}) {
  if (String(countryCode || 'IN').toUpperCase() === 'IN') return payload;
  const stripped = { ...payload };
  const indiaKeys = [
    'aadhar_number',
    'esi_number',
    'pf_number',
    'esi_amount',
    'esi_percent',
    'pf_amount',
    'pf_percent',
    'esi_mode',
    'pf_mode',
  ];
  for (const key of indiaKeys) {
    if (!isCreate && !Object.prototype.hasOwnProperty.call(payload, key)) continue;
    if (key.endsWith('_mode')) stripped[key] = 'fixed';
    else if (key.includes('percent')) stripped[key] = null;
    else if (key.includes('amount')) stripped[key] = 0;
    else stripped[key] = null;
  }
  return stripped;
}

/**
 * Effective cap: companies.employee_limit_override if set, else plan mapping.
 * @returns {Promise<number|null>} null = no cap
 */
async function getEffectiveEmployeeLimit(companyId) {
  const companyResult = await pool.query(
    `SELECT plan_code, employee_limit_override FROM companies WHERE id = $1`,
    [companyId]
  );

  if (companyResult.rowCount === 0) {
    return null;
  }

  const row = companyResult.rows[0];
  if (row.employee_limit_override != null && row.employee_limit_override !== '') {
    return Number(row.employee_limit_override);
  }

  const planCode = (row.plan_code || 'starter').toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(PLAN_EMPLOYEE_LIMITS, planCode)) {
    return null;
  }
  return PLAN_EMPLOYEE_LIMITS[planCode];
}

async function assertEmployeeLimitNotExceeded(companyId) {
  const companyResult = await pool.query(
    `SELECT plan_code, employee_limit_override FROM companies WHERE id = $1`,
    [companyId]
  );

  if (companyResult.rowCount === 0) {
    throw new AppError('Company not found', 404);
  }

  const limit = await getEffectiveEmployeeLimit(companyId);

  if (limit == null) {
    return;
  }

  const countResult = await pool.query(
    `SELECT COUNT(*) AS active_count
     FROM employees
     WHERE company_id = $1 AND status = 'active'`,
    [companyId]
  );

  const activeCount = Number(countResult.rows[0]?.active_count || 0);
  if (activeCount >= limit) {
    const planCode = (companyResult.rows[0].plan_code || 'starter').toLowerCase();
    const planName = planCode.charAt(0).toUpperCase() + planCode.slice(1);
    throw new AppError(
      `You have reached the employee limit for your account (${limit} active employees${companyResult.rows[0].employee_limit_override != null ? ', set by provider' : ` — ${planName} plan`}). Please contact support using the WhatsApp help button in the bottom-left corner of the app to upgrade your plan.`,
      403
    );
  }
}

/**
 * @param {object} branchContext
 * @param {string} [branchContext.role]
 * @param {number[]|null} [branchContext.allowedBranchIds] - null = admin (all branches)
 * @param {number|null} [branchContext.defaultBranchId]
 */
async function resolveBranchIdForCreate(companyId, payload, branchContext = {}) {
  const { role, allowedBranchIds, defaultBranchId } = branchContext;
  const requested =
    payload.branch_id != null && payload.branch_id !== '' ? Number(payload.branch_id) : null;

  if (role === 'admin' || allowedBranchIds == null) {
    if (requested) {
      const ok = await pool.query(
        `SELECT id FROM branches WHERE id = $1 AND company_id = $2`,
        [requested, companyId]
      );
      if (ok.rowCount === 0) {
        throw new AppError('Invalid branch_id for this company', 400);
      }
      return requested;
    }
    const first = await pool.query(
      `SELECT id FROM branches WHERE company_id = $1 ORDER BY id ASC LIMIT 1`,
      [companyId]
    );
    if (first.rowCount === 0) {
      throw new AppError('No branch configured for this company', 400);
    }
    return Number(first.rows[0].id);
  }

  const target = requested ?? defaultBranchId;
  if (!target) {
    throw new AppError('branch_id is required', 400);
  }
  if (!allowedBranchIds.includes(Number(target))) {
    throw new AppError('Branch not allowed for your account', 403);
  }
  return Number(target);
}

async function assertEmployeeVisibleToHr(companyId, employeeId, branchContext = {}) {
  const { role, allowedBranchIds } = branchContext;
  if (role !== 'hr' || allowedBranchIds == null) {
    return;
  }
  if (allowedBranchIds.length === 0) {
    throw new AppError('Employee not found for this company', 404);
  }
  const r = await pool.query(
    `SELECT branch_id FROM employees WHERE company_id = $1 AND id = $2`,
    [companyId, employeeId]
  );
  if (r.rowCount === 0) {
    throw new AppError('Employee not found for this company', 404);
  }
  const bid = Number(r.rows[0].branch_id);
  if (!allowedBranchIds.includes(bid)) {
    throw new AppError('Employee not found for this company', 404);
  }
}

function branchFilterSql(allowedBranchIds, paramIndex, columnName = 'branch_id') {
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

/**
 * Create a new employee for a company.
 * Enforces unique employee_code per company.
 * @param {object} [branchContext] - role, allowedBranchIds, defaultBranchId
 */
async function createEmployee(companyId, data, branchContext = {}) {
  await requireSabariRatePassword(companyId, data?.password || branchContext.ratePassword, branchContext);
  const countryCode = await getCompanyCountryCode(companyId);
  const payload = stripIndiaStatutoryForNonIn(validateCreateEmployee(data), countryCode, { isCreate: true });

  const shiftId = payload.shift_id != null ? payload.shift_id : null;
  const payrollFrequency = payload.payroll_frequency || 'monthly';
  const salaryType = payload.salary_type || 'monthly';

  const dailyTravelAllowance =
    payload.daily_travel_allowance != null ? payload.daily_travel_allowance : 0;
  const otherAllowance = payload.other_allowance != null ? payload.other_allowance : 0;
  const esiAmount = payload.esi_amount != null ? payload.esi_amount : 0;
  const pfAmount = payload.pf_amount != null ? payload.pf_amount : 0;
  const esiMode = payload.esi_mode || 'fixed';
  const pfMode = payload.pf_mode || 'fixed';
  const esiPercent = payload.esi_percent != null ? payload.esi_percent : null;
  const pfPercent = payload.pf_percent != null ? payload.pf_percent : null;
  const permissionHoursOverride =
    payload.permission_hours_override != null ? payload.permission_hours_override : null;
  const department = payload.department != null ? payload.department : null;
  const gender = payload.gender != null ? payload.gender : null;
  const weekOffDay = payload.week_off_day != null && payload.week_off_day !== '' ? Number(payload.week_off_day) : null;
  const phoneNumber = payload.phone_number != null ? payload.phone_number : null;
  const aadharNumber = payload.aadhar_number != null ? payload.aadhar_number : null;
  const esiNumber = payload.esi_number != null ? payload.esi_number : null;
  const pfNumber = payload.pf_number != null ? payload.pf_number : null;
  const labourCardNumber = payload.labour_card_number != null ? payload.labour_card_number : null;
  const iban = payload.iban != null ? payload.iban : null;
  const contractType = payload.contract_type || 'unlimited';

  const branchId = await resolveBranchIdForCreate(companyId, payload, branchContext);

  try {
    if (payload.status === 'active') {
      await assertEmployeeLimitNotExceeded(companyId);
    }

    const result = await pool.query(
      `INSERT INTO employees (
        company_id,
        branch_id,
        name,
        employee_code,
        department,
        gender,
        week_off_day,
        phone_number,
        aadhar_number,
        esi_number,
        pf_number,
        basic_salary,
        join_date,
        status,
        payroll_frequency,
        salary_type,
        shift_id,
        daily_travel_allowance,
        other_allowance,
        esi_amount,
        esi_mode,
        esi_percent,
        pf_amount,
        pf_mode,
        pf_percent,
        permission_hours_override,
        labour_card_number,
        iban,
        contract_type,
        attendance_channel,
        multi_branch_punch
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31)
      RETURNING ${EMPLOYEE_SELECT_FIELDS}`,
      [
        companyId,
        branchId,
        payload.name,
        payload.employee_code,
        department,
        gender,
        weekOffDay,
        phoneNumber,
        aadharNumber,
        esiNumber,
        pfNumber,
        payload.basic_salary,
        payload.join_date,
        payload.status,
        payrollFrequency,
        salaryType,
        shiftId,
        dailyTravelAllowance,
        otherAllowance,
        esiAmount,
        esiMode,
        esiPercent,
        pfAmount,
        pfMode,
        pfPercent,
        permissionHoursOverride,
        labourCardNumber,
        iban,
        contractType,
        payload.attendance_channel || 'device',
        payload.multi_branch_punch === true,
      ]
    );

    const created = result.rows[0];

    if (shiftId && (await isShiftRotationEnabled(companyId))) {
      await assignShiftBulk(companyId, {
        employeeIds: [created.id],
        shiftId,
        effectiveFrom: pgDateToYmd(payload.join_date),
        source: 'manual',
        notes: 'Initial assignment on hire',
      });
    }

    return created;
  } catch (err) {
    if (err.code === '23505') {
      throw new AppError('Employee code already exists for this company', 409);
    }
    throw err;
  }
}

/**
 * Get paginated employees for a company with optional search.
 * @param {number[]|null} [allowedBranchIds] - null = all branches (admin)
 */
function employeeListOrderSql(sortBy, sortDir) {
  const dir = String(sortDir || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const key = String(sortBy || 'name').toLowerCase().replace(/-/g, '_');
  if (key === 'employee_code' || key === 'code') {
    return `ORDER BY LOWER(TRIM(e.employee_code)) ${dir} NULLS LAST, e.id ASC`;
  }
  return `ORDER BY LOWER(TRIM(e.name)) ${dir} NULLS LAST, e.id ASC`;
}

async function getEmployees(
  companyId,
  {
    page = 1,
    limit = 10,
    search,
    status,
    branch_id: branchId,
    department,
    gender,
    sort_by: sortBy,
    sort_dir: sortDir,
  } = {},
  allowedBranchIds = null
) {
  const pageNumber = Math.max(Number(page) || 1, 1);
  const pageSize = Math.min(Math.max(Number(limit) || 10, 1), 500);
  const offset = (pageNumber - 1) * pageSize;

  const emptyResult = {
    data: [],
    page: pageNumber,
    limit: pageSize,
    total: 0,
  };

  const baseParams = [companyId];
  let whereClause = 'WHERE e.company_id = $1';

  const bf = branchFilterSql(allowedBranchIds, 2, 'e.branch_id');
  whereClause += bf.clause;
  baseParams.push(...bf.params);
  let p = bf.nextIndex;

  if (branchId != null && String(branchId).trim() !== '') {
    const bid = Number(branchId);
    if (!Number.isFinite(bid) || bid <= 0) {
      return emptyResult;
    }
    if (allowedBranchIds != null && !allowedBranchIds.includes(bid)) {
      return emptyResult;
    }
    baseParams.push(bid);
    whereClause += ` AND e.branch_id = $${p}`;
    p += 1;
  }

  if (search && String(search).trim() !== '') {
    baseParams.push(`%${String(search).trim()}%`);
    whereClause += ` AND (e.name ILIKE $${p} OR e.employee_code ILIKE $${p})`;
    p += 1;
  }

  if (status && String(status).trim() !== '' && String(status) !== 'all') {
    const s = String(status).trim().toLowerCase();
    if (s === 'active' || s === 'inactive') {
      baseParams.push(s);
      whereClause += ` AND e.status = $${p}`;
      p += 1;
    }
  }

  if (department && String(department).trim() !== '') {
    baseParams.push(String(department).trim());
    whereClause += ` AND e.department = $${p}`;
    p += 1;
  }

  if (gender && String(gender).trim() !== '' && String(gender) !== 'all') {
    const g = String(gender).trim().toLowerCase();
    if (g === 'unset' || g === 'not_specified') {
      whereClause += ' AND e.gender IS NULL';
    } else if (g === 'male' || g === 'female' || g === 'other') {
      baseParams.push(g);
      whereClause += ` AND e.gender = $${p}`;
      p += 1;
    }
  }

  const countResult = await pool.query(
    `SELECT COUNT(*) AS total
     FROM employees e
     ${whereClause}`,
    baseParams
  );

  const total = Number(countResult.rows[0]?.total || 0);

  const limitIndex = baseParams.length + 1;
  const offsetIndex = baseParams.length + 2;

  const listResult = await pool.query(
    `SELECT ${EMPLOYEE_LIST_SELECT_FIELDS}
     FROM employees e
     LEFT JOIN branches b ON b.id = e.branch_id AND b.company_id = e.company_id
     ${whereClause}
     ${employeeListOrderSql(sortBy, sortDir)}
     LIMIT $${limitIndex}
     OFFSET $${offsetIndex}`,
    [...baseParams, pageSize, offset]
  );

  let rows = listResult.rows;
  const rotationEnabled = await isShiftRotationEnabled(companyId);
  if (rotationEnabled && rows.length > 0) {
    const client = await pool.connect();
    try {
      const employeesById = new Map(rows.map((r) => [Number(r.id), r]));
      const employeeIds = rows.map((r) => Number(r.id));
      const asOf = todayIstYmd();
      const effectiveMap = await resolveShiftIdsForEmployeesOnDate(
        client,
        companyId,
        employeeIds,
        asOf,
        employeesById
      );
      const shiftIds = [
        ...new Set(
          [...effectiveMap.values(), ...rows.map((r) => r.shift_id)]
            .filter((id) => id != null)
            .map(Number)
        ),
      ];
      const nameMap = new Map();
      if (shiftIds.length > 0) {
        const namesR = await pool.query(
          `SELECT id, shift_name FROM shifts WHERE company_id = $1 AND id = ANY($2::bigint[])`,
          [companyId, shiftIds]
        );
        for (const s of namesR.rows) {
          nameMap.set(Number(s.id), s.shift_name);
        }
      }
      rows = rows.map((emp) => {
        const eid = Number(emp.id);
        const effectiveShiftId = effectiveMap.get(eid) ?? emp.shift_id ?? null;
        const effectiveIdNum =
          effectiveShiftId != null ? Number(effectiveShiftId) : null;
        const defaultIdNum = emp.shift_id != null ? Number(emp.shift_id) : null;
        return {
          ...emp,
          effective_shift_id: effectiveIdNum,
          effective_shift_name:
            effectiveIdNum != null ? nameMap.get(effectiveIdNum) || null : null,
          shift_rotation_enabled: true,
          shift_differs_from_default:
            effectiveIdNum != null &&
            defaultIdNum != null &&
            effectiveIdNum !== defaultIdNum,
        };
      });
    } finally {
      client.release();
    }
  }

  return {
    data: rows,
    page: pageNumber,
    limit: pageSize,
    total,
  };
}

/**
 * Fetch a single employee by id for a company.
 */
async function getEmployeeById(companyId, id, branchContext = {}) {
  const result = await pool.query(
    `SELECT ${EMPLOYEE_SELECT_FIELDS}
     FROM employees
     WHERE company_id = $1 AND id = $2`,
    [companyId, id]
  );

  if (result.rowCount === 0) {
    throw new AppError('Employee not found for this company', 404);
  }

  await assertEmployeeVisibleToHr(companyId, id, branchContext);

  return result.rows[0];
}

/**
 * Update an employee's fields (all optional) for a company.
 */
async function updateEmployee(companyId, id, data, branchContext = {}) {
  await assertEmployeeVisibleToHr(companyId, id, branchContext);

  const countryCode = await getCompanyCountryCode(companyId);
  const updates = stripIndiaStatutoryForNonIn(validateUpdateEmployee(data), countryCode);

  if (Object.keys(updates).length === 0) {
    return getEmployeeById(companyId, id, branchContext);
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'basic_salary')) {
    const current = await pool.query(
      `SELECT basic_salary FROM employees WHERE company_id = $1 AND id = $2`,
      [companyId, id]
    );
    if (current.rowCount === 0) {
      throw new AppError('Employee not found for this company', 404);
    }
    if (Number(current.rows[0].basic_salary) !== Number(updates.basic_salary)) {
      await requireSabariRatePassword(companyId, data?.password || branchContext.ratePassword, branchContext);
    }
  }

  if (updates.branch_id != null) {
    const bid = Number(updates.branch_id);
    const ok = await pool.query(
      `SELECT id FROM branches WHERE id = $1 AND company_id = $2`,
      [bid, companyId]
    );
    if (ok.rowCount === 0) {
      throw new AppError('Invalid branch_id for this company', 400);
    }
    if (branchContext.role === 'hr' && branchContext.allowedBranchIds != null) {
      if (!branchContext.allowedBranchIds.includes(bid)) {
        throw new AppError('Branch not allowed for your account', 403);
      }
    }
  }

  if (updates.status === 'active') {
    const prev = await pool.query(
      `SELECT status FROM employees WHERE company_id = $1 AND id = $2`,
      [companyId, id]
    );
    if (prev.rowCount > 0 && prev.rows[0].status !== 'active') {
      await assertEmployeeLimitNotExceeded(companyId);
    }
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const locked = await client.query(
      `SELECT basic_salary, multi_branch_punch
       FROM employees WHERE company_id = $1 AND id = $2 FOR UPDATE`,
      [companyId, id]
    );
    if (locked.rowCount === 0) {
      throw new AppError('Employee not found for this company', 404);
    }
    const previousSalary = locked.rows[0].basic_salary;
    const wasMultiBranchPunch = locked.rows[0].multi_branch_punch === true;

    const fields = [];
    const values = [companyId, id];
    let paramIndex = 3;

    for (const [key, value] of Object.entries(updates)) {
      fields.push(`${key} = $${paramIndex}`);
      values.push(value);
      paramIndex += 1;
    }

    const query = `
      UPDATE employees
      SET ${fields.join(', ')}
      WHERE company_id = $1 AND id = $2
      RETURNING ${EMPLOYEE_SELECT_FIELDS}
    `;

    const result = await client.query(query, values);

    if (result.rowCount === 0) {
      throw new AppError('Employee not found for this company', 404);
    }

    if (Object.prototype.hasOwnProperty.call(updates, 'basic_salary')) {
      const resolved = resolveNewSalary({
        previousSalary,
        newSalary: updates.basic_salary,
      });
      if (!resolved.error) {
        await insertSalaryIncrement(client, {
          companyId,
          employeeId: id,
          previousSalary: resolved.previousSalary,
          newSalary: resolved.newSalary,
          changeAmount: resolved.changeAmount,
          effectiveDate: todayIstYmd(),
          notes: null,
          source: 'employee_form',
          createdBy: branchContext.userId,
        });
      } else if (resolved.code !== 'unchanged') {
        throw new AppError(resolved.error, 400);
      }
    }

    await client.query('COMMIT');
    const updated = result.rows[0];

    if (updates.multi_branch_punch === true && !wasMultiBranchPunch) {
      try {
        await replayWrongBranchPunchesForEmployee(companyId, id);
      } catch (replayErr) {
        console.error(
          'Failed to replay wrong-branch punches:',
          replayErr?.message || replayErr
        );
      }
    }

    if (
      updates.shift_id != null &&
      (await isShiftRotationEnabled(companyId))
    ) {
      await assignShiftBulk(companyId, {
        employeeIds: [id],
        shiftId: updates.shift_id,
        effectiveFrom: todayIstYmd(),
        source: 'manual',
        notes: 'Updated from employee form',
      });
    }

    return updated;
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      throw new AppError('Employee code already exists for this company', 409);
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Deactivate an employee (soft delete) by setting status to 'inactive'.
 */
async function deactivateEmployee(companyId, id, branchContext = {}) {
  await assertEmployeeVisibleToHr(companyId, id, branchContext);

  const result = await pool.query(
    `UPDATE employees
     SET status = 'inactive'
     WHERE company_id = $1 AND id = $2
     RETURNING ${EMPLOYEE_SELECT_FIELDS}`,
    [companyId, id]
  );

  if (result.rowCount === 0) {
    throw new AppError('Employee not found for this company', 404);
  }

  return result.rows[0];
}

/**
 * Delete an employee permanently.
 */
async function deleteEmployee(companyId, id, branchContext = {}) {
  await assertEmployeeVisibleToHr(companyId, id, branchContext);

  try {
    const result = await pool.query(
      `DELETE FROM employees
       WHERE company_id = $1 AND id = $2
       RETURNING id, name`,
      [companyId, id]
    );

    if (result.rowCount === 0) {
      throw new AppError('Employee not found for this company', 404);
    }
    return {
      action: 'deleted',
      employee: { id: result.rows[0].id, name: result.rows[0].name },
    };
  } catch (err) {
    if (err.code === '23503') {
      const updated = await pool.query(
        `UPDATE employees
         SET status = 'inactive'
         WHERE company_id = $1 AND id = $2
         RETURNING ${EMPLOYEE_SELECT_FIELDS}`,
        [companyId, id]
      );
      if (updated.rowCount === 0) {
        throw new AppError('Employee not found for this company', 404);
      }
      return {
        action: 'deactivated',
        employee: updated.rows[0],
      };
    }
    throw err;
  }
}

/**
 * Returns distinct, previously-used departments for the company (or branch scope for HR).
 */
async function getEmployeeDepartments(companyId, allowedBranchIds = null) {
  const params = [companyId];
  let where = 'WHERE company_id = $1';
  const bf = branchFilterSql(allowedBranchIds, 2);
  where += bf.clause;
  params.push(...bf.params);

  const result = await pool.query(
    `SELECT DISTINCT department
     FROM employees
     ${where}
       AND department IS NOT NULL
       AND department <> ''
     ORDER BY department ASC`,
    params
  );

  return result.rows.map((r) => r.department);
}

module.exports = {
  createEmployee,
  getEmployees,
  getEmployeeById,
  updateEmployee,
  deactivateEmployee,
  deleteEmployee,
  getEmployeeDepartments,
  getEffectiveEmployeeLimit,
  assertEmployeeLimitNotExceeded,
  PLAN_EMPLOYEE_LIMITS,
};
