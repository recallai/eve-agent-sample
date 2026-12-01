import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { extractDocument } from "./document-reader.ts";
import { readPlainText } from "./document-text.ts";
import { assertNoCredentials } from "./content-safety.ts";
import type { DocumentInfo, DocumentPage } from "../shared/domain.ts";
import { ServiceError } from "./errors.ts";

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
/** One company library, stored alongside meeting history. Original files are not retained. */
export class DocumentLibrary {
  private db: DatabaseSync;
  private uploading = false;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS document_access (
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        PRIMARY KEY(document_id, meeting_id)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks USING fts5(
        document_id UNINDEXED, position UNINDEXED, location UNINDEXED, filename, content
      );
    `);
  }

  list(): DocumentInfo[] {
    return this.db
      .prepare("SELECT body FROM documents ORDER BY rowid DESC")
      .all()
      .map((row) => {
        const info = JSON.parse(row.body as string);
        return {
          ...info,
          protectionVersion: info.protectionVersion ?? 0,
          reviewedAt: info.reviewedAt ?? null,
          sharedMeetingIds: this.db
            .prepare("SELECT meeting_id FROM document_access WHERE document_id=?")
            .all(info.id)
            .map((access) => String(access.meeting_id)),
        };
      });
  }

  async upload(filename: string, bytes: Buffer): Promise<DocumentInfo> {
    if (!filename || filename.length > 180 || /[\x00-\x1f\x7f/\\]/.test(filename))
      throw new ServiceError(
        "Use a filename of at most 180 characters without path separators.",
        400,
      );
    const extension = filename.split(".").at(-1)?.toLowerCase();
    if (!["pdf", "docx", "txt", "md"].includes(extension ?? ""))
      throw new ServiceError("Upload a PDF, Word .docx, UTF-8 .txt, or Markdown .md file.", 415);
    if (!bytes.length || bytes.length > MAX_DOCUMENT_BYTES)
      throw new ServiceError("Upload a nonempty file of at most 10 MB.", 413);
    if (this.uploading)
      throw new ServiceError("Another document is being read. Try again shortly.", 409);
    if (this.list().length >= 100)
      throw new ServiceError(
        "The library holds up to 100 documents. Remove one before uploading more.",
        409,
      );
    this.uploading = true;
    try {
      const format = extension as DocumentInfo["format"];
      const plainText = format === "txt" || format === "md";
      const extracted = plainText ? readPlainText(bytes) : await extractDocument(bytes, format);
      assertNoCredentials(filename);
      assertNoCredentials(extracted.chunks.map((chunk) => chunk.text).join(""));
      assertNoCredentials(extracted.warnings);
      const document: DocumentInfo = {
        id: randomUUID(),
        filename,
        format,
        processing: plainText ? "plain-text" : "local",
        bytes: bytes.length,
        characters: extracted.characters,
        chunks: extracted.chunks.length,
        warnings: extracted.warnings,
        createdAt: new Date().toISOString(),
        protectionVersion: 1,
        reviewedAt: null,
        sharedMeetingIds: [],
      };
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .prepare("INSERT INTO documents VALUES (?, ?)")
          .run(document.id, JSON.stringify(document));
        const insert = this.db.prepare("INSERT INTO document_chunks VALUES (?, ?, ?, ?, ?)");
        for (const chunk of extracted.chunks)
          insert.run(document.id, chunk.index, chunk.location, filename, chunk.text);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      return document;
    } finally {
      this.uploading = false;
    }
  }

  review(id: string) {
    const { document } = this.read(id);
    if (document.protectionVersion !== 1)
      throw new ServiceError(
        "Re-upload this document to apply the current document safety checks.",
        409,
      );
    const content = this.db
      .prepare("SELECT content FROM document_chunks WHERE document_id=?")
      .all(id);
    assertNoCredentials(document.filename);
    assertNoCredentials(content.map((row) => row.content).join(""));
    document.reviewedAt = new Date().toISOString();
    this.db.prepare("UPDATE documents SET body=? WHERE id=?").run(JSON.stringify(document), id);
  }

  share(id: string, meetingId: string, enabled: boolean) {
    const { document } = this.read(id);
    if (enabled && (document.protectionVersion !== 1 || !document.reviewedAt))
      throw new ServiceError("Review the document before sharing it with a meeting.", 409);
    if (enabled)
      this.db.prepare("INSERT OR IGNORE INTO document_access VALUES (?, ?)").run(id, meetingId);
    else
      this.db
        .prepare("DELETE FROM document_access WHERE document_id=? AND meeting_id=?")
        .run(id, meetingId);
  }

  private allowed(id: string, meetingId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM document_access a JOIN documents d ON d.id=a.document_id
      WHERE a.document_id=? AND a.meeting_id=? AND json_extract(d.body, '$.protectionVersion')=1
      AND json_extract(d.body, '$.reviewedAt') IS NOT NULL`,
        )
        .get(id, meetingId),
    );
  }

  read(id: string, startChunk = 0, meetingId?: string): DocumentPage {
    if (meetingId !== undefined && !this.allowed(id, meetingId))
      throw new ServiceError("Document is not available to this meeting.", 404);
    const row = this.db.prepare("SELECT body FROM documents WHERE id=?").get(id);
    if (!row) throw new ServiceError("Document not found. It may have been removed.", 404);
    const document: DocumentInfo = JSON.parse(row.body as string);
    const chunks = this.db
      .prepare(
        `SELECT position, location, content FROM document_chunks
      WHERE document_id=? AND CAST(position AS INTEGER)>=? ORDER BY CAST(position AS INTEGER) LIMIT 3`,
      )
      .all(id, startChunk)
      .map((row) => ({
        index: Number(row.position),
        location: String(row.location),
        text: String(row.content),
      }));
    if (meetingId !== undefined) {
      assertNoCredentials(document.filename);
      assertNoCredentials(chunks.map((chunk) => chunk.text).join(""));
    }
    const next = (chunks.at(-1)?.index ?? document.chunks) + 1;
    return { document, chunks, nextChunk: next < document.chunks ? next : null };
  }

  search(query: string, meetingId: string) {
    const terms = query.match(/[\p{L}\p{N}]+/gu)?.slice(0, 20) ?? [];
    if (!terms.length) {
      const documents = this.list()
        .filter((document) => this.allowed(document.id, meetingId))
        .map(({ sharedMeetingIds: _access, ...document }) => document);
      assertNoCredentials(documents);
      return { documents, matches: [], hasMore: false };
    }
    const match = terms.map((term) => `"${term}"`).join(" OR ");
    const rows = this.db
      .prepare(
        `SELECT document_id, position, location, filename,
      snippet(document_chunks, 4, '', '', ' … ', 48) AS excerpt
      FROM document_chunks WHERE document_chunks MATCH ? AND document_id IN (
        SELECT a.document_id FROM document_access a JOIN documents d ON d.id=a.document_id
        WHERE a.meeting_id=? AND json_extract(d.body, '$.protectionVersion')=1
        AND json_extract(d.body, '$.reviewedAt') IS NOT NULL
      ) ORDER BY rank LIMIT 9`,
      )
      .all(match, meetingId);
    assertNoCredentials(rows);
    return {
      matches: rows.slice(0, 8).map((row) => ({
        documentId: row.document_id,
        chunkIndex: Number(row.position),
        location: row.location,
        filename: row.filename,
        excerpt: String(row.excerpt).slice(0, 2000),
      })),
      hasMore: rows.length > 8,
    };
  }

  remove(id: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM document_access WHERE document_id=?").run(id);
      this.db.prepare("DELETE FROM document_chunks WHERE document_id=?").run(id);
      this.db.prepare("DELETE FROM documents WHERE id=?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
