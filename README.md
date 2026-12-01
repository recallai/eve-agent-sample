# Eve Meeting Agent

An AI participant that joins a meeting, answers spoken or chat questions, remembers past meetings, and proposes follow-up work for an organizer to approve. [Recall.ai](https://www.recall.ai/) brings the bot into the call; [Eve](https://github.com/vercel/eve) runs its reasoning through Vercel AI Gateway. AssemblyAI provides voice by default.

## Prerequisites

- Node.js 24 or newer
- A Recall.ai workspace, a [Vercel AI Gateway API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys), and an online meeting (Zoom, Meet, Teams, etc.)
- [ngrok](https://ngrok.com/docs/start) or another public HTTPS tunnel
- An AssemblyAI API key if you want the bot to speak; meeting chat works without a voice key

## Getting started

### 1. Install

From the repo root:

```sh
npm ci --ignore-scripts
npm run setup
```

> **Recall MCP (recommended):** Connect the [Recall.ai MCP](https://docs.recall.ai/docs/mcp) to your coding agent to search docs and inspect bots, webhooks, and logs. If you grant the MCP write permissions, your coding agent will be able to do most of the Recall.ai setup for this sample application.

### 2. Environment variables

`npm run setup` copies [.env.sample](.env.sample) to `.env` and generates internal keys. Open `.env` and fill in your values; each variable is explained in the sample file.

For the default voice demo, configure:

- **Recall:** Get `RECALL_API_KEY` and `RECALL_WORKSPACE_VERIFICATION_SECRET` from your workspace's **Developers → API Keys & Secrets** page. Check `RECALL_REGION` against that workspace; it can be `us-east-1`, `us-west-2`, `eu-central-1`, or `ap-northeast-1`.
- **Vercel AI Gateway:** [Create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok) in the Vercel account or team you want to use and set `AI_GATEWAY_API_KEY`. Eve needs this to answer questions, including in chat. The account needs access and credits for the configured model.
- **AssemblyAI:** Get an [API key from your AssemblyAI dashboard](https://www.assemblyai.com/docs/faq/how-to-get-your-api-key) and set `ASSEMBLY_API_KEY` for spoken replies. For chat-only testing, leave it empty.
- **Public URL:** Set `PUBLIC_API_BASE_URL` after starting the tunnel in the next step.

### 3. Give the application a public URL

In a second terminal, start ngrok so Recall can reach the app through a public HTTPS URL:

```sh
ngrok http 3001
```

The HTTPS URL ngrok gives you forwards to port 3001, which Recall uses for the bot page and webhooks. The organizer page stays on `http://localhost:3000`; keeping it off the public tunnel prevents anyone with the tunnel URL from opening it.

Set `PUBLIC_API_BASE_URL` in `.env` to the tunnel's HTTPS origin (for example, `https://YOUR_TUNNEL_HOST`, with no path or trailing slash).

In your Recall workspace's **Webhooks** settings, add `https://YOUR_TUNNEL_HOST/api/recall/webhook`. Subscribe to `bot.joining_call`, `bot.in_waiting_room`, `bot.in_call_not_recording`, `bot.in_call_recording`, `bot.call_ended`, `bot.done`, `bot.fatal`, `transcript.done`, and `transcript.failed`. If you're using the Recall.ai MCP, you can ask your coding agent to set this up.

### 4. Run a meeting

```sh
npm start
```

Open **http://localhost:3000** on the same computer. Enter a meeting title and URL, click **Create meeting**, and admit **Meeting Agent** if needed. Try “Agent, what is today's date in Los Angeles?” or type `@agent what is today's date in Los Angeles?` in meeting chat. No company connector is needed for that question.

`npm start` also starts Eve, so you do not need another Eve process. Restart the app after changing `.env`. If the tunnel URL changes, update both `PUBLIC_API_BASE_URL` and the Recall dashboard webhook URL, then restart the app and create a fresh bot.

## Optional features

### Preview without a meeting

Create a meeting with an empty **Meeting URL**, select it in **Meeting history**, and choose **Open camera preview**. Voice preview uses your microphone and the configured providers; it does not send a Recall bot into a call.

### Connect Linear, Slack, or GitHub

These sources use [Vercel Connect](https://vercel.com/kb/guide/vercel-connect). You need a Vercel project for connectors, but not for the first meeting above.

1. From the repo root, run `npx vercel@latest link --scope YOUR_SCOPE`. Choose the Vercel team and project you intend to use.
2. In that team's **Connect** dashboard, create and authorize the provider connector. Attach it to the linked project with **Development** enabled and app-scoped access.
3. Run `npx vercel@latest env pull --scope YOUR_SCOPE` from the repo root. This puts the project's local identity in `.env.local`; refresh it when it expires.
4. Add the connector UID and the resources this agent may read to `.env`:

```dotenv
LINEAR_CONNECTOR=linear/YOUR_CONNECTOR_NAME
LINEAR_TEAM_IDS=YOUR_LINEAR_TEAM_UUID

SLACK_CONNECTOR=slack/YOUR_CONNECTOR_NAME
SLACK_CHANNEL_IDS=C0123456789

GITHUB_CONNECTOR=github/YOUR_CONNECTOR_NAME
GITHUB_REPOSITORIES=owner/repository
```

Configure only the sources you want. Separate multiple team UUIDs, channel IDs, or repositories with commas. Linear needs **team UUIDs**, not team keys such as `ENG`; Slack needs the connected app in each allowed channel. Restart and create a fresh meeting after changing sources. The [full setup guide](README.md#connect-linear-slack-or-github) covers permissions and other read-only MCP sources.

### Share a document

Upload a PDF, `.docx`, text, or Markdown file in **Document library**. Select a meeting, click **Review and share**, inspect the extracted text, then **Mark reviewed and share with this meeting**. Uploading alone does not make the file available to the agent. Ask `@agent what documents are available?` or ask about the file by name.

### Charts and follow-up work

Ask for a chart based on a connected source or shared document. Built-in charts need no extra setup. External media requires `MEDIA_ALLOWED_ORIGINS` in `.env`.

The agent can propose a Linear issue description update or a GitHub draft PR. These require separate LINEAR_WRITE_API_KEY or GITHUB_WRITE_TOKEN credentials and organizer approval in the local console. A proposal does not execute by itself.

### Another voice provider

To use GPT-Live-1 instead of AssemblyAI, set `VOICE_PROVIDER=gpt-live` and `OPENAI_API_KEY` in `.env`. Keep `VOICE_PROVIDER=assemblyai` for the default. Voice requires a new bot after a configuration change.

## How it works

The app serves Recall's `/agent` page and webhooks on port 3001, and the organizer page on localhost:3000. The extra port keeps the unauthenticated organizer controls off the public tunnel. Eve runs as a separate local process; it reads allowed company sources and returns answers through Vercel AI Gateway. Meeting history and shared documents are stored locally in SQLite.

Code map: `src/start.ts` starts the processes; `src/server/` handles Recall, meetings, and storage; `src/agent/` defines Eve's tools and instructions; `src/client/` contains the organizer and bot pages. For configuration, troubleshooting, and data handling, see the [full README](README.md) and [.env.sample](.env.sample).
