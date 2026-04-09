/**
 * REFERENCE EXCERPT — Annotated copy of a Next.js App Router API route from production.
 * This file documents the pattern; it is not wired into a runnable app here.
 *
 * Hybrid semantic + full-text search with multi-embedding signals and reranking.
 */

/**
 * Hybrid Content Search API
 *
 * Combines full-text search with multi-model vector similarity:
 * 1. Generate query embeddings in parallel (OpenAI, Gemini, Jina)
 * 2. Call search_content_hybrid RPC with all signals
 * 3. Rerank results with Jina Reranker v3
 * 4. Enrich with signed storage URLs and visibility metadata
 *
 * Route: POST /api/content/search
 * Auth: Requires 'search_content' permission
 * Body: { query, projectId?, sourceType?, fileType?, limit?, threshold? }
 */

import { NextRequest } from "next/server";

export async function POST(req: NextRequest) {
  await requirePermission("search_content");

  const {
    query,
    projectId,
    fileType,
    limit = 20,
    threshold = 0.3,
  } = await req.json();

  if (!query || typeof query !== "string") {
    return Response.json({ error: "Query is required" }, { status: 400 });
  }

  // 1. Generate query embeddings in parallel
  let embeddingString: string | undefined;
  let embeddingLargeString: string | undefined;
  let embeddingGeminiString: string | undefined;

  await Promise.all([
    embedTextForSearch(query).then(({ embedding, embeddingLarge }) => {
      embeddingString = JSON.stringify(embedding);
      embeddingLargeString = JSON.stringify(embeddingLarge);
    }),
    geminiEmbedQuery(query)
      .then(({ embedding }) => {
        embeddingGeminiString = JSON.stringify(embedding);
      })
      .catch(() => {}), // Graceful degradation
  ]);

  // 2. Call hybrid search RPC (overfetch 3x for reranking)
  const supabase = await createSupabaseClient();
  const { data: isInternal } = await supabase.rpc("is_internal_user");

  const { data: results, error } = await supabase.rpc("search_content_hybrid", {
    query_text: query,
    query_embedding: embeddingString,
    query_embedding_large: embeddingLargeString,
    query_embedding_gemini: embeddingGeminiString,
    match_threshold: threshold,
    match_count: limit * 3,
    project_filter: projectId || null,
    file_type_filter: fileType || null,
    visibility_filter: isInternal ? undefined : "project",
  });

  if (error) throw error;

  // 3. Rerank with Jina Reranker
  const { results: reranked } = await rerankSearchResults({
    query,
    results: results || [],
    toDocument: (r) =>
      `${r.file_name}: ${r.ai_description || r.transcript_excerpt}`.substring(
        0,
        1000,
      ),
    topN: limit,
  });

  return Response.json({
    results: reranked,
    query,
    metadata: { total: reranked.length, threshold, searchType: "hybrid" },
  });
}
