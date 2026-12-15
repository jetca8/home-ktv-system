ALTER TABLE rooms
  ADD COLUMN IF NOT EXISTS default_vocal_mode TEXT NOT NULL DEFAULT 'instrumental'
  CHECK (default_vocal_mode IN ('original', 'instrumental'));
