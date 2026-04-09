-- Hybrid search: combines full-text search + multi-model vector similarity
-- Called from both the web API and MCP tools
-- SECURITY DEFINER ensures meeting privacy is enforced

CREATE OR REPLACE FUNCTION public.search_content_hybrid(
  query_text text,
  query_embedding text DEFAULT NULL,           -- OpenAI small (1536d) JSON string
  match_threshold double precision DEFAULT 0.3,
  match_count integer DEFAULT 20,
  project_filter uuid DEFAULT NULL,
  file_type_filter text DEFAULT NULL,
  session_id_filter uuid DEFAULT NULL,
  visibility_filter text DEFAULT NULL,
  query_embedding_large text DEFAULT NULL,     -- OpenAI large (3072d)
  query_embedding_multimodal text DEFAULT NULL, -- Jina (1024d)
  query_embedding_gemini text DEFAULT NULL      -- Gemini (3072d)
)
RETURNS TABLE(
  id uuid, content_type text, content_id uuid, chunk_index integer,
  similarity double precision, text_rank real, combined_score real,
  file_id uuid, file_name text, file_type text,
  transcript_excerpt text, ai_description text,
  project_id uuid, project_name text,
  session_id uuid, session_title text,
  created_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'ai', 'content'
AS $$
DECLARE
  v_embedding vector(1536);
  v_embedding_large halfvec(3072);
  v_embedding_gemini halfvec(3072);
  v_tsquery tsquery;
BEGIN
  -- Parse query for FTS
  BEGIN
    v_tsquery := websearch_to_tsquery('english', query_text);
  EXCEPTION WHEN OTHERS THEN
    v_tsquery := plainto_tsquery('english', query_text);
  END;

  -- Parse embedding vectors from JSON strings
  IF query_embedding IS NOT NULL THEN
    v_embedding := query_embedding::vector(1536);
  END IF;
  IF query_embedding_large IS NOT NULL THEN
    v_embedding_large := query_embedding_large::halfvec(3072);
  END IF;
  IF query_embedding_gemini IS NOT NULL THEN
    v_embedding_gemini := query_embedding_gemini::halfvec(3072);
  END IF;

  RETURN QUERY
  WITH
  -- Signal 1: Semantic similarity (OpenAI small)
  semantic_candidates AS (
    SELECT e.id, (1 - (e.embedding <=> v_embedding)) AS sim
    FROM ai.embeddings e
    WHERE v_embedding IS NOT NULL
      AND (1 - (e.embedding <=> v_embedding)) > match_threshold
      AND (project_filter IS NULL OR e.project_id = project_filter)
    ORDER BY e.embedding <=> v_embedding
    LIMIT match_count * 5
  ),
  -- Signal 2: Semantic similarity (OpenAI large)
  large_candidates AS (
    SELECT e.id, (1 - (e.embedding_large <=> v_embedding_large)) AS sim
    FROM ai.embeddings e
    WHERE v_embedding_large IS NOT NULL
      AND e.embedding_large IS NOT NULL
      AND (project_filter IS NULL OR e.project_id = project_filter)
    ORDER BY e.embedding_large <=> v_embedding_large
    LIMIT match_count * 3
  ),
  -- Signal 3: Semantic similarity (Gemini)
  gemini_candidates AS (
    SELECT e.id, (1 - (e.embedding_gemini <=> v_embedding_gemini)) AS sim
    FROM ai.embeddings e
    WHERE v_embedding_gemini IS NOT NULL
      AND e.embedding_gemini IS NOT NULL
      AND (project_filter IS NULL OR e.project_id = project_filter)
    ORDER BY e.embedding_gemini <=> v_embedding_gemini
    LIMIT match_count * 3
  ),
  -- Signal 4: Full-text search
  fts_candidates AS (
    SELECT e.id,
      ts_rank_cd(t.fts, v_tsquery) AS rank
    FROM ai.embeddings e
    JOIN content.transcripts t ON e.content_type = 'transcript' AND e.content_id = t.id
    WHERE t.fts @@ v_tsquery
      AND (project_filter IS NULL OR e.project_id = project_filter)
  ),
  -- Combine all signals with FULL OUTER JOIN
  combined AS (
    SELECT
      COALESCE(sc.id, lc.id, gc.id, fc.id) AS id,
      COALESCE(sc.sim, 0) AS sem_score,
      COALESCE(lc.sim, 0) AS large_score,
      COALESCE(gc.sim, 0) AS gemini_score,
      COALESCE(fc.rank, 0) AS fts_score
    FROM semantic_candidates sc
    FULL OUTER JOIN large_candidates lc ON sc.id = lc.id
    FULL OUTER JOIN gemini_candidates gc ON COALESCE(sc.id, lc.id) = gc.id
    FULL OUTER JOIN fts_candidates fc ON COALESCE(sc.id, lc.id, gc.id) = fc.id
  )
  SELECT
    c.id,
    e.content_type,
    e.content_id,
    e.chunk_index,
    c.sem_score AS similarity,
    c.fts_score AS text_rank,
    -- Weighted combination of all signals
    (c.sem_score * 0.35 + c.fts_score * 0.30 + c.large_score * 0.20
     + c.gemini_score * 0.15)::real AS combined_score,
    f.id AS file_id,
    f.file_name,
    f.file_type::text,
    SUBSTRING(t.transcript_text, 1, 500) AS transcript_excerpt,
    ad.description AS ai_description,
    e.project_id,
    p.name::text AS project_name,
    ms.id AS session_id,
    ms.title AS session_title,
    e.created_at
  FROM combined c
  JOIN ai.embeddings e ON e.id = c.id
  LEFT JOIN content.transcripts t ON e.content_type = 'transcript' AND e.content_id = t.id
  LEFT JOIN content.files f ON
    (e.content_type IN ('file', 'image_description') AND e.content_id = f.id)
    OR (e.content_type = 'transcript' AND t.file_id = f.id)
  LEFT JOIN ai_descriptions ad ON ad.entity_id = f.id
  LEFT JOIN content.meeting_sessions ms ON f.file_type = 'meeting' AND ms.file_id = f.id
  LEFT JOIN public.projects p ON e.project_id = p.id
  WHERE
    f.id IS NOT NULL
    AND (file_type_filter IS NULL OR f.file_type::text = file_type_filter)
    AND (session_id_filter IS NULL OR ms.id = session_id_filter)
    -- Meeting privacy: only accessible sessions
    AND (f.file_type != 'meeting'
         OR content.can_access_session(ms.id, auth.uid()) IS NOT NULL)
    -- Visibility gating for external users
    AND (visibility_filter IS NULL OR f.visibility != 'internal')
  ORDER BY combined_score DESC
  LIMIT match_count;
END;
$$;
