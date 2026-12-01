import { createHmac, timingSafeEqual } from "node:crypto";
import type { Config } from "./config.ts";
import type { Meeting } from "../shared/domain.ts";
import { request, requestWithRecallRetries } from "./http.ts";

export function mediaPath(meeting: Meeting, surface = "camera"): string {
  return `/agent?session=${meeting.id}&token=${encodeURIComponent(meeting.token)}&surface=${surface}`;
}
export function buildCreateBotRequest(meeting: Meeting, baseUrl: string) {
  return {
    meeting_url: meeting.meetingUrl,
    bot_name: "Meeting Agent",
    metadata: { app_meeting_id: meeting.id },
    output_media: { camera: { kind: "webpage", config: { url: baseUrl + mediaPath(meeting) } } },
    variant: { zoom: "web_4_core", google_meet: "web_4_core", microsoft_teams: "web_4_core" },
    chat: {
      on_bot_join: {
        send_to: "everyone",
        message:
          "I'm the meeting agent. This meeting is transcribed and saved for follow-up. Say agent or type @agent to ask me a question. External changes go to the organizer for review.",
      },
    },
    recording_config: {
      include_bot_in_recording: { audio: true },
      transcript: {
        provider: { recallai_streaming: { mode: "prioritize_low_latency", language_code: "en" } },
        diarization: { use_separate_streams_when_available: true },
      },
      realtime_endpoints: [
        {
          type: "webhook",
          url: `${baseUrl}/api/recall/webhook`,
          events: [
            "transcript.data",
            "participant_events.chat_message",
            "participant_events.join",
            "participant_events.leave",
          ],
        },
      ],
    },
  };
}
export interface Recall {
  create(meeting: Meeting): Promise<{ id: string }>;
  chat(botId: string, message: string): Promise<void>;
  share(meeting: Meeting): Promise<void>;
  stopShare(botId: string): Promise<void>;
  leave(botId: string): Promise<void>;
  transcript(transcriptId: string): Promise<unknown[]>;
}

/** Keep long answers and visual links intact across the chat message limit. */
export function splitChatMessage(message: string): string[] {
  const chunks: string[] = [];
  let remaining = message.trim();
  while (remaining.length > 4096) {
    let boundary = remaining.lastIndexOf("\n", 4096);
    if (boundary < 1) boundary = remaining.lastIndexOf(" ", 4096);
    if (boundary < 1) {
      boundary = 4096;
      // Do not split a UTF-16 surrogate pair.
      if (/[\uD800-\uDBFF]/.test(remaining[boundary - 1])) boundary--;
    }
    chunks.push(remaining.slice(0, boundary));
    remaining = remaining.slice(boundary).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function createRecall(config: Config): Recall {
  const url = (suffix: string) => `https://${config.recallRegion}.recall.ai/api/v1/${suffix}`;
  const headers = { Authorization: config.recallApiKey };
  const post = async (name: string, suffix: string, data: unknown) => {
    await request(name, { url: url(suffix), method: "POST", headers, data });
  };
  return {
    create: (meeting) =>
      requestWithRecallRetries({
        url: url("bot/"),
        method: "POST",
        headers,
        data: buildCreateBotRequest(meeting, config.publicBaseUrl),
      }),
    chat: async (id, message) => {
      for (const chunk of splitChatMessage(message))
        await post("Recall chat", `bot/${encodeURIComponent(id)}/send_chat_message/`, {
          to: "everyone",
          message: chunk,
        });
    },
    share: (meeting) =>
      post("Recall screen share", `bot/${meeting.botId}/output_media/`, {
        screenshare: {
          kind: "webpage",
          config: { url: config.publicBaseUrl + mediaPath(meeting, "screenshare") },
        },
      }),
    stopShare: async (id) => {
      await request("Recall stop screen share", {
        url: url(`bot/${id}/output_media/`),
        method: "DELETE",
        headers,
        data: { screenshare: true },
      });
    },
    leave: (id) => post("Recall leave call", `bot/${id}/leave_call/`, {}),
    async transcript(id) {
      const artifact = await request<{ data: { download_url: string } }>("Recall transcript", {
        url: url(`transcript/${encodeURIComponent(id)}/`),
        headers,
      });
      const download = new URL(artifact.data.download_url);
      if (download.protocol !== "https:" || download.username || download.password)
        throw new Error("Invalid Recall artifact URL");
      // This URL comes only from the authenticated Recall API. Never forward the API key to object storage.
      return request<unknown[]>("Transcript download", {
        url: download.href,
        maxRedirects: 0,
        maxContentLength: 20_000_000,
      });
    },
  };
}

/** Verify exact bytes and reject replay outside the five-minute delivery window. */
export function verifyRecall(
  secret: string,
  headers: Record<string, string | undefined>,
  payload: string,
  now = Date.now(),
): string {
  const id = headers["webhook-id"] ?? headers["svix-id"];
  const timestamp = headers["webhook-timestamp"] ?? headers["svix-timestamp"];
  const signature = headers["webhook-signature"] ?? headers["svix-signature"];
  if (
    !secret.startsWith("whsec_") ||
    !id ||
    !timestamp ||
    !signature ||
    !/^\d+$/.test(timestamp) ||
    Math.abs(now / 1000 - Number(timestamp)) > 300
  )
    throw new Error("Invalid webhook authentication");
  const expected = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(`${id}.${timestamp}.${payload}`)
    .digest();
  for (const item of signature.split(" ")) {
    const [version, data] = item.split(",");
    if (version !== "v1" || !data) continue;
    const actual = Buffer.from(data, "base64");
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) return id;
  }
  throw new Error("Invalid webhook authentication");
}
