import type { ToolContext } from "eve/tools";

export async function readDocumentLibrary(ctx: ToolContext, suffix: string) {
  const base = process.env.MEETING_SERVICE_URL;
  const secret = process.env.BRIDGE_API_KEY;
  if (!base || !secret || secret.length < 32)
    throw new Error("Document library bridge is not configured");
  const origin = new URL(base);
  if (origin.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(origin.hostname))
    throw new Error("Document library bridge requires HTTPS");
  const url = new URL(
    `/internal/sessions/${encodeURIComponent(ctx.session.id)}/documents${suffix}`,
    base,
  );
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${secret}` },
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (response.status === 404)
    throw new Error(
      "Document is unavailable to this meeting. The organizer must review and share it; it may also have been removed.",
    );
  if (!response.ok) throw new Error(`Document library returned HTTP ${response.status}`);
  return response.json();
}
