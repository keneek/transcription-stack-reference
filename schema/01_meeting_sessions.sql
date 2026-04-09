-- Core tables for live meeting transcription
-- Supports multi-user sessions with real-time segment streaming

CREATE SCHEMA IF NOT EXISTS content;

CREATE TABLE content.meeting_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES public.projects(id) ON DELETE SET NULL,
  title TEXT,
  join_code TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL DEFAULT 'team' CHECK (mode IN ('team', 'solo')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  created_by UUID NOT NULL REFERENCES public.users(id),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  last_segment_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}',
  file_id UUID REFERENCES content.files(id) ON DELETE SET NULL,
  speaker_names JSONB DEFAULT '{}',
  visibility TEXT DEFAULT 'internal' CHECK (visibility IN ('internal', 'project', 'public')),
  system_audio_user_id UUID,
  audio_storage_path TEXT,
  enhanced_audio_path TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE content.session_participants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES content.meeting_sessions(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  left_at TIMESTAMPTZ,
  is_recording BOOLEAN NOT NULL DEFAULT true,
  UNIQUE(session_id, user_id)
);

CREATE TABLE content.transcript_segments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES content.meeting_sessions(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id),
  segment_text TEXT NOT NULL,
  spoken_at TIMESTAMPTZ NOT NULL,
  duration_ms INT,
  sequence_num INT NOT NULL,
  deepgram_speaker INT,
  confidence REAL,
  words JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Indexes
CREATE INDEX idx_meeting_sessions_project ON content.meeting_sessions(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_meeting_sessions_status ON content.meeting_sessions(status) WHERE status = 'active';
CREATE INDEX idx_meeting_sessions_created_by ON content.meeting_sessions(created_by);
CREATE INDEX idx_session_participants_session ON content.session_participants(session_id);
CREATE INDEX idx_session_participants_user ON content.session_participants(user_id);
CREATE INDEX idx_segments_session_spoken ON content.transcript_segments(session_id, spoken_at);
CREATE INDEX idx_segments_session_user ON content.transcript_segments(session_id, user_id);

-- Enable Supabase Realtime for live segment streaming
ALTER PUBLICATION supabase_realtime ADD TABLE content.transcript_segments;
ALTER PUBLICATION supabase_realtime ADD TABLE content.meeting_sessions;

-- Enable Row Level Security
ALTER TABLE content.meeting_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE content.session_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE content.transcript_segments ENABLE ROW LEVEL SECURITY;

-- Auto-update last_segment_at when a new segment is inserted
CREATE OR REPLACE FUNCTION content.update_last_segment_at()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  UPDATE content.meeting_sessions
  SET last_segment_at = NEW.created_at
  WHERE id = NEW.session_id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_update_last_segment_at
  AFTER INSERT ON content.transcript_segments
  FOR EACH ROW
  EXECUTE FUNCTION content.update_last_segment_at();
