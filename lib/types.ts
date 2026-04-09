/**
 * REFERENCE: Shared TypeScript types for transcription
 */

type ContentVisibility = 'internal' | 'project' | 'public'

export interface MeetingSessionRow {
  id: string
  project_id: string | null
  title: string | null
  join_code: string
  mode: string
  status: string
  created_by: string
  started_at: string
  ended_at: string | null
  last_segment_at: string | null
  metadata: Record<string, unknown>
  file_id: string | null
  created_at: string
  visibility: ContentVisibility
}

export interface SessionParticipantRow {
  id: string
  session_id: string
  user_id: string
  joined_at: string
  left_at: string | null
  is_recording: boolean
}

export interface TranscriptSegmentRow {
  id: string
  session_id: string
  user_id: string
  segment_text: string
  spoken_at: string
  duration_ms: number | null
  sequence_num: number
  deepgram_speaker: number | null
  confidence: number | null
  created_at: string
}

export interface MeetingSessionInsert {
  project_id?: string | null
  title?: string | null
  join_code: string
  mode?: string
  status?: string
  created_by: string
  started_at?: string
  ended_at?: string | null
  last_segment_at?: string | null
  metadata?: Record<string, unknown>
  file_id?: string | null
  visibility?: ContentVisibility
}

export interface TranscriptSegmentInsert {
  session_id: string
  user_id: string
  segment_text: string
  spoken_at: string
  duration_ms?: number | null
  sequence_num: number
  deepgram_speaker?: number | null
  confidence?: number | null
}
