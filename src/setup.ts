import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";

export const projectRoot = resolve(import.meta.dirname, "..");
const keyNames = ["EVE_API_KEY", "BRIDGE_API_KEY"] as const;

export function loadEnvironment(root = projectRoot): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const file of [".env", ".env.local"]) {
    const path = resolve(root, file);
    if (existsSync(path)) Object.assign(env, parseEnv(readFileSync(path, "utf8")));
  }
  return { ...env, ...process.env };
}

export function prepareEnvironment(root = projectRoot): NodeJS.ProcessEnv {
  if (Number(process.versions.node.split(".")[0]) < 24)
    throw new Error(
      "This app requires Node 24 or newer. Switch Node versions, then run npm run setup again.",
    );
  const envFile = resolve(root, ".env");
  if (!existsSync(envFile)) {
    copyFileSync(resolve(root, ".env.sample"), envFile);
    chmodSync(envFile, 0o600);
  }
  const env = loadEnvironment(root);
  const directory = resolve(root, ".local");
  const filename = resolve(directory, "keys.json");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  let saved: Record<string, string> = {};
  if (existsSync(filename)) {
    try {
      saved = JSON.parse(readFileSync(filename, "utf8"));
      if (!saved || Array.isArray(saved) || typeof saved !== "object") throw new Error();
    } catch {
      throw new Error(
        "Cannot read .local/keys.json. Restore the saved keys; setup will not silently replace them.",
      );
    }
  }
  for (const name of keyNames) {
    const value = env[name]?.trim() || saved[name] || randomBytes(32).toString("hex");
    if (typeof value !== "string" || value.length < 32)
      throw new Error(
        `${name} must contain at least 32 characters. Check your environment or .local/keys.json.`,
      );
    saved[name] = value;
    env[name] = value;
  }
  if (new Set(keyNames.map((name) => saved[name])).size !== keyNames.length)
    throw new Error(
      "The Eve and bridge keys must be different. Remove duplicate manual overrides and run setup again.",
    );
  writeFileSync(filename, JSON.stringify(saved, null, 2) + "\n", { mode: 0o600 });
  chmodSync(filename, 0o600);
  env.COMPANY_ID = env.COMPANY_ID?.trim() || "example-company";
  const evePort = env.EVE_PORT || "2000";
  env.EVE_URL = `http://127.0.0.1:${evePort}`;
  env.MEETING_SERVICE_URL = `http://127.0.0.1:${env.PORT || "3001"}`;
  return env;
}

/** Eve's own project root prevents its dotenv loader from reading the app's .env. */
export function eveEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "NODE_EXTRA_CA_CERTS",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "EVE_API_KEY",
    "BRIDGE_API_KEY",
    "COMPANY_ID",
    "MEETING_SERVICE_URL",
    "AI_GATEWAY_API_KEY",
    "EVE_MODEL",
    "EVE_CONTEXT_WINDOW_TOKENS",
    "VERCEL_OIDC_TOKEN",
    "VERCEL_PROJECT_ID",
    "VERCEL_TEAM_ID",
    "VERCEL_ORG_ID",
    "VERCEL_ENV",
    "SLACK_CONNECTOR",
    "SLACK_CHANNEL_IDS",
    "LINEAR_CONNECTOR",
    "LINEAR_TEAM_IDS",
    "GITHUB_CONNECTOR",
    "GITHUB_REPOSITORIES",
    "COMPANY_MCP_SOURCES",
  ];
  return {
    ...Object.fromEntries(
      names.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]),
    ),
    EVE_TELEMETRY_DISABLED: "1",
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    prepareEnvironment();
    console.info("Setup ready. Add your provider credentials and public HTTPS URL to .env.");
    console.info("Internal keys are saved in .local/keys.json (keep this file private).");
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
