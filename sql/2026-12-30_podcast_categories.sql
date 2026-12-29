-- Podcast categories that admins can add, rename and remove.
-- Safe to run more than once. Run in the Supabase SQL editor BEFORE
-- deploying the backend. Choose "Run and enable RLS" if asked.
--
-- What it does:
-- 1. Adds a podcast_categories table, starting with the three we had.
-- 2. Lifts the old rule on podcast_shows that only allowed those three
--    names. Nothing else on that table changes, and no show is touched.

-- 1. The list of categories.
CREATE TABLE IF NOT EXISTS podcast_categories (
  id          TEXT PRIMARY KEY CHECK (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(id) <= 40),
  label       TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 40),
  icon        TEXT NOT NULL DEFAULT 'podcasts',
  sort_order  INTEGER NOT NULL DEFAULT 100,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO podcast_categories (id, label, icon, sort_order) VALUES
  ('academics', 'Academics', 'school', 10),
  ('tutorials', 'Tutorials', 'lightbulb', 20),
  ('sermons',   'Sermons',   'church', 30)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE podcast_categories ENABLE ROW LEVEL SECURITY;

-- 2. Lift the fixed three-name rule on shows' category.
DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN
    SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
     WHERE rel.relname = 'podcast_shows'
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) ILIKE '%category%'
  LOOP
    EXECUTE format('ALTER TABLE podcast_shows DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
