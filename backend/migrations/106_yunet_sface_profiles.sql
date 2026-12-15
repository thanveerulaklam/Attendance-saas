-- YuNet + existing SFace registrations live beside the current enrollment row.
-- The old employee_face_enrollments row is not updated or deleted.

ALTER TABLE branch_kiosk_devices
  ADD COLUMN IF NOT EXISTS face_pipeline VARCHAR(32) NOT NULL DEFAULT 'mlkit_sface_v1';

ALTER TABLE branch_kiosk_devices
  DROP CONSTRAINT IF EXISTS branch_kiosk_devices_face_pipeline_check;

ALTER TABLE branch_kiosk_devices
  ADD CONSTRAINT branch_kiosk_devices_face_pipeline_check
  CHECK (face_pipeline IN ('mlkit_sface_v1', 'yunet_sface_v2'));

CREATE TABLE IF NOT EXISTS employee_face_profiles (
  id                   BIGSERIAL PRIMARY KEY,
  company_id           BIGINT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id          BIGINT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  recognition_model    VARCHAR(64) NOT NULL,
  embedding_dimension  INTEGER NOT NULL,
  embeddings           JSONB NOT NULL,
  enrolled_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  enrolled_by          BIGINT REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (employee_id, recognition_model)
);

CREATE INDEX IF NOT EXISTS idx_employee_face_profiles_company
  ON employee_face_profiles (company_id, recognition_model);

CREATE TABLE IF NOT EXISTS kiosk_punch_events (
  id               BIGSERIAL PRIMARY KEY,
  company_id       BIGINT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kiosk_id         BIGINT NOT NULL REFERENCES branch_kiosk_devices(id) ON DELETE CASCADE,
  client_event_id  VARCHAR(64) NOT NULL,
  employee_id      BIGINT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, client_event_id)
);
