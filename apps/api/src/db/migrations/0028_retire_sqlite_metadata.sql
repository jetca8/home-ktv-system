-- Lossless metadata columns for retiring mv_library.db (SQLite) into PostgreSQL
ALTER TABLE ktv_songs
  ADD COLUMN IF NOT EXISTS album TEXT,
  ADD COLUMN IF NOT EXISTS release_date TEXT,
  ADD COLUMN IF NOT EXISTS file_hash TEXT,
  ADD COLUMN IF NOT EXISTS rating SMALLINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_ktv_songs_file_hash
  ON ktv_songs (file_hash)
  WHERE file_hash IS NOT NULL AND missing_at IS NULL;

CREATE TABLE IF NOT EXISTS ktv_artists (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  pinyin_initial TEXT NOT NULL DEFAULT '#',
  pinyin_short TEXT NOT NULL DEFAULT '',
  region TEXT,
  artist_type TEXT,
  song_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ktv_artists_normalized_name
  ON ktv_artists (normalized_name);

CREATE INDEX IF NOT EXISTS idx_ktv_artists_pinyin_initial
  ON ktv_artists (pinyin_initial);

CREATE INDEX IF NOT EXISTS idx_ktv_artists_pinyin_short
  ON ktv_artists (pinyin_short);

-- Ensure ktv_artists.id auto-generates IDs for future PG-only inserts after retiring SQLite
DO $$
DECLARE
  col_type TEXT;
  col_default TEXT;
  col_identity TEXT;
  max_id BIGINT;
BEGIN
  SELECT data_type, column_default, is_identity
    INTO col_type, col_default, col_identity
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'ktv_artists'
    AND column_name = 'id';

  IF col_type IN ('smallint', 'integer', 'bigint')
     AND col_default IS NULL
     AND COALESCE(col_identity, 'NO') = 'NO' THEN
    CREATE SEQUENCE IF NOT EXISTS ktv_artists_id_seq;
    ALTER SEQUENCE ktv_artists_id_seq OWNED BY ktv_artists.id;
    ALTER TABLE ktv_artists ALTER COLUMN id SET DEFAULT nextval('ktv_artists_id_seq');
    SELECT COALESCE(MAX(id), 0) INTO max_id FROM ktv_artists;
    PERFORM setval('ktv_artists_id_seq', GREATEST(max_id, 1), max_id > 0);
  END IF;
END $$;
