/**
 * REFERENCE: Transcript text builder and speaker resolution
 *
 * Core logic shared between session-end and rebuild-transcript routes.
 * Handles Deepgram diarization speaker mapping:
 * - speaker_names JSONB with __host, __merges, and name overrides
 * - resolveCanonical() follows merge chains
 * - buildTranscriptText() creates "Speaker [time]: text" formatted output
 */

export interface TranscriptSegmentInput {
  user_id: string
  segment_text: string
  spoken_at: string
  deepgram_speaker: number | null
}

export interface BuildTranscriptResult {
  text: string
  wordCount: number
  durationSeconds: number
}

/**
 * Speaker names JSONB structure stored on meeting_sessions.speaker_names:
 *   { "1": "Carter", "3": "Alex", "__host": 2, "__merges": { "4": "2" } }
 *
 * - Numeric string keys → display name overrides for that Deepgram speaker
 * - __host → which Deepgram speaker number is the session host ("me")
 *   Falls back to 0 when absent (legacy behavior)
 * - __merges → maps one speaker number to another canonical speaker number
 *   e.g. { "4": "2" } means Speaker 4 is actually the same person as Speaker 2
 */

export function getHostSpeaker(speakerNames: Record<string, unknown>): number {
  const h = speakerNames.__host
  if (typeof h === 'number') return h
  if (typeof h === 'string' && !isNaN(Number(h))) return Number(h)
  return 0
}

export function getMerges(speakerNames: Record<string, unknown>): Record<string, string> {
  const m = speakerNames.__merges
  if (m && typeof m === 'object' && !Array.isArray(m)) return m as Record<string, string>
  return {}
}

export function getNameOverrides(speakerNames: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [k, v] of Object.entries(speakerNames)) {
    if (k.startsWith('__')) continue
    if (typeof v === 'string') result[k] = v
  }
  return result
}

/** Follows merge chain to find the canonical speaker number. */
export function resolveCanonical(speaker: number, merges: Record<string, string>): number {
  const visited = new Set<string>()
  let current = String(speaker)
  while (merges[current] != null && !visited.has(current)) {
    visited.add(current)
    current = merges[current]!
  }
  return Number(current)
}

/**
 * Builds formatted transcript text from raw segments, resolving speaker names
 * via the speaker_names map (for diarized Deepgram speakers) and userNameMap
 * (for mic-only participants).
 *
 * Shared between the session-end route and the rebuild-transcript route.
 */
export function buildTranscriptText(
  segments: TranscriptSegmentInput[],
  speakerNames: Record<string, string>,
  userNameMap: Map<string, string>,
  systemAudioUserId: string | null
): BuildTranscriptResult {
  let text = ''
  let lastSpeaker = ''

  for (const seg of segments) {
    const speakerName = resolveSpeakerName(
      seg.user_id,
      seg.deepgram_speaker,
      systemAudioUserId,
      speakerNames,
      userNameMap
    )

    const time = new Date(seg.spoken_at).toLocaleTimeString('en-US', {
      hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true,
    })

    if (speakerName !== lastSpeaker) {
      if (text) text += '\n\n'
      text += `${speakerName} [${time}]: ${seg.segment_text}`
      lastSpeaker = speakerName
    } else {
      text += ' ' + seg.segment_text
    }
  }

  const wordCount = text.split(/\s+/).filter(Boolean).length

  const first = segments[0]
  const last = segments[segments.length - 1]
  const durationSeconds = first && last
    ? Math.round((new Date(last.spoken_at).getTime() - new Date(first.spoken_at).getTime()) / 1000)
    : 0

  return { text, wordCount, durationSeconds }
}

/**
 * Resolves a human-readable speaker label from segment metadata.
 * Supports host override (__host), merges (__merges), and name overrides.
 */
export function resolveSpeakerName(
  segUserId: string,
  deepgramSpeaker: number | null,
  systemAudioUserId: string | null,
  speakerNames: Record<string, string>,
  userNameMap: Map<string, string>
): string {
  if (deepgramSpeaker != null && (segUserId === systemAudioUserId || systemAudioUserId === null)) {
    const merges = getMerges(speakerNames as Record<string, unknown>)
    const canonical = resolveCanonical(deepgramSpeaker, merges)
    const hostSpeaker = getHostSpeaker(speakerNames as Record<string, unknown>)
    const names = getNameOverrides(speakerNames as Record<string, unknown>)

    if (canonical === hostSpeaker) {
      return userNameMap.get(segUserId ?? '') ?? 'You'
    }
    return names[String(canonical)] ?? `Speaker ${canonical}`
  }
  return userNameMap.get(segUserId) ?? 'Unknown'
}

/**
 * Detects the system audio user from segment data when the session field is null
 * (e.g., system audio was released before session ended).
 */
export function detectSystemAudioUser(
  sessionSystemAudioUserId: string | null,
  segments: TranscriptSegmentInput[]
): string | null {
  if (sessionSystemAudioUserId) return sessionSystemAudioUserId
  const diarizedSeg = segments.find(s => s.deepgram_speaker != null)
  return diarizedSeg?.user_id ?? null
}
