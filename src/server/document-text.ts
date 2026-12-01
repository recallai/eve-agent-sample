import type { DocumentChunk } from "../shared/domain.ts";
import { ServiceError } from "./errors.ts";

/** Decode text only: no Markdown renderer, archive parser, scripts, or linked resources. */
export function readPlainText(bytes: Buffer) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ServiceError("Text and Markdown uploads must use UTF-8 encoding.", 422);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))
    throw new ServiceError(
      "Text and Markdown uploads must contain readable text, not binary data.",
      422,
    );
  text = text.replace(/\r\n?/g, "\n").trim();
  if (!text) throw new ServiceError("This file contains no readable text.", 422);
  if (text.length > 500_000)
    throw new ServiceError(
      "Document exceeds 500,000 extracted characters. Split it into smaller files.",
      422,
    );

  const chunks: DocumentChunk[] = [];
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(offset + 4000, text.length);
    if (end < text.length) {
      const boundary = text.lastIndexOf(" ", end);
      if (boundary > offset + 2000) end = boundary;
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    chunks.push({ index: chunks.length, location: "Document text", text: text.slice(offset, end) });
    offset = end;
  }
  return { chunks, characters: text.length, warnings: [] as string[] };
}
