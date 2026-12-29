-- Hearts on the verse / quote of the day, so everyone sees the same count.
-- Only ADDS things. Safe to run more than once. Nothing is dropped or renamed.
-- Run in the Supabase SQL editor BEFORE deploying the backend for quote likes.
-- (Until it runs, the counts still show, but a tap is only kept on the phone.)

-- One row per person per quote. quote_id looks like '2026-12-30-verse'.
CREATE TABLE IF NOT EXISTS quote_likes (
  quote_id   TEXT NOT NULL CHECK (quote_id ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}-(verse|tip)$'),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (quote_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_quote_likes_quote ON quote_likes (quote_id);

-- Only the library server reads and writes this table.
ALTER TABLE quote_likes ENABLE ROW LEVEL SECURITY;
