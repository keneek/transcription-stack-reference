/**
 * REFERENCE: Deepgram WebSocket streaming hook
 *
 * Opens a live WebSocket connection to Deepgram's STT API.
 * Captures microphone audio via Web Audio API, converts to PCM16
 * via AudioWorklet, and streams to Deepgram. Supports system audio
 * capture (browser tab sharing), mic device switching, and pause/resume.
 *
 * Dependencies: deepgram-config.ts for URL parameter building
 * API calls: GET /api/transcriptions/deepgram-token, GET /api/transcriptions/deepgram-config
 */

"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import {
  buildDeepgramQueryParams,
  DEEPGRAM_DEFAULTS,
} from "@/lib/transcription/deepgram-config";
import type { DeepgramConfig } from "@/lib/transcription/deepgram-config";

interface DeepgramWord {
  word: string;
  start: number;
  end: number;
  confidence: number;
  speaker?: number;
}

interface DeepgramAlternative {
  transcript: string;
  confidence: number;
  words: DeepgramWord[];
}

interface DeepgramChannel {
  alternatives: DeepgramAlternative[];
}

interface DeepgramTranscriptMessage {
  type: "Results";
  channel: DeepgramChannel;
  is_final: boolean;
  speech_final: boolean;
  duration: number;
  start: number;
  from_finalize?: boolean;
}

interface DeepgramSpeechStartedMessage {
  type: "SpeechStarted";
  channel: number[];
  timestamp: number;
}

interface DeepgramUtteranceEndMessage {
  type: "UtteranceEnd";
  last_word_end: number;
  channel: number[];
}

type DeepgramMessage =
  | DeepgramTranscriptMessage
  | DeepgramSpeechStartedMessage
  | DeepgramUtteranceEndMessage;

export interface DeepgramWordTimestamp {
  word: string;
  start: number;
  end: number;
  confidence: number;
  speaker?: number;
}

export interface FinalSegment {
  text: string;
  spokenAt: string;
  confidence: number;
  durationMs: number;
  speaker?: number;
  words?: DeepgramWordTimestamp[];
}

interface UseDeepgramStreamOptions {
  sessionId: string;
  selectedDeviceId?: string | null;
  onFinalSegment: (segment: FinalSegment) => void;
  onSpeechStarted?: () => void;
  onSpeechEnded?: () => void;
  onStreamReady?: (stream: MediaStream) => void;
}

interface UseDeepgramStreamReturn {
  interimText: string;
  isSpeaking: boolean;
  isConnected: boolean;
  isCapturing: boolean;
  isPaused: boolean;
  hasSystemAudio: boolean;
  activeDeviceId: string | null;
  error: string | null;
  analyserNode: AnalyserNode | null;
  start: () => Promise<void>;
  stop: () => void;
  pause: () => void;
  resume: () => void;
  addSystemAudio: () => Promise<void>;
  switchDevice: (deviceId: string | null) => Promise<void>;
}

export function useDeepgramStream(
  options: UseDeepgramStreamOptions,
): UseDeepgramStreamReturn {
  const { sessionId } = options;

  const [interimText, setInterimText] = useState("");
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isConnected, setIsConnected] = useState(false);
  const [isCapturing, setIsCapturing] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [hasSystemAudio, setHasSystemAudio] = useState(false);
  const [activeDeviceId, setActiveDeviceId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [analyserNode, setAnalyserNode] = useState<AnalyserNode | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micSourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserNodeRef = useRef<AnalyserNode | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const mixDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const keepAliveRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const callbacksRef = useRef(options);
  const segmentStartRef = useRef<string | null>(null);
  const startIdRef = useRef(0);
  const sessionIdRef = useRef(sessionId);
  const selectedDeviceIdRef = useRef(options.selectedDeviceId ?? null);
  const hadSystemAudioRef = useRef(false);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);
  useEffect(() => {
    selectedDeviceIdRef.current = options.selectedDeviceId ?? null;
  }, [options.selectedDeviceId]);

  useEffect(() => {
    callbacksRef.current = options;
  }, [options]);

  const cleanup = useCallback(() => {
    startIdRef.current++;
    if (keepAliveRef.current) {
      clearInterval(keepAliveRef.current);
      keepAliveRef.current = null;
    }
    if (wsRef.current) {
      if (wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: "CloseStream" }));
      }
      wsRef.current.close();
      wsRef.current = null;
    }
    if (workletNodeRef.current) {
      workletNodeRef.current.disconnect();
      workletNodeRef.current = null;
    }
    if (sourceNodeRef.current) {
      sourceNodeRef.current.disconnect();
      sourceNodeRef.current = null;
    }
    if (micSourceNodeRef.current) {
      micSourceNodeRef.current.disconnect();
      micSourceNodeRef.current = null;
    }
    if (analyserNodeRef.current) {
      analyserNodeRef.current.disconnect();
      analyserNodeRef.current = null;
    }
    setAnalyserNode(null);
    mixDestRef.current = null;
    if (audioContextRef.current) {
      audioContextRef.current.close();
      audioContextRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
    if (hadSystemAudioRef.current && sessionIdRef.current) {
      fetch(
        `/api/transcriptions/sessions/${sessionIdRef.current}/system-audio`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "release" }),
        },
      ).catch(() => {});
      hadSystemAudioRef.current = false;
    }
    setIsConnected(false);
    setIsCapturing(false);
    setIsPaused(false);
    setHasSystemAudio(false);
    setActiveDeviceId(null);
    setIsSpeaking(false);
    setInterimText("");
  }, []);

  useEffect(() => {
    return cleanup;
  }, [cleanup]);

  const pause = useCallback(() => {
    if (sourceNodeRef.current) {
      sourceNodeRef.current.disconnect();
      console.log("[Deepgram] Paused — audio disconnected, stream kept alive");
    }
    setIsPaused(true);
    setIsSpeaking(false);
    setInterimText("");
  }, []);

  const resume = useCallback(() => {
    if (
      sourceNodeRef.current &&
      workletNodeRef.current &&
      audioContextRef.current
    ) {
      sourceNodeRef.current.connect(workletNodeRef.current);
      workletNodeRef.current.connect(audioContextRef.current.destination);
      console.log("[Deepgram] Resumed — audio reconnected");
    }
    setIsPaused(false);
  }, []);

  const releaseSystemAudioClaim = useCallback(async () => {
    if (!sessionId) return;
    try {
      await fetch(`/api/transcriptions/sessions/${sessionId}/system-audio`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "release" }),
      });
    } catch {
      /* best-effort */
    }
  }, [sessionId]);

  const addSystemAudio = useCallback(async () => {
    const ctx = audioContextRef.current;
    const dest = mixDestRef.current;
    if (!ctx || !dest) {
      setError("Start recording before adding system audio");
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setError(
        "System audio capture requires Chrome. Open this page in Chrome.",
      );
      return;
    }

    try {
      const claimRes = await fetch(
        `/api/transcriptions/sessions/${sessionId}/system-audio`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "claim" }),
        },
      );
      if (!claimRes.ok) {
        const data = await claimRes.json();
        setError(
          data.error || "Another participant is already sharing system audio.",
        );
        return;
      }

      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: "browser" } as MediaTrackConstraints,
        audio: true,
        // @ts-expect-error -- Chrome-specific options to streamline the picker
        selfBrowserSurface: "exclude",
        surfaceSwitching: "include",
        systemAudio: "include",
      });
      displayStream.getVideoTracks().forEach((t) => t.stop());

      if (displayStream.getAudioTracks().length === 0) {
        displayStream.getTracks().forEach((t) => t.stop());
        await releaseSystemAudioClaim();
        setError(
          'No audio in the selected source. Share a Chrome tab and check "Share tab audio."',
        );
        return;
      }

      const displaySource = ctx.createMediaStreamSource(displayStream);
      displaySource.connect(dest);
      setHasSystemAudio(true);
      hadSystemAudioRef.current = true;
      setError(null);
      console.log("[Deepgram] System audio added to mix");

      displayStream.getAudioTracks()[0]?.addEventListener("ended", () => {
        setHasSystemAudio(false);
        hadSystemAudioRef.current = false;
        releaseSystemAudioClaim();
        console.log(
          "[Deepgram] System audio track ended (tab closed or sharing stopped)",
        );
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        await releaseSystemAudioClaim();
        return;
      }
      console.error("[Deepgram] addSystemAudio failed:", e);
      await releaseSystemAudioClaim();
      setError(
        e instanceof DOMException
          ? `System audio failed: ${e.name} — ${e.message}`
          : "Failed to capture system audio.",
      );
    }
  }, [sessionId, releaseSystemAudioClaim]);

  const switchDevice = useCallback(async (deviceId: string | null) => {
    const ctx = audioContextRef.current;
    const analyser = analyserNodeRef.current;
    if (!ctx || !analyser) {
      selectedDeviceIdRef.current = deviceId;
      return;
    }

    try {
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
      };
      if (deviceId) {
        audioConstraints.deviceId = { exact: deviceId };
      }

      const newMicStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
      });

      if (micSourceNodeRef.current) {
        micSourceNodeRef.current.disconnect();
        micSourceNodeRef.current = null;
      }
      if (micStreamRef.current) {
        micStreamRef.current.getTracks().forEach((t) => t.stop());
      }
      micStreamRef.current = newMicStream;

      const newSource = ctx.createMediaStreamSource(newMicStream);
      micSourceNodeRef.current = newSource;
      newSource.connect(analyser);

      selectedDeviceIdRef.current = deviceId;
      const appliedId =
        newMicStream.getAudioTracks()[0]?.getSettings().deviceId || null;
      setActiveDeviceId(appliedId);
      const label =
        newMicStream.getAudioTracks()[0]?.label ??
        (deviceId || "System default");
      console.log("[Deepgram] Switched mic to:", label);
      setError(null);
    } catch (err) {
      console.error("[Deepgram] switchDevice failed:", err);
      const message =
        err instanceof Error ? err.message : "Failed to switch audio device";
      setError(message);
      throw new Error(message);
    }
  }, []);

  const start = useCallback(async () => {
    setError(null);
    cleanup();

    const thisStartId = ++startIdRef.current;
    const aborted = () => startIdRef.current !== thisStartId;

    try {
      console.log("[Deepgram] Starting (startId:", thisStartId, ")");

      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
      };
      if (selectedDeviceIdRef.current) {
        audioConstraints.deviceId = { exact: selectedDeviceIdRef.current };
      }
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
      });
      if (aborted()) {
        micStream.getTracks().forEach((t) => t.stop());
        return;
      }
      micStreamRef.current = micStream;
      const initialDeviceId =
        micStream.getAudioTracks()[0]?.getSettings().deviceId || null;
      setActiveDeviceId(initialDeviceId);
      const micLabel = micStream.getAudioTracks()[0]?.label ?? "unknown";
      console.log("[Deepgram] Mic captured:", micLabel);

      const ctx = new AudioContext();
      audioContextRef.current = ctx;

      const dest = ctx.createMediaStreamDestination();
      mixDestRef.current = dest;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyserNodeRef.current = analyser;
      setAnalyserNode(analyser);

      const micSource = ctx.createMediaStreamSource(micStream);
      micSourceNodeRef.current = micSource;
      micSource.connect(analyser);
      analyser.connect(dest);
      const stream = dest.stream;
      console.log(
        "[Deepgram] Mic routed through mixer (ready for system audio)",
      );

      mediaStreamRef.current = stream;
      setIsCapturing(true);

      callbacksRef.current.onStreamReady?.(stream);

      console.log("[Deepgram] Fetching token…");

      const [tokenRes, configRes] = await Promise.all([
        fetch("/api/transcriptions/deepgram-token"),
        fetch("/api/transcriptions/deepgram-config"),
      ]);
      if (!tokenRes.ok) {
        const body = await tokenRes.text();
        throw new Error(`Token endpoint returned ${tokenRes.status}: ${body}`);
      }
      const { token } = await tokenRes.json();
      let config: DeepgramConfig = DEEPGRAM_DEFAULTS;
      if (configRes.ok) {
        try {
          config = await configRes.json();
        } catch {
          /* use defaults */
        }
      }
      if (aborted()) {
        stream.getTracks().forEach((t) => t.stop());
        ctx.close();
        return;
      }
      console.log(
        "[Deepgram] Token obtained, config loaded (model:",
        config.model,
        "), opening WebSocket…",
      );

      const sampleRate = ctx.sampleRate;
      const params = buildDeepgramQueryParams(config);
      params.set("encoding", "linear16");
      params.set("sample_rate", String(sampleRate));
      params.set("channels", "1");

      const ws = new WebSocket(
        `wss://api.deepgram.com/v1/listen?${params.toString()}`,
        ["bearer", token],
      );
      wsRef.current = ws;

      ws.onopen = async () => {
        if (aborted()) {
          ws.close();
          return;
        }
        console.log("[Deepgram] WebSocket connected");
        setIsConnected(true);
        setError(null);

        keepAliveRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "KeepAlive" }));
          }
        }, 3000);

        try {
          await ctx.audioWorklet.addModule("/audio-worklet-processor.js");
        } catch (e) {
          console.error("[Deepgram] Failed to load AudioWorklet module:", e);
          setError("Failed to initialize audio processor");
          return;
        }
        if (aborted()) {
          ws.close();
          return;
        }

        const source = ctx.createMediaStreamSource(stream);
        const workletNode = new AudioWorkletNode(ctx, "pcm16-processor");
        sourceNodeRef.current = source;
        workletNodeRef.current = workletNode;

        workletNode.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(e.data);
          }
        };

        source.connect(workletNode);
        workletNode.connect(ctx.destination);
        console.log("[Deepgram] Audio pipeline connected, streaming…");
      };

      ws.onmessage = (event) => {
        if (aborted()) return;
        const msg: DeepgramMessage = JSON.parse(event.data);

        if (msg.type === "SpeechStarted") {
          setIsSpeaking(true);
          segmentStartRef.current = new Date().toISOString();
          callbacksRef.current.onSpeechStarted?.();
          return;
        }

        if (msg.type === "UtteranceEnd") {
          setIsSpeaking(false);
          callbacksRef.current.onSpeechEnded?.();
          return;
        }

        if (msg.type === "Results" || (msg as { channel?: unknown }).channel) {
          const result = msg as DeepgramTranscriptMessage;
          const alt = result.channel?.alternatives?.[0];
          if (!alt) return;

          const transcript = alt.transcript.trim();
          if (!transcript) return;

          if (result.is_final) {
            console.log("[Deepgram] Final:", transcript);
            setInterimText("");
            const finalNowMs = Date.now();
            const durationMs = Math.max(0, Math.round(result.duration * 1000));
            const speechStartMs = segmentStartRef.current
              ? Date.parse(segmentStartRef.current)
              : NaN;
            const anchorMs = Number.isFinite(speechStartMs)
              ? speechStartMs
              : Math.max(0, finalNowMs - durationMs);

            callbacksRef.current.onFinalSegment({
              text: transcript,
              spokenAt: new Date(anchorMs).toISOString(),
              confidence: alt.confidence,
              durationMs,
              speaker: alt.words?.[0]?.speaker,
              words: alt.words?.map((w) => ({
                word: w.word,
                start: w.start,
                end: w.end,
                confidence: w.confidence,
                speaker: w.speaker,
              })),
            });
            segmentStartRef.current = null;
          } else {
            setInterimText(transcript);
          }
        }
      };

      ws.onerror = (event) => {
        console.error("[Deepgram] WebSocket error:", event);
        setError("Deepgram connection error");
        setIsConnected(false);
      };

      ws.onclose = (event) => {
        console.log("[Deepgram] WebSocket closed:", event.code, event.reason);
        setIsConnected(false);
        if (event.code !== 1000 && event.code !== 1001) {
          setError(`Connection closed: ${event.reason || event.code}`);
        }
      };
    } catch (err) {
      console.error("[Deepgram] Start failed:", err);
      const message =
        err instanceof Error ? err.message : "Failed to start transcription";
      setError(message);
      cleanup();
    }
  }, [cleanup]);

  const stop = useCallback(() => {
    cleanup();
  }, [cleanup]);

  return {
    interimText,
    isSpeaking,
    isConnected,
    isCapturing,
    isPaused,
    hasSystemAudio,
    activeDeviceId,
    error,
    analyserNode,
    start,
    stop,
    pause,
    resume,
    addSystemAudio,
    switchDevice,
  };
}
