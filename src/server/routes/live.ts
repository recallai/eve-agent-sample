import type { Express, RequestHandler } from "express";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { MeetingService } from "../service.ts";
import type { LiveSessions } from "../live/sessions.ts";
import { requireMeeting } from "./auth.ts";
import { route } from "./shared.ts";

export function registerLiveRoutes(
  app: Express,
  config: Config,
  service: MeetingService,
  live?: LiveSessions,
) {
  const mediaAuth = requireMeeting(service.store);
  app.get("/api/live/config", mediaAuth, (_req, res) =>
    res.json({
      voiceEnabled: config.voiceProvider === "gpt-live" && Boolean(live),
    }),
  );
  const liveEnabled: RequestHandler = (_req, res, next) => {
    if (!live || config.voiceProvider !== "gpt-live" || res.locals.meeting.endedAt) {
      res.status(409).json({
        error: res.locals.meeting.endedAt
          ? "This meeting has ended."
          : "GPT-Live is disabled. Select VOICE_PROVIDER=gpt-live and set OPENAI_API_KEY, then restart the meeting service.",
      });
      return;
    }
    next();
  };
  app.post(
    "/api/sessions/:sessionId/live",
    mediaAuth,
    liveEnabled,
    route(async (req, res) => {
      const { sdp } = z.object({ sdp: z.string().startsWith("v=0").max(100000) }).parse(req.body);
      res.status(201).json(await live!.create(req.params.sessionId, sdp));
    }),
  );
  app.get(
    "/api/sessions/:sessionId/live/:id",
    mediaAuth,
    route((req, res) => {
      if (!live) {
        res.sendStatus(404);
        return;
      }
      res.json(live.status(req.params.sessionId, req.params.id));
    }),
  );
  app.post(
    "/api/sessions/:sessionId/live/:id/playback",
    mediaAuth,
    liveEnabled,
    route((req, res) => {
      const { revision, finished, report } = z
        .object({
          revision: z.number().int().nonnegative(),
          finished: z.boolean().default(false),
          report: z
            .object({
              reason: z.enum(["interrupted", "silence", "no_audio", "time_limit"]),
              heardAudio: z.boolean(),
              contextState: z.enum(["running", "suspended", "interrupted", "closed"]),
              audioPaused: z.boolean().optional(),
              audioTrackState: z.enum(["live", "ended", "missing"]).optional(),
              audioTrackMuted: z.boolean().optional(),
              peerState: z
                .enum(["new", "connecting", "connected", "disconnected", "failed", "closed"])
                .optional(),
              audioPacketsReceived: z.number().finite().nonnegative().optional(),
              audioBytesReceived: z.number().finite().nonnegative().optional(),
              audioEnergyReceived: z.number().finite().nonnegative().optional(),
            })
            .optional(),
        })
        .parse(req.body);
      if (finished) {
        live!.quiet(req.params.sessionId, req.params.id, revision, report);
        res.sendStatus(204);
        return;
      }
      res.status(live!.playback(req.params.sessionId, req.params.id, revision) ? 204 : 409).end();
    }),
  );
  app.post(
    "/api/sessions/:sessionId/live/:id/close",
    mediaAuth,
    route(async (req, res) => {
      await live?.close(req.params.sessionId, req.params.id);
      if (!live) {
        res.sendStatus(404);
        return;
      }
      res.json(live.status(req.params.sessionId, req.params.id));
    }),
  );
}
