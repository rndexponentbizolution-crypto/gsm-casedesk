-- Google Drive filing
ALTER TABLE "Ticket" ADD COLUMN "driveFolderId" TEXT;
ALTER TABLE "Attachment" ADD COLUMN "filedAt" TIMESTAMP(3);
CREATE INDEX "Attachment_filedAt_idx" ON "Attachment"("filedAt");

-- Hourly audit log copies to Google Drive
CREATE TABLE "AuditExport" (
    "id" TEXT NOT NULL,
    "firstCreatedAt" TIMESTAMP(3) NOT NULL,
    "throughCreatedAt" TIMESTAMP(3) NOT NULL,
    "throughId" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "lastHash" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "driveFileId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditExport_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AuditExport_throughCreatedAt_idx" ON "AuditExport"("throughCreatedAt");

-- The audit log is append-only in the database itself, whoever connects: rows of
-- AuditEvent, AuditCheckpoint and AuditExport can never be updated, and only the
-- retention job may delete audit events (oldest first, leaving a checkpoint), by
-- setting casedesk.audit_purge for its own transaction.
-- A database superuser (never the case for CaseDesk on Supabase) can set
-- casedesk.audit_unlock: the tests use it to clear data and simulate tampering.
-- Superusers can drop triggers anyway; the hash chain and the Drive copies are what
-- reveal changes made by someone with that power.
CREATE FUNCTION casedesk_audit_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'AuditEvent'
     AND current_setting('casedesk.audit_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  IF current_setting('casedesk.audit_unlock', true) = 'on'
     AND (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  RAISE EXCEPTION 'The audit log is append-only: % on "%" is not allowed', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AuditEvent_append_only" BEFORE UPDATE OR DELETE ON "AuditEvent"
  FOR EACH ROW EXECUTE FUNCTION casedesk_audit_append_only();
CREATE TRIGGER "AuditEvent_no_truncate" BEFORE TRUNCATE ON "AuditEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION casedesk_audit_append_only();
CREATE TRIGGER "AuditCheckpoint_append_only" BEFORE UPDATE OR DELETE ON "AuditCheckpoint"
  FOR EACH ROW EXECUTE FUNCTION casedesk_audit_append_only();
CREATE TRIGGER "AuditCheckpoint_no_truncate" BEFORE TRUNCATE ON "AuditCheckpoint"
  FOR EACH STATEMENT EXECUTE FUNCTION casedesk_audit_append_only();
CREATE TRIGGER "AuditExport_append_only" BEFORE UPDATE OR DELETE ON "AuditExport"
  FOR EACH ROW EXECUTE FUNCTION casedesk_audit_append_only();
CREATE TRIGGER "AuditExport_no_truncate" BEFORE TRUNCATE ON "AuditExport"
  FOR EACH STATEMENT EXECUTE FUNCTION casedesk_audit_append_only();

-- Supabase publishes the public schema through its Data API. Row level security with
-- no policies shuts that door on every CaseDesk table; CaseDesk itself connects as
-- the tables' owner, which row level security does not apply to. Harmless elsewhere.
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = current_schema() LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;
