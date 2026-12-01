import type { RequestHandler } from "express";
import { sameSecret } from "../../security.ts";
import type { Store } from "../store.ts";

export function requireMeeting(store: Store): RequestHandler {
  return (req, res, next) => {
    const id = String(req.params.sessionId ?? req.query.session ?? "");
    const meeting = store.get(id);
    const token =
      req.get("x-agent-token") ?? (req.path === "/agent" ? String(req.query.token ?? "") : "");
    if (!meeting || meeting.expiresAt < Date.now() || !sameSecret(token, meeting.token)) {
      res.status(403).json({ error: "Invalid or expired meeting capability" });
      return;
    }
    res.locals.meeting = meeting;
    next();
  };
}
