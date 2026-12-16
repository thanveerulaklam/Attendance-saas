/* Migration runner: runs each .sql file once, tracked in schema_migrations. */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const { pool } = require('../src/config/database');

/**
 * On databases created before schema_migrations existed, detect whether a file
 * still needs to run. Unlisted files (001–046) are assumed already applied.
 * Listed files are checked via schema markers (columns/tables).
 */
const APPLIED_CHECKS = {
  '047_company_onetime_amc_payment_status.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'onetime_payment_status'
  )`,
  '048_shifts_full_day_hours.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'shifts' AND column_name = 'full_day_hours'
  )`,
  '049_tharagai_company_policies.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'hours_based_shifts_only'
  )`,
  '050_companies_shifts_compact_ui.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'shifts_compact_ui'
  )`,
  '051_employees_pf_amount.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'employees' AND column_name = 'pf_amount'
  )`,
  '052_devices_cloud_token.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'devices' AND column_name = 'cloud_token'
  )`,
  '053_devices_adms_sn.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'devices' AND column_name = 'adms_sn'
  )`,
  '054_company_whatsapp_auto.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'whatsapp_auto_enabled'
  )`,
  '055_company_whatsapp_send_time.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'whatsapp_send_time'
  )`,
  '056_companies_enable_shift_rotation.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'enable_shift_rotation'
  )`,
  '057_employee_shift_assignments.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'employee_shift_assignments'
  )`,
  '058_shift_rotation_groups.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'shift_rotation_groups'
  )`,
  '059_company_payment_ledger.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'company_payment_ledger'
  )`,
  '060_demo_enquiry_status.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'demo_enquiries' AND column_name = 'status'
  )`,
  '061_demo_enquiry_crm_fields.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'demo_enquiries' AND column_name = 'converted_company_id'
  )`,
  '062_demo_enquiry_source_text.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'demo_enquiries'
      AND column_name = 'source' AND character_maximum_length >= 120
  )`,
  '063_attendance_day_overrides.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'attendance_day_overrides'
  )`,
  '064_employees_esi_pf_modes.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'employees' AND column_name = 'esi_mode'
  )`,
  '065_employee_salary_payments.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'employee_salary_payments'
  )`,
  '066_employees_gender.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'employees' AND column_name = 'gender'
  )`,
  '067_employees_pf_number.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'employees' AND column_name = 'pf_number'
  )`,
  '068_employees_other_allowance.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'employees' AND column_name = 'other_allowance'
  )`,
  '069_devices_adms_attlog_stamp.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'devices' AND column_name = 'adms_attlog_stamp'
  )`,
  '070_devices_adms_force_full_sync.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'devices' AND column_name = 'adms_force_full_sync'
  )`,
  '071_adms_punch_rejections.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'adms_punch_rejections'
  )`,
  '072_companies_flexible_hours_mode.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'flexible_hours_mode'
  )`,
  '073_companies_country_locale.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'country_code'
  )`,
  '074_uae_wps_fields.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'employees' AND column_name = 'iban'
  )`,
  '075_users_employee_id.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'employee_id'
  )`,
  '079_mobile_attendance.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'mobile_attendance_enabled'
  )`,
  '080_kiosk_face_attendance.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'branch_kiosk_devices'
  )`,
  '081_kiosk_face_photo.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'employee_face_enrollments'
      AND column_name = 'photo_data'
  )`,
  '082_kiosk_settings_pin.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'branch_kiosk_devices'
      AND column_name = 'settings_pin_hash'
  )`,
  '083_kiosk_permanent_code.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'branch_kiosk_devices'
      AND column_name = 'kiosk_code'
  )`,
  '084_kiosk_preferences.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'branch_kiosk_devices'
      AND column_name = 'duplicate_punch_seconds'
  )`,
  '107_yunet_default_pipeline.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'branch_kiosk_devices'
      AND column_name = 'face_pipeline'
      AND column_default LIKE '%yunet_sface_v2%'
  )`,
  '106_yunet_sface_profiles.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'branch_kiosk_devices'
      AND column_name = 'face_pipeline'
  )`,
  '085_kiosk_min_recognize.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'branch_kiosk_devices'
      AND column_name = 'min_recognize_seconds'
  )`,
  '086_shift_breaks_and_pay_modes.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'shift_breaks'
  )`,
  '088_demo_enquiry_city_state.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'demo_enquiries' AND column_name = 'city'
  )`,
  '089_demo_enquiry_booked.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'demo_enquiries' AND column_name = 'demo_scheduled_at'
  )`,
  '090_demo_enquiry_calls.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'demo_enquiry_calls'
  )`,
  '091_demo_enquiry_call_feedback.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'demo_enquiry_calls' AND column_name = 'follow_up_at'
  )`,
  '093_devices_isup_device_id.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'devices' AND column_name = 'isup_device_id'
  )`,
  '094_mobileface_profiles.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'employee_face_enrollments' AND column_name = 'recognition_model'
  )`,
  '095_field_attendance.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'field_sites'
  )`,
  '096_employee_salary_increments.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'employee_salary_increments'
  )`,
  '097_advance_repayment_partial_month.sql': `EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'employee_advance_repayments_one_pending_month'
  )`,
  '098_advance_repayment_collected_via.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'employee_advance_repayments'
      AND column_name = 'collected_via'
  )`,
  '099_field_beat.sql': `EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'field_days'
  )`,
  '102_sri_sabari_payroll_profile.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'payroll_profile'
  )`,
  '103_field_visits_enabled.sql': `EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'field_visits_enabled'
  )`,
};

async function hasExistingSchema(client) {
  const result = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'companies'
     ) AS exists`
  );
  return result.rows[0]?.exists === true;
}

async function isSchemaApplied(client, file) {
  const checkSql = APPLIED_CHECKS[file];
  if (!checkSql) return null;
  const result = await client.query(`SELECT ${checkSql} AS applied`);
  return result.rows[0]?.applied === true;
}

async function shouldExecuteMigration(client, file, existingSchema) {
  if (!existingSchema) {
    return true;
  }
  const checkSql = APPLIED_CHECKS[file];
  if (!checkSql) {
    // Unrecorded files without a probe must run. Legacy 001–046 are already in schema_migrations.
    return true;
  }
  const applied = await isSchemaApplied(client, file);
  return applied !== true;
}

async function runMigrations() {
  const client = await pool.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const migrationsDir = path.join(__dirname, '..', 'migrations');
    const files = fs
      .readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort();

    const existingSchema = await hasExistingSchema(client);
    if (existingSchema) {
      console.log('Existing database detected; only new or pending migrations will execute.');
    }

    let ran = 0;
    let baselined = 0;
    let repaired = 0;

    for (const file of files) {
      const recorded = await client.query(
        'SELECT 1 FROM schema_migrations WHERE filename = $1',
        [file]
      );
      const filePath = path.join(migrationsDir, file);
      const sql = fs.readFileSync(filePath, 'utf8');
      const execute = await shouldExecuteMigration(client, file, existingSchema);

      if (recorded.rowCount > 0) {
        if (execute && APPLIED_CHECKS[file]) {
          console.log(`Repairing (recorded but schema missing): ${file}`);
          await client.query(sql);
          repaired += 1;
        } else {
          console.log(`Skipping (already recorded): ${file}`);
        }
        continue;
      }

      await client.query('BEGIN');
      try {
        if (execute) {
          console.log(`Running migration: ${file}`);
          await client.query(sql);
          ran += 1;
        } else {
          console.log(`Baseline (schema already has changes): ${file}`);
          baselined += 1;
        }
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    console.log(
      `Migrations complete. Executed: ${ran}, repaired: ${repaired}, baselined: ${baselined}, total files: ${files.length}.`
    );
  } catch (err) {
    console.error('Migration failed:', err);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

runMigrations();
