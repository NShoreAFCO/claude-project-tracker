-- Migration 0010 (release 0.12.0): the person behind a document, a revision and a deletion, beside the client columns (updated_by and so on).
-- Additive only (nullable columns, no rebuild, no backfill), so the previous Worker version keeps working on this schema.
-- Person ids without a foreign key, like event.person_id: a purged person leaves the id, and readers fall back to the client name.

ALTER TABLE context_doc ADD COLUMN created_by_person_id TEXT;
ALTER TABLE context_doc ADD COLUMN updated_by_person_id TEXT;
ALTER TABLE context_doc ADD COLUMN released_by_person_id TEXT;
ALTER TABLE context_revision ADD COLUMN changed_by_person_id TEXT;
ALTER TABLE project ADD COLUMN deleted_by_person_id TEXT;
ALTER TABLE workpackage ADD COLUMN deleted_by_person_id TEXT;
ALTER TABLE milestone ADD COLUMN deleted_by_person_id TEXT;
ALTER TABLE context_doc ADD COLUMN deleted_by_person_id TEXT;
ALTER TABLE person ADD COLUMN deleted_by_person_id TEXT;
ALTER TABLE risk ADD COLUMN deleted_by_person_id TEXT;
