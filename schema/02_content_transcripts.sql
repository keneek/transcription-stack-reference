-- Full transcript storage with built-in full-text search
-- Transcripts are linked to content.files and used for both meetings and uploaded audio/video

CREATE TABLE content.transcripts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id UUID REFERENCES content.files(id) ON DELETE CASCADE NOT NULL,
  transcript_text TEXT NOT NULL,
  extraction_method TEXT NOT NULL,  -- 'whisper-1', 'deepgram-nova-3', 'ffmpeg-whisper'
  word_count INT,
  language TEXT DEFAULT 'en',
  duration_seconds INT,
  model_used TEXT,
  cost_cents NUMERIC(10,4),
  total_chunks INT DEFAULT 1 NOT NULL,
  chunk_size_words INT DEFAULT 1000 NOT NULL,
  overlap_words INT DEFAULT 200 NOT NULL,

  -- Auto-generated full-text search index
  fts tsvector GENERATED ALWAYS AS (
    to_tsvector('english', COALESCE(transcript_text, ''))
  ) STORED,

  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

CREATE INDEX idx_transcripts_file ON content.transcripts(file_id);
CREATE INDEX idx_transcripts_fts ON content.transcripts USING GIN(fts);

ALTER TABLE content.transcripts ENABLE ROW LEVEL SECURITY;
