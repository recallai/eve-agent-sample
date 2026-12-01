import path from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { ServiceError, publicError } from "./errors.ts";
import type { Config } from "./config.ts";
import type { MeetingService } from "./service.ts";
import type { LiveSessions } from "./live/sessions.ts";
import { registerOrganizerRoutes } from "./routes/organizer.ts";
import { registerMediaRoutes } from "./routes/media.ts";
import { registerLiveRoutes } from "./routes/live.ts";
import { registerArtifactRoutes } from "./routes/artifacts.ts";
import { registerRecallWebhook, registerMemoryRoute } from "./routes/integrations.ts";
import { publicDirectory } from "./routes/shared.ts";
import { registerDocumentRoutes } from "./routes/documents.ts";

export function createApp(
  config: Config,
  service: MeetingService,
  live: LiveSessions | undefined,
  surface: "public" | "organizer",
) {
  const app = express();
  app.disable("x-powered-by");
  app.set("query parser", "simple");
  if (surface === "organizer") {
    const allowedHosts = new Set([
      `localhost:${config.organizerPort}`,
      `127.0.0.1:${config.organizerPort}`,
    ]);
    app.use((req, res, next) => {
      // Reject DNS rebinding and cross-site writes to this unauthenticated local console.
      const host = req.get("host");
      if (
        !host ||
        !allowedHosts.has(host) ||
        (!["GET", "HEAD"].includes(req.method) && req.get("origin") !== `http://${host}`)
      ) {
        res.sendStatus(403);
        return;
      }
      next();
    });
  }
  app.use((_req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    next();
  });
  app.get("/health", (_req, res) => res.json({ ok: true }));

  // Signature verification needs the original bytes, before the JSON parser runs.
  if (surface === "public") registerRecallWebhook(app, config, service);
  app.use(express.json({ limit: "1mb" }));

  if (surface === "organizer") {
    registerOrganizerRoutes(app, config, service, live);
    registerDocumentRoutes(app, config, service.store, "organizer");
  } else {
    registerMemoryRoute(app, config, service);
    registerDocumentRoutes(app, config, service.store, "bridge");
  }
  registerMediaRoutes(app, config, service);
  registerLiveRoutes(app, config, service, live);
  registerArtifactRoutes(app, service);

  app.use("/js", express.static(path.join(publicDirectory, "js")));
  for (const asset of ["styles.css", "agent.css", "gpt-live.css"])
    app.get(`/${asset}`, (_req, res) => res.sendFile(path.join(publicDirectory, asset)));
  if (surface === "organizer")
    app.get("/", (_req, res) => res.sendFile(path.join(publicDirectory, "index.html")));
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if ((error as { type?: string })?.type === "entity.too.large") {
      res
        .status(413)
        .json({ error: "Request is too large. Document uploads are limited to 10 MB." });
      return;
    }
    const badInput = error instanceof z.ZodError || error instanceof SyntaxError;
    // Provider error bodies may contain internal data. They do not belong in public errors or logs.
    res.status(badInput ? 400 : error instanceof ServiceError ? error.status : 502).json({
      error: badInput ? "Invalid request" : publicError(error),
    });
  });
  return app;
}
