import type { AiProviderConfig } from "../../admin/server/modules/types.js";
import type { StructuredCaller } from "./adapters/shared.js";

/**
 * Shared 4-way adapter dispatch for every text-generation AI feature (theme,
 * moderation, collections, cover-image prompts). Unknown/legacy configs fall
 * back to `openai-compatible`.
 *
 * The adapter is loaded by the first call. Each brings its vendor's library
 * along, and a server that has to load them all starts noticeably later.
 */
export function createCaller(config: AiProviderConfig): StructuredCaller {
  return {
    callStructured: async (spec) => (await loadCaller(config)).callStructured(spec),
  };
}

async function loadCaller(config: AiProviderConfig): Promise<StructuredCaller> {
  switch (config.provider) {
    case "anthropic":
      return (await import("./adapters/anthropic.js")).createAnthropicCaller(config);
    case "gemini":
      return (await import("./adapters/gemini.js")).createGeminiCaller(config);
    case "local":
      return (await import("./adapters/local.js")).createLocalCaller(config);
    case "openai-compatible":
    default:
      return (await import("./adapters/openai-compatible.js")).createOpenAiCompatibleCaller(config);
  }
}
