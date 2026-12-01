import path from "node:path";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";

export const publicDirectory = path.resolve(import.meta.dirname, "../../../public");
export const askSchema = z.object({
  question: z.string().trim().min(1).max(12000),
  response_mode: z.enum(["voice", "chat"]).default("chat"),
});
/** Express 4 does not forward rejected handler promises to error middleware. */
export function route(handler: (req: Request, res: Response) => unknown) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(next);
  };
}
