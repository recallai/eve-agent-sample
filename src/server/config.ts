import path from "node:path";

export interface Config {
  port: number;
  organizerPort: number;
  publicBaseUrl: string;
  databasePath: string;
  companyId: string;
  eveKey: string;
  bridgeKey: string;
  eveUrl: string;
  recallApiKey: string;
  recallRegion: string;
  recallWebhookSecret: string;
  assemblyApiKey: string;
  voiceProvider: "assemblyai" | "gpt-live";
  openaiApiKey: string;
  liveVoice: string;
  linearWriteKey: string;
  githubWriteToken: string;
  repositories: string[];
  linearTeams: string[];
  mediaOrigins: string[];
}
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const value = (name: string) => env[name]?.trim() ?? "";
  const list = (name: string) =>
    value(name)
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  if (value("APP_MODE") && value("APP_MODE") !== "live")
    throw new Error(
      "APP_MODE is no longer used. Remove it from .env and configure Recall and Eve; the synthetic demo has been removed.",
    );
  const voiceProvider = value("VOICE_PROVIDER") || "assemblyai";
  if (voiceProvider !== "assemblyai" && voiceProvider !== "gpt-live")
    throw new Error("VOICE_PROVIDER must be assemblyai or gpt-live");
  const config: Config = {
    port: Number(value("PORT") || 3001),
    organizerPort: Number(value("ORGANIZER_PORT") || 3000),
    companyId: value("COMPANY_ID") || "example-company",
    publicBaseUrl: (value("PUBLIC_API_BASE_URL") || "http://localhost:3001").replace(/\/$/, ""),
    databasePath: path.resolve(value("DATABASE_PATH") || "data/meetings.sqlite"),
    eveKey: value("EVE_API_KEY"),
    bridgeKey: value("BRIDGE_API_KEY"),
    eveUrl: value("EVE_URL") || "http://127.0.0.1:2000",
    recallApiKey: value("RECALL_API_KEY"),
    recallRegion: value("RECALL_REGION") || "us-east-1",
    recallWebhookSecret: value("RECALL_WORKSPACE_VERIFICATION_SECRET"),
    assemblyApiKey: value("ASSEMBLY_API_KEY"),
    voiceProvider,
    openaiApiKey: value("OPENAI_API_KEY"),
    liveVoice: value("GPT_LIVE_VOICE") || "marin",
    linearWriteKey: value("LINEAR_WRITE_API_KEY"),
    githubWriteToken: value("GITHUB_WRITE_TOKEN"),
    repositories: list("GITHUB_REPOSITORIES"),
    linearTeams: list("LINEAR_TEAM_IDS"),
    mediaOrigins: list("MEDIA_ALLOWED_ORIGINS"),
  };
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)
    throw new Error("Invalid PORT");
  if (
    !Number.isInteger(config.organizerPort) ||
    config.organizerPort < 1 ||
    config.organizerPort > 65535
  )
    throw new Error("Invalid ORGANIZER_PORT");
  const parseUrl = (name: string, input: string) => {
    try {
      return new URL(input);
    } catch {
      throw new Error(`${name} must be a valid URL. Check the meeting service's environment.`);
    }
  };
  config.mediaOrigins = config.mediaOrigins.map((value) => {
    const url = parseUrl("MEDIA_ALLOWED_ORIGINS", value);
    if (url.protocol !== "https:" || url.username || url.password || url.origin !== value)
      throw new Error("MEDIA_ALLOWED_ORIGINS must contain exact HTTPS origins");
    return url.origin;
  });
  if (!["us-east-1", "us-west-2", "eu-central-1", "ap-northeast-1"].includes(config.recallRegion))
    throw new Error("Invalid Recall region");
  for (const name of ["EVE_API_KEY", "BRIDGE_API_KEY"]) {
    if (value(name).length < 32)
      throw new Error(
        `Missing or invalid ${name}. Run npm run setup, then npm start to load the generated keys. Check any manual override in .env.`,
      );
  }
  if (config.eveKey === config.bridgeKey)
    throw new Error("EVE_API_KEY and BRIDGE_API_KEY must be different values.");
  if (!config.recallApiKey)
    throw new Error("Set RECALL_API_KEY in the meeting service's environment.");
  if (!config.recallWebhookSecret.startsWith("whsec_"))
    throw new Error(
      "Set RECALL_WORKSPACE_VERIFICATION_SECRET to the signing secret from your Recall workspace (starts with whsec_).",
    );
  const publicUrl = parseUrl("PUBLIC_API_BASE_URL", config.publicBaseUrl);
  if (
    publicUrl.protocol !== "https:" ||
    publicUrl.username ||
    publicUrl.password ||
    publicUrl.search ||
    publicUrl.hash ||
    publicUrl.pathname !== "/"
  )
    throw new Error(
      "Set PUBLIC_API_BASE_URL to the public HTTPS origin of this app (for example, https://meeting.example.com), without a path, query, or credentials.",
    );
  config.publicBaseUrl = publicUrl.origin;
  const eveUrl = parseUrl("EVE_URL", config.eveUrl);
  if (eveUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(eveUrl.hostname))
    throw new Error("EVE_URL must use HTTPS for a remote Eve service.");
  return config;
}
