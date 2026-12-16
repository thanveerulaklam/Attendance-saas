const { resolveKioskFromToken, preferencesFromKiosk, updateKioskPreferences } = require('../services/kioskDeviceService');
const {
  processKioskFacePunch,
  processKioskIdentifiedPunch,
  recognizeKioskFace,
} = require('../services/kioskPunchService');
const {
  listBranchFaceCandidates,
  listBranchEmployeeEnrollments,
  enrollEmployeeFace,
  saveMobileFaceProfile,
  listMobileFaceProfiles,
  removeEmployeeFace,
  saveYunetFaceProfile,
  listYunetFaceProfiles,
  listYunetEnrollmentStatus,
  removeYunetFaceProfile,
  MOBILEFACE_MODEL,
  YUNET_SFACE_MODEL,
  YUNET_MATCH_THRESHOLD,
  YUNET_MIN_MARGIN,
  MOBILEFACE_DIMENSION,
  MOBILEFACE_MATCH_THRESHOLD,
} = require('../services/faceEnrollmentService');
const { modelsInstalled, MATCH_THRESHOLD } = require('../services/faceRecognitionService');
const {
  assertEmployeeAtKioskBranch,
  listKioskAttendanceLogs,
  createKioskEmployee,
  suggestKioskEmployeeCode,
} = require('../services/kioskSettingsService');
const { AppError } = require('../utils/AppError');

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function parseImageBody(req) {
  if (req.file?.buffer) return req.file.buffer;
  const body = req.body || {};
  if (body.image_base64) {
    const raw = String(body.image_base64).replace(/^data:image\/\w+;base64,/, '');
    return Buffer.from(raw, 'base64');
  }
  return null;
}

const activateKiosk = asyncHandler(async (req, res) => {
  const token = String(req.body?.token || '').trim();
  const kiosk = await resolveKioskFromToken(token);
  if (!kiosk) {
    return res.status(401).json({
      success: false,
      code: 'KIOSK_UNAUTHORIZED',
      message: 'Invalid or revoked kiosk code',
    });
  }

  return res.json({
    success: true,
    data: {
      company: { id: kiosk.company_id, name: kiosk.company_name },
      branch: { id: kiosk.branch_id, name: kiosk.branch_name },
      label: kiosk.label,
      face_models_ready: modelsInstalled(),
      preferences: preferencesFromKiosk(kiosk),
    },
  });
});

const getKioskStatus = asyncHandler(async (req, res) => {
  const kiosk = req.kiosk;
  const enrolled = await listBranchFaceCandidates(kiosk.company_id, kiosk.branch_id);
  return res.json({
    success: true,
    data: {
      company: { id: kiosk.company_id, name: kiosk.company_name },
      branch: { id: kiosk.branch_id, name: kiosk.branch_name },
      label: kiosk.label,
      enrolled_count: enrolled.length,
      face_models_ready: modelsInstalled(),
      preferences: preferencesFromKiosk(kiosk),
    },
  });
});

const getKioskPreferences = asyncHandler(async (req, res) => {
  return res.json({
    success: true,
    data: preferencesFromKiosk(req.kiosk),
  });
});

const updateKioskPreferencesHandler = asyncHandler(async (req, res) => {
  const kiosk = await updateKioskPreferences(req.kiosk.company_id, req.kiosk.branch_id, {
    duplicatePunchSeconds: req.body?.duplicate_punch_seconds,
    minRecognizeSeconds: req.body?.min_recognize_seconds,
  });
  return res.json({
    success: true,
    data: preferencesFromKiosk(kiosk),
    message: 'Preferences saved.',
  });
});

const kioskFaceRecognize = asyncHandler(async (req, res) => {
  const imageBuffer = parseImageBody(req);
  if (!imageBuffer || imageBuffer.length < 100) {
    return res.status(400).json({
      success: false,
      message: 'image_base64 or multipart image is required',
    });
  }

  const result = await recognizeKioskFace(req.kiosk, imageBuffer);
  return res.json({ success: true, data: result });
});

const kioskFaceGallery = asyncHandler(async (req, res) => {
  const rows = await listBranchFaceCandidates(req.kiosk.company_id, req.kiosk.branch_id);
  return res.json({
    success: true,
    data: {
      match_threshold: MATCH_THRESHOLD,
      employees: rows.map((row) => ({
        employee_id: row.employee_id,
        name: row.employee_name,
        employee_code: row.employee_code,
        embedding: row.embedding,
      })),
    },
  });
});

const kioskFaceProfiles = asyncHandler(async (req, res) => {
  const pipeline = req.kiosk.face_pipeline || 'yunet_sface_v2';
  if (pipeline === YUNET_SFACE_MODEL) {
    const rows = await listYunetFaceProfiles(req.kiosk.company_id, req.kiosk.branch_id);
    return res.json({
      success: true,
      data: {
        model: YUNET_SFACE_MODEL,
        face_pipeline: pipeline,
        dimension: MOBILEFACE_DIMENSION,
        match_threshold: YUNET_MATCH_THRESHOLD,
        min_margin: YUNET_MIN_MARGIN,
        threshold_note: 'Initial configurable floor. Not a measured equal-error rate. Client scores are not independently verified.',
        employees: rows.map((row) => ({
          employee_id: row.employee_id,
          name: row.employee_name,
          employee_code: row.employee_code,
          embeddings: row.embeddings,
        })),
      },
    });
  }
  const rows = await listMobileFaceProfiles(req.kiosk.company_id, req.kiosk.branch_id);
  return res.json({
    success: true,
    data: {
      model: MOBILEFACE_MODEL,
      face_pipeline: 'mlkit_sface_v1',
      dimension: MOBILEFACE_DIMENSION,
      match_threshold: MOBILEFACE_MATCH_THRESHOLD,
      employees: rows.map((row) => ({
        employee_id: row.employee_id,
        name: row.employee_name,
        employee_code: row.employee_code,
        embeddings: row.embeddings,
      })),
    },
  });
});

const enrollKioskFaceProfile = asyncHandler(async (req, res) => {
  const employeeId = Number(req.params.employeeId);
  if (!employeeId) throw new AppError('Invalid employee id', 400);
  await assertEmployeeAtKioskBranch(
    req.kiosk.company_id,
    req.kiosk.branch_id,
    employeeId
  );
  const pipeline = req.kiosk.face_pipeline || 'yunet_sface_v2';
  const requested = req.body?.model;
  if (pipeline === YUNET_SFACE_MODEL && requested !== YUNET_SFACE_MODEL) {
    throw new AppError('This kiosk registers faces with YuNet. Register again on this tablet.', 422, 'FACE_PIPELINE_MISMATCH');
  }
  if (pipeline !== YUNET_SFACE_MODEL && requested === YUNET_SFACE_MODEL) {
    throw new AppError('YuNet registration is not enabled for this kiosk.', 422, 'FACE_PIPELINE_MISMATCH');
  }
  const result = pipeline === YUNET_SFACE_MODEL
    ? await saveYunetFaceProfile(req.kiosk.company_id, employeeId, req.body || {}, null)
    : await saveMobileFaceProfile(req.kiosk.company_id, employeeId, req.body || {}, null);
  return res.status(201).json({
    success: true,
    data: result.enrollment,
    message: `Face registered for ${result.employee.name}`,
  });
});

const kioskMarkPunch = asyncHandler(async (req, res) => {
  const employeeId = Number(req.body?.employee_id);
  if (!employeeId) {
    return res.status(400).json({
      success: false,
      message: 'employee_id is required',
    });
  }
  const result = await processKioskIdentifiedPunch(
    req.kiosk,
    employeeId,
    req.ip,
    req.body?.punch_time,
    req.body || {}
  );
  return res.json({ success: true, data: result });
});

const kioskFacePunch = asyncHandler(async (req, res) => {
  const imageBuffer = parseImageBody(req);
  if (!imageBuffer || imageBuffer.length < 100) {
    return res.status(400).json({
      success: false,
      message: 'image_base64 or multipart image is required',
    });
  }

  const result = await processKioskFacePunch(req.kiosk, imageBuffer, req.ip);
  return res.json({ success: true, data: result });
});

const listKioskEmployees = asyncHandler(async (req, res) => {
  const pipeline = req.kiosk.face_pipeline || 'yunet_sface_v2';
  const [items, suggestedEmployeeCode] = await Promise.all([
    pipeline === YUNET_SFACE_MODEL
      ? listYunetEnrollmentStatus(req.kiosk.company_id, req.kiosk.branch_id)
      : listBranchEmployeeEnrollments(req.kiosk.company_id, req.kiosk.branch_id),
    suggestKioskEmployeeCode(req.kiosk.company_id),
  ]);
  return res.json({
    success: true,
    data: {
      items,
      face_pipeline: pipeline,
      suggested_employee_code: suggestedEmployeeCode,
    },
  });
});

const createKioskEmployeeHandler = asyncHandler(async (req, res) => {
  const employee = await createKioskEmployee(req.kiosk, req.body || {});
  return res.status(201).json({
    success: true,
    message: `${employee.name} added. Take a face photo so they can punch at this tablet.`,
    data: {
      id: employee.id,
      name: employee.name,
      employee_code: employee.employee_code,
      status: employee.status,
    },
  });
});

const enrollKioskEmployeeFace = asyncHandler(async (req, res) => {
  const employeeId = Number(req.params.employeeId);
  if (!employeeId) throw new AppError('Invalid employee id', 400);

  const imageBuffer = parseImageBody(req);
  if (!imageBuffer || imageBuffer.length < 100) {
    throw new AppError('Employee face photo is required', 400);
  }

  await assertEmployeeAtKioskBranch(
    req.kiosk.company_id,
    req.kiosk.branch_id,
    employeeId
  );
  const result = await enrollEmployeeFace(
    req.kiosk.company_id,
    employeeId,
    imageBuffer,
    null
  );
  return res.status(201).json({
    success: true,
    data: result.enrollment,
    message: `Face enrolled for ${result.employee.name}`,
  });
});

const removeKioskEmployeeFace = asyncHandler(async (req, res) => {
  const employeeId = Number(req.params.employeeId);
  if (!employeeId) throw new AppError('Invalid employee id', 400);

  await assertEmployeeAtKioskBranch(
    req.kiosk.company_id,
    req.kiosk.branch_id,
    employeeId
  );
  if ((req.kiosk.face_pipeline || 'yunet_sface_v2') === YUNET_SFACE_MODEL) {
    await removeYunetFaceProfile(req.kiosk.company_id, employeeId);
    return res.json({ success: true, message: 'YuNet face registration removed. The previous registration was kept.' });
  }
  await removeEmployeeFace(req.kiosk.company_id, employeeId);
  return res.json({ success: true, message: 'Face enrollment removed' });
});

const getKioskAttendanceLogs = asyncHandler(async (req, res) => {
  const data = await listKioskAttendanceLogs(
    req.kiosk.company_id,
    req.kiosk.branch_id,
    {
      dateFrom: req.query.date_from,
      dateTo: req.query.date_to,
      employeeId: req.query.employee_id,
    }
  );
  return res.json({ success: true, data });
});

module.exports = {
  activateKiosk,
  getKioskStatus,
  getKioskPreferences,
  updateKioskPreferencesHandler,
  kioskFaceRecognize,
  kioskFaceGallery,
  kioskFaceProfiles,
  enrollKioskFaceProfile,
  kioskMarkPunch,
  kioskFacePunch,
  listKioskEmployees,
  createKioskEmployeeHandler,
  enrollKioskEmployeeFace,
  removeKioskEmployeeFace,
  getKioskAttendanceLogs,
};
