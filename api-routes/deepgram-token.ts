/**
 * REFERENCE EXCERPT — Annotated copy of a Next.js App Router API route from production.
 * This file documents the pattern; it is not wired into a runnable app here.
 *
 * Mints a short-lived Deepgram browser token for WebSocket streaming.
 */

/**
 * Deepgram Token API Route
 *
 * Mints a short-lived (10-minute) Deepgram browser token.
 * The server holds the master DEEPGRAM_API_KEY; the browser
 * uses this temporary token to open a WebSocket connection.
 *
 * Route: GET /api/transcriptions/deepgram-token
 * Auth: Requires authenticated session
 */

import { NextResponse } from "next/server";

export async function GET() {
  // 1. Verify the user is authenticated (your auth middleware here)
  const session = await verifySession();
  if (!session.isAuth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const apiKey = process.env.DEEPGRAM_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: "Deepgram not configured" },
      { status: 500 },
    );
  }

  // 2. Request a temporary token from Deepgram
  const response = await fetch("https://api.deepgram.com/v1/auth/grant", {
    method: "POST",
    headers: {
      Authorization: `Token ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ttl_seconds: 600 }), // 10-minute token
  });

  if (!response.ok) {
    return NextResponse.json(
      { error: "Failed to obtain Deepgram token" },
      { status: 502 },
    );
  }

  const data = await response.json();
  const token = data.access_token;

  if (!token) {
    return NextResponse.json(
      { error: "Deepgram returned no access_token" },
      { status: 502 },
    );
  }

  return NextResponse.json({ token });
}
