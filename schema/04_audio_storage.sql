-- Per-participant audio recording storage
-- Each participant records their own audio track (WebM/Opus)
-- Tracks are uploaded after the session ends and can be merged server-side

ALTER TABLE content.meeting_sessions
  ADD COLUMN IF NOT EXISTS audio_storage_path TEXT,
  ADD COLUMN IF NOT EXISTS audio_file_size_bytes BIGINT,
  ADD COLUMN IF NOT EXISTS audio_upload_status TEXT DEFAULT 'none'
    CHECK (audio_upload_status IN ('none', 'pending', 'uploading', 'complete', 'failed')),
  ADD COLUMN IF NOT EXISTS enhanced_audio_path TEXT;

CREATE TABLE IF NOT EXISTS content.session_audio_tracks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES content.meeting_sessions(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id),
  storage_path TEXT NOT NULL,
  file_size_bytes BIGINT,
  upload_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (upload_status IN ('pending', 'uploading', 'complete', 'failed')),
  duration_ms BIGINT,
  started_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(session_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_audio_tracks_session ON content.session_audio_tracks(session_id);

ALTER TABLE content.session_audio_tracks ENABLE ROW LEVEL SECURITY;

-- Private storage bucket for meeting audio (200MB limit per file)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'meeting-audio', 'meeting-audio', false, 209715200,
  ARRAY['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav']
) ON CONFLICT (id) DO NOTHING;
