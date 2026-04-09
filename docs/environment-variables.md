# Environment variables

This document lists **required services**, **core and optional environment variables**, **Lambda** and **edge function** secrets, **Vercel** scheduling, **Supabase extensions**, **schemas**, and how **Deepgram** and **cost** settings relate to configuration.

---

## Required services (overview)

| Service                         | Vendor                                     | Used for                                                |
| ------------------------------- | ------------------------------------------ | ------------------------------------------------------- |
| Live STT                        | [Deepgram](https://deepgram.com)           | Nova-3 WebSocket streaming, token grant                 |
| Batch STT / embeddings (OpenAI) | [OpenAI](https://platform.openai.com)      | Whisper, text embeddings                                |
| Database + Realtime + Edge      | [Supabase](https://supabase.com)           | Postgres, Auth, Realtime, Storage, Edge Functions, pgmq |
| App hosting                     | [Vercel](https://vercel.com)               | Next.js, API routes, cron                               |
| Optional: Gemini embeddings     | [Google AI / Cloud](https://ai.google.dev) | `GOOGLE_GENERATIVE_AI_API_KEY`                          |
| Optional: Jina                  | [Jina AI](https://jina.ai)                 | Multimodal embeddings + Reranker v3                     |
| Optional: heavy video           | [AWS](https://aws.amazon.com)              | Lambda FFmpeg + Whisper pipeline                        |

---

## Core environment variables (Next.js / Vercel)

| Variable                        | Purpose                                                                          |
| ------------------------------- | -------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL`      | Supabase project URL (browser-safe)                                              |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Public anon key for client SDK                                                   |
| `SUPABASE_SERVICE_ROLE_KEY`     | Server-only: bypass RLS for trusted jobs (use minimally per security guidelines) |
| `DEEPGRAM_API_KEY`              | Server-only: mint tokens and **never** ship to the browser                       |
| `OPENAI_API_KEY`                | Whisper, embeddings, summaries                                                   |

---

## Optional search-related variables

| Variable                       | Purpose                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `JINA_API_KEY`                 | Jina embeddings v4 and/or **Reranker v3** — features degrade gracefully if unset |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Gemini embedding generation for hybrid search                                    |

---

## Lambda (video processor)

| Variable              | Purpose                                                                           |
| --------------------- | --------------------------------------------------------------------------------- |
| `VIDEO_PROCESSOR_URL` | HTTPS endpoint for the **AWS Lambda** (or API Gateway) that runs FFmpeg + Whisper |

**Secrets** (not necessarily Vercel env vars) in **AWS Secrets Manager** typically include:

- OpenAI API key
- Source storage credentials (e.g. Dropbox)
- Supabase **service role** or scoped tokens for writing transcripts

The Lambda runtime reads these via the AWS SDK, not from public env in client bundles.

---

## Supabase Edge Functions

Edge functions (Deno) that run Whisper, chunking, and embeddings need their own secrets configured in the Supabase dashboard or CLI:

| Secret                      | Purpose                                                           |
| --------------------------- | ----------------------------------------------------------------- |
| `OPENAI_API_KEY`            | Whisper + embeddings in the edge runtime                          |
| `SUPABASE_URL`              | Project URL                                                       |
| `SUPABASE_SERVICE_ROLE_KEY` | Service role for storage + DB writes from trusted serverless code |

Do not commit these to git; inject at deploy time.

---

## App settings table

Some URLs are **not** hardcoded in env:

- **`edge_function_base_url`** (or similarly named keys) in **`app_settings`** — base URL for `pg_net` / triggers to invoke Edge Functions after deploys or domain changes.

This keeps database-triggered HTTP calls configurable without a migration.

---

## Vercel cron

Configure **`vercel.json`** (or dashboard cron) for maintenance routes, for example:

- **Cleanup** jobs (stale queues, orphaned uploads, session sweep)
- Retry or dead-letter handling

Point cron paths at authenticated **server-only** routes using `CRON_SECRET` or Vercel’s cron verification pattern.

---

## Required Supabase extensions

Enable in the database (migration or dashboard):

| Extension     | Purpose                                              |
| ------------- | ---------------------------------------------------- |
| **`vector`**  | pgvector embeddings                                  |
| **`pg_trgm`** | Trigram similarity for hybrid search                 |
| **`pgmq`**    | Queue tables for file / AI processing                |
| **`pg_net`**  | Async HTTP from Postgres to Edge Functions (if used) |

---

## Database schemas

| Schema        | Contents                                                      |
| ------------- | ------------------------------------------------------------- |
| **`content`** | Meetings, files, transcripts, segments                        |
| **`ai`**      | Embeddings, model references, pricing tables                  |
| **`public`**  | Shared helpers (`is_internal_user`, etc.), some legacy tables |

---

## Deepgram: `app_settings`, not env

Non-secret Deepgram tuning (**model**, **endpointing**, **keyterms**, feature flags) is stored in **`app_settings`** with keys prefixed by **`deepgram_`**. Only **`DEEPGRAM_API_KEY`** lives in environment variables.

This separation allows ops to adjust recognition behavior without redeploying the Next.js app.

---

## Cost tracking

Runtime billing for AI usage does **not** rely on static env vars for per-model prices:

- **`ai_model_pricing`** table holds current **per-unit** costs.
- Triggers or jobs compute spend from **tokens**, **audio seconds**, or **embedding counts** depending on the operation.

Update pricing rows when vendors change rates; avoid scattering magic numbers in env.

---

## Related docs

- [Architecture](./architecture.md)
- [Deepgram live streaming](./deepgram-live-streaming.md)
- [Batch transcription](./batch-transcription.md)
- [Hybrid search](./hybrid-search.md)
