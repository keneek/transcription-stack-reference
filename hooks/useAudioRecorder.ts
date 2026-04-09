/**
 * REFERENCE: Audio recording hook
 *
 * Records audio from a MediaStream using MediaRecorder API.
 * Chunks are saved to IndexedDB every 5 seconds for crash resilience.
 * After recording stops, chunks are assembled into a Blob and uploaded
 * to Supabase Storage, then registered as a track via the API.
 *
 * Dependencies: IndexedDB store helpers, upload utility
 */

"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import {
  saveChunk,
  getChunks,
  clearChunks,
} from "@/lib/audio/indexed-db-store";
import { uploadAudioRecording, type UploadProgress } from "@/lib/audio/upload";

interface UseAudioRecorderOptions {
  sessionId: string;
  userId: string;
}

interface UseAudioRecorderReturn {
  isRecording: boolean;
  isUploading: boolean;
  uploadProgress: UploadProgress | null;
  uploadError: string | null;
  startRecording: (stream: MediaStream) => void;
  stopRecording: () => Promise<Blob | null>;
  uploadRecording: () => Promise<string | null>;
}

const TIMESLICE_MS = 5000;

export function useAudioRecorder(
  options: UseAudioRecorderOptions,
): UseAudioRecorderReturn {
  const { sessionId, userId } = options;

  const [isRecording, setIsRecording] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(
    null,
  );
  const [uploadError, setUploadError] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const sequenceRef = useRef(0);
  const recordingStartedAtRef = useRef<string | null>(null);
  const sessionIdRef = useRef(sessionId);
  const userIdRef = useRef(userId);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);
  useEffect(() => {
    userIdRef.current = userId;
  }, [userId]);

  const startRecording = useCallback((stream: MediaStream) => {
    if (recorderRef.current) return;

    const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : MediaRecorder.isTypeSupported("audio/webm")
        ? "audio/webm"
        : "audio/ogg;codecs=opus";

    const recorder = new MediaRecorder(stream, {
      mimeType,
      audioBitsPerSecond: 32000,
    });

    sequenceRef.current = 0;
    recordingStartedAtRef.current = new Date().toISOString();

    recorder.ondataavailable = async (e: BlobEvent) => {
      if (e.data.size > 0) {
        const seq = sequenceRef.current++;
        try {
          await saveChunk(sessionIdRef.current, userIdRef.current, seq, e.data);
        } catch (err) {
          console.error(
            "[AudioRecorder] Failed to save chunk to IndexedDB:",
            err,
          );
        }
      }
    };

    recorder.onerror = (e) => {
      console.error("[AudioRecorder] MediaRecorder error:", e);
    };

    recorder.start(TIMESLICE_MS);
    recorderRef.current = recorder;
    setIsRecording(true);
    console.log("[AudioRecorder] Recording started:", mimeType, "@ 32kbps");
  }, []);

  const stopRecording = useCallback(async (): Promise<Blob | null> => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === "inactive") {
      recorderRef.current = null;
      setIsRecording(false);
      return null;
    }

    return new Promise((resolve) => {
      recorder.onstop = async () => {
        recorderRef.current = null;
        setIsRecording(false);

        try {
          const chunks = await getChunks(
            sessionIdRef.current,
            userIdRef.current,
          );
          if (chunks.length === 0) {
            resolve(null);
            return;
          }
          const blob = new Blob(chunks, {
            type: chunks[0]?.type || "audio/webm",
          });
          console.log(
            "[AudioRecorder] Assembled",
            chunks.length,
            "chunks into",
            (blob.size / 1024 / 1024).toFixed(1),
            "MB blob",
          );
          resolve(blob);
        } catch (err) {
          console.error("[AudioRecorder] Failed to assemble chunks:", err);
          resolve(null);
        }
      };

      recorder.stop();
    });
  }, []);

  const uploadRecording = useCallback(async (): Promise<string | null> => {
    setIsUploading(true);
    setUploadError(null);
    setUploadProgress(null);

    try {
      const chunks = await getChunks(sessionIdRef.current, userIdRef.current);
      if (chunks.length === 0) {
        setIsUploading(false);
        return null;
      }

      const blob = new Blob(chunks, { type: chunks[0]?.type || "audio/webm" });
      console.log(
        "[AudioUpload] Starting upload:",
        (blob.size / 1024 / 1024).toFixed(1),
        "MB",
      );

      const storagePath = await uploadAudioRecording({
        sessionId: sessionIdRef.current,
        userId: userIdRef.current,
        blob,
        onProgress: setUploadProgress,
      });

      // Register the track server-side
      const res = await fetch("/api/transcriptions/audio-tracks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: sessionIdRef.current,
          storagePath,
          fileSizeBytes: blob.size,
          durationMs: null,
          recordingStartedAt: recordingStartedAtRef.current,
        }),
      });

      if (!res.ok) {
        const errData = await res
          .json()
          .catch(() => ({ error: "Unknown error" }));
        throw new Error(
          `Track registration failed (${res.status}): ${errData.error ?? "Unknown"}`,
        );
      }

      await clearChunks(sessionIdRef.current, userIdRef.current);
      recordingStartedAtRef.current = null;
      console.log(
        "[AudioUpload] Upload complete, track registered, IndexedDB cleared",
      );

      setIsUploading(false);
      setUploadProgress(null);
      return storagePath;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upload failed";
      console.error("[AudioUpload] Upload failed:", err);
      setUploadError(message);
      setIsUploading(false);
      return null;
    }
  }, []);

  return {
    isRecording,
    isUploading,
    uploadProgress,
    uploadError,
    startRecording,
    stopRecording,
    uploadRecording,
  };
}
