const { pool } = require('../config/database');
const { AppError } = require('../utils/AppError');
const { computeFaceDescriptor } = require('./faceRecognitionService');

async function createEnrollmentPhoto(imageBuffer) {
  const { createCanvas, loadImage } = require('canvas');
  const image = await loadImage(imageBuffer);
  const maxSize = 320;
  const scale = Math.min(1, maxSize / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').drawImage(image, 0, 0, width, height);
  return canvas.toBuffer('image/jpeg', { quality: 0.78 });
}

async function getEnrollment(companyId, employeeId) {
  const result = await pool.query(
    `SELECT id, employee_id, company_id, enrolled_at
     FROM employee_face_enrollments
     WHERE company_id = $1 AND employee_id = $2`,
    [companyId, employeeId]
  );
  return result.rows[0] || null;
}

async function enrollEmployeeFace(companyId, employeeId, imageBuffer, enrolledBy = null) {
  const emp = await pool.query(
    `SELECT id, name, branch_id, status FROM employees WHERE company_id = $1 AND id = $2`,
    [companyId, employeeId]
  );
  if (emp.rowCount === 0) {
    throw new AppError('Employee not found', 404);
  }
  if (String(emp.rows[0].status) !== 'active') {
    throw new AppError('Employee is not active', 400);
  }

  const descriptor = await computeFaceDescriptor(imageBuffer);
  if (!descriptor) {
    throw new AppError('No face detected. Use a clear front-facing photo.', 422, 'FACE_NOT_DETECTED');
  }
  const photoData = await createEnrollmentPhoto(imageBuffer);

  const result = await pool.query(
    `INSERT INTO employee_face_enrollments (
       company_id, employee_id, embedding, enrolled_by, photo_data, photo_mime
     )
     VALUES ($1, $2, $3::jsonb, $4, $5, 'image/jpeg')
     ON CONFLICT (employee_id) DO UPDATE SET
       embedding = EXCLUDED.embedding,
       enrolled_at = NOW(),
       enrolled_by = EXCLUDED.enrolled_by,
       photo_data = EXCLUDED.photo_data,
       photo_mime = EXCLUDED.photo_mime
     RETURNING id, employee_id, company_id, enrolled_at`,
    [companyId, employeeId, JSON.stringify(descriptor), enrolledBy, photoData]
  );

  return {
    enrollment: result.rows[0],
    employee: emp.rows[0],
  };
}

async function removeEmployeeFace(companyId, employeeId) {
  const result = await pool.query(
    `DELETE FROM employee_face_enrollments
     WHERE company_id = $1 AND employee_id = $2
     RETURNING id`,
    [companyId, employeeId]
  );
  if (result.rowCount === 0) {
    throw new AppError('No face enrollment found', 404);
  }
  return { removed: true };
}

async function listBranchFaceCandidates(companyId, branchId) {
  const result = await pool.query(
    `SELECT e.id AS employee_id, e.name AS employee_name, e.employee_code,
            f.embedding
     FROM employees e
     INNER JOIN employee_face_enrollments f ON f.employee_id = e.id AND f.company_id = e.company_id
     WHERE e.company_id = $1
       AND e.branch_id = $2
       AND e.status = 'active'`,
    [companyId, branchId]
  );
  return result.rows.map((row) => ({
    employee_id: row.employee_id,
    employee_name: row.employee_name,
    employee_code: row.employee_code,
    embedding: row.embedding,
  }));
}

async function listBranchEmployeeEnrollments(companyId, branchId) {
  const result = await pool.query(
    `SELECT e.id, e.name, e.employee_code, e.status,
            CASE
              WHEN f.recognition_model = 'mobilefacenet_sface_v1' THEN f.id
              ELSE NULL
            END AS face_enrollment_id,
            CASE
              WHEN f.recognition_model = 'mobilefacenet_sface_v1' THEN f.enrolled_at
              ELSE NULL
            END AS enrolled_at,
            f.recognition_model,
            f.embeddings,
            f.photo_mime,
            CASE WHEN f.photo_data IS NOT NULL
              THEN encode(f.photo_data, 'base64')
              ELSE NULL
            END AS photo_base64
     FROM employees e
     LEFT JOIN employee_face_enrollments f
       ON f.employee_id = e.id AND f.company_id = e.company_id
     WHERE e.company_id = $1 AND e.branch_id = $2
     ORDER BY e.name ASC`,
    [companyId, branchId]
  );
  return result.rows.map((row) => {
    const { embeddings, ...rest } = row;
    const registered =
      row.recognition_model === MOBILEFACE_MODEL && mobileFaceSamplesAgree(embeddings);
    if (registered) return rest;
    return { ...rest, face_enrollment_id: null, enrolled_at: null };
  });
}

const MOBILEFACE_MODEL = 'mobilefacenet_sface_v1';
const YUNET_SFACE_MODEL = 'yunet_sface_v2';
// Initial production floor. It is not a measured equal-error rate.
// The labeled trial export was still empty when this value was chosen.
// Genuine scores seen live were above 0.80 and other-person scores below 0.30.
const YUNET_MATCH_THRESHOLD = Number(process.env.KIOSK_YUNET_MATCH_THRESHOLD || 0.6);
const YUNET_MIN_MARGIN = Number(process.env.KIOSK_YUNET_MIN_MARGIN || 0.2);
const MOBILEFACE_DIMENSION = 128;
// Live face is compared with the average of the saved samples.
// 0.55 sits above the loose model default (0.363) without demanding a near-copy.
const MOBILEFACE_MATCH_THRESHOLD = Number(process.env.KIOSK_MOBILEFACE_MATCH_THRESHOLD || 0.55);
// Registration samples of the same person must agree. A weak sample accepts other people.
const MOBILEFACE_ENROLL_MIN_SIMILARITY = 0.6;
const ENROLL_MISMATCH_MESSAGE =
  "Those photos don't match each other. Look straight at the camera and register again.";

function assertMobileFaceProfile(body) {
  if (!body || body.model !== MOBILEFACE_MODEL) {
    throw new AppError('Unsupported face recognition model', 400, 'FACE_MODEL_MISMATCH');
  }
  return assertFaceSamples(body, MOBILEFACE_MODEL);
}

function assertYunetFaceProfile(body) {
  if (!body || body.model !== YUNET_SFACE_MODEL) {
    throw new AppError('Unsupported face recognition model', 400, 'FACE_MODEL_MISMATCH');
  }
  return assertFaceSamples(body, YUNET_SFACE_MODEL);
}

function assertFaceSamples(body, model) {
  const dimension = Number(body.dimension);
  if (dimension !== MOBILEFACE_DIMENSION) {
    throw new AppError('Unexpected face embedding size', 400, 'FACE_MODEL_MISMATCH');
  }
  const embeddings = body.embeddings;
  if (!Array.isArray(embeddings) || embeddings.length < 3 || embeddings.length > 5) {
    throw new AppError('Register 3 to 5 face samples', 422, 'FACE_SAMPLES_INVALID');
  }
  for (const vector of embeddings) {
    if (!Array.isArray(vector) || vector.length !== dimension) {
      throw new AppError('A face sample has the wrong size', 422, 'FACE_SAMPLES_INVALID');
    }
    let sum = 0;
    for (const value of vector) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new AppError('A face sample is invalid', 422, 'FACE_SAMPLES_INVALID');
      }
      sum += value * value;
    }
    const norm = Math.sqrt(sum);
    if (norm < 0.9 || norm > 1.1) {
      throw new AppError('A face sample was not normalized', 422, 'FACE_SAMPLES_INVALID');
    }
  }
  if (!mobileFaceSamplesAgree(embeddings)) {
    throw new AppError(ENROLL_MISMATCH_MESSAGE, 422, 'FACE_SAMPLES_MISMATCH');
  }
  return {
    model,
    dimension,
    embeddings,
  };
}

function readYunetPunchEvidence(body) {
  if (!body || body.recognition_model !== YUNET_SFACE_MODEL || body.outcome !== 'MATCH') {
    return { ok: false, code: 'FACE_NOT_RECOGNIZED', message: 'Face was not accepted.' };
  }
  const best = Number(body.best_score);
  const hasSecond = body.second_score != null && body.second_score !== '';
  const second = hasSecond ? Number(body.second_score) : null;
  const margin = body.margin == null || body.margin === '' ? null : Number(body.margin);
  if (!Number.isFinite(best) || best < YUNET_MATCH_THRESHOLD) {
    return { ok: false, code: 'FACE_NOT_RECOGNIZED', message: 'Face score is below the configured floor.' };
  }
  if (second != null) {
    if (!Number.isFinite(second) || !Number.isFinite(margin)) {
      return { ok: false, code: 'FACE_AMBIGUOUS', message: 'Recognition margin is missing.' };
    }
    if (Math.abs(best - second - margin) > 0.02) {
      return { ok: false, code: 'FACE_EVIDENCE_INVALID', message: 'Recognition scores do not match the reported margin.' };
    }
    if (margin < YUNET_MIN_MARGIN) {
      return { ok: false, code: 'FACE_AMBIGUOUS', message: 'Face is too close to another registered employee.' };
    }
  }
  const eventId = String(body.client_event_id || '').trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(eventId)) {
    return { ok: false, code: 'FACE_EVIDENCE_INVALID', message: 'Punch event id is missing.' };
  }
  return { ok: true, best, second, margin, eventId };
}

async function saveMobileFaceProfile(companyId, employeeId, body, enrolledBy = null) {
  const emp = await pool.query(
    `SELECT id, name, branch_id, status FROM employees WHERE company_id = $1 AND id = $2`,
    [companyId, employeeId]
  );
  if (emp.rowCount === 0) {
    throw new AppError('Employee not found', 404);
  }
  if (String(emp.rows[0].status) !== 'active') {
    throw new AppError('Employee is not active', 400);
  }
  const profile = assertMobileFaceProfile(body);
  const result = await pool.query(
    `INSERT INTO employee_face_enrollments (
       company_id, employee_id, embedding, recognition_model, embedding_dimension, embeddings, enrolled_by
     )
     VALUES ($1, $2, NULL, $3, $4, $5::jsonb, $6)
     ON CONFLICT (employee_id) DO UPDATE SET
       recognition_model = EXCLUDED.recognition_model,
       embedding_dimension = EXCLUDED.embedding_dimension,
       embeddings = EXCLUDED.embeddings,
       enrolled_at = NOW(),
       enrolled_by = EXCLUDED.enrolled_by
     RETURNING id, employee_id, company_id, enrolled_at, recognition_model, embedding_dimension`,
    [
      companyId,
      employeeId,
      profile.model,
      profile.dimension,
      JSON.stringify(profile.embeddings),
      enrolledBy,
    ]
  );
  return {
    enrollment: result.rows[0],
    employee: emp.rows[0],
  };
}

async function listMobileFaceProfiles(companyId, branchId) {
  const result = await pool.query(
    `SELECT e.id AS employee_id, e.name AS employee_name, e.employee_code,
            f.embedding_dimension, f.embeddings
     FROM employees e
     INNER JOIN employee_face_enrollments f ON f.employee_id = e.id AND f.company_id = e.company_id
     WHERE e.company_id = $1
       AND e.branch_id = $2
       AND e.status = 'active'
       AND f.recognition_model = $3
       AND f.embeddings IS NOT NULL`,
    [companyId, branchId, MOBILEFACE_MODEL]
  );
  return result.rows
    .filter((row) => mobileFaceSamplesAgree(row.embeddings))
    .map((row) => ({
      employee_id: row.employee_id,
      employee_name: row.employee_name,
      employee_code: row.employee_code,
      dimension: row.embedding_dimension,
      embeddings: row.embeddings,
    }));
}

async function getMobileFaceProfile(companyId, employeeId) {
  const result = await pool.query(
    `SELECT employee_id, recognition_model, embedding_dimension, embeddings, enrolled_at
     FROM employee_face_enrollments
     WHERE company_id = $1
       AND employee_id = $2
       AND recognition_model = $3
       AND embeddings IS NOT NULL`,
    [companyId, employeeId, MOBILEFACE_MODEL]
  );
  const row = result.rows[0];
  if (!row || !mobileFaceSamplesAgree(row.embeddings)) return null;
  return {
    employee_id: row.employee_id,
    model: row.recognition_model,
    dimension: row.embedding_dimension,
    embeddings: row.embeddings,
    enrolled_at: row.enrolled_at,
  };
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    return -1;
  }
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return -1;
    dot += x * y;
  }
  return dot;
}

function bestCosineAgainstTemplates(embedding, templates) {
  if (!Array.isArray(templates) || templates.length === 0) return -1;
  let best = -1;
  for (const template of templates) {
    const score = cosineSimilarity(embedding, template);
    if (score > best) best = score;
  }
  return best;
}

function mobileFaceSamplesAgree(embeddings, minSimilarity = MOBILEFACE_ENROLL_MIN_SIMILARITY) {
  if (!Array.isArray(embeddings) || embeddings.length < 2) return false;
  for (let i = 0; i < embeddings.length; i += 1) {
    for (let j = i + 1; j < embeddings.length; j += 1) {
      if (cosineSimilarity(embeddings[i], embeddings[j]) < minSimilarity) return false;
    }
  }
  return true;
}

function embeddingMatchesStoredTemplates(embedding, templates, threshold = MOBILEFACE_MATCH_THRESHOLD) {
  return bestCosineAgainstTemplates(embedding, templates) >= threshold;
}

async function saveYunetFaceProfile(companyId, employeeId, body, enrolledBy = null) {
  const emp = await pool.query(
    `SELECT id, name, branch_id, status FROM employees WHERE company_id = $1 AND id = $2`,
    [companyId, employeeId]
  );
  if (emp.rowCount === 0) throw new AppError('Employee not found', 404);
  if (String(emp.rows[0].status) !== 'active') throw new AppError('Employee is not active', 400);
  const profile = assertYunetFaceProfile(body);
  const result = await pool.query(
    `INSERT INTO employee_face_profiles (
       company_id, employee_id, recognition_model, embedding_dimension, embeddings, enrolled_by
     )
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (employee_id, recognition_model) DO UPDATE SET
       embedding_dimension = EXCLUDED.embedding_dimension,
       embeddings = EXCLUDED.embeddings,
       enrolled_at = NOW(),
       enrolled_by = EXCLUDED.enrolled_by
     RETURNING id, employee_id, company_id, enrolled_at, recognition_model, embedding_dimension`,
    [companyId, employeeId, profile.model, profile.dimension, JSON.stringify(profile.embeddings), enrolledBy]
  );
  return { enrollment: result.rows[0], employee: emp.rows[0] };
}

async function listYunetFaceProfiles(companyId, branchId) {
  const result = await pool.query(
    `SELECT e.id AS employee_id, e.name AS employee_name, e.employee_code,
            f.embedding_dimension, f.embeddings
     FROM employees e
     INNER JOIN employee_face_profiles f ON f.employee_id = e.id AND f.company_id = e.company_id
     WHERE e.company_id = $1
       AND e.branch_id = $2
       AND e.status = 'active'
       AND f.recognition_model = $3
       AND f.embeddings IS NOT NULL`,
    [companyId, branchId, YUNET_SFACE_MODEL]
  );
  return result.rows
    .filter((row) => mobileFaceSamplesAgree(row.embeddings))
    .map((row) => ({
      employee_id: row.employee_id,
      employee_name: row.employee_name,
      employee_code: row.employee_code,
      dimension: row.embedding_dimension,
      embeddings: row.embeddings,
    }));
}

async function hasYunetFaceProfile(companyId, employeeId) {
  const result = await pool.query(
    `SELECT embeddings
     FROM employee_face_profiles
     WHERE company_id = $1 AND employee_id = $2 AND recognition_model = $3`,
    [companyId, employeeId, YUNET_SFACE_MODEL]
  );
  return Boolean(result.rows[0] && mobileFaceSamplesAgree(result.rows[0].embeddings));
}

async function listYunetEnrollmentStatus(companyId, branchId) {
  const result = await pool.query(
    `SELECT e.id, e.name, e.employee_code, e.status,
            p.id AS face_enrollment_id,
            p.enrolled_at,
            p.recognition_model,
            f.recognition_model AS previous_model,
            f.photo_mime,
            CASE WHEN f.photo_data IS NOT NULL THEN encode(f.photo_data, 'base64') ELSE NULL END AS photo_base64
     FROM employees e
     LEFT JOIN employee_face_profiles p
       ON p.employee_id = e.id AND p.company_id = e.company_id AND p.recognition_model = $3
     LEFT JOIN employee_face_enrollments f
       ON f.employee_id = e.id AND f.company_id = e.company_id
     WHERE e.company_id = $1 AND e.branch_id = $2
     ORDER BY e.name ASC`,
    [companyId, branchId, YUNET_SFACE_MODEL]
  );
  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    employee_code: row.employee_code,
    status: row.status,
    face_enrollment_id: row.face_enrollment_id,
    enrolled_at: row.face_enrollment_id ? row.enrolled_at : null,
    recognition_model: row.face_enrollment_id ? row.recognition_model : null,
    needs_reregistration: !row.face_enrollment_id && row.previous_model === MOBILEFACE_MODEL,
    photo_mime: row.photo_mime,
    photo_base64: row.photo_base64,
  }));
}

async function removeYunetFaceProfile(companyId, employeeId) {
  const result = await pool.query(
    `DELETE FROM employee_face_profiles
     WHERE company_id = $1 AND employee_id = $2 AND recognition_model = $3
     RETURNING id`,
    [companyId, employeeId, YUNET_SFACE_MODEL]
  );
  if (result.rowCount === 0) throw new AppError('No YuNet face registration found', 404);
  return { removed: true };
}

module.exports = {
  MOBILEFACE_MODEL,
  YUNET_SFACE_MODEL,
  YUNET_MATCH_THRESHOLD,
  YUNET_MIN_MARGIN,
  MOBILEFACE_DIMENSION,
  MOBILEFACE_MATCH_THRESHOLD,
  MOBILEFACE_ENROLL_MIN_SIMILARITY,
  mobileFaceSamplesAgree,
  assertMobileFaceProfile,
  assertYunetFaceProfile,
  readYunetPunchEvidence,
  saveYunetFaceProfile,
  listYunetFaceProfiles,
  hasYunetFaceProfile,
  listYunetEnrollmentStatus,
  removeYunetFaceProfile,
  getEnrollment,
  enrollEmployeeFace,
  saveMobileFaceProfile,
  getMobileFaceProfile,
  cosineSimilarity,
  bestCosineAgainstTemplates,
  embeddingMatchesStoredTemplates,
  removeEmployeeFace,
  listBranchFaceCandidates,
  listMobileFaceProfiles,
  listBranchEmployeeEnrollments,
};
