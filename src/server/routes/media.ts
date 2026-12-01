import type { Express } from "express";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { MeetingService } from "../service.ts";
import path from "node:path";
import { mintVoiceToken, voiceConfig } from "../voice.ts";
import { requireMeeting } from "./auth.ts";
import { askSchema, publicDirectory, route } from "./shared.ts";
import { isDirectedLeaveRequest } from "../meeting-commands.ts";
import { addressesAgent } from "../../shared/addressing.ts";

export function registerMediaRoutes(app: Express, config: Config, service: MeetingService) {
  const { store } = service;
  const mediaAuth = requireMeeting(store);
  app.get("/agent", mediaAuth, (_req, res) =>
    res.sendFile(
      path.join(
        publicDirectory,
        config.voiceProvider === "gpt-live" ? "gpt-live.html" : "agent.html",
      ),
    ),
  );
  app.get("/api/agent-config", mediaAuth, (_req, res) =>
    res.json({
      ...voiceConfig(res.locals.meeting.title, store.requiresAgentAddress(res.locals.meeting.id)),
      voiceEnabled: config.voiceProvider === "assemblyai" && Boolean(config.assemblyApiKey),
    }),
  );
  app.get(
    "/api/voice-token",
    mediaAuth,
    route(async (_req, res) => {
      if (
        config.voiceProvider !== "assemblyai" ||
        !config.assemblyApiKey ||
        res.locals.meeting.endedAt
      ) {
        res.status(409).json({
          error: res.locals.meeting.endedAt
            ? "This meeting has ended."
            : "AssemblyAI voice is disabled. Select VOICE_PROVIDER=assemblyai and set ASSEMBLY_API_KEY, then restart the meeting service.",
        });
        return;
      }
      res.json({ token: await mintVoiceToken(config.assemblyApiKey) });
    }),
  );
  app.get("/api/sessions/:sessionId/media", mediaAuth, (_req, res) => {
    const meeting = res.locals.meeting;
    res.json({
      title: meeting.title,
      visual: meeting.visual,
      ended: Boolean(meeting.endedAt),
      requireAgentAddress: store.requiresAgentAddress(meeting.id),
    });
  });
  app.post(
    "/api/sessions/:sessionId/tools/ask_eve",
    mediaAuth,
    route(async (req, res) => {
      const { question, response_mode } = askSchema.parse(req.body);
      const utterance = z.string().max(12000).default("").parse(req.body.utterance);
      const mayRespond = () =>
        !store.requiresAgentAddress(req.params.sessionId) || addressesAgent(utterance);
      const skipped = {
        text: "SKIP",
        responseMode: "chat",
        proposedActions: 0,
        instruction: "Not addressed to agent. Remain silent; reply SKIP.",
      };
      if (!mayRespond()) {
        res.json(skipped);
        return;
      }
      let answer;
      try {
        answer = await service.ask(
          req.params.sessionId,
          question,
          response_mode,
          undefined,
          mayRespond,
        );
      } catch (error) {
        if (!mayRespond()) {
          res.json(skipped);
          return;
        }
        throw error;
      }
      res.json({
        text: answer.text,
        responseMode: response_mode,
        proposedActions: answer.actions.length,
        instruction:
          response_mode === "chat"
            ? "Chat-only: reply SKIP. The answer was posted to meeting chat."
            : "Read this answer aloud. Actions are pending review.",
      });
    }),
  );
  app.post(
    "/api/sessions/:sessionId/transcript",
    mediaAuth,
    route(async (req, res) => {
      const entry = z
        .object({
          id: z.string().min(1).max(200),
          text: z.string().max(12000),
          source: z.enum(["voice", "agent"]),
        })
        .parse(req.body);
      if (res.locals.meeting.endedAt) {
        res.sendStatus(409);
        return;
      }
      const appended = store.append(req.params.sessionId, {
        ...entry,
        speaker: entry.source === "agent" ? "Meeting Agent" : "Meeting participant",
        timestamp: Date.now(),
        createdAt: new Date().toISOString(),
      });
      if (
        appended &&
        entry.source === "voice" &&
        isDirectedLeaveRequest(entry.text) &&
        (!store.requiresAgentAddress(req.params.sessionId) || addressesAgent(entry.text))
      )
        await service.leave(req.params.sessionId);
      res.sendStatus(204);
    }),
  );
}
