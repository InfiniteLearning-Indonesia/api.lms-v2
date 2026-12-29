-- Additive migration: exclude Non-Aktif mentees from Transcript & Certificate release without blocking login.
BEGIN;
ALTER TABLE enrollments
  ADD COLUMN IF NOT EXISTS "documentExcluded" boolean NOT NULL DEFAULT false;
COMMIT;
