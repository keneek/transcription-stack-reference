-- Vector embedding storage for semantic search
-- Each transcript is chunked and embedded with multiple models
-- Requires: CREATE EXTENSION IF NOT EXISTS vector;

CREATE SCHEMA IF NOT EXISTS ai;

CREATE TABLE ai.embeddings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content_type TEXT NOT NULL,     -- 'transcript', 'file', 'image_description'
  content_id UUID NOT NULL,       -- FK to content.transcripts.id or content.files.id
  chunk_index INT DEFAULT 0,
  text_content TEXT,              -- The chunk text (for trigram search)

  -- Multi-model embeddings (different dimensions/providers)
  embedding vector(1536),                -- OpenAI text-embedding-3-small
  embedding_large halfvec(3072),         -- OpenAI text-embedding-3-large
  embedding_multimodal vector(1024),     -- Jina Embeddings v4
  embedding_gemini halfvec(3072),        -- Google Gemini

  project_id UUID,
  user_id UUID,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

-- HNSW indexes for approximate nearest neighbor search
CREATE INDEX idx_embeddings_vector
  ON ai.embeddings USING hnsw (embedding vector_cosine_ops);

CREATE INDEX idx_embeddings_large
  ON ai.embeddings USING hnsw (embedding_large halfvec_cosine_ops)
  WHERE embedding_large IS NOT NULL;

CREATE INDEX idx_embeddings_gemini
  ON ai.embeddings USING hnsw (embedding_gemini halfvec_cosine_ops)
  WHERE embedding_gemini IS NOT NULL;

-- Trigram index for fuzzy text matching
CREATE INDEX idx_embeddings_trgm
  ON ai.embeddings USING GIN (text_content gin_trgm_ops)
  WHERE text_content IS NOT NULL;

CREATE INDEX idx_embeddings_content ON ai.embeddings(content_type, content_id);
CREATE INDEX idx_embeddings_project ON ai.embeddings(project_id) WHERE project_id IS NOT NULL;

ALTER TABLE ai.embeddings ENABLE ROW LEVEL SECURITY;
