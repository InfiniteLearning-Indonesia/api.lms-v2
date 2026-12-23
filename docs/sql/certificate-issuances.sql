-- Review and apply separately, before deploying the backend. No backfill.
BEGIN;
CREATE TABLE certificate_issuances (
  "batchId" uuid NOT NULL REFERENCES batches(id),
  "programId" uuid NOT NULL REFERENCES programs(id),
  "studentId" uuid NOT NULL REFERENCES users(id),
  kind varchar(9) NOT NULL CHECK (kind IN ('kelulusan', 'magang')),
  "draftNumber" varchar(128) COLLATE "C" CHECK ("draftNumber" <> ''),
  "officialNumber" varchar(128) COLLATE "C" CHECK ("officialNumber" <> ''),
  "draftVersion" integer NOT NULL CHECK ("draftVersion" > 0),
  publication jsonb,
  PRIMARY KEY ("batchId", "programId", "studentId", kind),
  CONSTRAINT certificate_number_scope_unique UNIQUE ("batchId", "programId", kind, "officialNumber")
);
COMMIT;
