# Batch transcription

This document describes **two processing paths** (edge vs AWS Lambda), **Whisper** usage, **supported formats**, **cost tracking**, **Lambda architecture**, and **reprocessing** flows.

---

## Two paths at a glance

| Path              | When                                                                         | What runs                                                              |
| ----------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **Edge function** | **Small** files (e.g. **&lt; 25MB**) and **Whisper-compatible** input format | Download in Deno/Node edge → OpenAI Whisper API directly               |
| **AWS Lambda**    | **Large** files (**&gt; 25MB**) **or** format needs **FFmpeg** conversion    | Lambda downloads source → FFmpeg extracts audio → Whisper → updates DB |

The router (trigger + worker logic) chooses the path based on size, MIME type, and container; after Lambda updates metadata, a **second pass** may run with **`needs_summary_only`** so embeddings and summary run without re-transcribing.

---

## Edge function path (small files)

1. **`content.files`** row created with a **pending** / **queued** processing status.
2. **Database trigger** enqueues work (**pgmq**) and/or invokes the **edge function** (`process-ai-descriptions` or dedicated transcribe step).
3. Edge runtime **fetches** the file from Supabase Storage (or signed URL).
4. **`openai.audio.transcriptions.create`** with:
   - `model: 'whisper-1'`
   - `language: 'en'` (or detected / configured)
   - **`response_format: 'verbose_json'`** — includes segment-level detail and **duration**
5. Store full text and segments in **`content.transcripts`** (and related tables).
6. **Chunk** transcript text → **embed** → **summarize** (same downstream as live meetings once text exists).

---

## Lambda path (large or transcoded)

1. Edge handler determines the file cannot be sent directly to Whisper (size or codec).
2. Delegates to **`VIDEO_PROCESSOR_URL`** (HTTP trigger to **AWS Lambda**).
3. Lambda **downloads** from **Dropbox** (or your primary blob store per integration).
4. **FFmpeg** extracts a Whisper-friendly **audio** track.
5. **Whisper** transcribes the extracted audio.
6. Updates **`content.files`** metadata and **`content.transcripts`** (text, duration, language).
7. **Trigger fires again** with state such as **`needs_summary_only`**: skip Whisper, run **chunking → embeddings → AI summary**.

---

## Whisper supported formats (API-native)

Whisper accepts these **without** a separate transcode step in many deployments:

`flac`, `m4a`, `mp3`, `mp4`, `mpeg`, `mpga`, `oga`, `ogg`, `wav`, `webm`

## Formats typically needing FFmpeg first

Containers/codecs not reliably accepted directly, examples:

`mov`, `avi`, `mkv`, `wmv`, `3gp`, `ts`

Route these through **Lambda + FFmpeg** (or pre-transcode in another worker) before Whisper.

---

## Cost tracking

- **`verbose_json`** responses include **audio duration** (and segment timing).
- Persist **`duration_seconds`** on **`content.transcripts`** (or linked metrics table).
- A **database trigger** on insert/update computes cost using **`ai_model_pricing`** (model id, per-minute or per-token rules) so finance reports stay consistent and **not** hardcoded in application code.

---

## Lambda architecture (typical production settings)

| Aspect      | Choice                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------- |
| **Runtime** | Node.js 20                                                                                        |
| **Timeout** | Up to **10 minutes** (adjust for longest expected extract + transcribe)                           |
| **Memory**  | e.g. **1024 MB** (tune for FFmpeg + buffer)                                                       |
| **FFmpeg**  | **Lambda Layer** or image with **`/opt/bin/ffmpeg`** on `PATH`                                    |
| **Secrets** | **AWS Secrets Manager** for `OPENAI_API_KEY`, Dropbox tokens, Supabase service role, etc.         |
| **I/O**     | Download to `/tmp`, stream through FFmpeg, upload results or call Supabase REST with service role |

---

## Reprocessing

When users **fix speaker names** or **edit diarization** after the fact:

1. **`rebuild-transcript` route** (or internal job) calls **`buildTranscriptText()`** with updated **`speaker_names`** / merge rules.
2. **`content.transcripts`** updated with new full text.
3. **`cleanup_file_for_reprocessing`** (or equivalent) **deletes old rows** in **`ai.embeddings`** (and any derived AI artifacts) for that file.
4. **Re-queue** file processing so chunks and embeddings regenerate from the new transcript string.

This avoids duplicate or stale vector chunks after speaker label changes.

---

## Related docs

- [Architecture](./architecture.md) — how batch fits the overall pipeline
- [Environment variables](./environment-variables.md) — `VIDEO_PROCESSOR_URL`, OpenAI, AWS
- [Hybrid search](./hybrid-search.md) — embeddings after transcript exists
