# Transcription Infrastructure Reference

> **This is NOT a working repository.** It is a curated reference package documenting the architecture, key code, and database schema of a production transcription system. Use it as a blueprint for building your own.

## What This System Does

A real-time and batch transcription platform built for a professional services firm. It handles:

1. **Live meeting transcription** — Browser-based speech-to-text via Deepgram WebSocket streaming with speaker diarization
2. **Batch audio/video transcription** — OpenAI Whisper for uploaded files, with an AWS Lambda pipeline for large files that need FFmpeg preprocessing
3. **Hybrid search** — Full-text search (PostgreSQL tsvector) combined with multi-signal vector search (OpenAI, Gemini, Jina embeddings) over transcript text
4. **AI summaries** — Automatic meeting summary generation after transcription completes
5. **MCP tool access** — Model Context Protocol tools that let AI agents search and read transcripts

## Technology Stack

| Layer                | Technology                     | Version/Model                                 | Purpose                                                 |
| -------------------- | ------------------------------ | --------------------------------------------- | ------------------------------------------------------- |
| **Frontend**         | Next.js (App Router)           | 16                                            | React server/client components, API routes              |
| **UI**               | React + Tailwind + ShadCN      | React 19                                      | Transcription UI, session management                    |
| **Live STT**         | Deepgram                       | Nova-3                                        | Real-time WebSocket speech-to-text with diarization     |
| **Batch STT**        | OpenAI Whisper                 | whisper-1                                     | File-based audio/video transcription                    |
| **Database**         | Supabase (PostgreSQL)          | 15+                                           | Tables, RLS, Realtime, pgvector, pgmq                   |
| **Vector Search**    | pgvector                       | 0.7+                                          | Embedding storage and cosine similarity                 |
| **Embeddings**       | OpenAI + Gemini + Jina         | text-embedding-3-small/large, Gemini, Jina v4 | Multi-signal hybrid search                              |
| **Reranking**        | Jina Reranker                  | v3                                            | Result reranking for search quality                     |
| **Hosting**          | Vercel                         | —                                             | Next.js deployment, cron jobs, serverless functions     |
| **Edge Functions**   | Supabase Edge Functions (Deno) | —                                             | AI processing pipeline (summaries, embeddings, Whisper) |
| **Heavy Processing** | AWS Lambda                     | Node.js 20                                    | FFmpeg audio extraction + Whisper for large videos      |
| **Audio Storage**    | Supabase Storage               | —                                             | Private bucket for meeting audio recordings             |
| **Queue**            | pgmq (PostgreSQL)              | —                                             | File processing queue with trigger-based dispatch       |

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────┐
│                         BROWSER CLIENT                              │
│                                                                     │
│  useDeepgramStream ──── WebSocket ────▶ wss://api.deepgram.com     │
│       │                                      │                      │
│       │ onFinalSegment                       │ Deepgram Nova-3      │
│       ▼                                      │ (diarization)        │
│  useTranscriptionSession                     │                      │
│       │                                      ▼                      │
│       │ POST /segments ──────────────▶ transcript_segments table    │
│       │                               (Supabase Realtime ◀──)      │
│       │                                                             │
│       │ POST /sessions/end ──────────▶ Build full transcript text   │
│       │                               Create content.files row      │
│       │                               Create content.transcripts    │
│       │                               Link meeting_sessions.file_id │
└───────┼─────────────────────────────────────────────────────────────┘
        │
        ▼
┌─────────────────────────────────────────────────────────────────────┐
│                    AI PROCESSING PIPELINE                            │
│                                                                     │
│  DB Trigger (queue_file_processing)                                 │
│       │                                                             │
│       ├──▶ pgmq.send('ai_description_generation')                  │
│       │                                                             │
│       ├──▶ net.http_post(edge_function_url)                         │
│       │                                                             │
│       ▼                                                             │
│  process-ai-descriptions (Supabase Edge Function)                   │
│       │                                                             │
│       ├──▶ Skip Whisper (transcript already in DB for meetings)     │
│       ├──▶ Chunk transcript text (1000 words, 200 overlap)          │
│       ├──▶ Generate embeddings → ai.embeddings table                │
│       └──▶ Generate AI summary → ai_descriptions table              │
└─────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────┐
│                    BATCH TRANSCRIPTION PIPELINE                      │
│                                                                     │
│  Uploaded/synced audio/video file                                   │
│       │                                                             │
│       ├──▶ Small files (<25MB): Edge function → Whisper directly    │
│       │                                                             │
│       └──▶ Large files (>25MB): AWS Lambda                          │
│                │                                                    │
│                ├──▶ Download from Dropbox                           │
│                ├──▶ FFmpeg: Extract audio track                     │
│                ├──▶ Whisper: Transcribe audio                       │
│                └──▶ Update Supabase → triggers AI pipeline          │
└─────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────┐
│                    HYBRID SEARCH                                     │
│                                                                     │
│  User query                                                         │
│       │                                                             │
│       ├──▶ OpenAI embeddings (1536d + 3072d)                        │
│       ├──▶ Gemini embeddings (3072d)                                │
│       ├──▶ Jina multimodal embeddings (1024d)                       │
│       │                                                             │
│       ▼                                                             │
│  search_content_hybrid (PostgreSQL RPC)                             │
│       │                                                             │
│       ├──▶ CTE: semantic_matches (vector cosine similarity)         │
│       ├──▶ CTE: fts_matches (tsvector full-text search)             │
│       ├──▶ CTE: trigram_matches (pg_trgm fuzzy matching)            │
│       │                                                             │
│       ▼                                                             │
│  FULL OUTER JOIN → weighted combined_score                          │
│       │                                                             │
│       ▼                                                             │
│  Jina Reranker v3 (top-N refinement)                                │
└─────────────────────────────────────────────────────────────────────┘
```

## Repository Structure

```
├── README.md                     ← You are here
├── docs/
│   ├── architecture.md           ← Detailed data flow and processing pipeline
│   ├── deepgram-live-streaming.md ← Deepgram WebSocket integration guide
│   ├── batch-transcription.md    ← Whisper + Lambda pipeline details
│   ├── hybrid-search.md          ← Multi-signal search architecture
│   └── environment-variables.md  ← Required env vars and services
├── schema/
│   ├── 01_meeting_sessions.sql   ← Core tables: sessions, participants, segments
│   ├── 02_content_transcripts.sql ← Transcript storage with FTS index
│   ├── 03_deepgram_settings.sql  ← Configurable Deepgram settings via app_settings
│   ├── 04_audio_storage.sql      ← Per-participant audio track storage
│   ├── 05_embeddings.sql         ← Vector embedding storage (pgvector)
│   ├── 06_search_hybrid_rpc.sql  ← Hybrid search RPC (FTS + vector + trigram)
│   ├── 07_queue_triggers.sql     ← Trigger-based AI processing queue
│   └── 08_session_access_control.sql ← Session permissions and RLS policies
├── api-routes/
│   ├── deepgram-token.ts         ← Mint short-lived Deepgram browser tokens
│   ├── sessions-create.ts        ← Create meeting session with join code
│   ├── sessions-end.ts           ← End session, build transcript, persist
│   ├── segments-insert.ts        ← Insert live transcript segments
│   ├── rebuild-transcript.ts     ← Rebuild transcript after speaker edits
│   └── content-search.ts         ← Hybrid search API endpoint
├── hooks/
│   ├── useDeepgramStream.ts      ← WebSocket streaming to Deepgram
│   ├── useTranscriptionSession.ts ← Session lifecycle + Supabase Realtime
│   └── useAudioRecorder.ts       ← Audio capture + IndexedDB + upload
├── lib/
│   ├── deepgram-config.ts        ← Config types, URL param builder, defaults
│   ├── transcription-helpers.ts  ← Build transcript text, speaker resolution
│   ├── transcription-utils.ts    ← UI utilities (duration formatting)
│   └── types.ts                  ← Shared TypeScript types
├── components/
│   ├── LiveTranscription.tsx     ← Annotated excerpt of live transcription UI
│   └── SessionLobby.tsx          ← Annotated excerpt of session management UI
├── edge-functions/
│   └── process-ai-descriptions.ts ← Whisper transcription excerpt from edge function
├── mcp-tools/
│   └── transcriptions.ts        ← MCP tools for AI agent transcript access
└── aws-lambda/
    ├── video-processor-index.ts  ← FFmpeg + S3 pipeline entry point
    └── transcribe.ts             ← Whisper helper for Lambda
```

## How to Use This Reference

### If you're building from scratch

1. Read `docs/architecture.md` for the full data flow
2. Set up Supabase and apply the schemas in `schema/` order
3. Implement the API routes following the patterns in `api-routes/`
4. Wire up the client hooks from `hooks/`
5. Set up environment variables per `docs/environment-variables.md`

### If you're feeding this to an AI assistant

Point it at this repo and ask it to:

- Build a transcription system following the architecture in `docs/architecture.md`
- Use the database schema from `schema/` as the foundation
- Follow the API route patterns for the server layer
- Implement the client hooks for the browser layer

### Key patterns to note

- **Token proxying**: The server mints short-lived Deepgram tokens so the browser never sees the API key
- **Realtime sync**: Supabase Realtime pushes new segments to all participants instantly
- **Speaker diarization**: Deepgram assigns speaker IDs; a JSONB structure on the session maps these to names, with merge support for when one person gets multiple IDs
- **Trigger-based processing**: A PostgreSQL trigger fires when transcripts are ready, queuing AI processing without any application-layer orchestration
- **Hybrid search**: Multiple embedding models are queried in parallel, combined with full-text search, then reranked for quality

## External Documentation

- [Deepgram Live Streaming API](https://developers.deepgram.com/docs/getting-started-with-live-streaming-audio)
- [Deepgram Nova-3 Model](https://developers.deepgram.com/docs/nova-3)
- [OpenAI Whisper API](https://platform.openai.com/docs/guides/speech-to-text)
- [Supabase Realtime](https://supabase.com/docs/guides/realtime)
- [Supabase Edge Functions](https://supabase.com/docs/guides/functions)
- [pgvector](https://github.com/pgvector/pgvector)
- [Vercel Functions](https://vercel.com/docs/functions)
- [pgmq](https://github.com/tembo-io/pgmq)

## License

This reference material is shared for educational purposes. The patterns and architecture are freely usable; specific implementation details are adapted from a production system.
