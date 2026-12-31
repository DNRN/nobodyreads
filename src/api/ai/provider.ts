import type { SiteTemplateDefinition } from "../../template/types.js";
import type { ThemeDiff } from "../../template/ai-theme.js";
import type { AiProviderConfig } from "../../admin/server/modules/types.js";

/**
 * Vendor-neutral AI theme provider. Given a natural-language prompt, it returns
 * a schema-constrained {@link ThemeDiff}. Merging the diff onto the current
 * template and re-validating happens at the call site (`generateTheme`), which
 * owns the template — so a provider only has to produce a diff.
 *
 * `current` is accepted for future adapters that want to condition on the
 * existing template; the shipped adapters generate from the prompt alone (the
 * call site diffs against `current`), matching the original behaviour.
 */
export interface AIThemeProvider {
  generateThemeDiff(prompt: string, current?: SiteTemplateDefinition): Promise<ThemeDiff>;
}

/**
 * Build the right {@link AIThemeProvider} for a resolved config. Each adapter
 * maps the engine's JSON Schema to its backend's native constraint mechanism
 * (OpenAI `json_schema`, Anthropic tool use, Gemini `responseJsonSchema`,
 * Ollama `format`). Unknown/legacy configs fall back to `openai-compatible`,
 * which covers OpenAI, OpenRouter, Together, Groq, vLLM, and most gateways.
 *
 * The adapter is loaded by the first request, as in `createCaller`.
 */
export function createThemeProvider(config: AiProviderConfig): AIThemeProvider {
  return {
    generateThemeDiff: async (prompt, current) =>
      (await loadProvider(config)).generateThemeDiff(prompt, current),
  };
}

async function loadProvider(config: AiProviderConfig): Promise<AIThemeProvider> {
  switch (config.provider) {
    case "anthropic":
      return (await import("./adapters/anthropic.js")).createAnthropicProvider(config);
    case "gemini":
      return (await import("./adapters/gemini.js")).createGeminiProvider(config);
    case "local":
      return (await import("./adapters/local.js")).createLocalProvider(config);
    case "openai-compatible":
    default:
      return (await import("./adapters/openai-compatible.js")).createOpenAiCompatibleProvider(config);
  }
}
