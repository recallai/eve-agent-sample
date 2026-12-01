import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  Action,
  ActionProposal,
  Artifact,
  Meeting,
  TranscriptEntry,
  Visual,
} from "../shared/domain.ts";

interface Job {
  id: string;
  kind: string;
  payload: string;
  attempts: number;
}
export type JobQueue = "main" | "summaries";
const decode = <T>(row: unknown): T | undefined =>
  row ? (JSON.parse((row as { body: string }).body) as T) : undefined;

/** One process with a persistent volume. SQL transactions keep webhooks and jobs durable. */
export class Store {
  readonly db: DatabaseSync;
  readonly companyId: string;

  constructor(filename: string, companyId: string) {
    this.companyId = companyId;
    if (filename !== ":memory:")
      mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meetings (id TEXT PRIMARY KEY, bot_id TEXT UNIQUE, eve_id TEXT UNIQUE, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS transcript (meeting_id TEXT NOT NULL REFERENCES meetings(id), id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(meeting_id,id));
      CREATE TABLE IF NOT EXISTS actions (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings(id), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings(id), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL, error TEXT);
      CREATE TABLE IF NOT EXISTS participants (meeting_id TEXT NOT NULL REFERENCES meetings(id), participant_id INTEGER NOT NULL, present INTEGER NOT NULL, event_time REAL NOT NULL, received_at INTEGER NOT NULL, PRIMARY KEY(meeting_id,participant_id));
    `);
    const setting = this.db.prepare("SELECT value FROM settings WHERE key='company'").get() as
      { value: string } | undefined;
    if (setting && setting.value !== companyId)
      throw new Error("Database belongs to a different company; use a separate database");
    this.db.prepare("INSERT OR IGNORE INTO settings VALUES ('company', ?)").run(companyId);
    // A lost process may have sent a write before recording its result. Never replay it silently.
    this.db.exec(
      "UPDATE jobs SET status='uncertain', error='Process interrupted during external write; reconcile before retrying' WHERE status='running' AND kind IN ('action','chat')",
    );
    this.db.exec("UPDATE jobs SET status='pending' WHERE status='running'");
    for (const action of this.actions())
      if (action.status === "running")
        this.updateAction(
          action.id,
          "uncertain",
          "Process interrupted; inspect the external system before retrying.",
        );
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  create(title: string, meetingUrl: string | null): Meeting {
    const meeting: Meeting = {
      id: randomUUID(),
      companyId: this.companyId,
      title,
      meetingUrl,
      status: "created",
      botId: null,
      eveSessionId: null,
      token: randomBytes(32).toString("base64url"),
      expiresAt: Date.now() + 12 * 3600000,
      createdAt: new Date().toISOString(),
      endedAt: null,
      summary: null,
      visual: null,
    };
    this.db
      .prepare("INSERT INTO meetings(id,body) VALUES (?,?)")
      .run(meeting.id, JSON.stringify(meeting));
    return meeting;
  }
  get(id: string): Meeting | undefined {
    return decode(this.db.prepare("SELECT body FROM meetings WHERE id=?").get(id));
  }
  byBot(id: string): Meeting | undefined {
    return decode(this.db.prepare("SELECT body FROM meetings WHERE bot_id=?").get(id));
  }
  byEve(id: string): Meeting | undefined {
    return decode(this.db.prepare("SELECT body FROM meetings WHERE eve_id=?").get(id));
  }
  recordParticipant(meetingId: string, participantId: number, present: boolean, eventTime: number) {
    this.db
      .prepare(
        `INSERT INTO participants VALUES (?,?,?,?,?)
      ON CONFLICT(meeting_id,participant_id) DO UPDATE SET
        present=excluded.present,event_time=excluded.event_time,received_at=excluded.received_at
      WHERE excluded.event_time > participants.event_time`,
      )
      .run(meetingId, participantId, Number(present), eventTime, Date.now());
  }

  requiresAgentAddress(meetingId: string): boolean {
    const meeting = this.get(meetingId);
    if (!meeting) return true;
    if (!meeting.meetingUrl) return false; // Local microphone preview.
    const roster = this.db
      .prepare(
        `SELECT SUM(present) AS count, MAX(received_at) AS updated
      FROM participants WHERE meeting_id=?`,
      )
      .get(meetingId) as { count: number | null; updated: number | null };
    // Give the initial join-event burst time to settle. Unknown or empty rosters stay quiet.
    return roster.count !== 1 || !roster.updated || Date.now() - roster.updated < 3000;
  }
  meetings(): Meeting[] {
    return this.db
      .prepare("SELECT body FROM meetings ORDER BY rowid DESC")
      .all()
      .map((r) => decode<Meeting>(r)!);
  }
  patch(
    id: string,
    changes: Partial<
      Pick<Meeting, "status" | "botId" | "eveSessionId" | "endedAt" | "summary" | "visual">
    >,
  ): Meeting {
    const current = this.get(id);
    if (!current) throw new Error("Meeting not found");
    const updated = { ...current, ...changes };
    this.db
      .prepare("UPDATE meetings SET bot_id=?,eve_id=?,body=? WHERE id=?")
      .run(updated.botId, updated.eveSessionId, JSON.stringify(updated), id);
    return updated;
  }
  append(meetingId: string, entry: TranscriptEntry, options: { replace?: boolean } = {}): boolean {
    return (
      this.db
        .prepare(
          options.replace
            ? "INSERT INTO transcript VALUES (?,?,?) ON CONFLICT(meeting_id,id) DO UPDATE SET body=excluded.body"
            : "INSERT OR IGNORE INTO transcript VALUES (?,?,?)",
        )
        .run(meetingId, entry.id, JSON.stringify(entry)).changes > 0
    );
  }
  transcript(meetingId: string): TranscriptEntry[] {
    return this.db
      .prepare("SELECT body FROM transcript WHERE meeting_id=? ORDER BY rowid")
      .all(meetingId)
      .map((r) => decode<TranscriptEntry>(r)!)
      .sort((a, b) => a.timestamp - b.timestamp);
  }
  search(query: string, excludeId?: string) {
    const terms = query
      .toLowerCase()
      .split(/\W+/)
      .filter((s) => s.length > 2)
      .slice(0, 20);
    return this.meetings()
      .filter((m) => m.id !== excludeId && m.summary)
      .map((m) => {
        const completedWork = this.actions()
          .filter((a) => a.meetingId === m.id && a.status === "done")
          .map((a) => ({ title: a.proposal.title, result: a.result }));
        return {
          id: m.id,
          title: m.title,
          date: m.createdAt,
          summary: m.summary,
          completedWork,
          score: terms.reduce(
            (n, word) =>
              n +
              Number(
                JSON.stringify([m.title, m.summary, completedWork]).toLowerCase().includes(word),
              ),
            0,
          ),
        };
      })
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);
  }
  propose(meetingId: string, proposal: ActionProposal): Action {
    const id = createHash("sha256")
      .update(meetingId + JSON.stringify(proposal))
      .digest("hex")
      .slice(0, 32);
    const existing = this.action(id);
    if (existing) return existing;
    const action: Action = {
      id,
      meetingId,
      proposal,
      status: "pending",
      result: null,
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare("INSERT INTO actions VALUES (?,?,?)")
      .run(id, meetingId, JSON.stringify(action));
    return action;
  }
  action(id: string): Action | undefined {
    return decode(this.db.prepare("SELECT body FROM actions WHERE id=?").get(id));
  }
  saveArtifact(meetingId: string, visual: Visual): Artifact {
    const artifact = { id: randomUUID(), meetingId, visual, createdAt: new Date().toISOString() };
    this.db
      .prepare("INSERT INTO artifacts VALUES (?,?,?)")
      .run(artifact.id, meetingId, JSON.stringify(artifact));
    return artifact;
  }
  artifact(id: string): Artifact | undefined {
    return decode(this.db.prepare("SELECT body FROM artifacts WHERE id=?").get(id));
  }
  artifacts(meetingId: string): Artifact[] {
    return this.db
      .prepare("SELECT body FROM artifacts WHERE meeting_id=? ORDER BY rowid")
      .all(meetingId)
      .map((r) => decode<Artifact>(r)!);
  }
  actions(): Action[] {
    return this.db
      .prepare("SELECT body FROM actions ORDER BY rowid DESC")
      .all()
      .map((r) => decode<Action>(r)!);
  }
  updateAction(id: string, status: Action["status"], result: string | null = null): Action {
    const action = this.action(id);
    if (!action) throw new Error("Action not found");
    const updated = { ...action, status, result };
    this.db.prepare("UPDATE actions SET body=? WHERE id=?").run(JSON.stringify(updated), id);
    return updated;
  }
  approve(id: string): Action {
    return this.transaction(() => {
      const action = this.action(id);
      if (!action || action.status !== "pending")
        throw new Error("Only pending actions can be approved");
      const approved = this.updateAction(id, "approved");
      this.enqueue(`action:${id}`, "action", { id });
      return approved;
    });
  }
  enqueue(id: string, kind: string, payload: unknown, delayMs = 0): boolean {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO jobs(id,kind,payload,available_at) VALUES (?,?,?,?)")
        .run(id, kind, JSON.stringify(payload), Date.now() + delayMs).changes > 0
    );
  }
  claim(queue: JobQueue): Job | undefined {
    return this.transaction(() => {
      const job = this.db
        .prepare(
          `SELECT id,kind,payload,attempts FROM jobs
           WHERE status='pending' AND available_at<=?
           AND ${queue === "summaries" ? "kind='summarize'" : "kind!='summarize'"}
           ORDER BY available_at LIMIT 1`,
        )
        .get(Date.now()) as unknown as Job | undefined;
      if (job)
        this.db
          .prepare("UPDATE jobs SET status='running',attempts=attempts+1 WHERE id=?")
          .run(job.id);
      return job;
    });
  }
  completeJob(id: string): void {
    this.db.prepare("UPDATE jobs SET status='done' WHERE id=?").run(id);
  }
  failJob(job: Job, message: string): void {
    const retry = !["action", "chat"].includes(job.kind) && job.attempts < 3;
    this.db
      .prepare("UPDATE jobs SET status=?,error=?,available_at=? WHERE id=?")
      .run(
        retry ? "pending" : "failed",
        message.slice(0, 500),
        Date.now() + 5000 * (job.attempts + 1),
        job.id,
      );
  }
  jobs() {
    return this.db
      .prepare(
        "SELECT id,kind,status,attempts,error FROM jobs WHERE status NOT IN ('done') ORDER BY available_at",
      )
      .all();
  }
  close(): void {
    this.db.close();
  }
}
