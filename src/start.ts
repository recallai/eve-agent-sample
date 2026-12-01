import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "./server/config.ts";
import { eveEnvironment, loadEnvironment, prepareEnvironment, projectRoot } from "./setup.ts";

const agentRoot = resolve(projectRoot, "src/agent");
const children: { name: string; child: ChildProcess; done: Promise<number> }[] = [];
let stopping = false;
let shutdown: Promise<void> | undefined;

function launch(name: string, args: string[], env: NodeJS.ProcessEnv, cwd = projectRoot) {
  if (stopping) throw new Error("Startup interrupted.");
  console.info(`Starting ${name}…`);
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: "inherit",
    detached: process.platform !== "win32",
  });
  const done = new Promise<number>((resolve) => {
    child.once("error", () => {
      console.error(`Could not start ${name}. Check Node 24 and run npm ci --ignore-scripts.`);
      resolve(1);
    });
    child.once("exit", (code) => resolve(code ?? 1));
  });
  const managed = { name, child, done };
  children.push(managed);
  return managed;
}

function signal(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function stopAll(): Promise<void> {
  stopping = true;
  shutdown ??= (async () => {
    // Stop the meeting worker before Eve, so it can finish any pending response.
    for (const { child, done } of [...children].reverse()) {
      signal(child, "SIGTERM");
      const exited = await Promise.race([
        done.then(() => true),
        // GPT-Live may need its 20-second HTTP hangup after waiting for a close event.
        delay(30000, false, { ref: false }),
      ]);
      if (!exited) {
        signal(child, "SIGKILL");
        await done;
      }
    }
  })();
  return shutdown;
}

async function build(env: NodeJS.ProcessEnv) {
  const browser = launch(
    "browser build",
    ["node_modules/typescript/bin/tsc", "-p", "tsconfig.client.json"],
    env,
  );
  if (await browser.done) throw new Error("Browser build failed. Fix the TypeScript errors above.");
  const eve = launch(
    "Eve build",
    [resolve(projectRoot, "node_modules/eve/bin/eve.js"), "build"],
    eveEnvironment(env),
    agentRoot,
  );
  if (await eve.done) throw new Error("Eve build failed. Check the diagnostics above.");
}

async function checkPort(port: number, host: string, setting: string) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(`${setting} must be a port between 1 and 65535.`);
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", () =>
      reject(
        new Error(
          `Port ${port} is unavailable. Stop the previous app or change ${setting} in .env.`,
        ),
      ),
    );
    server.listen(port, host, () => server.close((error) => (error ? reject(error) : resolve())));
  });
}

async function waitForReady(url: string, managed: ReturnType<typeof launch>) {
  const deadline = Date.now() + 30000;
  while (!stopping && Date.now() < deadline) {
    if (managed.child.exitCode !== null || managed.child.signalCode !== null)
      throw new Error(`${managed.name} stopped during startup. Check its output above.`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000), redirect: "error" });
      if (response.ok) return;
    } catch {
      /* The server may still be opening its listener. */
    }
    await delay(250);
  }
  throw new Error(
    `${managed.name} did not become ready within 30 seconds. Check its startup output above.`,
  );
}

for (const name of ["SIGINT", "SIGTERM"] as const)
  process.once(name, () => {
    void stopAll();
  });

try {
  if (Number(process.versions.node.split(".")[0]) < 24)
    throw new Error("Use Node 24 or newer to start this app.");
  if (process.argv.includes("--build")) {
    await build(loadEnvironment());
  } else {
    const env = prepareEnvironment();
    const config = loadConfig(env);
    if (!env.AI_GATEWAY_API_KEY?.trim() && !env.VERCEL_OIDC_TOKEN?.trim())
      throw new Error(
        "Set AI_GATEWAY_API_KEY in .env, or refresh the Vercel project identity with vercel env pull.",
      );
    const evePort = Number(env.EVE_PORT || 2000);
    if (new Set([evePort, config.port, config.organizerPort]).size !== 3)
      throw new Error("PORT, ORGANIZER_PORT, and EVE_PORT must be different.");
    await checkPort(config.port, "0.0.0.0", "PORT");
    await checkPort(config.organizerPort, "127.0.0.1", "ORGANIZER_PORT");
    await checkPort(evePort, "127.0.0.1", "EVE_PORT");
    await build(env);
    // This is the same built Node entry point used by `eve start`, without a second supervisor.
    const eve = launch(
      "Eve",
      [resolve(agentRoot, ".output/server/index.mjs")],
      {
        ...eveEnvironment(env),
        HOST: "127.0.0.1",
        NITRO_HOST: "127.0.0.1",
        PORT: String(evePort),
        NITRO_PORT: String(evePort),
      },
      agentRoot,
    );
    await waitForReady(`${config.eveUrl}/eve/v1/health`, eve);
    const meeting = launch("meeting service", ["src/server/index.ts"], env);
    await waitForReady(`http://127.0.0.1:${config.port}/health`, meeting);
    await waitForReady(`http://127.0.0.1:${config.organizerPort}/health`, meeting);
    console.info(`Ready: http://localhost:${config.organizerPort}`);
    console.info("Press Ctrl+C to stop the app and Eve.");
    const exited = await Promise.race(
      children.slice(-2).map(async (entry) => {
        await entry.done;
        return entry.name;
      }),
    );
    if (!stopping)
      throw new Error(
        `${exited} stopped unexpectedly. Stopping both services; fix the error above and run npm start again.`,
      );
  }
} catch (error) {
  if (!stopping) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
} finally {
  await stopAll();
}
