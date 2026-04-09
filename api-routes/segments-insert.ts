/**
 * REFERENCE EXCERPT — Annotated copy of a Next.js App Router API route from production.
 * This file documents the pattern; it is not wired into a runnable app here.
 *
 * Persists one final Deepgram segment with timing clamp and optional word timings.
 */

/**
 * Insert Transcript Segment
 *
 * Called by the client for each final Deepgram result.
 * Validates timing (clamps to session window), stores diarization data
 * and optional word-level timestamps.
 *
 * Route: POST /api/transcriptions/segments
 * Auth: Requires authenticated session
 * Body: { sessionId, segmentText, spokenAt, sequenceNum, deepgramSpeaker?, confidence?, durationMs?, words? }
 */

import { NextRequest, NextResponse } from "next/server";

export async function POST(request: NextRequest) {
  const session = await verifySession();
  if (!session.isAuth || !session.userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const {
    sessionId,
    segmentText,
    spokenAt,
    sequenceNum,
    deepgramSpeaker,
    confidence,
    durationMs,
    words,
  } = await request.json();

  if (!sessionId || !segmentText || !spokenAt || sequenceNum == null) {
    return NextResponse.json(
      { error: "Missing required fields" },
      { status: 400 },
    );
  }

  const supabase = getSupabaseAdmin();

  // Validate session exists and get start time for timestamp clamping
  const { data: meetingSession } = await supabase
    .schema("content")
    .from("meeting_sessions")
    .select("started_at")
    .eq("id", sessionId)
    .single();

  if (!meetingSession) {
    return NextResponse.json({ error: "Session not found" }, { status: 404 });
  }

  // Clamp spokenAt to a reasonable window (session start - 2s to now + 60s)
  const sessionStartMs = Date.parse(meetingSession.started_at);
  const nowMs = Date.now();
  const parsedMs = Date.parse(spokenAt);
  const normalizedMs = Math.min(
    nowMs + 60_000,
    Math.max(sessionStartMs - 2_000, parsedMs),
  );

  const { data, error } = await supabase
    .schema("content")
    .from("transcript_segments")
    .insert({
      session_id: sessionId,
      user_id: session.userId,
      segment_text: segmentText,
      spoken_at: new Date(normalizedMs).toISOString(),
      sequence_num: sequenceNum,
      deepgram_speaker: deepgramSpeaker ?? null,
      confidence: confidence ?? null,
      duration_ms: durationMs ?? null,
      words: words ?? null,
    })
    .select("id")
    .single();

  if (error) {
    return NextResponse.json(
      { error: "Failed to save segment" },
      { status: 500 },
    );
  }

  return NextResponse.json({ id: data.id });
}
