/**
 * REFERENCE: Transcription session lifecycle hook
 *
 * Manages a meeting session's full lifecycle:
 * - Loads session data, segments, and participants via API
 * - Subscribes to Supabase Realtime for live segment streaming
 * - Handles broadcast channel for ephemeral speaking indicators
 * - Periodic polling fallback for Realtime reconnection gaps
 * - Tab visibility change handler for catching up after backgrounding
 *
 * Dependencies: Supabase client, Realtime subscription helpers
 */

"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { supabase } from "@/lib/supabase";
import { subscribeWithReconnect } from "@/lib/realtime-reconnect";
import type { RealtimeChannel } from "@supabase/supabase-js";
import type { Database, Json } from "@/types/database";

type ContentVisibility = Database["content"]["Enums"]["visibility"];

export interface EnhanceProgress {
  status:
    | "downloading"
    | "analyzing"
    | "enhancing"
    | "concatenating"
    | "uploading"
    | "complete"
    | "failed";
  total_chunks: number;
  completed_chunks: number;
  chunk_paths?: string[];
  error?: string;
}

const ENHANCE_STATUSES = new Set([
  "downloading",
  "analyzing",
  "enhancing",
  "concatenating",
  "uploading",
  "complete",
  "failed",
]);

export function parseEnhanceProgress(raw: Json | null): EnhanceProgress | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, Json | undefined>;
  if (typeof obj.status !== "string" || !ENHANCE_STATUSES.has(obj.status))
    return null;
  return {
    status: obj.status as EnhanceProgress["status"],
    total_chunks: typeof obj.total_chunks === "number" ? obj.total_chunks : 0,
    completed_chunks:
      typeof obj.completed_chunks === "number" ? obj.completed_chunks : 0,
    chunk_paths: Array.isArray(obj.chunk_paths)
      ? (obj.chunk_paths as string[])
      : undefined,
    error: typeof obj.error === "string" ? obj.error : undefined,
  };
}

export interface TranscriptSegment {
  id: string;
  session_id: string;
  user_id: string;
  segment_text: string;
  spoken_at: string;
  duration_ms: number | null;
  sequence_num: number;
  deepgram_speaker: number | null;
  confidence: number | null;
  created_at: string;
  speaker_name?: string;
}

export interface SessionParticipant {
  user_id: string;
  full_name: string;
  joined_at: string;
  is_recording: boolean;
}

export interface MeetingSession {
  id: string;
  project_id: string | null;
  title: string | null;
  join_code: string;
  mode: string;
  status: "active" | "ended";
  created_by: string;
  started_at: string;
  ended_at: string | null;
  last_segment_at: string | null;
  metadata: Record<string, unknown>;
  file_id: string | null;
  system_audio_user_id: string | null;
  speaker_names: Record<string, string>;
  visibility: ContentVisibility;
  enhance_progress: EnhanceProgress | null;
}

interface UseTranscriptionSessionOptions {
  sessionId: string | null;
  userId: string;
}

interface UseTranscriptionSessionReturn {
  segments: TranscriptSegment[];
  participants: SessionParticipant[];
  speakingUsers: Set<string>;
  session: MeetingSession | null;
  loading: boolean;
  error: string | null;
  sendSegment: (
    text: string,
    spokenAt: string,
    sequenceNum: number,
    opts?: {
      deepgramSpeaker?: number | null;
      confidence?: number | null;
      durationMs?: number | null;
      words?: unknown[] | null;
    },
  ) => Promise<void>;
  endSession: () => Promise<{
    fileId?: string;
    wordCount?: number;
    durationSeconds?: number;
  } | null>;
  updateSession: (updates: {
    projectId?: string | null;
    title?: string | null;
    speakerNames?: Record<string, string>;
    visibility?: ContentVisibility;
  }) => Promise<void>;
}

function normalizeSession(raw: Record<string, unknown>): MeetingSession {
  return {
    ...raw,
    enhance_progress: parseEnhanceProgress(
      (raw.enhance_progress ?? null) as Json | null,
    ),
  } as MeetingSession;
}

export function useTranscriptionSession(
  options: UseTranscriptionSessionOptions,
): UseTranscriptionSessionReturn {
  const { sessionId, userId } = options;

  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  const [participants, setParticipants] = useState<SessionParticipant[]>([]);
  const [speakingUsers, setSpeakingUsers] = useState<Set<string>>(new Set());
  const [session, setSession] = useState<MeetingSession | null>(null);
  const [loading, setLoading] = useState(!!options.sessionId);
  const [error, setError] = useState<string | null>(null);

  const disposeSegmentsSub = useRef<(() => void) | null>(null);
  const broadcastChannel = useRef<RealtimeChannel | null>(null);
  const seenSegmentIds = useRef(new Set<string>());

  useEffect(() => {
    if (!sessionId) return;

    let cancelled = false;
    const controller = new AbortController();

    fetch(`/api/transcriptions/sessions/${sessionId}`, {
      signal: controller.signal,
    })
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        setSession(normalizeSession(data.session));
        setParticipants(data.participants ?? []);

        const loadedSegments: TranscriptSegment[] = data.segments ?? [];
        if (loadedSegments.length > 0) {
          setSegments(loadedSegments);
          for (const seg of loadedSegments) {
            seenSegmentIds.current.add(seg.id);
          }
        }

        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err.message);
        setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [sessionId]);

  // Subscribe to new segments via Realtime
  useEffect(() => {
    if (!sessionId) return;

    const channel = supabase
      .channel(`segments:${sessionId}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "content",
          table: "transcript_segments",
          filter: `session_id=eq.${sessionId}`,
        },
        (payload) => {
          const newSeg = payload.new as TranscriptSegment;
          if (seenSegmentIds.current.has(newSeg.id)) return;
          seenSegmentIds.current.add(newSeg.id);
          setSegments((prev) => {
            if (prev.some((s) => s.id === newSeg.id)) return prev;
            const updated = [...prev, newSeg];
            updated.sort(
              (a, b) =>
                new Date(a.spoken_at).getTime() -
                new Date(b.spoken_at).getTime(),
            );
            return updated;
          });
        },
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "content",
          table: "meeting_sessions",
          filter: `id=eq.${sessionId}`,
        },
        (payload) => {
          setSession(normalizeSession(payload.new as Record<string, unknown>));
        },
      )
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "content",
          table: "session_participants",
          filter: `session_id=eq.${sessionId}`,
        },
        () => {
          fetch(`/api/transcriptions/sessions/${sessionId}`)
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
              if (data) setParticipants(data.participants ?? []);
            });
        },
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "content",
          table: "session_participants",
          filter: `session_id=eq.${sessionId}`,
        },
        () => {
          fetch(`/api/transcriptions/sessions/${sessionId}`)
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
              if (data) setParticipants(data.participants ?? []);
            });
        },
      );

    const dispose = subscribeWithReconnect(channel, {
      onReconnect: () => {
        fetch(`/api/transcriptions/sessions/${sessionId}`)
          .then((res) => res.json())
          .then((data) => {
            setSession(normalizeSession(data.session));
            setParticipants(data.participants ?? []);
            const refreshedSegments: TranscriptSegment[] = data.segments ?? [];
            for (const seg of refreshedSegments) {
              seenSegmentIds.current.add(seg.id);
            }
            setSegments(refreshedSegments);
          });
      },
    });

    disposeSegmentsSub.current = dispose;
    return () => {
      dispose();
    };
  }, [sessionId]);

  // Broadcast channel for ephemeral speaking indicators
  useEffect(() => {
    if (!sessionId) return;

    const channel = supabase.channel(`speaking:${sessionId}`, {
      config: { broadcast: { self: false } },
    });

    channel
      .on("broadcast", { event: "speaking" }, (payload) => {
        const { userId: speakerId, isSpeaking } = payload.payload as {
          userId: string;
          isSpeaking: boolean;
        };
        setSpeakingUsers((prev) => {
          const next = new Set(prev);
          if (isSpeaking) next.add(speakerId);
          else next.delete(speakerId);
          return next;
        });
      })
      .subscribe();

    broadcastChannel.current = channel;

    return () => {
      supabase.removeChannel(channel);
      broadcastChannel.current = null;
    };
  }, [sessionId]);

  // Re-fetch all data when the tab becomes visible again (catches up after backgrounding)
  useEffect(() => {
    if (!sessionId) return;

    const handleVisibility = () => {
      if (document.visibilityState !== "visible") return;

      fetch(`/api/transcriptions/sessions/${sessionId}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (!data) return;
          setSession(normalizeSession(data.session));
          setParticipants(data.participants ?? []);
          const refreshed: TranscriptSegment[] = data.segments ?? [];
          for (const seg of refreshed) {
            seenSegmentIds.current.add(seg.id);
          }
          setSegments(refreshed);
        });
    };

    document.addEventListener("visibilitychange", handleVisibility);
    return () =>
      document.removeEventListener("visibilitychange", handleVisibility);
  }, [sessionId]);

  // Periodic polling fallback: catch segments missed when Realtime silently drops
  useEffect(() => {
    if (!sessionId) return;

    const POLL_INTERVAL_MS = 15_000;

    const poll = async () => {
      try {
        const res = await fetch(`/api/transcriptions/sessions/${sessionId}`);
        if (!res.ok) return;
        const data = await res.json();
        const serverSegments: TranscriptSegment[] = data.segments ?? [];
        if (serverSegments.length > seenSegmentIds.current.size) {
          for (const seg of serverSegments) {
            seenSegmentIds.current.add(seg.id);
          }
          setSegments(serverSegments);
          setSession(normalizeSession(data.session));
          setParticipants(data.participants ?? []);
        }
      } catch {
        /* silent — avoid crashing the interval */
      }
    };

    const interval = setInterval(poll, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [sessionId]);

  // Broadcast own speaking state
  const broadcastSpeaking = useCallback(
    (isSpeaking: boolean) => {
      broadcastChannel.current?.send({
        type: "broadcast",
        event: "speaking",
        payload: { userId, isSpeaking },
      });
    },
    [userId],
  );

  const sendSegment = useCallback(
    async (
      text: string,
      spokenAt: string,
      sequenceNum: number,
      opts?: {
        deepgramSpeaker?: number | null;
        confidence?: number | null;
        durationMs?: number | null;
        words?: unknown[] | null;
      },
    ) => {
      if (!sessionId) return;

      await fetch("/api/transcriptions/segments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId,
          segmentText: text,
          spokenAt,
          sequenceNum,
          deepgramSpeaker: opts?.deepgramSpeaker,
          confidence: opts?.confidence,
          durationMs: opts?.durationMs,
          words: opts?.words ?? null,
        }),
      });
    },
    [sessionId],
  );

  const endSession = useCallback(async () => {
    if (!sessionId) return null;

    const res = await fetch("/api/transcriptions/sessions/end", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });

    const data = await res.json();
    if (res.ok) {
      setSession((prev) => (prev ? { ...prev, status: "ended" } : prev));
      return {
        fileId: data.fileId,
        wordCount: data.wordCount,
        durationSeconds: data.durationSeconds,
      };
    }
    setError(data.error);
    return null;
  }, [sessionId]);

  const updateSession = useCallback(
    async (updates: {
      projectId?: string | null;
      title?: string | null;
      speakerNames?: Record<string, string>;
      visibility?: ContentVisibility;
    }) => {
      if (!sessionId) return;

      const res = await fetch(`/api/transcriptions/sessions/${sessionId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updates),
      });

      if (res.ok) {
        const data = await res.json();
        setSession(normalizeSession(data.session));
      }
    },
    [sessionId],
  );

  return {
    segments,
    participants,
    speakingUsers,
    session,
    loading,
    error,
    sendSegment,
    endSession,
    updateSession,
    broadcastSpeaking,
  } as UseTranscriptionSessionReturn & {
    broadcastSpeaking: (isSpeaking: boolean) => void;
  };
}
