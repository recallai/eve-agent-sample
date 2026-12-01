import { defineAgent } from "eve";

export default defineAgent({
  model: process.env.EVE_MODEL || "anthropic/claude-sonnet-4.6",
  // Conservative local context budget. Supplying it avoids a model-catalog
  // network request during compilation; raise it only for a verified model.
  modelContextWindowTokens: Number(process.env.EVE_CONTEXT_WINDOW_TOKENS || 32000),
  defaultTools: false,
  limits: {
    maxInputTokensPerSession: 500000,
    maxOutputTokensPerSession: 50000,
    sessionTimeoutMs: 7 * 24 * 3600000,
  },
});
