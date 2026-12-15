const { pool } = require('../config/database');
const {
  loadCompanyForMobile,
  loadBranchForMobile,
  loadEmployeeForMobile,
  mobileReject,
} = require('./mobileAttendanceService');
const {
  recordPunchAttempt,
  inferNextPunchType,
  getEmployeeTodaySummary,
} = require('./mobilePunchService');
const { computeFaceDescriptor, matchDescriptor } = require('./faceRecognitionService');
const {
  listBranchFaceCandidates,
  getEnrollment,
  hasYunetFaceProfile,
  readYunetPunchEvidence,
  YUNET_SFACE_MODEL,
} = require('./faceEnrollmentService');
const { touchKioskSeen, normalizeDuplicatePunchSeconds, normalizeMinRecognizeSeconds } = require('./kioskDeviceService');

const KIOSK_PUNCH_MAX_FUTURE_MS = 2 * 60 * 1000;
const KIOSK_PUNCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Live punches omit punch_time and use the server clock.
 * Offline uploads send the tablet time from when the face was recognized.
 */
function resolveKioskPunchTime(rawPunchTime, now = new Date()) {
  if (rawPunchTime == null || rawPunchTime === '') {
    return now;
  }
  const punchTime = new Date(rawPunchTime);
  if (Number.isNaN(punchTime.getTime())) {
    throw mobileReject('INVALID_PUNCH_TIME', 'Punch time is not a valid timestamp.', 400);
  }
  const delta = punchTime.getTime() - now.getTime();
  if (delta > KIOSK_PUNCH_MAX_FUTURE_MS) {
    throw mobileReject('INVALID_PUNCH_TIME', 'Punch time is too far in the future.', 400);
  }
  if (now.getTime() - punchTime.getTime() > KIOSK_PUNCH_MAX_AGE_MS) {
    throw mobileReject('INVALID_PUNCH_TIME', 'Punch time is too old to record.', 400);
  }
  return punchTime;
}

function assertKioskPunchAllowed({ company, branch, employee, kioskBranchId }) {
  if (!company.mobile_attendance_enabled) {
    throw mobileReject('MOBILE_DISABLED', 'Mobile attendance is not enabled for your company.', 403);
  }
  if (!branch.mobile_attendance_enabled) {
    throw mobileReject('BRANCH_MOBILE_DISABLED', 'Mobile attendance is disabled for this branch.', 403);
  }
  if (String(employee.status) !== 'active') {
    throw mobileReject('EMPLOYEE_INACTIVE', 'Employee account is not active.', 403);
  }
  if (Number(employee.branch_id) !== Number(kioskBranchId)) {
    throw mobileReject('BRANCH_MISMATCH', 'Employee belongs to a different branch.', 403);
  }
}

async function recognizeKioskFace(kiosk, imageBuffer) {
  const companyId = kiosk.company_id;
  const branchId = kiosk.branch_id;

  const company = await loadCompanyForMobile(companyId);
  const branch = await loadBranchForMobile(companyId, branchId);

  const descriptor = await computeFaceDescriptor(imageBuffer);
  if (!descriptor) {
    throw mobileReject('FACE_NOT_DETECTED', 'No face detected. Look at the camera.', 422);
  }

  const candidates = await listBranchFaceCandidates(companyId, branchId);
  if (candidates.length === 0) {
    throw mobileReject(
      'FACE_NOT_ENROLLED',
      'No employees enrolled for face attendance at this branch.',
      422
    );
  }

  const match = matchDescriptor(descriptor, candidates);
  if (!match) {
    throw mobileReject('FACE_NOT_RECOGNIZED', 'Face not recognized. Contact HR to enroll.', 422);
  }

  const employee = await loadEmployeeForMobile(companyId, match.employee_id);
  assertKioskPunchAllowed({ company, branch, employee, kioskBranchId: branchId });

  return {
    employee: {
      id: employee.id,
      name: employee.name,
      employee_code: employee.employee_code,
    },
    match_distance: match.distance,
    min_recognize_seconds: normalizeMinRecognizeSeconds(kiosk.min_recognize_seconds),
  };
}

async function recordKioskAttendance({
  kiosk,
  employee,
  clientIp,
  matchDistance = null,
  punchTime: requestedPunchTime = null,
  clientEventId = null,
}) {
  const companyId = kiosk.company_id;
  const branchId = kiosk.branch_id;
  const employeeId = employee.id;
  const punchTime = resolveKioskPunchTime(requestedPunchTime);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    if (clientEventId) {
      const eventInsert = await client.query(
        `INSERT INTO kiosk_punch_events (company_id, kiosk_id, client_event_id, employee_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (company_id, client_event_id) DO NOTHING
         RETURNING id`,
        [companyId, kiosk.id, clientEventId, employeeId]
      );
      if (eventInsert.rowCount === 0) {
        throw mobileReject('PUNCH_REPLAY', 'This attendance request was already submitted.', 409);
      }
    }

    const cooldownSeconds = normalizeDuplicatePunchSeconds(
      kiosk.duplicate_punch_seconds,
      Number(process.env.KIOSK_EMPLOYEE_COOLDOWN_SECONDS || 90)
    );
    const recentResult = await client.query(
      `SELECT punch_time
       FROM attendance_logs
       WHERE company_id = $1
         AND employee_id = $2
         AND device_id = 'kiosk'
         AND punch_time >= $4::timestamptz - ($3::int * INTERVAL '1 second')
         AND punch_time <= $4::timestamptz + ($3::int * INTERVAL '1 second')
       ORDER BY punch_time DESC
       LIMIT 1`,
      [companyId, employeeId, cooldownSeconds, punchTime.toISOString()]
    );
    if (recentResult.rowCount > 0) {
      throw mobileReject(
        'DUPLICATE_PUNCH',
        `Attendance already marked. Wait ${cooldownSeconds} seconds before trying again.`,
        409
      );
    }

    const punchType = await inferNextPunchType(client, companyId, employeeId, punchTime);

    const insertResult = await client.query(
      `INSERT INTO attendance_logs (
         company_id, employee_id, punch_time, punch_type, device_id, branch_id, punch_source
       ) VALUES ($1, $2, $3, $4, 'kiosk', $5, 'kiosk')
       ON CONFLICT (employee_id, punch_time) DO NOTHING
       RETURNING id, employee_id, punch_time, punch_type, device_id, punch_source`,
      [companyId, employeeId, punchTime.toISOString(), punchType, branchId]
    );

    if (insertResult.rowCount === 0) {
      throw mobileReject(
        'DUPLICATE_PUNCH',
        'A punch already exists at this time. Please wait a moment.',
        409
      );
    }

    await client.query('COMMIT');

    const punch = insertResult.rows[0];
    await touchKioskSeen(kiosk.id);

    await recordPunchAttempt({
      companyId,
      employeeId,
      branchId,
      status: 'accepted',
      rejectReason: null,
      clientIp,
      punchSource: 'kiosk',
    });

    return {
      punch,
      employee: {
        id: employee.id,
        name: employee.name,
        employee_code: employee.employee_code,
      },
      match_distance: matchDistance,
      today: await getEmployeeTodaySummary(companyId, employeeId),
    };
  } catch (err) {
    await client.query('ROLLBACK');
    await recordPunchAttempt({
      companyId,
      employeeId,
      branchId,
      status: 'rejected',
      rejectReason: err.code || err.message,
      clientIp,
      punchSource: 'kiosk',
    });
    const audited = err;
    audited.kioskAudited = true;
    throw audited;
  } finally {
    client.release();
  }
}

async function processKioskFacePunch(kiosk, imageBuffer, clientIp) {
  try {
    const recognized = await recognizeKioskFace(kiosk, imageBuffer);
    const employee = await loadEmployeeForMobile(kiosk.company_id, recognized.employee.id);
    return await recordKioskAttendance({
      kiosk,
      employee,
      clientIp,
      matchDistance: recognized.match_distance,
    });
  } catch (err) {
    if (err.code !== 'FACE_NOT_DETECTED' && err.code !== 'FACE_NOT_RECOGNIZED' && !err.kioskAudited) {
      await recordPunchAttempt({
        companyId: kiosk.company_id,
        employeeId: null,
        branchId: kiosk.branch_id,
        status: 'rejected',
        rejectReason: err.code || err.message,
        clientIp,
        punchSource: 'kiosk',
      });
    }
    throw err;
  }
}

/**
 * Tablet already matched the face. Store the punch only — same cost as a biometric push.
 * The employee must already have a face enrolled at this kiosk branch.
 */
async function processKioskIdentifiedPunch(kiosk, employeeId, clientIp, rawPunchTime, evidence = {}) {
  const companyId = kiosk.company_id;
  const branchId = kiosk.branch_id;
  const pipeline = kiosk.face_pipeline || 'mlkit_sface_v1';
  const company = await loadCompanyForMobile(companyId);
  const branch = await loadBranchForMobile(companyId, branchId);
  const employee = await loadEmployeeForMobile(companyId, employeeId);
  assertKioskPunchAllowed({ company, branch, employee, kioskBranchId: branchId });
  if (pipeline === YUNET_SFACE_MODEL) {
    const checked = readYunetPunchEvidence(evidence);
    if (!checked.ok) {
      throw mobileReject(checked.code, checked.message, 422);
    }
    const enrolled = await hasYunetFaceProfile(companyId, employeeId);
    if (!enrolled) {
      throw mobileReject(
        'FACE_NOT_ENROLLED',
        'Employee is not registered for YuNet face attendance.',
        422
      );
    }
    return recordKioskAttendance({
      kiosk,
      employee,
      clientIp,
      punchTime: rawPunchTime,
      clientEventId: checked.eventId,
      matchDistance: checked.best,
    });
  }
  if (evidence && evidence.recognition_model === YUNET_SFACE_MODEL) {
    throw mobileReject(
      'FACE_PIPELINE_MISMATCH',
      'YuNet attendance is not enabled for this kiosk.',
      422
    );
  }
  const enrollment = await getEnrollment(companyId, employeeId);
  if (!enrollment) {
    throw mobileReject(
      'FACE_NOT_ENROLLED',
      'Employee face is not enrolled at this branch.',
      422
    );
  }
  return recordKioskAttendance({
    kiosk,
    employee,
    clientIp,
    punchTime: rawPunchTime,
  });
}

module.exports = {
  recognizeKioskFace,
  processKioskFacePunch,
  processKioskIdentifiedPunch,
  assertKioskPunchAllowed,
  resolveKioskPunchTime,
};
