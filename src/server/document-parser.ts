import { getDocumentProxy } from "unpdf";
import mammoth from "mammoth";
import { unzipSync } from "fflate";
import type { DocumentChunk } from "../shared/domain.ts";

const MAX_CHARACTERS = 500_000;
const chunks: DocumentChunk[] = [];
const warnings: string[] = [];
let characters = 0;
class DocumentError extends Error {}

function addText(value: string, location: string) {
  const text = value.replace(/\r\n?/g, "\n").replace(/\0/g, "").trim();
  characters += text.length;
  if (characters > MAX_CHARACTERS) throw new DocumentError("too_much_text");
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(offset + 4000, text.length);
    if (end < text.length) {
      const boundary = text.lastIndexOf(" ", end);
      if (boundary > offset + 2000) end = boundary;
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    chunks.push({ index: chunks.length, location, text: text.slice(offset, end) });
    offset = end;
  }
}

async function extract() {
  if (process.env.DOCUMENT_READER !== "1") throw new DocumentError("reader_required");
  const format = process.argv[2];
  if (format !== "pdf" && format !== "docx") throw new DocumentError("invalid_format");
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const buffer of process.stdin) {
    size += buffer.length;
    if (size > 10 * 1024 * 1024) throw new DocumentError("too_large");
    buffers.push(buffer);
  }
  const bytes = new Uint8Array(Buffer.concat(buffers));
  // Documents are bytes, never URLs. Parsing must not fetch embedded resources.
  globalThis.fetch = async () => {
    throw new Error("Network access is disabled during document extraction");
  };
  if (format === "pdf") {
    if (Buffer.from(bytes.subarray(0, 1024)).indexOf("%PDF-") < 0)
      throw new DocumentError("invalid_pdf");
    const pdf = await getDocumentProxy(bytes, {
      useWorkerFetch: false,
      disableAutoFetch: true,
      useSystemFonts: false,
      disableFontFace: true,
      enableXfa: false,
    });
    try {
      if (pdf.numPages > 100) throw new DocumentError("too_many_pages");
      let emptyPages = 0;
      for (let number = 1; number <= pdf.numPages; number++) {
        const page = await pdf.getPage(number);
        const content = await page.getTextContent();
        const text = content.items
          .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : " ") : ""))
          .join("");
        if (!text.trim()) emptyPages++;
        addText(text, `Page ${number}`);
        page.cleanup();
      }
      if (emptyPages)
        warnings.push(`${emptyPages} PDF pages have no extractable text. Images require OCR.`);
    } finally {
      await pdf.loadingTask.destroy();
    }
  } else {
    // Inspect declared ZIP sizes before decompressing; the reader also has a heap limit.
    let expanded = 0;
    let entries = 0;
    let hasDocument = false;
    unzipSync(bytes, {
      filter: (entry) => {
        expanded += entry.originalSize;
        entries++;
        if (expanded > 25_000_000 || entries > 2000) throw new DocumentError("expanded_size");
        if (/vbaProject|(?:^|\/)embeddings\//i.test(entry.name))
          throw new DocumentError("active_content");
        hasDocument ||= entry.name === "word/document.xml";
        return false;
      },
    });
    if (!hasDocument) throw new DocumentError("invalid_docx");
    const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
    addText(result.value, "Document text");
    if (result.messages.length)
      warnings.push(
        "Word reported conversion warnings. Review the extracted text before relying on it.",
      );
  }
  if (!chunks.length) throw new DocumentError("no_text");
  return { chunks, characters, warnings };
}

extract().then(
  (result) => process.stdout.write(JSON.stringify({ result })),
  (error: unknown) => {
    // Do not expose parser diagnostics, embedded document content, or paths.
    const message = error instanceof DocumentError ? error.message : "invalid_document";
    process.stdout.write(JSON.stringify({ error: message }));
  },
);
