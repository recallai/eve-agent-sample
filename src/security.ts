import { createHash, timingSafeEqual } from "node:crypto";

export function sameSecret(actual: string, expected: string): boolean {
  if (!actual || !expected) return false;
  const hash = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(actual), hash(expected));
}

export function trustedUrl(value: string, origins: string[], allowLoopback = false): URL {
  const url = new URL(value);
  if (url.username || url.password || url.hash)
    throw new Error("URL credentials and fragments are not allowed");
  const local = allowLoopback && ["localhost", "127.0.0.1"].includes(url.hostname);
  if (!(url.protocol === "https:" || (local && url.protocol === "http:")))
    throw new Error("HTTPS required");
  if (!origins.includes(url.origin)) throw new Error("URL origin is not allowed");
  return url;
}

export function meetingUrl(value: string): string {
  const url = new URL(value);
  const supported = ["zoom.us", "meet.google.com", "teams.microsoft.com", "teams.live.com"];
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !supported.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
  ) {
    throw new Error("Use a Zoom, Google Meet, or Microsoft Teams HTTPS meeting URL");
  }
  return url.href;
}

export function safeRepoPath(value: string): boolean {
  return (
    !value.startsWith("/") &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    !value.split("/").some((part) => !part || part === "." || part === ".." || part === ".git") &&
    !value.startsWith(".github/workflows/")
  );
}
