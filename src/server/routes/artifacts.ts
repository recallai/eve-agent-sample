import path from "node:path";
import type { Express, RequestHandler } from "express";
import type { MeetingService } from "../service.ts";
import { sameSecret } from "../../security.ts";
import { publicDirectory } from "./shared.ts";

export function registerArtifactRoutes(app: Express, service: MeetingService) {
  const { store } = service;
  const artifactAuth: RequestHandler = (req, res, next) => {
    const artifact = store.artifact(req.params.id);
    const meeting = artifact && store.get(artifact.meetingId);
    if (
      !artifact ||
      !meeting ||
      Date.now() > meeting.expiresAt + 12 * 3600000 ||
      !sameSecret(String(req.query.key ?? ""), service.artifactKey(meeting, artifact.id))
    ) {
      res.sendStatus(403);
      return;
    }
    res.locals.meeting = meeting;
    res.locals.artifact = artifact;
    next();
  };
  app.get("/artifacts/:id", artifactAuth, (_req, res) =>
    res.sendFile(path.join(publicDirectory, "artifact.html")),
  );
  app.get("/artifacts/:id/data", artifactAuth, (_req, res) =>
    res.json({ title: res.locals.meeting.title, visual: res.locals.artifact.visual }),
  );
}
