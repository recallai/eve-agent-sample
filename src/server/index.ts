import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { Store } from "./store.ts";
import { createEveBrain } from "./brain.ts";
import { createRecall } from "./recall.ts";
import { MeetingService } from "./service.ts";
import { LiveSessions } from "./live/sessions.ts";
import { openAILive } from "./live/provider.ts";
import { debugLog } from "./debug.ts";

// Never load ../.env. This repo has its own credentials and persistent data.
const config = loadConfig(process.env);
debugLog("startup", {
  pid: process.pid,
  node: process.versions.node,
  voiceProvider: config.voiceProvider,
  voiceConfigured: Boolean(
    config.voiceProvider === "gpt-live" ? config.openaiApiKey : config.assemblyApiKey,
  ),
  eveModel: process.env.EVE_MODEL || "anthropic/claude-sonnet-4.6",
  gatewayKeyConfigured: Boolean(process.env.AI_GATEWAY_API_KEY?.trim()),
  vercelIdentityConfigured: Boolean(process.env.VERCEL_OIDC_TOKEN?.trim()),
  slackConfigured: Boolean(process.env.SLACK_CONNECTOR?.trim()),
  linearConfigured: Boolean(process.env.LINEAR_CONNECTOR?.trim()),
  githubConfigured: Boolean(process.env.GITHUB_CONNECTOR?.trim()),
});
const store = new Store(config.databasePath, config.companyId);
const brain = createEveBrain(config, store);
const service = new MeetingService(config, store, brain, createRecall(config));
const live =
  config.voiceProvider === "gpt-live" && config.openaiApiKey
    ? new LiveSessions(service, openAILive(config.openaiApiKey, config.liveVoice))
    : undefined;
const publicServer = createApp(config, service, live, "public").listen(
  config.port,
  "0.0.0.0",
  () => {
    console.info(`Meeting endpoint: http://127.0.0.1:${config.port}`);
  },
);
const organizerServer = createApp(config, service, live, "organizer").listen(
  config.organizerPort,
  "127.0.0.1",
  () => {
    console.info(`Organizer console: http://localhost:${config.organizerPort}`);
  },
);
service.start();
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    // Close paid voice sessions immediately, even while HTTP requests are finishing.
    const publicDrained = new Promise<void>((resolve) => publicServer.close(() => resolve()));
    const organizerDrained = new Promise<void>((resolve) => organizerServer.close(() => resolve()));
    void Promise.all([publicDrained, organizerDrained, service.stop(), live?.stop()]).then(() => {
      store.close();
      process.exit(0);
    });
  });
