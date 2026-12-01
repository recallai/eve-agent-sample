import type { Express } from "express";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { MeetingService } from "../service.ts";
import express from "express";
import { sameSecret } from "../../security.ts";
import { verifyRecall } from "../recall.ts";
import { webhookSchema } from "../service.ts";
import { route } from "./shared.ts";

export function registerRecallWebhook(app: Express, config: Config, service: MeetingService) {
  const { store } = service;
  app.post(
    "/api/recall/webhook",
    express.raw({ type: "application/json", limit: "2mb" }),
    route(async (req, res) => {
      const payload = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
      const headers = Object.fromEntries(
        Object.entries(req.headers).map(([key, value]) => [
          key,
          typeof value === "string" ? value : undefined,
        ]),
      );
      let id: string;
      try {
        id = verifyRecall(config.recallWebhookSecret, headers, payload);
      } catch {
        res.status(401).json({ error: "Invalid webhook authentication" });
        return;
      }
      const event = webhookSchema.parse(JSON.parse(payload));
      // Roster changes must not wait behind slow chat/model jobs. The store
      // persists them and ignores duplicate or older participant events.
      if (event.event === "participant_events.join" || event.event === "participant_events.leave") {
        await service.handleWebhook(event, id);
        res.sendStatus(204);
        return;
      }
      // Commit before ACK. A crash after 204 cannot lose the event.
      store.enqueue(`webhook:${id}`, "webhook", { event, eventId: id });
      res.sendStatus(204);
    }),
  );
}

export function registerMemoryRoute(app: Express, config: Config, service: MeetingService) {
  const { store } = service;
  app.get(
    "/internal/sessions/:id/memory",
    route((req, res) => {
      if (
        !config.bridgeKey ||
        !sameSecret(req.get("authorization") ?? "", `Bearer ${config.bridgeKey}`)
      ) {
        res.sendStatus(401);
        return;
      }
      const meeting = store.byEve(req.params.id);
      if (!meeting) {
        res.sendStatus(403);
        return;
      }
      const query = z.string().min(1).max(300).parse(req.query.query);
      res.json(store.search(query, meeting.id));
    }),
  );
}
