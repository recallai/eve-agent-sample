/** Pass only selected metadata here, never request bodies, credentials, or provider text. */
export function debugLog(event: string, details: Record<string, unknown> = {}): void {
  if (process.env.DEBUG_MEETING_AGENT !== "1") return;
  console.info(
    `[meeting-debug] ${JSON.stringify({ time: new Date().toISOString(), event, ...details })}`,
  );
}

export function errorLog(event: string, details: Record<string, unknown>): void {
  console.error(
    `[meeting-error] ${JSON.stringify({ time: new Date().toISOString(), event, ...details })}`,
  );
}

/** Error messages and response bodies can include prompts, source content, and secrets. */
export function errorDetails(error: unknown): Record<string, string | number> {
  if (!error || typeof error !== "object") return {};
  const source = error as Record<string, unknown>;
  const details =
    source.details && typeof source.details === "object"
      ? (source.details as Record<string, unknown>)
      : {};
  const result: Record<string, string | number> = {};
  for (const field of ["name", "code", "errorId", "gatewayName", "gatewayType", "upstreamType"]) {
    const value = source[field] ?? details[field];
    if (typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,100}$/.test(value)) result[field] = value;
  }
  for (const field of ["status", "statusCode", "upstreamStatusCode"]) {
    const value = source[field] ?? details[field];
    if (typeof value === "number" && Number.isInteger(value)) result[field] = value;
  }
  return result;
}

/** Network errors often wrap socket/TLS failures; never log their messages or request config. */
export function networkErrorDetails(error: unknown): { codes: string[]; timedOut: boolean } {
  const allowed = new Set([
    "ECONNABORTED",
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "EPIPE",
    "ERR_NETWORK",
    "ERR_CANCELED",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
    "UND_ERR_SOCKET",
    "CERT_HAS_EXPIRED",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "ERR_TLS_CERT_ALTNAME_INVALID",
  ]);
  const codes = new Set<string>();
  let timedOut = false;
  const inspect = (value: unknown, depth = 0) => {
    if (!value || typeof value !== "object" || depth > 3) return;
    const fields = value as Record<string, unknown>;
    if (fields.name === "TimeoutError") timedOut = true;
    if (typeof fields.code === "string" && allowed.has(fields.code)) codes.add(fields.code);
    inspect(fields.cause, depth + 1);
    if (Array.isArray(fields.errors))
      for (const nested of fields.errors.slice(0, 4)) inspect(nested, depth + 1);
  };
  inspect(error);
  return {
    codes: [...codes],
    timedOut:
      timedOut ||
      [...codes].some((code) => code === "ECONNABORTED" || /TIMEOUT|TIMEDOUT/.test(code)),
  };
}
