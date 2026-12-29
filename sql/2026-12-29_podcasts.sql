-- Podcasts: shows, episodes, follows and listening positions.
-- Only ADDS things. Safe to run more than once. Nothing is dropped or renamed.
-- Run in the Supabase SQL editor BEFORE deploying the backend for podcasts.

-- 1. Shows. source_type 'rss' = read from the podcast's own feed;
--    'upload' = our own episodes, uploaded through the normal upload flow.
--    status: 'pending' (waiting for an admin) | 'published' | 'hidden'
CREATE TABLE IF NOT EXISTS podcast_shows (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title             TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',        -- cleaned HTML (safe tags only)
  description_text  TEXT NOT NULL DEFAULT '',        -- plain text, for cards and search
  artwork_url       TEXT,                            -- https only
  artwork_file_id   TEXT,                            -- Drive file, for our own shows
  owner_name        TEXT NOT NULL DEFAULT '',
  website_url       TEXT,
  rss_url           TEXT,
  itunes_id         BIGINT,
  category          TEXT NOT NULL CHECK (category IN ('academics', 'tutorials', 'sermons')),
  source_type       TEXT NOT NULL CHECK (source_type IN ('rss', 'upload')),
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'hidden')),
  admin_note        TEXT NOT NULL DEFAULT '',        -- e.g. "may not be the official feed"
  edited_fields     TEXT[] NOT NULL DEFAULT '{}',    -- fields an admin changed: a refresh leaves them alone
  added_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  episode_count     INTEGER NOT NULL DEFAULT 0,      -- playable episodes
  latest_episode_at TIMESTAMPTZ,
  last_refreshed_at TIMESTAMPTZ,
  refresh_error     TEXT,
  feed_etag         TEXT,
  feed_last_modified TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_podcast_shows_rss ON podcast_shows (rss_url) WHERE rss_url IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_podcast_shows_list ON podcast_shows (status, category, latest_episode_at DESC);

-- 2. Episodes. An RSS episode plays straight from the podcast's own server
--    (audio_url, https only). An uploaded episode is a library audio file
--    (resource_id) and plays through the library like any other audio.
CREATE TABLE IF NOT EXISTS podcast_episodes (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  show_id           UUID NOT NULL REFERENCES podcast_shows(id) ON DELETE CASCADE,
  guid              TEXT NOT NULL,
  title             TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',        -- cleaned HTML
  artwork_url       TEXT,
  audio_url         TEXT,
  audio_type        TEXT,
  audio_bytes       BIGINT,
  resource_id       UUID REFERENCES resources(id) ON DELETE CASCADE,
  duration_seconds  INTEGER,
  published_at      TIMESTAMPTZ,
  season            INTEGER,
  episode_number    INTEGER,
  playable          BOOLEAN NOT NULL DEFAULT true,
  unplayable_reason TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (audio_url IS NOT NULL OR resource_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_podcast_episodes_guid ON podcast_episodes (show_id, guid);
CREATE INDEX IF NOT EXISTS idx_podcast_episodes_show ON podcast_episodes (show_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_podcast_episodes_new ON podcast_episodes (published_at DESC) WHERE playable;

-- 3. Who follows which show.
CREATE TABLE IF NOT EXISTS podcast_follows (
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  show_id    UUID NOT NULL REFERENCES podcast_shows(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, show_id)
);

-- 4. Where each person stopped in each episode (for "Continue listening").
CREATE TABLE IF NOT EXISTS podcast_progress (
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  episode_id       UUID NOT NULL REFERENCES podcast_episodes(id) ON DELETE CASCADE,
  position_seconds INTEGER NOT NULL DEFAULT 0,
  duration_seconds INTEGER,
  completed        BOOLEAN NOT NULL DEFAULT false,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, episode_id)
);
CREATE INDEX IF NOT EXISTS idx_podcast_progress_recent ON podcast_progress (user_id, updated_at DESC);
