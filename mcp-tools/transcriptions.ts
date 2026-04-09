/**
 * REFERENCE: MCP (Model Context Protocol) tools for transcript access
 *
 * Three tools registered on an MCP server:
 * 1. search_transcriptions — Hybrid search over all transcripts
 * 2. list_transcription_sessions — Discover meeting sessions
 * 3. get_live_transcript — Read segments from a specific session
 *
 * These tools let AI agents (Claude, etc.) search and read transcripts
 * via the MCP protocol. They follow the same hybrid search pattern as
 * the web API but with additional features:
 * - Project resolution by name (fuzzy matching)
 * - Relative time windows (24h, 7d, 2w)
 * - Speaker filtering by name or Deepgram ID
 * - Portal user PII stripping
 * - Structured output with suggested follow-ups
 *
 * Dependencies: MCP SDK, Zod for schema validation, embedding/reranking libs
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Database } from "@/types/database"; // Application-specific: generated Supabase types
import { getUserSupabase } from "@/lib/mcp/supabase-client"; // Application-specific: user-scoped Supabase client from MCP context
import { formatError, getUserId, getUserRole } from "./shared"; // Application-specific: MCP helper utilities
import { embedTextForSearch } from "@/lib/ai/gateway-embed"; // Application-specific: OpenAI embedding wrapper
import { rerankSearchResults } from "@/lib/ai/reranker"; // Application-specific: Jina reranker wrapper
import { geminiEmbedQuery } from "@/lib/ai/gemini-embed"; // Application-specific: Gemini embedding wrapper
import {
  getHostSpeaker,
  getMerges,
  getNameOverrides,
  resolveCanonical,
} from "@/lib/transcription-helpers";

const RELATIVE_WINDOW_REGEX = /^(\d+)([hdw])$/i;

type TimeWindow = {
  fromIso?: string;
  toIso?: string;
};

export function resolveTimeWindow(
  dateFrom?: string,
  dateTo?: string,
  relativeWindow?: string,
): TimeWindow {
  let fromIso = dateFrom;
  let toIso = dateTo;

  if (relativeWindow) {
    const match = relativeWindow.match(RELATIVE_WINDOW_REGEX);
    if (!match || !match[1] || !match[2]) {
      throw new Error(
        'relative_window must use format like "24h", "7d", or "2w".',
      );
    }

    const value = Number(match[1]);
    const unit = match[2].toLowerCase();
    const multiplier =
      unit === "h"
        ? 60 * 60 * 1000
        : unit === "d"
          ? 24 * 60 * 60 * 1000
          : 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    fromIso = new Date(now - value * multiplier).toISOString();
    toIso = new Date(now).toISOString();
  }

  if (fromIso && Number.isNaN(Date.parse(fromIso))) {
    throw new Error(
      `Invalid date_from value: "${fromIso}". Use an ISO-8601 timestamp.`,
    );
  }
  if (toIso && Number.isNaN(Date.parse(toIso))) {
    throw new Error(
      `Invalid date_to value: "${toIso}". Use an ISO-8601 timestamp.`,
    );
  }

  return { fromIso, toIso };
}

async function resolveProjectId(
  supabase: ReturnType<typeof getUserSupabase>,
  projectId?: string,
  projectName?: string,
): Promise<string | undefined> {
  if (projectId) {
    const { data } = await supabase
      .from("projects")
      .select("id")
      .eq("id", projectId)
      .maybeSingle();
    if (data) return data.id;

    const { data: prime } = await supabase
      .from("projects")
      .select("id")
      .eq("prime_project_id", projectId)
      .maybeSingle();
    if (prime) return prime.id;

    return projectId;
  }
  if (!projectName) return undefined;

  const { data: projects, error } = await supabase
    .from("projects")
    .select("id, name")
    .ilike("name", `%${projectName}%`)
    .limit(10);

  if (error)
    throw new Error(`Failed to resolve project name: ${error.message}`);
  if (!projects || projects.length === 0) {
    throw new Error(`No projects found matching "${projectName}".`);
  }
  if (projects.length > 1) {
    const options = projects.map((p) => `${p.name} (${p.id})`).join("; ");
    throw new Error(
      `Multiple projects matched "${projectName}". Use project_id for precision. Matches: ${options}`,
    );
  }
  return projects[0]!.id;
}

export function resolveFileTypeFilter(
  source: "meeting" | "audio" | "all",
  fileType?: "meeting" | "audio" | "video" | "all",
): string | undefined {
  if (fileType && fileType !== "all") return fileType;
  if (source === "all") return undefined;
  return source;
}

export function escapeIlike(value: string): string {
  return value.replace(/[%_]/g, (m) => `\\${m}`);
}

export function registerTranscriptionTools(server: McpServer) {
  server.registerTool(
    "search_transcriptions",
    {
      title: "Search Transcriptions",
      description:
        "Search all transcripts (live meetings and Dropbox audio) using hybrid search (full-text + semantic). " +
        "Returns relevance-ranked results with project info, AI summaries, and transcript excerpts. " +
        "Semantic mode (default) uses OpenAI embeddings to find conceptually related content; " +
        "set semantic=false for faster keyword-only matching.",
      inputSchema: {
        query: z
          .string()
          .describe("Search query — keywords or a natural language question"),
        project_id: z
          .string()
          .uuid()
          .optional()
          .describe("Filter by project UUID (most precise)"),
        project_name: z
          .string()
          .optional()
          .describe(
            "Filter by project name (substring match, resolved to UUID)",
          ),
        source: z
          .enum(["meeting", "audio", "all"])
          .default("all")
          .describe(
            "Transcript source: meeting (live sessions), audio (Dropbox audio/video), or all",
          ),
        file_type: z
          .enum(["meeting", "audio", "video", "all"])
          .optional()
          .describe(
            "Optional explicit file type filter (overrides source when set).",
          ),
        semantic: z
          .boolean()
          .default(true)
          .describe(
            "Generate OpenAI embedding for semantic search. Set false for keyword-only (faster, no cost)",
          ),
        session_id: z
          .string()
          .uuid()
          .optional()
          .describe("Filter to a specific meeting session UUID"),
        session_title: z
          .string()
          .optional()
          .describe("Fuzzy session title filter (meeting sessions)"),
        date_from: z
          .string()
          .optional()
          .describe("Only include results on/after this ISO-8601 timestamp"),
        date_to: z
          .string()
          .optional()
          .describe("Only include results on/before this ISO-8601 timestamp"),
        relative_window: z
          .string()
          .regex(RELATIVE_WINDOW_REGEX)
          .optional()
          .describe(
            "Relative window for recency filtering, like 24h, 7d, or 2w",
          ),
        speaker_name: z
          .string()
          .optional()
          .describe(
            "Optional speaker/person name hint for meeting session filtering",
          ),
        speaker_id: z
          .number()
          .int()
          .optional()
          .describe(
            "Optional Deepgram speaker ID filter for meeting session filtering",
          ),
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Max results to return"),
        offset: z.coerce
          .number()
          .int()
          .min(0)
          .max(1000)
          .default(0)
          .describe("Pagination offset"),
      },
    },
    async (
      {
        query,
        project_id,
        project_name,
        source,
        file_type,
        semantic,
        session_id,
        session_title,
        date_from,
        date_to,
        relative_window,
        speaker_name,
        speaker_id,
        limit,
        offset,
      },
      extra,
    ) => {
      try {
        const userId = getUserId(extra);
        const supabase = getUserSupabase(extra);
        const role = await getUserRole(userId);
        const projectFilter = await resolveProjectId(
          supabase,
          project_id,
          project_name,
        );
        const { fromIso, toIso } = resolveTimeWindow(
          date_from,
          date_to,
          relative_window,
        );

        let embeddingString: string | null = null;
        let embeddingLargeString: string | null = null;
        let embeddingGeminiString: string | null = null;
        if (semantic) {
          const embedPromises: Promise<void>[] = [];

          embedPromises.push(
            embedTextForSearch(query).then(({ embedding, embeddingLarge }) => {
              embeddingString = JSON.stringify(embedding);
              embeddingLargeString = JSON.stringify(embeddingLarge);
            }),
          );

          embedPromises.push(
            geminiEmbedQuery(query)
              .then(({ embedding: gemEmb }) => {
                embeddingGeminiString = JSON.stringify(gemEmb);
              })
              .catch((err) => {
                console.warn("Gemini query embed failed:", err);
              }),
          );

          await Promise.all(embedPromises);
        }

        const fileTypeFilter = resolveFileTypeFilter(source, file_type);
        const speakerFilter =
          speaker_name?.trim() ||
          (speaker_id !== undefined ? String(speaker_id) : undefined);

        const overfetchLimit = limit * 3;
        const { data: results, error } = await supabase.rpc(
          "search_content_hybrid",
          {
            query_text: query,
            query_embedding: embeddingString ?? undefined,
            query_embedding_large: embeddingLargeString ?? undefined,
            query_embedding_gemini: embeddingGeminiString ?? undefined,
            match_threshold: semantic ? 0.3 : 0.0,
            match_count: overfetchLimit,
            project_filter: projectFilter,
            source_filter: undefined,
            file_type_filter: fileTypeFilter,
            session_id_filter: session_id,
            session_title_filter: session_title,
            date_from_filter: fromIso,
            date_to_filter: toIso,
            speaker_filter: speakerFilter,
            offset_count: offset,
            visibility_filter: !role.isInternalUser ? "project" : undefined,
          },
        );

        if (error) throw new Error(error.message);
        if (!results || results.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `No transcriptions matched your search for "${query}".`,
              },
            ],
          };
        }

        const sourceLabel = (r: HybridResult) => {
          if (r.file_type === "meeting") return "Live Meeting";
          if (r.file_type === "audio") return "Audio File";
          if (r.file_type === "video") return "Video File";
          return r.file_type ?? "Unknown";
        };

        const cleaned = (results as HybridResult[]).map((r) => {
          if (!role.isInternalUser) {
            r.user_name = null;
            r.storage_path = null;
            r.dropbox_path = null;
            if (r.project_name) {
              r.project_name = r.project_name.replace(/^\d{2}-\d{3,4}\s*/, "");
            }
          }
          return r;
        });

        const { results: rerankedTranscripts } = await rerankSearchResults({
          query,
          results: cleaned,
          toDocument: (r) => {
            const excerpt = r.transcript_excerpt || r.ai_description || "";
            return `${r.session_title || r.file_name || ""}: ${excerpt}`.substring(
              0,
              1000,
            );
          },
          topN: limit,
          userId,
        });
        const typedResults = rerankedTranscripts;
        const output = typedResults.map((r) => {
          const score = (r.combined_score * 100).toFixed(0);
          const project = r.project_name || "No project";
          const name = r.session_title || r.file_name || "Untitled";

          let entry = `### [Score: ${score}%] ${project} — ${name}\n`;

          const datePart = r.created_at
            ? new Date(r.created_at).toLocaleDateString("en-US", {
                year: "numeric",
                month: "short",
                day: "numeric",
              })
            : "Unknown date";
          entry += `**Date:** ${datePart} | **Source:** ${sourceLabel(r)}`;
          if (r.session_id) {
            entry += ` | **Session ID:** ${r.session_id}`;
          }
          if (r.total_chunks && r.total_chunks > 1) {
            entry += ` | **Chunk:** ${(r.chunk_index ?? 0) + 1} of ${r.total_chunks}`;
          }
          entry += "\n";

          if (r.ai_description) {
            entry += `**Summary:** ${r.ai_description}\n`;
          }

          if (r.transcript_excerpt) {
            entry += `\n> ${r.transcript_excerpt.replace(/\n/g, "\n> ")}\n`;
          }

          return entry;
        });

        const suggestedFollowups: string[] = [];
        const topSession = typedResults.find((r) => !!r.session_id)?.session_id;
        if (topSession) {
          suggestedFollowups.push(
            `Use get_live_transcript with session_id="${topSession}" to pull exact conversation segments.`,
          );
        }
        if (typedResults.length === limit) {
          suggestedFollowups.push(
            `Re-run search_transcriptions with offset=${offset + limit} to fetch additional results.`,
          );
        }
        if (!session_id && !session_title) {
          suggestedFollowups.push(
            "If you recognize a likely session, narrow with session_title or session_id for higher precision.",
          );
        }

        const payload = {
          query,
          search_mode: semantic ? "hybrid" : "keyword",
          filters: {
            project_id: projectFilter ?? null,
            file_type: fileTypeFilter ?? null,
            session_id: session_id ?? null,
            session_title: session_title ?? null,
            date_from: fromIso ?? null,
            date_to: toIso ?? null,
            speaker_filter: speakerFilter ?? null,
            limit,
            offset,
          },
          count: typedResults.length,
          results: typedResults,
          suggested_followups: suggestedFollowups,
        };

        const searchType = semantic
          ? "hybrid (FTS + semantic)"
          : "keyword (FTS only)";
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Found ${results.length} result(s) for "${query}" [${searchType}]` +
                ` with offset ${offset}:\n\n${output.join("\n---\n\n")}\n\n` +
                `Structured output:\n${JSON.stringify(payload, null, 2)}`,
            },
          ],
        };
      } catch (err) {
        return { content: formatError(err), isError: true };
      }
    },
  );

  server.registerTool(
    "list_transcription_sessions",
    {
      title: "List Transcription Sessions",
      description:
        "Discover meeting transcription sessions with project/title/date/status/participant filters. " +
        "Use this before deep transcript pulls to find relevant session IDs.",
      inputSchema: {
        project_id: z
          .string()
          .uuid()
          .optional()
          .describe("Filter by project UUID"),
        project_name: z
          .string()
          .optional()
          .describe("Filter by project name (resolved to project UUID)"),
        title_query: z
          .string()
          .optional()
          .describe("Session title substring or fuzzy hint"),
        status: z
          .enum(["active", "ended", "all"])
          .default("all")
          .describe("Session status filter"),
        participant_name: z
          .string()
          .optional()
          .describe("Filter sessions that include a participant name"),
        date_from: z
          .string()
          .optional()
          .describe("Only sessions starting on/after this ISO-8601 timestamp"),
        date_to: z
          .string()
          .optional()
          .describe("Only sessions starting on/before this ISO-8601 timestamp"),
        relative_window: z
          .string()
          .regex(RELATIVE_WINDOW_REGEX)
          .optional()
          .describe("Relative recency window like 24h, 7d, or 2w"),
        sort: z
          .enum(["started_at_desc", "started_at_asc", "relevance"])
          .default("started_at_desc")
          .describe("Sort order; relevance works best with title_query"),
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Max sessions to return"),
        offset: z.coerce
          .number()
          .int()
          .min(0)
          .max(1000)
          .default(0)
          .describe("Pagination offset"),
      },
    },
    async (
      {
        project_id,
        project_name,
        title_query,
        status,
        participant_name,
        date_from,
        date_to,
        relative_window,
        sort,
        limit,
        offset,
      },
      extra,
    ) => {
      try {
        const userId = getUserId(extra);
        const supabase = getUserSupabase(extra);
        const role = await getUserRole(userId);
        const normalizedParticipantName = participant_name?.trim();
        const projectFilter = await resolveProjectId(
          supabase,
          project_id,
          project_name,
        );
        const { fromIso, toIso } = resolveTimeWindow(
          date_from,
          date_to,
          relative_window,
        );

        let participantUserIds: string[] | null = null;
        if (normalizedParticipantName) {
          const { data: matchedUsers, error: usersErr } = await supabase
            .from("users")
            .select("id, full_name")
            .ilike("full_name", `%${normalizedParticipantName}%`)
            .limit(25);
          if (usersErr) throw new Error(usersErr.message);
          participantUserIds = (matchedUsers ?? []).map((u) => u.id);
          if (participantUserIds.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `No participants found matching "${normalizedParticipantName}".`,
                },
              ],
            };
          }
        }

        if (participantUserIds) {
          const { data: participantSessions, error: participantErr } =
            await supabase
              .schema("content")
              .from("session_participants")
              .select("session_id")
              .in("user_id", participantUserIds);
          if (participantErr) throw new Error(participantErr.message);
          const allowedSessionIds = [
            ...new Set((participantSessions ?? []).map((r) => r.session_id)),
          ];
          if (allowedSessionIds.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `No sessions found for participant filter "${normalizedParticipantName}".`,
                },
              ],
            };
          }
        }

        let query = supabase
          .schema("content")
          .from("meeting_sessions")
          .select(
            "id, title, status, started_at, ended_at, last_segment_at, project_id, created_by, visibility",
          );

        if (projectFilter) query = query.eq("project_id", projectFilter);
        if (status !== "all") query = query.eq("status", status);
        if (title_query?.trim())
          query = query.ilike("title", `%${escapeIlike(title_query.trim())}%`);
        if (fromIso) query = query.gte("started_at", fromIso);
        if (toIso) query = query.lte("started_at", toIso);
        if (!role.isInternalUser) query = query.neq("visibility", "internal");

        const fetchSize =
          sort === "relevance" ? Math.min(300, offset + limit + 200) : limit;
        if (sort === "started_at_asc") {
          query = query.order("started_at", { ascending: true });
        } else {
          query = query.order("started_at", { ascending: false });
        }
        query = query.range(
          sort === "relevance" ? 0 : offset,
          (sort === "relevance" ? 0 : offset) + fetchSize - 1,
        );

        const { data: sessions, error: sessionsErr } = await query;
        if (sessionsErr) throw new Error(sessionsErr.message);
        if (!sessions || sessions.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No transcription sessions found for the current filters.",
              },
            ],
          };
        }

        let filteredSessions = sessions;
        if (participantUserIds) {
          const { data: participantRows, error: participantErr } =
            await supabase
              .schema("content")
              .from("session_participants")
              .select("session_id")
              .in("user_id", participantUserIds)
              .in(
                "session_id",
                sessions.map((s) => s.id),
              );
          if (participantErr) throw new Error(participantErr.message);
          const allowed = new Set(
            (participantRows ?? []).map((r) => r.session_id),
          );
          filteredSessions = sessions.filter((s) => allowed.has(s.id));
        }

        if (filteredSessions.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No transcription sessions remained after participant filtering.",
              },
            ],
          };
        }

        if (sort === "relevance" && title_query?.trim()) {
          const needle = title_query.trim();
          filteredSessions = filteredSessions
            .map((session) => ({
              session,
              score: computeTitleRelevance(needle, session.title ?? ""),
            }))
            .sort((a, b) => b.score - a.score)
            .map((item) => item.session);
        }

        const paged =
          sort === "relevance"
            ? filteredSessions.slice(offset, offset + limit)
            : filteredSessions;
        const sessionIds = paged.map((s) => s.id);
        const projectIds = [
          ...new Set(
            paged.map((s) => s.project_id).filter(Boolean) as string[],
          ),
        ];

        const [projectsRes, participantsRes] = await Promise.all([
          projectIds.length
            ? supabase.from("projects").select("id, name").in("id", projectIds)
            : Promise.resolve({ data: [], error: null }),
          sessionIds.length
            ? supabase
                .schema("content")
                .from("session_participants")
                .select("session_id, user_id")
                .in("session_id", sessionIds)
            : Promise.resolve({ data: [], error: null }),
        ]);

        if (projectsRes.error) throw new Error(projectsRes.error.message);
        if (participantsRes.error)
          throw new Error(participantsRes.error.message);

        const projectNameById = new Map(
          (projectsRes.data ?? []).map((p) => [p.id, p.name]),
        );
        const participantRows = participantsRes.data ?? [];
        const participantUserIdsForLookup = [
          ...new Set(participantRows.map((r) => r.user_id)),
        ];

        const usersRes = participantUserIdsForLookup.length
          ? await supabase
              .from("users")
              .select("id, full_name")
              .in("id", participantUserIdsForLookup)
          : { data: [], error: null as { message: string } | null };
        if (usersRes.error) throw new Error(usersRes.error.message);

        const userNameById = new Map(
          (usersRes.data ?? []).map((u) => [u.id, u.full_name]),
        );
        const participantNamesBySession = new Map<string, string[]>();
        const participantCountBySession = new Map<string, number>();
        for (const row of participantRows) {
          participantCountBySession.set(
            row.session_id,
            (participantCountBySession.get(row.session_id) ?? 0) + 1,
          );
          const list = participantNamesBySession.get(row.session_id) ?? [];
          const name = userNameById.get(row.user_id);
          if (name && !list.includes(name) && list.length < 3) {
            list.push(name);
            participantNamesBySession.set(row.session_id, list);
          }
        }

        const segmentCounts = await Promise.all(
          paged.map(async (session) => {
            const { count, error: countErr } = await supabase
              .schema("content")
              .from("transcript_segments")
              .select("id", { count: "exact", head: true })
              .eq("session_id", session.id);
            if (countErr) throw new Error(countErr.message);
            return [session.id, count ?? 0] as const;
          }),
        );
        const segmentCountBySession = new Map(segmentCounts);

        const responseRows = paged.map((session) => ({
          session_id: session.id,
          title: session.title ?? "Untitled Session",
          status: session.status,
          visibility: session.visibility,
          started_at: session.started_at,
          ended_at: session.ended_at,
          last_segment_at: session.last_segment_at,
          project_id: session.project_id,
          project_name: session.project_id
            ? (projectNameById.get(session.project_id) ?? null)
            : null,
          participant_count: participantCountBySession.get(session.id) ?? 0,
          participant_preview: participantNamesBySession.get(session.id) ?? [],
          segment_count: segmentCountBySession.get(session.id) ?? 0,
        }));

        const suggestedFollowups: string[] = [];
        if (responseRows[0]?.session_id) {
          suggestedFollowups.push(
            `Use get_live_transcript with session_id="${responseRows[0].session_id}" for a detailed timeline.`,
          );
        }
        suggestedFollowups.push(
          `Use search_transcriptions with session_id on a selected row for deep semantic search within one conversation.`,
        );
        if (responseRows.length === limit) {
          suggestedFollowups.push(
            `Re-run list_transcription_sessions with offset=${offset + limit} for more sessions.`,
          );
        }

        const payload = {
          filters: {
            project_id: projectFilter ?? null,
            title_query: title_query ?? null,
            status,
            participant_name: participant_name ?? null,
            date_from: fromIso ?? null,
            date_to: toIso ?? null,
            sort,
            limit,
            offset,
          },
          count: responseRows.length,
          sessions: responseRows,
          suggested_followups: suggestedFollowups,
        };

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(payload, null, 2),
            },
          ],
        };
      } catch (err) {
        return { content: formatError(err), isError: true };
      }
    },
  );

  server.registerTool(
    "get_live_transcript",
    {
      title: "Get Live Transcript Segments",
      description:
        "Fetch transcript segments from an active (or recently ended) meeting session. " +
        "Auto-detects your active session if no session_id is provided. " +
        "Use last_n_minutes to grab recent conversation, search_text to find specific topics, " +
        "or speaker to filter by a Deepgram speaker ID.",
      inputSchema: {
        session_id: z
          .string()
          .uuid()
          .optional()
          .describe(
            "Session UUID. If omitted, uses your most recent active session.",
          ),
        last_n_minutes: z.coerce
          .number()
          .positive()
          .optional()
          .describe("Only return segments from the last N minutes"),
        search_text: z
          .string()
          .optional()
          .describe("Case-insensitive substring filter on segment text"),
        speaker: z.coerce
          .number()
          .int()
          .optional()
          .describe("Filter by Deepgram speaker ID"),
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(500)
          .default(100)
          .describe("Max segments to return"),
        offset: z.coerce
          .number()
          .int()
          .min(0)
          .max(5000)
          .default(0)
          .describe("Segment pagination offset"),
        order: z
          .enum(["asc", "desc"])
          .default("asc")
          .describe(
            "Sort by spoken_at ascending (timeline) or descending (recent first)",
          ),
      },
    },
    async (
      {
        session_id,
        last_n_minutes,
        search_text,
        speaker,
        limit,
        offset,
        order,
      },
      extra,
    ) => {
      try {
        const userId = getUserId(extra);
        const supabase = getUserSupabase(extra);
        const role = await getUserRole(userId);

        let targetSessionId = session_id;

        if (!targetSessionId) {
          const { data: activeSessions, error: sessErr } = await supabase
            .schema("content")
            .from("session_participants")
            .select(
              "session_id, meeting_sessions!inner(id, status, started_at)",
            )
            .eq("user_id", userId)
            .eq("meeting_sessions.status", "active" as never)
            .order("joined_at", { ascending: false })
            .limit(1);

          if (sessErr) throw new Error(sessErr.message);
          const first = activeSessions?.[0];
          if (!first) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "No active transcription session found. Provide a session_id to query a specific session.",
                },
              ],
            };
          }
          targetSessionId = first.session_id;
        }

        const { data: session, error: sessionErr } = await supabase
          .schema("content")
          .from("meeting_sessions")
          .select(
            "id, title, status, started_at, ended_at, project_id, speaker_names, visibility",
          )
          .eq("id", targetSessionId)
          .single();

        if (sessionErr) throw new Error(sessionErr.message);
        if (!session) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Session ${targetSessionId} not found or you don't have access.`,
              },
            ],
          };
        }

        if (!role.isInternalUser && session.visibility === "internal") {
          return {
            content: [
              {
                type: "text" as const,
                text: `Session ${targetSessionId} not found or you don't have access.`,
              },
            ],
          };
        }

        let segQuery = supabase
          .schema("content")
          .from("transcript_segments")
          .select(
            "id, segment_text, spoken_at, deepgram_speaker, user_id, confidence, duration_ms, sequence_num",
          )
          .eq("session_id", targetSessionId)
          .order("spoken_at", { ascending: order === "asc" })
          .range(offset, offset + limit - 1);

        if (last_n_minutes) {
          const baselineMs =
            session.status === "ended" && session.ended_at
              ? new Date(session.ended_at).getTime()
              : Date.now();
          const cutoff = new Date(
            baselineMs - last_n_minutes * 60_000,
          ).toISOString();
          segQuery = segQuery.gte("spoken_at", cutoff);
        }

        if (speaker !== undefined) {
          segQuery = segQuery.eq("deepgram_speaker", speaker);
        }

        if (search_text?.trim()) {
          segQuery = segQuery.ilike(
            "segment_text",
            `%${escapeIlike(search_text.trim())}%`,
          );
        }

        const { data: segments, error: segErr } = await segQuery;

        if (segErr) throw new Error(segErr.message);
        if (!segments || segments.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `No segments found in session "${session.title || "Untitled"}" matching your filters.`,
              },
            ],
          };
        }
        const filtered = segments;

        const speakerRaw = (session.speaker_names ?? {}) as Record<
          string,
          unknown
        >;
        const hostSpeaker = getHostSpeaker(speakerRaw);
        const merges = getMerges(speakerRaw);
        const nameOverrides = getNameOverrides(speakerRaw);
        const sessionStart = new Date(session.started_at).getTime();

        const uniqueUserIds = [
          ...new Set(
            filtered.map((s) => s.user_id).filter(Boolean) as string[],
          ),
        ];
        const userNameMap = new Map<string, string>();
        if (uniqueUserIds.length > 0) {
          const { data: userRows } = await supabase
            .from("users")
            .select("id, full_name")
            .in("id", uniqueUserIds);
          for (const p of userRows ?? []) {
            if (p.full_name) userNameMap.set(p.id, p.full_name);
          }
        }

        let projectLabel = "No project";
        if (session.project_id) {
          const { data: proj } = await supabase
            .from("projects")
            .select("name")
            .eq("id", session.project_id)
            .single();
          if (proj) projectLabel = proj.name;
        }

        let header = `## ${session.title || "Untitled Session"} (${session.status})\n`;
        header += `**Project:** ${projectLabel}\n`;
        header += `**Visibility:** ${session.visibility ?? "internal"}\n`;
        header += `**Started:** ${new Date(session.started_at).toLocaleString()}\n`;
        if (session.ended_at)
          header += `**Ended:** ${new Date(session.ended_at).toLocaleString()}\n`;
        header += `**Segments returned:** ${filtered.length}\n`;
        header += `**Order:** ${order}\n`;
        header += `**Offset:** ${offset}\n`;

        const lines = filtered.map((seg) => {
          const offsetMs = new Date(seg.spoken_at).getTime() - sessionStart;
          const mins = Math.floor(offsetMs / 60_000);
          const secs = Math.floor((offsetMs % 60_000) / 1000);
          const timestamp = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;

          let label = "Unknown";
          if (seg.deepgram_speaker != null) {
            const canonical = resolveCanonical(seg.deepgram_speaker, merges);
            if (canonical === hostSpeaker) {
              label = userNameMap.get(seg.user_id) ?? "You";
            } else {
              label =
                nameOverrides[String(canonical)] ?? `Speaker ${canonical}`;
            }
          } else if (seg.user_id) {
            label = userNameMap.get(seg.user_id) ?? "Unknown";
          }

          return `[${timestamp}] **${label}:** ${seg.segment_text}`;
        });

        return {
          content: [
            { type: "text" as const, text: `${header}\n${lines.join("\n")}` },
          ],
        };
      } catch (err) {
        return { content: formatError(err), isError: true };
      }
    },
  );
}

type HybridResultBase =
  Database["public"]["Functions"]["search_content_hybrid"]["Returns"][number];

type HybridResult = Omit<
  HybridResultBase,
  | "user_name"
  | "storage_path"
  | "dropbox_path"
  | "project_name"
  | "session_id"
  | "session_title"
  | "file_name"
  | "file_type"
  | "ai_description"
  | "transcript_excerpt"
  | "total_chunks"
  | "created_at"
> & {
  user_name: string | null;
  storage_path: string | null;
  dropbox_path: string | null;
  project_name: string | null;
  session_id: string | null;
  session_title: string | null;
  file_name: string | null;
  file_type: string | null;
  ai_description: string | null;
  transcript_excerpt: string | null;
  total_chunks: number | null;
  created_at: string | null;
};

export function computeTitleRelevance(query: string, title: string): number {
  const q = query.toLowerCase().trim();
  const t = title.toLowerCase().trim();
  if (!q || !t) return 0;
  if (q === t) return 100;
  if (t.includes(q)) {
    const startIndex = t.indexOf(q);
    return 85 - Math.min(startIndex, 30);
  }

  const qTokens = q.split(/\s+/).filter(Boolean);
  const tTokens = new Set(t.split(/\s+/).filter(Boolean));
  const overlap = qTokens.filter((token) => tTokens.has(token)).length;
  const tokenScore = qTokens.length > 0 ? (overlap / qTokens.length) * 70 : 0;

  return tokenScore;
}
