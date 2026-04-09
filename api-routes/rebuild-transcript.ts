/**
 * REFERENCE EXCERPT — Annotated copy of a Next.js App Router API route from production.
 * This file documents the pattern; it is not wired into a runnable app here.
 *
 * Rebuilds transcript text after speaker renames and requeues AI/embeddings.
 */

/**
 * Rebuild Transcript
 *
 * After speaker names are edited, rebuilds the formatted transcript text
 * from raw segments and re-queues for AI processing (new embeddings + summary).
 *
 * Route: POST /api/transcriptions/sessions/[id]/rebuild-transcript
 * Auth: Requires authenticated session
 * Body: { speakerNames: Record<string, string> }
 */

import { NextRequest, NextResponse } from "next/server";
import {
  buildTranscriptText,
  detectSystemAudioUser,
} from "../lib/transcription-helpers";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await verifySession();
  if (!session.isAuth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id: sessionId } = await params;
  const { speakerNames } = await request.json();
  const supabase = getSupabaseAdmin();

  const { data: meetingSession } = await supabase
    .schema("content")
    .from("meeting_sessions")
    .select("id, status, file_id, system_audio_user_id")
    .eq("id", sessionId)
    .single();

  if (!meetingSession?.file_id || meetingSession.status !== "ended") {
    return NextResponse.json(
      { error: "Session must be ended with a linked file" },
      { status: 400 },
    );
  }

  // Update speaker names
  await supabase
    .schema("content")
    .from("meeting_sessions")
    .update({ speaker_names: speakerNames })
    .eq("id", sessionId);

  // Fetch all segments
  const { data: segments } = await supabase
    .schema("content")
    .from("transcript_segments")
    .select("user_id, segment_text, spoken_at, deepgram_speaker")
    .eq("session_id", sessionId)
    .order("spoken_at", { ascending: true });

  // Resolve user names
  const userIds = [...new Set(segments!.map((s) => s.user_id))];
  const { data: users } = await supabase
    .from("users")
    .select("id, full_name")
    .in("id", userIds);
  const userNameMap = new Map(users?.map((u) => [u.id, u.full_name]) ?? []);

  const systemAudioUserId = detectSystemAudioUser(
    meetingSession.system_audio_user_id,
    segments!,
  );

  // Rebuild transcript
  const { text, wordCount } = buildTranscriptText(
    segments!,
    speakerNames,
    userNameMap,
    systemAudioUserId,
  );

  // Update transcript record
  const { data: transcript } = await supabase
    .schema("content")
    .from("transcripts")
    .select("id")
    .eq("file_id", meetingSession.file_id)
    .single();

  await supabase
    .schema("content")
    .from("transcripts")
    .update({ transcript_text: text, word_count: wordCount })
    .eq("id", transcript!.id);

  // Clean up old embeddings and requeue for AI processing
  await supabase.schema("content").rpc("cleanup_file_for_reprocessing", {
    p_file_id: meetingSession.file_id,
  });

  return NextResponse.json({ success: true, wordCount });
}
