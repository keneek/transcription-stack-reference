/**
 * REFERENCE EXCERPT: Session Lobby Component
 *
 * Pre-session UI for starting, joining, and managing transcription sessions.
 * The production component includes:
 * - "Start New Session" with project/title selection
 * - "Join Session" by 6-character code
 * - Session history list with search/filter
 * - Delete session with confirmation
 * - Permission-gated controls
 *
 * Key patterns shown below.
 */

'use client'

import { useState, useEffect } from 'react'

interface SessionLobbyProps {
  userId: string
  projects: { id: string; name: string }[]
  onSessionCreated: (sessionId: string) => void
  onSessionJoined: (sessionId: string) => void
}

export function SessionLobby({ userId, projects, onSessionCreated, onSessionJoined }: SessionLobbyProps) {
  const [sessions, setSessions] = useState<MeetingSession[]>([])
  const [joinCode, setJoinCode] = useState('')

  // Load existing sessions
  useEffect(() => {
    fetch('/api/transcriptions/sessions')
      .then(res => res.json())
      .then(data => setSessions(data.sessions))
  }, [])

  // Create a new session
  const handleCreate = async (projectId: string | null, title: string) => {
    const res = await fetch('/api/transcriptions/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, title }),
    })
    const { session } = await res.json()
    onSessionCreated(session.id)
  }

  // Join by code
  const handleJoin = async () => {
    const res = await fetch('/api/transcriptions/sessions/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ joinCode: joinCode.toUpperCase() }),
    })
    const { session } = await res.json()
    onSessionJoined(session.id)
  }

  return (
    <div>
      {/* "Start Session" form with project dropdown and title input */}
      {/* "Join Session" form with 6-character code input */}
      {/* Session history list with status badges, participant counts, timestamps */}
      {/* Delete buttons (permission-gated) */}
    </div>
  )
}

interface MeetingSession {
  id: string
  title: string | null
  status: 'active' | 'ended'
  started_at: string
  ended_at: string | null
  project_id: string | null
  join_code: string
}
