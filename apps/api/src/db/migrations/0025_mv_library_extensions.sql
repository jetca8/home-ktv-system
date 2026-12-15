-- Extend ktv_songs with rich metadata imported from mv_library.db
ALTER TABLE ktv_songs
  ADD COLUMN IF NOT EXISTS sqlite_mv_id integer,
  ADD COLUMN IF NOT EXISTS display_artists text,
  ADD COLUMN IF NOT EXISTS artist_initials text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS language text NOT NULL DEFAULT 'Unknown',
  ADD COLUMN IF NOT EXISTS release_year integer,
  ADD COLUMN IF NOT EXISTS decade text NOT NULL DEFAULT 'Unknown',
  ADD COLUMN IF NOT EXISTS genre text,
  ADD COLUMN IF NOT EXISTS is_chorus smallint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS version_type text NOT NULL DEFAULT 'Official',
  ADD COLUMN IF NOT EXISTS duration_sec integer,
  ADD COLUMN IF NOT EXISTS video_width integer,
  ADD COLUMN IF NOT EXISTS video_height integer,
  ADD COLUMN IF NOT EXISTS video_codec text,
  ADD COLUMN IF NOT EXISTS resolution_label text NOT NULL DEFAULT 'SD',
  ADD COLUMN IF NOT EXISTS audio_tracks_count smallint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS vocal_track_idx smallint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS accompaniment_track_idx smallint,
  ADD COLUMN IF NOT EXISTS quality_score real NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ktv_songs_sqlite_mv_id
  ON ktv_songs (sqlite_mv_id)
  WHERE sqlite_mv_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ktv_songs_artist_initials_gin
  ON ktv_songs USING GIN (artist_initials);

CREATE INDEX IF NOT EXISTS idx_ktv_songs_lang_decade
  ON ktv_songs (language, decade)
  WHERE missing_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ktv_songs_chorus_ktv
  ON ktv_songs (is_chorus, audio_tracks_count)
  WHERE missing_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ktv_songs_resolution
  ON ktv_songs (resolution_label)
  WHERE missing_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ktv_songs_title_initials_prefix
  ON ktv_songs (lower(title_initials) text_pattern_ops)
  WHERE missing_at IS NULL;

-- Canonical artists directory synced from mv_library.db
CREATE TABLE IF NOT EXISTS ktv_artists (
  id integer PRIMARY KEY,
  name text NOT NULL UNIQUE,
  normalized_name text NOT NULL,
  pinyin_initial text NOT NULL DEFAULT '#',
  pinyin_short text NOT NULL DEFAULT '',
  region text,
  artist_type text,
  song_count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ktv_artists_initial
  ON ktv_artists (pinyin_initial, song_count DESC);

CREATE INDEX IF NOT EXISTS idx_ktv_artists_pinyin_short
  ON ktv_artists (lower(pinyin_short) text_pattern_ops);

-- Room-level global default vocal mode toggle (instrumental or original)
ALTER TABLE rooms
  ADD COLUMN IF NOT EXISTS default_vocal_mode text NOT NULL DEFAULT 'instrumental';
