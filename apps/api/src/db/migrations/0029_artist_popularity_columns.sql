-- Add artist popularity metrics imported from mv_library.db
ALTER TABLE ktv_artists
  ADD COLUMN IF NOT EXISTS popularity_score real NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ai_popularity_score integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS popularity_tier integer NOT NULL DEFAULT 5;

CREATE INDEX IF NOT EXISTS idx_ktv_artists_popularity
  ON ktv_artists (popularity_score DESC, popularity_tier ASC, ai_popularity_score DESC, song_count DESC, name ASC);
