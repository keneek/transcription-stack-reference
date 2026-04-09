/**
 * REFERENCE EXCERPT — Annotated copy of a Next.js App Router API route from production.
 * This file documents the pattern; it is not wired into a runnable app here.
 *
 * Ends a live session: builds transcript, creates file/transcript rows, triggers AI pipeline.
 */

/**
 * End Transcription Session
 *
 * Finalizes a meeting session:
 * 1. Loads all transcript segments
 * 2. Resolves speaker names from diarization data
 * 3. Builds formatted transcript text
 * 4. Creates content.files row (triggers AI pipeline)
 * 5. Creates content.transcripts row
 * 6. Links the file to the session
 *
 * Route: POST /api/transcriptions/sessions/end
 * Auth: Requires authenticated session
 * Body: { sessionId: string }
 */

import { NextRequest, NextResponse } from "next/server";
import {
  buildTranscriptText,
  detectSystemAudioUser,
} from "../lib/transcription-helpers";
import {
  parseDeepgramSettings,
  getModelTag,
  DEEPGRAM_DEFAULTS,
} from "../lib/deepgram-config";

export async function POST(request: NextRequest) {
  const session = await verifySession();
  if (!session.isAuth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { sessionId } = await request.json();
  const supabase = getSupabaseAdmin();

  // Load the session
  const { data: meetingSession } = await supabase
    .schema("content")
    .from("meeting_sessions")
    .select("*")
    .eq("id", sessionId)
    .single();

  if (!meetingSession || meetingSession.status === "ended") {
    return NextResponse.json(
      { error: "Session not found or already ended" },
      { status: 400 },
    );
  }

  // Load Deepgram config for model tag
  const { data: dgRows } = await supabase
    .from("app_settings")
    .select("key, value")
    .like("key", "deepgram_%");
  const dgConfig = dgRows ? parseDeepgramSettings(dgRows) : DEEPGRAM_DEFAULTS;
  const modelTag = getModelTag(dgConfig);

  // Load all segments
  const { data: segments } = await supabase
    .schema("content")
    .from("transcript_segments")
    .select("*")
    .eq("session_id", sessionId)
    .order("spoken_at", { ascending: true });

  if (!segments?.length) {
    // No segments — just mark as ended
    await supabase
      .schema("content")
      .from("meeting_sessions")
      .update({ status: "ended", ended_at: new Date().toISOString() })
      .eq("id", sessionId);
    return NextResponse.json({
      session: { ...meetingSession, status: "ended" },
      transcript: null,
    });
  }

  // Resolve user names
  const userIds = [...new Set(segments.map((s) => s.user_id))];
  const { data: users } = await supabase
    .from("users")
    .select("id, full_name")
    .in("id", userIds);
  const userNameMap = new Map(users?.map((u) => [u.id, u.full_name]) ?? []);
  const speakerNames = (meetingSession.speaker_names ?? {}) as Record<
    string,
    string
  >;

  // Detect system audio user for correct speaker attribution
  const systemAudioUserId = detectSystemAudioUser(
    meetingSession.system_audio_user_id,
    segments,
  );

  // Build the formatted transcript
  const {
    text: transcriptText,
    wordCount,
    durationSeconds,
  } = buildTranscriptText(
    segments,
    speakerNames,
    userNameMap,
    systemAudioUserId,
  );

  // Create content.files row — this triggers the AI processing pipeline
  const { data: file } = await supabase
    .schema("content")
    .from("files")
    .insert({
      user_id: meetingSession.created_by,
      project_id: meetingSession.project_id,
      file_name: `${meetingSession.title || "Meeting Transcript"} - ${new Date(meetingSession.started_at).toLocaleDateString()}`,
      file_type: "meeting",
      processing_status: "pending",
      metadata: {
        transcription_source: "live_meeting",
        session_id: sessionId,
        participant_count: segments.length,
      },
    })
    .select()
    .single();

  // Create content.transcripts row
  await supabase.schema("content").from("transcripts").insert({
    file_id: file!.id,
    transcript_text: transcriptText,
    extraction_method: modelTag,
    word_count: wordCount,
    language: dgConfig.language,
    duration_seconds: durationSeconds,
    model_used: modelTag,
  });

  // Link file to session and mark as ended
  await supabase
    .schema("content")
    .from("meeting_sessions")
    .update({
      status: "ended",
      ended_at: new Date().toISOString(),
      file_id: file!.id,
      metadata: {
        ...(meetingSession.metadata as Record<string, unknown>),
        deepgram: {
          segment_count: segments.length,
          word_count: wordCount,
          duration_seconds: durationSeconds,
        },
      },
    })
    .eq("id", sessionId);

  return NextResponse.json({
    session: { ...meetingSession, status: "ended" },
    fileId: file!.id,
    wordCount,
    durationSeconds,
  });
}
