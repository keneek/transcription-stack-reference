/**
 * REFERENCE EXCERPT: AWS Lambda Video Processor
 *
 * Processes large video files that exceed OpenAI's 25MB Whisper limit.
 * Full file is ~1200 lines; this shows the core processing flow.
 *
 * Architecture:
 * - Lambda Layer provides FFmpeg at /opt/bin/ffmpeg
 * - Node.js 20 runtime, 10-minute timeout, 1024MB memory
 * - Secrets stored in AWS Secrets Manager
 *
 * Flow: Download from Dropbox → FFmpeg extract audio → Whisper transcribe → Update Supabase
 */

import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { exec } from "child_process";
import { promisify } from "util";
import { writeFile, readFile, unlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { transcribeAudio } from "./transcribe";

const execAsync = promisify(exec);

interface ProcessRequest {
  file_id: string;
  dropbox_path: string;
  file_name: string;
  file_type: "video" | "audio";
}

export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const request: ProcessRequest = JSON.parse(event.body || "{}");
  const { file_id, dropbox_path, file_name, file_type } = request;

  const workDir = join(tmpdir(), randomUUID());

  try {
    // 1. Download video from source (e.g., Dropbox temp link)
    const tempLink = await getDropboxTempLink(dropbox_path);
    const videoPath = join(workDir, file_name);
    const response = await fetch(tempLink);
    const buffer = Buffer.from(await response.arrayBuffer());
    await writeFile(videoPath, buffer);

    // 2. Extract audio with FFmpeg
    const audioPath = join(workDir, "audio.mp3");
    const ffmpegPath = "/opt/bin/ffmpeg"; // Lambda Layer
    await execAsync(
      `${ffmpegPath} -i "${videoPath}" -vn -acodec libmp3lame -ab 64k -ar 22050 "${audioPath}"`
    );

    // 3. Transcribe with Whisper
    const { text, duration_seconds } = await transcribeAudio(audioPath);

    // 4. Update Supabase with transcription
    const supabase = getServiceRoleClient();
    await supabase
      .schema("content")
      .from("files")
      .update({
        metadata: {
          transcription: text,
          transcription_duration_seconds: duration_seconds,
        },
      })
      .eq("id", file_id);

    // The metadata update triggers queue_file_processing again
    // with needs_summary_only=true for embedding generation

    return {
      statusCode: 200,
      body: JSON.stringify({
        success: true,
        transcription_length: text.length,
        duration_seconds,
      }),
    };
  } finally {
    // Cleanup temp files
    await unlink(join(workDir, "*")).catch(() => {});
  }
}
