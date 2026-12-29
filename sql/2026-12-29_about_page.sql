-- About page: the developer's "file folder" (text and photos, edited by admins).
-- Only ADDS things. Safe to run more than once. Nothing is dropped or renamed.
-- Run in the Supabase SQL editor BEFORE deploying the backend for the About page.

-- 1. The text. One row only (id = 1).
CREATE TABLE IF NOT EXISTS about_profile (
  id            SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  name          TEXT NOT NULL DEFAULT '',
  role          TEXT NOT NULL DEFAULT '',
  bio           TEXT NOT NULL DEFAULT '',
  links         JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{ "label": "...", "url": "https://..." }]
  main_photo_id UUID,
  updated_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Starts with only what the site already said: the name and the portfolio
-- link from the old "Built by" footer. Role and bio are left empty.
INSERT INTO about_profile (id, name, links)
VALUES (1, 'Emeaso Prosper', '[{"label": "Portfolio", "url": "https://emeaso-prosper.vercel.app"}]'::jsonb)
ON CONFLICT (id) DO NOTHING;

-- 2. The photos (stored in the IMG folder on Google Drive).
CREATE TABLE IF NOT EXISTS about_photos (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id     TEXT NOT NULL,                 -- Google Drive file
  mime_type   TEXT NOT NULL DEFAULT 'image/webp',
  caption     TEXT NOT NULL DEFAULT '',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_about_photos_order ON about_photos (sort_order, created_at);
