const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { AppError } = require('../utils/AppError');

const apkTickets = new Map();
const APK_TICKET_MS = 2 * 60 * 1000;

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function resolveKioskApkPath() {
  const configured = String(process.env.KIOSK_APK_PATH || '').trim();
  if (configured) return path.resolve(configured);
  return path.join(__dirname, '../../downloads/PunchPay-Kiosk.apk');
}

/**
 * GET /api/company/kiosk-apk
 * Authenticated admin download of the office tablet APK.
 * Face attendance must be enabled for the company.
 */
const downloadKioskApk = asyncHandler(async (req, res) => {
  const apkPath = resolveKioskApkPath();

  if (!fs.existsSync(apkPath)) {
    throw new AppError(
      'Kiosk APK is not available yet. Contact support to publish the tablet app.',
      503,
      'KIOSK_APK_MISSING'
    );
  }

  const stat = fs.statSync(apkPath);
  if (!stat.isFile() || stat.size < 1000) {
    throw new AppError(
      'Kiosk APK file is invalid. Contact support.',
      503,
      'KIOSK_APK_INVALID'
    );
  }

  sendApk(res, apkPath, stat.size);
});

function sendApk(res, apkPath, size) {
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Length', String(size));
  res.setHeader('Content-Disposition', 'attachment; filename="PunchPay-Kiosk.apk"');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Accel-Buffering', 'no');
  return res.sendFile(apkPath);
}

function pruneApkTickets() {
  const now = Date.now();
  for (const [ticket, row] of apkTickets) {
    if (row.expires <= now) apkTickets.delete(ticket);
  }
}

const createKioskApkLink = asyncHandler(async (req, res) => {
  const release = readKioskRelease();
  if (!release) {
    throw new AppError(
      'Kiosk APK is not available yet. Contact support to publish the tablet app.',
      503,
      'KIOSK_APK_MISSING'
    );
  }
  pruneApkTickets();
  const ticket = crypto.randomBytes(24).toString('hex');
  apkTickets.set(ticket, { expires: Date.now() + APK_TICKET_MS });
  return res.json({
    success: true,
    data: { url: `/api/company/kiosk-apk/file?ticket=${ticket}` },
  });
});

const downloadKioskApkByTicket = asyncHandler(async (req, res) => {
  pruneApkTickets();
  const ticket = String(req.query.ticket || '');
  const row = apkTickets.get(ticket);
  if (!row) {
    throw new AppError('Download link expired. Press download again.', 401, 'KIOSK_APK_LINK_EXPIRED');
  }
  const release = readKioskRelease();
  if (!release) {
    throw new AppError(
      'Kiosk APK is not available yet. Contact support to publish the tablet app.',
      503,
      'KIOSK_APK_MISSING'
    );
  }
  return sendApk(res, release.apkPath, release.size);
});

function readKioskRelease() {
  const apkPath = resolveKioskApkPath();
  if (!fs.existsSync(apkPath)) return null;
  const stat = fs.statSync(apkPath);
  if (!stat.isFile() || stat.size < 1000) return null;

  const metaPath = path.join(path.dirname(apkPath), 'kiosk-version.json');
  let version = null;
  let versionCode = null;
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      version = meta.version ? String(meta.version) : null;
      const code = Number(meta.versionCode);
      versionCode = Number.isFinite(code) ? code : null;
    } catch {
      version = null;
      versionCode = null;
    }
  }

  return {
    version,
    version_code: versionCode,
    size: stat.size,
    apkPath,
  };
}

const getKioskAppRelease = asyncHandler(async (_req, res) => {
  const release = readKioskRelease();
  if (!release) {
    throw new AppError(
      'Kiosk APK is not available yet. Contact support to publish the tablet app.',
      503,
      'KIOSK_APK_MISSING'
    );
  }
  return res.json({
    success: true,
    data: {
      version: release.version,
      version_code: release.version_code,
      size: release.size,
    },
  });
});

const downloadKioskAppRelease = asyncHandler(async (_req, res) => {
  const release = readKioskRelease();
  if (!release) {
    throw new AppError(
      'Kiosk APK is not available yet. Contact support to publish the tablet app.',
      503,
      'KIOSK_APK_MISSING'
    );
  }

  return sendApk(res, release.apkPath, release.size);
});

module.exports = {
  downloadKioskApk,
  createKioskApkLink,
  downloadKioskApkByTicket,
  resolveKioskApkPath,
  getKioskAppRelease,
  downloadKioskAppRelease,
};
