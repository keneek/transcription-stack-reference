-- Trigger-based AI processing queue
-- Fires when files are ready for transcription/summary/embedding
-- Uses pgmq for reliable message queuing and pg_net for HTTP invocation

CREATE OR REPLACE FUNCTION content.queue_file_processing()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_should_queue BOOLEAN := FALSE;
  v_has_new_transcription BOOLEAN := FALSE;
  v_message JSONB;
BEGIN
  -- Condition 1: Status changed to 'pending' (new files or retry)
  IF NEW.processing_status = 'pending' AND
     (OLD IS NULL OR OLD.processing_status IS DISTINCT FROM NEW.processing_status) THEN
    v_should_queue := TRUE;
  END IF;

  -- Condition 2: File in 'processing' status just received a transcription
  -- (happens when FFmpeg/Whisper completes and updates metadata)
  IF NEW.processing_status = 'processing' THEN
    v_has_new_transcription := (
      (NEW.metadata->>'transcription') IS NOT NULL AND
      (OLD IS NULL OR (OLD.metadata->>'transcription') IS NULL)
    );
    IF v_has_new_transcription THEN
      v_should_queue := TRUE;
    END IF;
  END IF;

  IF v_should_queue THEN
    v_message := jsonb_build_object(
      'entity_type', 'file',
      'entity_id', NEW.id::text,
      'file_type', NEW.file_type::text,
      'storage_path', NEW.storage_path,
      'queued_at', NOW()::text,
      'needs_summary_only', v_has_new_transcription
    );

    -- Queue the message for processing
    PERFORM pgmq.send('ai_description_generation', v_message);

    -- Immediately invoke the edge function via HTTP
    PERFORM net.http_post(
      url := (SELECT value FROM app_settings WHERE key = 'edge_function_base_url'),
      headers := '{"Content-Type": "application/json"}'::jsonb,
      body := '{}'::jsonb
    );
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER queue_file_processing
  AFTER INSERT OR UPDATE OF processing_status, metadata
  ON content.files
  FOR EACH ROW
  EXECUTE FUNCTION content.queue_file_processing();
