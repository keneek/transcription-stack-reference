# Hybrid search

This document describes **four retrieval signals**, **four embedding families**, the **`search_content_hybrid`** RPC shape, **privacy and visibility** rules, the **application and MCP** layers, **chunking**, and **indexing**.

---

## Four signals

| Signal        | Mechanism                           | Role                                             |
| ------------- | ----------------------------------- | ------------------------------------------------ |
| **FTS**       | `tsvector` + `ts_rank_cd`           | Lexical matching, stemming, phrase queries       |
| **Semantic**  | **pgvector** cosine similarity      | Meaning and paraphrase                           |
| **Trigram**   | **`pg_trgm`** similarity / distance | Typos, fuzzy tokens, partial matches             |
| **Reranking** | **Jina Reranker v3**                | Cross-encoder style reordering of top candidates |

Raw retrieval uses SQL to fuse the first three; reranking happens **after** the RPC (or a thin wrapper) in the app.

---

## Four embedding models (typical production stack)

| Provider / model                  | Dimensions | Storage type          | Notes                              |
| --------------------------------- | ---------- | --------------------- | ---------------------------------- |
| OpenAI **text-embedding-3-small** | **1536**   | `vector`              | Fast, cheap baseline semantic      |
| OpenAI **text-embedding-3-large** | **3072**   | `halfvec` (or vector) | Stronger semantic signal           |
| **Jina embeddings v4**            | **1024**   | `vector`              | Multimodal-capable line in product |
| **Google Gemini** embeddings      | **3072**   | `halfvec`             | Additional semantic channel        |

Exact column names and types follow your migrations (pgvector `vector` vs `halfvec` for larger dims).

---

## `search_content_hybrid` RPC

### Purpose

Single database entry point that:

1. Accepts **query text** and **multiple query embeddings** (or references).
2. Builds **candidate sets** per signal in **CTEs**.
3. **FULL OUTER JOIN**s candidates so an item can surface if _any_ signal matches.
4. Emits a **weighted `combined_score`** for final ordering before optional reranking.

### Parameters (illustrative)

Document the real signature from `schema/06_search_hybrid_rpc.sql`; typically includes:

- Query embeddings per model (small, large, Jina, Gemini) — may be passed as arrays or separate args depending on SQL wrapper
- `query_text` for FTS and trigram
- `match_count` / limit
- **Weight** coefficients per signal
- **`project_id`** / scope filters
- User / session context for RLS (`auth.uid()`)

### Internal CTEs (conceptual names)

| CTE                       | Contents                                                        |
| ------------------------- | --------------------------------------------------------------- |
| **`semantic_candidates`** | Matches on smaller-dimension semantic index (e.g. OpenAI small) |
| **`large_candidates`**    | Matches on large OpenAI embedding column                        |
| **`gemini_candidates`**   | Matches on Gemini column                                        |
| **`fts_candidates`**      | `tsvector` full-text rank                                       |
| **`trigram_candidates`**  | `pg_trgm` similarity against title/chunk text                   |

The implementation **FULL OUTER JOIN**s these sets on a stable **chunk id** or **(file_id, chunk_index)** key, coalescing scores and applying **weights** to produce **`combined_score`**.

---

## Meeting privacy

Meeting-derived chunks must not leak to users who were not entitled to the session:

```sql
-- Illustrative predicate pattern
file_type != 'meeting'
OR content.can_access_session(ms.id, auth.uid()) IS NOT NULL
```

Here `ms` is joined meeting session metadata for meeting-type files. Adjust to your actual FK from file → session.

---

## Visibility gating

Non-**internal** users are restricted by **`visibility`** (or equivalent) on content:

- **`internal`** — staff-only
- **`project`** — members of the project
- **`public`** — broader project-linked access

Use **`public.is_internal_user()`** (or your single helper) in RPCs and RLS so hybrid search never returns rows the UI would hide.

---

## Application layer

1. **Parallel embedding generation** — For a user query, call OpenAI (small + large), Gemini, and Jina APIs concurrently.
2. **Single RPC** — Pass all vectors + raw query into **`search_content_hybrid`**.
3. **Over-fetch** — Request **~3×** the desired top-K from the RPC to give reranker headroom.
4. **Jina Reranker v3** — Send `(query, candidate_chunk_text)` pairs for the top **N**; replace ordering with reranker scores for the final list.

---

## MCP tool

Agent-facing search mirrors the HTTP path with additions:

- **Project resolution** from tool args (name, id, or context).
- **Relative time windows** (“last week”, “yesterday’s standup”).
- **Speaker filtering** when segments carry speaker metadata.
- **Portal user PII stripping** — strip or redact emails, phone numbers, or internal-only fields per **`iam`** / portal rules even when RLS allows the row.

---

## Chunking strategy

For embedding storage and retrieval:

- **1000 words** per chunk (configurable).
- **200 word overlap** between adjacent chunks to avoid boundary cuts losing context.

Tune per language and document type; meetings may use paragraph boundaries first, then word counts.

---

## Index strategy

| Data       | Index                                                                                               |
| ---------- | --------------------------------------------------------------------------------------------------- |
| Embeddings | **HNSW** (or IVFFlat where appropriate) per vector column — see pgvector docs for `halfvec` support |
| FTS        | **GIN** on `tsvector`                                                                               |
| Trigram    | **GIN** (`gin_trgm_ops`) on text columns used for fuzzy match                                       |

Maintain **ANALYZE** after bulk loads; revisit **HNSW** parameters (`m`, `ef_construction`) for recall vs build time.

---

## Related docs

- [Architecture](./architecture.md) — search in system context
- [Environment variables](./environment-variables.md) — `JINA_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, OpenAI
