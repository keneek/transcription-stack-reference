-- Session access control: who can see/edit/delete meeting sessions
-- Central function returns a role string or NULL for denied access

CREATE OR REPLACE FUNCTION content.is_session_participant(p_session_id UUID, p_user_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT EXISTS (
    SELECT 1 FROM content.session_participants
    WHERE session_id = p_session_id AND user_id = p_user_id
  );
$$;

CREATE OR REPLACE FUNCTION content.can_access_session(p_session_id UUID, p_user_id UUID)
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER AS $$
DECLARE
  v_created_by UUID;
  v_project_id UUID;
BEGIN
  SELECT created_by, project_id INTO v_created_by, v_project_id
    FROM content.meeting_sessions
   WHERE id = p_session_id;

  IF NOT FOUND THEN RETURN NULL; END IF;

  -- Creator always has access
  IF v_created_by = p_user_id THEN RETURN 'creator'; END IF;

  -- Session participant
  IF content.is_session_participant(p_session_id, p_user_id) THEN
    RETURN 'participant';
  END IF;

  -- Admin users (check your own permission system here)
  -- Example: IF is_admin(p_user_id) THEN RETURN 'admin'; END IF;

  -- Project member (if session is linked to a project)
  IF v_project_id IS NOT NULL AND has_project_access(v_project_id, p_user_id) THEN
    RETURN 'project_member';
  END IF;

  RETURN NULL;
END;
$$;

-- RLS policies on meeting_sessions
CREATE POLICY "sessions_select" ON content.meeting_sessions FOR SELECT
  USING (content.can_access_session(id, auth.uid()) IS NOT NULL);

CREATE POLICY "sessions_insert" ON content.meeting_sessions FOR INSERT
  WITH CHECK (created_by = auth.uid());

CREATE POLICY "sessions_update" ON content.meeting_sessions FOR UPDATE
  USING (content.can_access_session(id, auth.uid()) IS NOT NULL);

CREATE POLICY "sessions_delete" ON content.meeting_sessions FOR DELETE
  USING (content.can_access_session(id, auth.uid()) IN ('creator', 'admin'));

-- Segment and participant policies delegate to session access
CREATE POLICY "segments_select" ON content.transcript_segments FOR SELECT
  USING (EXISTS (SELECT 1 FROM content.meeting_sessions ms WHERE ms.id = session_id));

CREATE POLICY "segments_insert" ON content.transcript_segments FOR INSERT
  WITH CHECK (user_id = auth.uid());

CREATE POLICY "participants_select" ON content.session_participants FOR SELECT
  USING (EXISTS (SELECT 1 FROM content.meeting_sessions ms WHERE ms.id = session_id));

CREATE POLICY "participants_insert" ON content.session_participants FOR INSERT
  WITH CHECK (user_id = auth.uid());
