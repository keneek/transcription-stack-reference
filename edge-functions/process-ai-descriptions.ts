/**
 * REFERENCE EXCERPT: Supabase Edge Function — AI Processing Pipeline
 *
 * This is a heavily condensed excerpt of a ~5800-line Deno edge function.
 * Only the transcription-relevant sections are shown.
 *
 * The full function handles:
 * - Batch AI description generation for files
 * - Whisper transcription for audio/video
 * - FFmpeg delegation to Lambda for large files
 * - Text chunking and embedding generation
 * - AI summary generation
 * - Cost tracking and progress updates
 *
 * Deployment: supabase functions deploy process-ai-descriptions
 * Invoked by: DB trigger (queue_file_processing) via pg_net HTTP POST
 * Queue: pgmq 'ai_description_generation'
 */

import OpenAI from "openai";

const openai = new OpenAI({ apiKey: Deno.env.get("OPENAI_API_KEY") });

// OpenAI Whisper supported formats
const WHISPER_SUPPORTED_FORMATS = new Set([
  "flac", "m4a", "mp3", "mp4", "mpeg", "mpga", "oga", "ogg", "wav", "webm",
]);

function needsFFmpegConversion(fileName: string): boolean {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  return !WHISPER_SUPPORTED_FORMATS.has(ext);
}

/**
 * Simplified flow for processing a file with transcription
 */
async function processFile(fileId: string, supabase: SupabaseClient) {
  const { data: file } = await supabase
    .schema("content")
    .from("files")
    .select("*")
    .eq("id", fileId)
    .single();

  const fileType = file.file_type; // 'video' | 'audio' | 'meeting' | 'image'

  // Check for existing transcription (from FFmpeg/Lambda or live meeting)
  const existingTranscription = file.metadata?.transcription;
  const { data: dbTranscript } = await supabase
    .schema("content")
    .from("transcripts")
    .select("transcript_text, extraction_method, duration_seconds")
    .eq("file_id", fileId)
    .maybeSingle();

  // Skip Whisper if transcript already exists (live meeting or FFmpeg)
  const needsSummaryOnly = existingTranscription || dbTranscript;

  let fullText = "";
  let extractionMethod = "";

  if (needsSummaryOnly && existingTranscription) {
    // Use existing transcription from FFmpeg/Lambda
    fullText = existingTranscription;
    extractionMethod = "ffmpeg-whisper";
  } else if (needsSummaryOnly && dbTranscript) {
    // Use existing transcript from live meeting
    fullText = dbTranscript.transcript_text;
    extractionMethod = dbTranscript.extraction_method;
  } else if (fileType === "video" || fileType === "audio") {
    // Check if file needs FFmpeg (too large or unsupported format)
    const WHISPER_MAX_SIZE = 25 * 1024 * 1024;
    const isLargeFile = file.file_size_bytes > WHISPER_MAX_SIZE;
    const needsConversion = needsFFmpegConversion(file.file_name);

    if (isLargeFile || needsConversion) {
      // Delegate to AWS Lambda for FFmpeg processing
      const lambdaUrl = Deno.env.get("VIDEO_PROCESSOR_URL");
      await fetch(`${lambdaUrl}/process-video`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file_id: fileId,
          dropbox_path: file.metadata?.original_path,
          file_name: file.file_name,
          file_type: fileType,
        }),
      });
      return; // Lambda will update metadata, trigger fires again
    }

    // Direct Whisper transcription for small supported files
    const audioResponse = await fetch(getSignedUrl(file.storage_path));
    const blob = await audioResponse.blob();
    const fileObj = new File([blob], `audio.${fileType === "video" ? "mp4" : "mp3"}`, { type: blob.type });

    const whisperResult = await openai.audio.transcriptions.create({
      file: fileObj,
      model: "whisper-1",
      language: "en",
      response_format: "verbose_json",
    });

    fullText = whisperResult.text;
    extractionMethod = "whisper-1";
  }

  if (!fullText) return;

  // Store transcript if not already in DB
  if (!dbTranscript) {
    await supabase.schema("content").from("transcripts").insert({
      file_id: fileId,
      transcript_text: fullText,
      extraction_method: extractionMethod,
      word_count: fullText.split(/\s+/).length,
    });
  }

  // Chunk the transcript for embedding
  const chunks = chunkText(fullText, { chunkSize: 1000, overlap: 200 });

  // Generate embeddings for each chunk
  for (let i = 0; i < chunks.length; i++) {
    const [small, large] = await Promise.all([
      openai.embeddings.create({ model: "text-embedding-3-small", input: chunks[i] }),
      openai.embeddings.create({ model: "text-embedding-3-large", input: chunks[i] }),
    ]);

    await supabase.schema("ai").from("embeddings").insert({
      content_type: "transcript",
      content_id: fileId, // Would be transcript.id in production
      chunk_index: i,
      text_content: chunks[i],
      embedding: small.data[0].embedding,
      embedding_large: large.data[0].embedding,
      project_id: file.project_id,
    });
  }

  // Generate AI summary (simplified — production uses structured prompts)
  const summary = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: "Summarize this transcript in 2-3 sentences." },
      { role: "user", content: fullText.substring(0, 4000) },
    ],
  });

  // Store summary
  await supabase.from("ai_descriptions").insert({
    entity_type: "file",
    entity_id: fileId,
    description: summary.choices[0].message.content,
  });

  // Update processing status
  await supabase.schema("content").from("files").update({
    processing_status: "completed",
  }).eq("id", fileId);
}

function chunkText(text: string, opts: { chunkSize: number; overlap: number }): string[] {
  const words = text.split(/\s+/);
  const chunks: string[] = [];
  for (let i = 0; i < words.length; i += opts.chunkSize - opts.overlap) {
    chunks.push(words.slice(i, i + opts.chunkSize).join(" "));
    if (i + opts.chunkSize >= words.length) break;
  }
  return chunks;
}
