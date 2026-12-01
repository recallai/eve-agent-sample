import { ServiceError } from "./errors.ts";

const credentialPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|lin_api_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,})\b/,
  /\b(?:api[_ -]?key|access[_ -]?token|client[_ -]?secret|password)\s*[:=]\s*["']?[A-Za-z0-9_+/=-]{20,}/i,
];

/** Defense in depth, not a guarantee against encoded or unfamiliar secret formats. */
export function assertNoCredentials(value: unknown, credentials: string[] = []) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const known = [
    ...credentials,
    ...Object.entries(process.env)
      .filter(([name]) => /(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(name))
      .map(([, value]) => value ?? ""),
  ].filter((secret) => secret.length >= 16);
  if (
    credentialPatterns.some((pattern) => pattern.test(text)) ||
    known.some((secret) =>
      [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64")].some((encoded) =>
        text.includes(encoded),
      ),
    )
  )
    throw new ServiceError(
      "Content was blocked because it may contain credentials. Remove secrets before uploading or sharing it.",
      422,
    );
}
