import type { Express } from "express";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { MeetingService } from "../service.ts";
import { randomUUID } from "node:crypto";
import { meetingUrl } from "../../security.ts";
import type { LiveSessions } from "../live/sessions.ts";
import { mediaPath } from "../recall.ts";
import { askSchema, route } from "./shared.ts";
import type { Meeting } from "../../shared/domain.ts";

function publicMeeting(meeting: Meeting) {
  const { token: _token, eveSessionId: _eve, ...data } = meeting;
  return data;
}
export function registerOrganizerRoutes(
  app: Express,
  config: Config,
  service: MeetingService,
  live?: LiveSessions,
) {
  const { store } = service;
  app.get("/api/state", (_req, res) =>
    res.json({
      companyId: config.companyId,
      meetings: store.meetings().map(publicMeeting),
      actions: store.actions(),
      jobs: store.jobs(),
      voiceProvider: config.voiceProvider,
      voiceEnabled: Boolean(
        config.voiceProvider === "gpt-live" ? config.openaiApiKey : config.assemblyApiKey,
      ),
    }),
  );
  app.post(
    "/api/meetings",
    route(async (req, res) => {
      const body = z
        .object({ title: z.string().trim().min(1).max(200), meetingUrl: z.string().optional() })
        .parse(req.body);
      const url = body.meetingUrl ? meetingUrl(body.meetingUrl) : null;
      const meeting = await service.create(body.title, url);
      res.status(201).json({ meeting: publicMeeting(meeting), previewUrl: mediaPath(meeting) });
    }),
  );
  app.get(
    "/api/meetings/:id",
    route((req, res) => {
      const meeting = store.get(req.params.id);
      if (!meeting) {
        res.sendStatus(404);
        return;
      }
      res.json({
        meeting: publicMeeting(meeting),
        transcript: store.transcript(meeting.id),
        previewUrl: mediaPath(meeting),
        actions: store.actions().filter((a) => a.meetingId === meeting.id),
        artifacts: store.artifacts(meeting.id).map((artifact) => ({
          ...artifact,
          url: `/artifacts/${artifact.id}?key=${service.artifactKey(meeting, artifact.id)}`,
        })),
      });
    }),
  );
  app.post(
    "/api/meetings/:id/ask",
    route(async (req, res) => {
      const { question, response_mode } = askSchema.parse(req.body);
      const meeting = store.get(req.params.id);
      if (!meeting || meeting.endedAt) {
        res.status(409).json({ error: "Meeting is not active" });
        return;
      }
      const id = randomUUID();
      store.append(meeting.id, {
        id,
        speaker: "Organizer",
        text: question,
        source: "chat",
        timestamp: Date.now(),
        createdAt: new Date().toISOString(),
      });
      res.json(await service.ask(meeting.id, question, response_mode, id));
    }),
  );
  app.post(
    "/api/meetings/:id/end",
    route(async (req, res) => {
      const meeting = store.get(req.params.id);
      if (!meeting) {
        res.sendStatus(404);
        return;
      }
      if (meeting.botId) await service.leave(meeting.id);
      else service.end(meeting.id);
      await live?.close(meeting.id);
      res.sendStatus(202);
    }),
  );
  app.post(
    "/api/meetings/:id/stop-share",
    route(async (req, res) => {
      const meeting = store.get(req.params.id);
      if (!meeting) {
        res.sendStatus(404);
        return;
      }
      if (meeting.botId) await service.recall.stopShare(meeting.botId);
      store.patch(meeting.id, { visual: null });
      res.sendStatus(204);
    }),
  );
  app.post(
    "/api/actions/:id/approve",
    route((req, res) => res.json(store.approve(req.params.id))),
  );
  app.post(
    "/api/actions/:id/reject",
    route((req, res) => {
      if (store.action(req.params.id)?.status !== "pending") {
        res.status(409).json({ error: "Only pending actions can be rejected" });
        return;
      }
      res.json(store.updateAction(req.params.id, "rejected"));
    }),
  );
}
