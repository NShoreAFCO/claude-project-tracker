-- Migration 0009 (release 0.9.0): review fields and a check-back date on work packages.
-- Additive only (nullable columns, no rebuild), so the previous Worker version keeps working on this schema.

ALTER TABLE workpackage ADD COLUMN reviewer_person_id TEXT;   -- person id, like owner_person_id
ALTER TABLE workpackage ADD COLUMN review_check_md TEXT;      -- what the reviewer checks (Markdown)
ALTER TABLE workpackage ADD COLUMN review_command TEXT;       -- one line to copy; never sent to viewers, never logged
ALTER TABLE workpackage ADD COLUMN waiting_until TEXT;        -- YYYY-MM-DD
