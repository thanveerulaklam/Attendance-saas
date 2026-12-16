-- YuNet is the face pipeline for every kiosk.
-- Existing mobilefacenet registrations are left in place and are not deleted.

ALTER TABLE branch_kiosk_devices
  ALTER COLUMN face_pipeline SET DEFAULT 'yunet_sface_v2';

UPDATE branch_kiosk_devices
SET face_pipeline = 'yunet_sface_v2',
    updated_at = NOW()
WHERE face_pipeline IS DISTINCT FROM 'yunet_sface_v2';
