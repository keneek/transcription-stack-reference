/**
 * REFERENCE EXCERPT: Live Transcription Component
 *
 * This is a simplified excerpt showing the key integration points.
 * The production component is ~800 lines and includes:
 * - Full ShadCN UI with cards, buttons, badges, dropdowns
 * - Audio device selection and level meter
 * - Speaker panel with name editing and merge controls
 * - Audio recording controls and upload progress
 * - Session title/project/visibility editing
 * - Audio enhancement (via AWS Lambda)
 *
 * The critical integration pattern is shown below.
 */

'use client'

import { useState, useCallback, useRef } from 'react'
import { useDeepgramStream, type FinalSegment } from '../hooks/useDeepgramStream'
import { useTranscriptionSession } from '../hooks/useTranscriptionSession'
import { useAudioRecorder } from '../hooks/useAudioRecorder'

interface LiveTranscriptionProps {
  sessionId: string
  userId: string
  onSessionEnded?: () => void
}

export function LiveTranscription({ sessionId, userId, onSessionEnded }: LiveTranscriptionProps) {
  const sequenceRef = useRef(0)

  // Hook 1: Session lifecycle (load data, Realtime subscriptions, segment persistence)
  const {
    segments,
    participants,
    session,
    sendSegment,
    endSession,
    updateSession,
  } = useTranscriptionSession({ sessionId, userId })

  // Hook 2: Audio recording (MediaRecorder → IndexedDB → Supabase Storage)
  const {
    isRecording,
    startRecording,
    stopRecording,
    uploadRecording,
  } = useAudioRecorder({ sessionId, userId })

  // Hook 3: Deepgram WebSocket streaming
  const {
    interimText,
    isSpeaking,
    isConnected,
    error,
    start: startDeepgram,
    stop: stopDeepgram,
    addSystemAudio,
  } = useDeepgramStream({
    sessionId,
    onFinalSegment: useCallback((segment: FinalSegment) => {
      const seq = sequenceRef.current++
      // Each final segment is persisted to the database
      sendSegment(segment.text, segment.spokenAt, seq, {
        deepgramSpeaker: segment.speaker,
        confidence: segment.confidence,
        durationMs: segment.durationMs,
        words: segment.words,
      })
    }, [sendSegment]),
    onStreamReady: useCallback((stream: MediaStream) => {
      // Start recording when the audio stream is ready
      startRecording(stream)
    }, [startRecording]),
  })

  // Start: begins Deepgram streaming and audio recording
  const handleStart = useCallback(async () => {
    await startDeepgram()
  }, [startDeepgram])

  // End: stops streaming, uploads recording, ends session (persists transcript)
  const handleEnd = useCallback(async () => {
    stopDeepgram()
    await stopRecording()
    await uploadRecording()
    const result = await endSession()
    if (result) onSessionEnded?.()
  }, [stopDeepgram, stopRecording, uploadRecording, endSession, onSessionEnded])

  return (
    <div>
      {/* Session header: title, project, visibility controls */}
      {/* Deepgram connection status indicator */}
      {/* Start/Stop buttons */}
      {/* System audio sharing button */}
      {/* Audio level meter (from analyserNode) */}
      {/* Speaker panel with name editing */}
      {/* Transcript display: segments mapped to speaker-labeled lines */}
      {/* Interim text display (current in-progress recognition) */}
      {/* Participant list with speaking indicators */}
    </div>
  )
}
