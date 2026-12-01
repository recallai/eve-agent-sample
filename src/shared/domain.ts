import { z } from "zod";

const text = z.string().trim().min(1).max(12000);
export const citationSchema = z.object({ title: z.string().max(200), url: z.string().max(2000) });
export const visualSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("chart"),
    title: z.string().max(200),
    labels: z.array(z.string().max(80)).min(1).max(24),
    values: z.array(z.number().finite()).min(1).max(24),
    unit: z.string().max(40),
    source: z.string().max(500),
  }),
  z.object({
    kind: z.enum(["image", "video"]),
    title: z.string().max(200),
    url: z.string().url(),
    source: z.string().max(500),
  }),
]);
export const actionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("linear.update"),
    title: text,
    issueId: z.string().min(1).max(100),
    teamId: z.string().min(1).max(100),
    description: text,
  }),
  z.object({
    kind: z.literal("github.pr"),
    title: text,
    repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    baseBranch: z.string().min(1).max(200),
    baseSha: z.string().regex(/^[a-f0-9]{40}$/),
    body: text,
    files: z
      .array(z.object({ path: z.string().min(1).max(300), content: z.string().max(100000) }))
      .min(1)
      .max(20),
  }),
  z.object({ kind: z.literal("analysis"), title: text, question: text }),
]);
export const answerSchema = z.object({
  text: z.string().max(12000),
  citations: z.array(citationSchema).max(15),
  visual: visualSchema.nullable(),
  screenshare: z.boolean(),
  actions: z.array(actionSchema).max(10),
});
export const summarySchema = z.object({
  summary: text,
  decisions: z.array(text).max(50),
  openQuestions: z.array(text).max(50),
  actions: z.array(actionSchema).max(20),
});
export type Visual = z.infer<typeof visualSchema>;
export type ActionProposal = z.infer<typeof actionSchema>;
export type Answer = z.infer<typeof answerSchema>;
export type MeetingSummary = z.infer<typeof summarySchema>;
export interface DocumentInfo {
  processing?: "plain-text" | "local" | "scanned";
  protectionVersion: number;
  reviewedAt: string | null;
  sharedMeetingIds: string[];
  id: string;
  filename: string;
  format: "pdf" | "docx" | "txt" | "md";
  bytes: number;
  characters: number;
  chunks: number;
  warnings: string[];
  createdAt: string;
}
export interface DocumentChunk {
  index: number;
  location: string;
  text: string;
}
export interface DocumentPage {
  document: DocumentInfo;
  chunks: DocumentChunk[];
  nextChunk: number | null;
}
export interface Meeting {
  id: string;
  companyId: string;
  title: string;
  meetingUrl: string | null;
  status: string;
  botId: string | null;
  eveSessionId: string | null;
  token: string;
  expiresAt: number;
  createdAt: string;
  endedAt: string | null;
  summary: MeetingSummary | null;
  visual: Visual | null;
}
export interface TranscriptEntry {
  id: string;
  speaker: string;
  text: string;
  source: "voice" | "chat" | "recall" | "agent";
  timestamp: number;
  createdAt: string;
}
export interface Action {
  id: string;
  meetingId: string;
  proposal: ActionProposal;
  status: "pending" | "approved" | "running" | "done" | "failed" | "uncertain" | "rejected";
  result: string | null;
  createdAt: string;
}
export interface Artifact {
  id: string;
  meetingId: string;
  visual: Visual;
  createdAt: string;
}
