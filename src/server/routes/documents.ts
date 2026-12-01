import express, { type Express, type RequestHandler } from "express";
import { z } from "zod";
import { sameSecret } from "../../security.ts";
import type { Config } from "../config.ts";
import type { Store } from "../store.ts";
import { DocumentLibrary, MAX_DOCUMENT_BYTES } from "../documents.ts";
import { ServiceError } from "../errors.ts";
import { route } from "./shared.ts";

export function registerDocumentRoutes(
  app: Express,
  config: Config,
  store: Store,
  scope: "organizer" | "bridge",
) {
  const library = new DocumentLibrary(store.db);
  const read = route((req, res) => {
    const id = z.string().uuid().parse(req.params.documentId);
    const start = z.coerce.number().int().min(0).max(1000).default(0).parse(req.query.startChunk);
    res.json(
      library.read(
        id,
        start,
        req.params.sessionId ? store.byEve(req.params.sessionId)!.id : undefined,
      ),
    );
  });

  if (scope === "organizer") {
    app.get("/api/documents", (_req, res) => res.json(library.list()));
    app.post(
      "/api/documents",
      express.raw({ type: "application/octet-stream", limit: MAX_DOCUMENT_BYTES }),
      route(async (req, res) => {
        if (!Buffer.isBuffer(req.body))
          throw new ServiceError("Send a document file as binary data.", 415);
        let filename: string;
        try {
          filename = decodeURIComponent(req.get("x-filename") ?? "");
        } catch {
          throw new ServiceError("Invalid filename.", 400);
        }
        res.status(201).json(await library.upload(filename, req.body));
      }),
    );
    app.get("/api/documents/:documentId", read);
    app.post(
      "/api/documents/:documentId/review",
      route((req, res) => {
        const id = z.string().uuid().parse(req.params.documentId);
        const { meetingId } = z
          .object({ meetingId: z.string().uuid().optional() })
          .strict()
          .parse(req.body ?? {});
        if (meetingId && !store.get(meetingId)) throw new ServiceError("Meeting not found.", 404);
        store.transaction(() => {
          library.review(id);
          if (meetingId) library.share(id, meetingId, true);
        });
        res.sendStatus(204);
      }),
    );
    app.post(
      "/api/documents/:documentId/access",
      route((req, res) => {
        const { meetingId, enabled } = z
          .object({ meetingId: z.string().uuid(), enabled: z.boolean() })
          .strict()
          .parse(req.body);
        if (!store.get(meetingId)) throw new ServiceError("Meeting not found.", 404);
        library.share(z.string().uuid().parse(req.params.documentId), meetingId, enabled);
        res.sendStatus(204);
      }),
    );
    app.delete(
      "/api/documents/:documentId",
      route((req, res) => {
        library.remove(z.string().uuid().parse(req.params.documentId));
        res.sendStatus(204);
      }),
    );
    return;
  }

  // Eve receives read access only, bound to a session owned by this deployment.
  const bridge: RequestHandler = (req, res, next) => {
    if (
      !config.bridgeKey ||
      !sameSecret(req.get("authorization") ?? "", `Bearer ${config.bridgeKey}`)
    ) {
      res.sendStatus(401);
      return;
    }
    if (!store.byEve(req.params.sessionId)) {
      res.sendStatus(403);
      return;
    }
    next();
  };
  app.get(
    "/internal/sessions/:sessionId/documents",
    bridge,
    route((req, res) => {
      const query = z.string().max(300).default("").parse(req.query.query);
      res.json(library.search(query, store.byEve(req.params.sessionId)!.id));
    }),
  );
  app.get("/internal/sessions/:sessionId/documents/:documentId", bridge, read);
}
