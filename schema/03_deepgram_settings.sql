-- Configurable Deepgram settings stored in app_settings table
-- Allows runtime configuration changes without code deployment
-- Read by parseDeepgramSettings() and merged with DEEPGRAM_DEFAULTS

INSERT INTO public.app_settings (key, value, description) VALUES
  ('deepgram_model',            'nova-3',   'Deepgram STT model (nova-3, nova-2)'),
  ('deepgram_language',         'en',       'Transcription language code'),
  ('deepgram_smart_format',     'true',     'Apply smart formatting (dates, times, numbers)'),
  ('deepgram_punctuate',        'true',     'Add punctuation and capitalization'),
  ('deepgram_interim_results',  'true',     'Show preliminary results during live streaming'),
  ('deepgram_diarize',          'true',     'Recognize speaker changes'),
  ('deepgram_endpointing',      '300',      'Pause detection threshold in ms (10-5000)'),
  ('deepgram_utterance_end_ms', '1500',     'Silence duration before finalizing utterance (ms)'),
  ('deepgram_vad_events',       'true',     'Send speech-started events'),
  ('deepgram_numerals',         'true',     'Convert spoken numbers to digits'),
  ('deepgram_dictation',        'true',     'Convert spoken punctuation to marks'),
  ('deepgram_profanity_filter', 'false',    'Remove profanity from transcripts'),
  ('deepgram_redact',           '',         'Redact sensitive info (comma-separated: pci, ssn, numbers)'),
  ('deepgram_keyterms',         '["your","domain","specific","terms"]', 'Domain-specific terms to boost recognition (JSON array)'),
  ('deepgram_find_replace',     '[]',       'Auto-correct rules as JSON array of {find, replace} objects')
ON CONFLICT (key) DO NOTHING;
