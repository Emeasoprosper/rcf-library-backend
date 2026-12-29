-- Study space, phase 1 (part 2): the shared question bank.
-- Run AFTER 2026-12-22_study_phase1_reading.sql.
-- Only ADDS things. Safe to run more than once. Nothing is dropped or renamed.
-- Run in the Supabase SQL editor BEFORE the backend code for phase 1 goes live.

-- 1. Every checked question, shared by all students. Saved once, reused.
--    origin 'past' = a real past question pulled out of a past-question file.
--    origin 'ai'   = written by the AI from a library file (and checked
--                    against that file's text before it was saved).
CREATE TABLE IF NOT EXISTS question_bank (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  course_key         TEXT,                                -- course code without spaces, upper case: 'CSC415'
  course_code        TEXT,                                -- as shown: 'CSC 415'
  topic              TEXT,
  kind               TEXT NOT NULL CHECK (kind IN ('mcq', 'short', 'theory')),
  prompt             TEXT NOT NULL,
  options            JSONB,                               -- multiple choice only
  answer             TEXT NOT NULL,                       -- letter for multiple choice
  explanation        TEXT,
  origin             TEXT NOT NULL CHECK (origin IN ('past', 'ai')),
  source_resource_id UUID REFERENCES resources(id) ON DELETE CASCADE,
  source_page        INTEGER,
  evidence           TEXT,                                -- the words in the file that support it
  difficulty         TEXT,
  prompt_key         TEXT NOT NULL,                       -- fingerprint of the question, to avoid repeats
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'hidden')),
  times_used         INTEGER NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_question_bank_source_prompt ON question_bank (source_resource_id, prompt_key);
CREATE INDEX IF NOT EXISTS idx_question_bank_course ON question_bank (course_key, status, kind);
CREATE INDEX IF NOT EXISTS idx_question_bank_source ON question_bank (source_resource_id, status, source_page);

-- 2. Which past-question files have had their questions pulled out.
--    status: 'done' | 'waiting' (try again at next_try_at) | 'failed'
CREATE TABLE IF NOT EXISTS question_harvest (
  resource_id   UUID PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
  source_sha256 TEXT,
  status        TEXT NOT NULL DEFAULT 'done',
  found         INTEGER NOT NULL DEFAULT 0,
  attempts      INTEGER NOT NULL DEFAULT 0,
  error         TEXT,
  next_try_at   TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Questions inside a student's set remember where they came from.
ALTER TABLE questions ADD COLUMN IF NOT EXISTS bank_question_id   UUID REFERENCES question_bank(id) ON DELETE SET NULL;
ALTER TABLE questions ADD COLUMN IF NOT EXISTS origin             TEXT;     -- 'past' | 'ai'
ALTER TABLE questions ADD COLUMN IF NOT EXISTS source_resource_id UUID REFERENCES resources(id) ON DELETE SET NULL;
ALTER TABLE questions ADD COLUMN IF NOT EXISTS source_page        INTEGER;

ALTER TABLE question_sets ADD COLUMN IF NOT EXISTS course_code TEXT;
ALTER TABLE question_sets ADD COLUMN IF NOT EXISTS topic       TEXT;
ALTER TABLE question_sets ADD COLUMN IF NOT EXISTS qtype       TEXT;        -- 'objective' | 'theory' | 'mixed'

-- 4. "Report question": students flag a wrong or unclear question; admins review.
--    status: 'open' | 'kept' | 'removed'
CREATE TABLE IF NOT EXISTS question_reports (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id      UUID REFERENCES questions(id) ON DELETE SET NULL,
  bank_question_id UUID REFERENCES question_bank(id) ON DELETE CASCADE,
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason           TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'open',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  resolved_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_question_reports_user ON question_reports (question_id, user_id);
CREATE INDEX IF NOT EXISTS idx_question_reports_status ON question_reports (status, created_at DESC);

-- 5. How many AI question requests each student used per day.
CREATE TABLE IF NOT EXISTS ai_usage_user_daily (
  day     DATE NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  count   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id)
);

-- 6. Per-student daily limit for AI-written questions (changeable on the admin page).
INSERT INTO app_settings (key, value, updated_at)
VALUES ('ai_questions_user_daily_limit', '5', now())
ON CONFLICT (key) DO NOTHING;
