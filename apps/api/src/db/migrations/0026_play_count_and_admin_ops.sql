-- Track whether a queue entry has already triggered the 60s qualified play count
ALTER TABLE queue_entries
  ADD COLUMN IF NOT EXISTS play_counted_at timestamptz;

-- Async FFmpeg physical audio-track swap job table
CREATE TABLE IF NOT EXISTS admin_track_swap_jobs (
  id text PRIMARY KEY,
  song_id text NOT NULL REFERENCES ktv_songs(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('queued', 'waiting_playback', 'running', 'completed', 'failed')),
  source_path text NOT NULL,
  output_path text,
  remuxed_to_mkv boolean NOT NULL DEFAULT false,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_track_swap_jobs_status
  ON admin_track_swap_jobs (status, created_at DESC);
