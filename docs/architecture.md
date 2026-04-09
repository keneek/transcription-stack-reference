# Architecture

This document describes the production transcription system: data model, live and batch processing pipelines, hybrid search, realtime behavior, speaker diarization, and browser audio capture.

## Technology roles

| Component           | Role                                                                       |
| ------------------- | -------------------------------------------------------------------------- |
| **Deepgram Nova-3** | Live WebSocket speech-to-text with diarization                             |
| **OpenAI Whisper**  | Batch transcription for uploaded audio/video                               |
| **Supabase**        | PostgreSQL (including pgvector), Row Level Security, Realtime, pgmq queues |
| **Vercel**          | Next.js hosting, API routes, cron jobs                                     |
| **AWS Lambda**      | Large-video path: FFmpeg extraction + Whisper                              |

---

## Data model

Core tables live primarily in the `content` schema; vectors and model metadata use `ai`; some shared objects remain under `public`.

### `content.meeting_sessions`

Represents a live transcription session (room).

**Key columns (illustrative):**

| Column                   | Purpose                                                                       |
| ------------------------ | ----------------------------------------------------------------------------- |
| `id`                     | Primary key (UUID)                                                            |
| `created_by` / host user | Session creator (used for `__host` in speaker map)                            |
| `join_code` / visibility | Lobby and access control                                                      |
| `speaker_names`          | JSONB diarization map (see [Speaker diarization](#speaker-diarization-model)) |
| `file_id`                | After end-of-session, links to `content.files` for the persisted artifact     |
| `last_segment_at`        | Updated when segments arrive (activity / sync signals)                        |
| `ended_at`               | Session closure timestamp                                                     |

### `content.session_participants`

Who joined which session and how they are represented in the UI.

**Key columns:** `session_id`, `user_id`, join metadata, optional display overrides.

### `content.transcript_segments`

Append-only rows for live STT: one row per finalized (or optionally interim-handled) utterance.

**Key columns:**

| Column                | Purpose                                      |
| --------------------- | -------------------------------------------- |
| `session_id`          | FK to `meeting_sessions`                     |
| `speaker_id`          | Numeric/string speaker index from Deepgram   |
| `text`                | Segment text                                 |
| `start_ms` / `end_ms` | Timing relative to session                   |
| `is_final`            | Distinguishes committed vs interim if stored |
| `created_at`          | Ordering and audit                           |

Realtime subscriptions typically filter on `session_id` and order by time.

### `content.files`

First-class file records for anything that can be transcribed or searched (uploads, synced files, **and** meeting exports).

**Key columns:** `id`, `project_id` (if applicable), `storage_path`, `mime_type`, `size_bytes`, `file_type` (e.g. meeting vs upload), processing status flags, linkage to external sources (e.g. Dropbox).

### `content.transcripts`

Canonical transcript text and metadata for a file.

**Key columns:**

| Column                   | Purpose                                                      |
| ------------------------ | ------------------------------------------------------------ |
| `file_id`                | FK to `content.files`                                        |
| `text` / structured body | Full transcript (often built by `buildTranscriptText()`)     |
| `duration_seconds`       | From Whisper `verbose_json` or derived for meetings          |
| `language`               | e.g. `en`                                                    |
| Processing flags         | e.g. `needs_summary_only` after Lambda path updates metadata |

Database triggers on transcript/file state drive downstream queues (see pipelines below).

### `ai.embeddings`

Chunk-level vectors for semantic search (and hybrid scoring).

**Key columns:** `id`, `file_id` or chunk foreign key, `content` chunk text, embedding column(s) per model (`vector` / `halfvec` depending on dimension), model identifier, chunk index, optional metadata for provenance.

---

## Live meeting pipeline

End-to-end flow from “Start session” to searchable, summarized content.

1. **User starts session**  
   Client creates or joins a `meeting_sessions` row; participants join `session_participants`.

2. **`useDeepgramStream` opens WebSocket**  
   Browser obtains a short-lived Deepgram token from the server, then connects to Deepgram’s live listen endpoint with Nova-3 and diarization parameters (see [deepgram-live-streaming.md](./deepgram-live-streaming.md)).

3. **Segments posted to API**  
   On each **final** result, the client calls `sendSegment()` → `POST /api/transcriptions/segments` (or equivalent) with speaker, text, and timing.

4. **Stored in DB**  
   Rows inserted into `content.transcript_segments`. Triggers may update `meeting_sessions.last_segment_at`.

5. **Supabase Realtime**  
   Subscribers on `transcript_segments` (and optionally `meeting_sessions`) receive `postgres_changes` so all participants see the live transcript without polling.

6. **Session ends**  
   Host or system ends the session; the app runs **`buildTranscriptText()`** to produce a formatted transcript string (speaker labels, paragraphs, timestamps as designed).

7. **Persist artifact**  
   Creates or updates **`content.files`** (e.g. `file_type` indicating a meeting export) and **`content.transcripts`** with the full text and duration.

8. **Downstream AI pipeline**  
   A DB **trigger** (e.g. `queue_file_processing`) reacts to “transcript ready” state:
   - Enqueues work via **pgmq** (e.g. `ai_description_generation` queue)
   - May invoke **Supabase Edge Function** (`process-ai-descriptions` or similarly named) via `pg_net` HTTP or queue consumer

   The edge function typically:
   - **Chunks** text (e.g. 1000 words, 200 word overlap)
   - **Generates embeddings** → `ai.embeddings`
   - **Generates AI summary** → stored in an AI descriptions / summary table tied to the file

For meetings, Whisper is usually **skipped** because the transcript already exists; the pipeline focuses on chunking, embeddings, and summary.

---

## Batch transcription pipeline

For uploaded or synced files (not live WebSocket).

### Small files (edge path)

- **Condition:** Under size threshold (e.g. **&lt; 25MB**) and **Whisper-compatible** container/format so the API accepts the blob directly.
- **Flow:** `content.files` row in pending/processing → **trigger** → **pgmq** → **edge function** downloads file → **`openai.audio.transcriptions.create`** with `whisper-1`, `language`, **`response_format: 'verbose_json'`** → transcript text + segment timing stored → same chunking / embedding / summary path as live (or `needs_summary_only` on subsequent passes).

### Large or transcoded files (Lambda path)

- **Condition:** Over size limit **or** format requires **FFmpeg** (e.g. video containers not directly supported by Whisper).
- **Flow:** Edge handler or router delegates to **`VIDEO_PROCESSOR_URL`** (AWS Lambda): download from source (e.g. **Dropbox**), **FFmpeg** extracts audio, **Whisper** transcribes, writes back to **`content.files` / `content.transcripts`** and metadata.
- **Second-phase trigger:** Update sets something like **`needs_summary_only`** so the next trigger run **does not** re-transcribe but runs **embedding + summary** only.

Details: [batch-transcription.md](./batch-transcription.md).

---

## Search flow (high level)

1. **Query** from UI, API, or MCP tool.
2. **Parallel embedding generation** — query embedded with multiple models (e.g. OpenAI small/large, Gemini, Jina) per product configuration.
3. **`search_content_hybrid` RPC** — combines:
   - **Semantic** (pgvector cosine)
   - **FTS** (`tsvector` / `ts_rank_cd`)
   - **Trigram** (`pg_trgm`) via CTEs  
     Full **FULL OUTER JOIN** with **weighted `combined_score`** across signals.
4. **Over-fetch** then **Jina Reranker** on the top candidate set for final ordering.

Deep dive: [hybrid-search.md](./hybrid-search.md).

---

## Realtime architecture

| Mechanism                                       | Use                                                                                                                         |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **`postgres_changes`** on `transcript_segments` | Live transcript lines for everyone in the session                                                                           |
| **`postgres_changes`** on `meeting_sessions`    | Session status, lobby, or metadata updates                                                                                  |
| **Broadcast channel** (Supabase Realtime)       | Ephemeral UI signals such as **who is speaking** / speaking indicators without persisting every animation frame to Postgres |

Clients subscribe with the session id and user JWT; RLS ensures participants only see authorized rows.

---

## Speaker diarization model

Deepgram returns **speaker indices** (e.g. integers). The app stores a **`speaker_names` JSONB** map on the session (or related entity):

- **Numeric keys** as strings (`"0"`, `"1"`, …) → display names for each diarized speaker.
- **`__host`** — reserved key for the **session creator** when labeling who ran the meeting.
- **`__merges`** — array or structure recording **deduplication** when two Deepgram speaker IDs are merged to one logical person.

When rebuilding formatted output, `buildTranscriptText()` resolves IDs through this map and merge rules.

---

## System audio capture

To transcribe what is played in the meeting (e.g. slides, shared video) **in addition to the mic**:

1. **`getDisplayMedia`** — user selects a tab or screen; the stream often includes **tab audio** when the browser supports it.
2. **Microphone** — separate `getUserMedia` stream for the user’s voice.
3. **Web Audio API** — both streams connect to an **`AudioContext`**:
   - **`MediaStreamSource`** nodes for each stream
   - Optional **`AnalyserNode`** for levels / VAD hints
   - **`MediaStreamDestination`** as a **mixer** output
4. **Deepgram path** — an **`AudioWorkletNode`** (e.g. `pcm16-processor`) converts the mixed graph to **linear PCM16** chunks sent over the WebSocket.

This yields a single mono (or configured) PCM stream matching Deepgram `encoding=linear16` and `sample_rate` settings.

---

## Related docs

- [Deepgram live streaming](./deepgram-live-streaming.md)
- [Batch transcription](./batch-transcription.md)
- [Hybrid search](./hybrid-search.md)
- [Environment variables](./environment-variables.md)
