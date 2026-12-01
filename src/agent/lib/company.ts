import { connect } from "@vercel/connect/eve";
import type { ToolContext } from "eve/tools";

export const configuredList = (name: string) =>
  (process.env[name] ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

export function requireAllowed(name: string, value: string): void {
  if (!configuredList(name).includes(value)) throw new Error(`${value} is not in ${name}`);
}

/** Only fixed network codes leave this boundary; never log fetch errors or their causes. */
function networkFailure(error: unknown) {
  const descriptions: Record<string, string> = {
    ENOTFOUND: "DNS lookup failed",
    EAI_AGAIN: "DNS lookup temporarily failed",
    ECONNREFUSED: "the connection was refused",
    ECONNRESET: "the connection was reset",
    ETIMEDOUT: "the connection timed out",
    ENETUNREACH: "the network was unreachable",
    EHOSTUNREACH: "the host was unreachable",
    UND_ERR_CONNECT_TIMEOUT: "the connection timed out",
    UND_ERR_HEADERS_TIMEOUT: "the response headers timed out",
    UND_ERR_SOCKET: "the connection closed unexpectedly",
    CERT_HAS_EXPIRED: "the TLS certificate expired",
    DEPTH_ZERO_SELF_SIGNED_CERT: "the TLS certificate was not trusted",
    SELF_SIGNED_CERT_IN_CHAIN: "the TLS certificate chain was not trusted",
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: "the TLS certificate could not be verified",
    UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "the TLS certificate issuer was not trusted",
    ERR_TLS_CERT_ALTNAME_INVALID: "the TLS certificate did not match the host",
  };
  const codes = new Set<string>();
  let timedOut = false;
  const inspect = (value: unknown, depth = 0) => {
    if (!value || typeof value !== "object" || depth > 3) return;
    const fields = value as Record<string, unknown>;
    if (fields.name === "TimeoutError") timedOut = true;
    if (typeof fields.code === "string" && Object.hasOwn(descriptions, fields.code))
      codes.add(fields.code);
    inspect(fields.cause, depth + 1);
    if (Array.isArray(fields.errors))
      for (const cause of fields.errors.slice(0, 4)) inspect(cause, depth + 1);
  };
  inspect(error);
  const reason = timedOut
    ? "the request exceeded its 15-second timeout"
    : [...codes].map((code) => `${descriptions[code]} (${code})`).join("; ") ||
      "a network request failed without a recognized diagnostic code";
  return { codes: [...codes], timedOut, reason };
}

export async function companyRequest<T>(
  ctx: ToolContext,
  connectorName: string,
  url: string,
  body?: unknown,
): Promise<T> {
  const connector = process.env[connectorName];
  if (!connector) throw new Error(`${connectorName} is not configured; this source is unavailable`);
  const auth = connect({ connector, principalType: "app" });
  const source = connectorName.replace("_CONNECTOR", "");
  let token: string;
  try {
    ({ token } = await ctx.getToken(auth));
  } catch (error) {
    // Provider messages can contain credentials or authorization URLs. Keep only
    // technical codes so setup failures are diagnosable without exposing them.
    const details: Record<string, string | number> = {};
    if (error && typeof error === "object") {
      const fields = error as Record<string, unknown>;
      for (const name of ["name", "code", "reason"]) {
        const value = fields[name];
        if (typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,100}$/.test(value))
          details[name] = value;
      }
      if (typeof fields.status === "number" && Number.isInteger(fields.status))
        details.status = fields.status;
    }
    console.error(
      `[meeting-error] ${JSON.stringify({
        time: new Date().toISOString(),
        event: "company.authorization_failed",
        source,
        ...details,
      })}`,
    );
    const code = details.reason ?? details.code;
    throw new Error(
      `Vercel Connect could not authorize ${source}${code ? ` (${code})` : ""}. Check ${connectorName}, its app-scoped installation, and its link to this Vercel project and environment (Development when running locally).`,
    );
  }
  const startedAt = Date.now();
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  }).catch((error: unknown) => {
    const failure = networkFailure(error);
    console.error(
      `[meeting-error] ${JSON.stringify({
        time: new Date().toISOString(),
        event: "company.request_failed",
        source,
        elapsedMs: Date.now() - startedAt,
        ...failure,
      })}`,
    );
    throw new Error(
      `Could not reach ${source}: ${failure.reason}. Check Eve's network connection and the provider's status.`,
    );
  });
  if (response.status === 401) ctx.requireAuth(auth);
  if (!response.ok)
    throw new Error(
      `${source} returned HTTP ${response.status}. Check its Vercel Connect grant, permissions, and rate limits.`,
    );
  const result = await response.text();
  if (result.length > 2_000_000) throw new Error("Company source response exceeds the size limit");
  return JSON.parse(result) as T;
}
