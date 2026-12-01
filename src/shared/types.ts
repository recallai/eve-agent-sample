// Shapes shared by the Express server and the browser pages.

/** A Voice Agent client-side tool, sent inline in `session.update`. */
export interface FunctionTool {
  type: "function";
  name: string;
  description: string;
  execution_mode?: "interactive" | "hold";
  timeout_seconds?: number;
  parameters: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required: string[];
  };
}

/** What GET /api/agent-config returns to /agent. Served to the browser, so nothing secret. */
export interface AgentConfig {
  requireAgentAddress: boolean;
  voiceEnabled?: boolean;
  voice: string;
  systemPrompt: string;
  greeting: string;
  /** What the call is about, so names and jargon transcribe correctly. */
  transcriptionPrompt: string;
  tools: FunctionTool[];
  /** Tool name -> what the bot's camera tile shows while it runs (text, plus which argument to show). */
  toolLabels: Record<string, { text: string; arg?: string }>;
}
