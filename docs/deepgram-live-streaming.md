# Deepgram live streaming

This document covers browser-side Nova-3 live transcription: **token auth**, **WebSocket** connection, **query parameters**, **keyterms vs legacy keywords**, **find/replace** rules, the **audio graph**, **message types**, **segment persistence**, and **configuration** via `app_settings`.

---

## Authentication flow

- The **server** holds `DEEPGRAM_API_KEY` (never expose it to the browser).
- The browser requests a **short-lived token** from your backend; the backend calls Deepgram’s grant endpoint, for example:

  `POST https://api.deepgram.com/v1/auth/grant`

  with a JSON body including **`ttl_seconds`** (commonly **600** for ten minutes).

- The response contains a token the client uses for the WebSocket only for that session.

Reference implementation pattern: a Next.js route such as `api-routes/deepgram-token.ts` proxies this request after authenticating the user.

---

## WebSocket connection

- **URL:** `wss://api.deepgram.com/v1/listen`
- **Auth:** Pass the temporary token using the **`bearer`** WebSocket subprotocol (Deepgram’s documented pattern for browser clients).

The client implementation (e.g. `useDeepgramStream`) opens the socket after the token is minted and sends binary PCM frames once the connection is ready.

---

## Query parameters

These are typically appended to the listen URL (or set via SDK equivalents). Values below match common production defaults; **`sample_rate`** is **dynamic** based on the captured audio graph (e.g. 16000 or 48000 Hz resampled to the negotiated rate).

| Parameter          | Example / value | Purpose                                         |
| ------------------ | --------------- | ----------------------------------------------- |
| `model`            | `nova-3`        | ASR model                                       |
| `language`         | `en`            | Language pack                                   |
| `smart_format`     | `true`          | Smart formatting (numbers, dates, etc.)         |
| `punctuate`        | `true`          | Punctuation                                     |
| `interim_results`  | `true`          | Partial hypotheses for UI responsiveness        |
| `diarize`          | `true`          | Speaker separation                              |
| `endpointing`      | `300`           | Endpointing sensitivity (ms)                    |
| `utterance_end_ms` | `1500`          | Utterance boundary hint                         |
| `vad_events`       | `true`          | Voice activity events                           |
| `numerals`         | `true`          | Spoken numbers → digits where appropriate       |
| `dictation`        | `true`          | Dictation-optimized behavior (product-specific) |
| `encoding`         | `linear16`      | Raw PCM encoding                                |
| `sample_rate`      | _(dynamic)_     | Must match AudioWorklet output                  |
| `channels`         | `1`             | Mono                                            |
| `keyterm`          | _(array)_       | Boost recognition of domain terms (Nova-3)      |

### Keyterms vs keywords

- **Nova-3** uses the **`keyterm`** parameter (array of strings / structured term list per Deepgram docs).
- **Nova-2** historically used **`keywords`** with an intensifier suffix such as **`term:2`** to weight phrases.

When upgrading models, migrate keyterm lists from the old keywords format to the Nova-3 keyterm API.

---

## Find and replace

Post-processing rules (e.g. fix recurring ASR mistakes, expand acronyms) can be loaded from **`app_settings`**: stored as structured rows or JSON the client/server applies to **final** segments before display and before persistence, consistent with your product’s “find & replace” UX.

---

## Audio pipeline (browser)

High-level signal path sent to Deepgram:

1. **`getUserMedia`** — microphone stream.
2. **`getDisplayMedia`** — tab/screen capture with audio when available.
3. **`AudioContext`** — single context for mixing.
4. **`MediaStreamSource`** — one per input stream.
5. **`AnalyserNode`** — optional; level metering or visualization (not required for STT).
6. **`MediaStreamDestination`** — **mixer**; connect both sources to this destination (with gains if needed).
7. **`AudioWorkletNode`** — e.g. **`pcm16-processor`**; reads float samples and emits **Int16Array** PCM chunks.
8. **`WebSocket.send`** — binary frames of **PCM16** aligned to Deepgram’s `linear16` + `sample_rate` + `channels=1`.

Order matters: worklet must run at a stable buffer size; the mixed graph should avoid sample-rate mismatch (resample in worklet or context if necessary).

---

## Message types

### Incoming (Deepgram → client)

| Type              | Role                                                                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Results**       | `channel.alternatives` with `transcript`, `confidence`, **`words`** array (word-level timing, speaker labels when diarizing). Distinguish **interim** vs **final** via payload fields. |
| **SpeechStarted** | VAD: speech began (useful for UI).                                                                                                                                                     |
| **UtteranceEnd**  | End of an utterance segment (pairs with endpointing settings).                                                                                                                         |

### Outgoing (client → Deepgram)

| Message         | Role                                                                             |
| --------------- | -------------------------------------------------------------------------------- |
| **Raw PCM16**   | Primary payload (binary).                                                        |
| **KeepAlive**   | Sent on a timer (e.g. **every 3 seconds**) to avoid idle disconnect when silent. |
| **CloseStream** | Graceful shutdown before closing the socket.                                     |

---

## Segment persistence

1. On each **final** result (per product rules), the client calls **`sendSegment()`**.
2. **`POST /api/transcriptions/segments`** (or your equivalent) validates the user and session.
3. **DB insert** into `content.transcript_segments`.
4. **Supabase Realtime** pushes the row to subscribers.
5. A **trigger** (or application update) may refresh **`meeting_sessions.last_segment_at`** for activity tracking.

Interim results are usually UI-only unless you explicitly store them for debugging.

---

## Configuration: `app_settings` and `parseDeepgramSettings()`

Runtime tuning should not require redeploys:

- Store keys prefixed with **`deepgram_`** in **`app_settings`** (e.g. model overrides, endpointing, feature toggles, default keyterms).
- Server-side **`parseDeepgramSettings()`** (or equivalent) **merges** DB rows with code defaults **`DEEPGRAM_DEFAULTS`** so missing keys still yield a full parameter object for URL building and token requests.

Secrets (`DEEPGRAM_API_KEY`) stay in environment variables; **non-secret** tuning stays in `app_settings`.

---

## Related docs

- [Architecture](./architecture.md) — full live pipeline and data model
- [Environment variables](./environment-variables.md) — `DEEPGRAM_API_KEY` and service list
