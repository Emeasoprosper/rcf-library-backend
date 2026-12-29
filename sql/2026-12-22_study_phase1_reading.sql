-- Study space, phase 1: AI reading and question bank.
-- Only ADDS things. Safe to run more than once. Nothing is dropped or renamed.
-- Run in the Supabase SQL editor BEFORE the backend code for phase 1 goes live.

-- 1. The text of each library file, one row per page. Reused by every
--    feature; a file is read again only when its fingerprint changes.
CREATE TABLE IF NOT EXISTS resource_pages (
  resource_id UUID NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  page        INTEGER NOT NULL CHECK (page >= 1),
  text        TEXT NOT NULL DEFAULT '',
  method      TEXT NOT NULL DEFAULT 'code',          -- 'code' (normal PDF) | 'ai' (scanned / handwriting / image)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (resource_id, page)
);

-- 2. resource_text (already exists) becomes the reading queue too.
--    status: 'ready' | 'queued' (waiting for AI reading) | 'reading' |
--            'needs_ocr' (old value, treated like 'queued') |
--            'unsupported' | 'failed'
ALTER TABLE resource_text ADD COLUMN IF NOT EXISTS source_sha256 TEXT;          -- fingerprint of the file that was read
ALTER TABLE resource_text ADD COLUMN IF NOT EXISTS method        TEXT;          -- 'code' | 'ai'
ALTER TABLE resource_text ADD COLUMN IF NOT EXISTS attempts      INTEGER NOT NULL DEFAULT 0;
ALTER TABLE resource_text ADD COLUMN IF NOT EXISTS next_try_at   TIMESTAMPTZ;
ALTER TABLE resource_text ADD COLUMN IF NOT EXISTS queued_at     TIMESTAMPTZ;
ALTER TABLE resource_text ADD COLUMN IF NOT EXISTS updated_at    TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS idx_resource_text_queue ON resource_text (status, next_try_at, queued_at);

-- The file fingerprint on resources (the app already adds this column by
-- itself; repeated here so the database is complete without the app).
ALTER TABLE resources ADD COLUMN IF NOT EXISTS file_sha256 TEXT;

-- 3. How many AI requests were used per day, so the free tier is never
--    exceeded. kind: 'ocr' (AI reading) | 'questions' (question sets).
CREATE TABLE IF NOT EXISTS ai_usage_daily (
  day   DATE NOT NULL,
  kind  TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind)
);

-- 4. The daily limit for AI reading, changeable from the admin page.
INSERT INTO app_settings (key, value, updated_at)
VALUES ('ai_reading_daily_limit', '60', now())
ON CONFLICT (key) DO NOTHING;
