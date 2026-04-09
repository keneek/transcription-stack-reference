/**
 * REFERENCE EXCERPT — Annotated copy of a Next.js App Router API route from production.
 * This file documents the pattern; it is not wired into a runnable app here.
 *
 * Creates a meeting session with a join code and adds the creator as participant.
 */

/**
 * Create Transcription Session
 *
 * Creates a new meeting session with a unique 6-character join code.
 * The creator is automatically added as a participant.
 *
 * Route: POST /api/transcriptions/sessions
 * Auth: Requires authenticated session
 * Body: { projectId?: string, title?: string, visibility?: 'internal' | 'project' }
 */

import { NextRequest, NextResponse } from "next/server";

export async function POST(request: NextRequest) {
  const session = await verifySession();
  if (!session.isAuth || !session.userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { projectId, title, visibility } = await request.json();
  const supabase = getSupabaseAdmin();

  // Generate a unique 6-character join code
  let joinCode = generateJoinCode();
  let attempts = 0;
  while (attempts < 5) {
    const { data: existing } = await supabase
      .schema("content")
      .from("meeting_sessions")
      .select("id")
      .eq("join_code", joinCode)
      .maybeSingle();
    if (!existing) break;
    joinCode = generateJoinCode();
    attempts++;
  }

  // Create the session
  const { data: meetingSession, error } = await supabase
    .schema("content")
    .from("meeting_sessions")
    .insert({
      project_id: projectId || null,
      title: title || null,
      join_code: joinCode,
      created_by: session.userId,
      visibility: visibility === "project" ? "project" : "internal",
    })
    .select()
    .single();

  if (error) {
    return NextResponse.json(
      { error: "Failed to create session" },
      { status: 500 },
    );
  }

  // Add creator as first participant
  await supabase.schema("content").from("session_participants").insert({
    session_id: meetingSession.id,
    user_id: session.userId,
  });

  return NextResponse.json({
    session: meetingSession,
    joinCode,
    joinUrl: `/join/${joinCode}`,
  });
}

function generateJoinCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}
