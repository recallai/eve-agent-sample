import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ServiceError } from "./errors.ts";

/** A separate process with no inherited credentials and bounded heap, time, and output.
 * Node permissions reduce access; they are not an OS sandbox for hostile code.
 */
async function readLocally(bytes: Buffer, format: "pdf" | "docx") {
  const reader = fileURLToPath(new URL("./document-parser.ts", import.meta.url));
  const directory = fileURLToPath(new URL("./", import.meta.url));
  const manifest = fileURLToPath(new URL("../../package.json", import.meta.url));
  const modules = realpathSync(fileURLToPath(new URL("../../node_modules", import.meta.url)));
  const child = spawn(
    process.execPath,
    [
      "--permission",
      `--allow-fs-read=${reader}`,
      `--allow-fs-read=${manifest}`,
      `--allow-fs-read=${modules}`,
      "--max-old-space-size=192",
      reader,
      format,
    ],
    {
      cwd: directory,
      env: {
        DOCUMENT_READER: "1",
        ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let output = Buffer.alloc(0);
  let failure: ServiceError | undefined;
  const abort = (message: string) => {
    failure ??= new ServiceError(message, 422);
    child.kill("SIGKILL");
  };
  const deadline = setTimeout(
    () => abort("Document extraction timed out. Try a smaller file."),
    20000,
  );
  child.stdout.on("data", (chunk: Buffer) => {
    if (output.length + chunk.length > 4_000_000) abort("Document output exceeded its limit.");
    else output = Buffer.concat([output, chunk]);
  });
  // Diagnostics may contain document text or local paths; never forward them.
  child.stderr.resume();
  child.stdin.on("error", () => {});
  child.stdin.end(bytes);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", () =>
        reject(new ServiceError("Could not start the document reader.", 503)),
      );
      child.once("close", resolve);
    });
    if (failure) throw failure;
    return { code, output };
  } finally {
    clearTimeout(deadline);
  }
}

const extractedSchema = z
  .object({
    chunks: z
      .array(
        z
          .object({
            index: z.number().int().min(0),
            location: z.string().max(80),
            text: z.string().min(1).max(4000),
          })
          .strict(),
      )
      .min(1)
      .max(300),
    characters: z.number().int().min(1).max(500_000),
    warnings: z.array(z.string().max(200)).max(5),
  })
  .strict();

const parseErrors: Record<string, string> = {
  too_much_text: "Document exceeds 500,000 extracted characters. Split it into smaller files.",
  too_many_pages: "PDFs are limited to 100 pages. Split this file.",
  expanded_size: "Word document is too large when unpacked. Split or simplify it.",
  active_content: "Word documents containing macros or embedded files are not accepted.",
  no_text: "No readable text was found. For scanned PDFs, run OCR before uploading.",
};

export async function extractDocument(bytes: Buffer, format: "pdf" | "docx") {
  const parsed = await readLocally(bytes, format);
  if (parsed.code !== 0)
    throw new ServiceError(
      "Document extraction failed or exceeded its memory limit. Try a smaller file.",
      422,
    );
  try {
    const message = JSON.parse(parsed.output.toString("utf8"));
    if (typeof message.error === "string")
      throw new ServiceError(
        Object.hasOwn(parseErrors, message.error)
          ? parseErrors[message.error]
          : "Could not read this document. Use a valid, unencrypted file with readable text.",
        422,
      );
    const result = extractedSchema.parse(message.result);
    const characters = result.chunks.reduce((total, chunk) => total + chunk.text.length, 0);
    if (
      characters !== result.characters ||
      result.chunks.some((chunk, index) => chunk.index !== index)
    )
      throw new Error("Invalid parser output");
    return result;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError(
      "Document extraction returned invalid output. The file was not saved.",
      422,
    );
  }
}
