/**
 * REFERENCE: OpenAI Whisper transcription helper for AWS Lambda
 *
 * Used by the video processor Lambda to transcribe audio files.
 * Whisper has a 25MB file size limit, so large videos must have
 * their audio extracted by FFmpeg first.
 */

/**
 * Audio transcription using OpenAI Whisper
 */

import OpenAI from 'openai'
import { readFile } from 'fs/promises'
import { getSecret } from './secrets'

// 25 MB limit for Whisper
const WHISPER_MAX_SIZE = 25 * 1024 * 1024

let openaiClient: OpenAI | null = null

function getOpenAI(): OpenAI {
  if (!openaiClient) {
    openaiClient = new OpenAI({
      apiKey: getSecret('OPENAI_API_KEY')
    })
  }
  return openaiClient
}

/**
 * Transcription result with text and duration
 */
export interface TranscriptionResult {
  text: string
  duration_seconds: number
}

/**
 * Transcribe audio file with Whisper
 * Returns both text and duration for cost calculation
 */
export async function transcribeAudio(audioPath: string): Promise<TranscriptionResult> {
  const openai = getOpenAI()
  const audioBuffer = await readFile(audioPath)
  
  // Check size
  if (audioBuffer.length > WHISPER_MAX_SIZE) {
    throw new Error(`Extracted audio still too large: ${(audioBuffer.length / 1024 / 1024).toFixed(1)} MB (max ${WHISPER_MAX_SIZE / 1024 / 1024} MB)`)
  }
  
  console.log(`🎙️ Sending ${(audioBuffer.length / 1024 / 1024).toFixed(1)} MB audio to Whisper...`)
  
  const audioFile = new File([audioBuffer], 'audio.mp3', { type: 'audio/mpeg' })
  
  const result = await openai.audio.transcriptions.create({
    file: audioFile,
    model: 'whisper-1',
    language: 'en',
    response_format: 'verbose_json'
  })
  
  // Extract duration from verbose_json response for cost calculation
  // Whisper's verbose_json includes duration in seconds
  const verboseResult = result as unknown as { text: string; duration?: number }
  const durationSeconds = verboseResult.duration ?? 0
  
  console.log(`📝 Transcription complete: ${result.text.length} chars, ${durationSeconds.toFixed(1)}s duration`)
  
  return {
    text: result.text,
    duration_seconds: durationSeconds
  }
}
