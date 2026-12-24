import OpenAI from "openai";
import { themeDiffJsonSchema, type ThemeDiff } from "../../../template/ai-theme.js";
import type { AiProviderConfig } from "../../../admin/server/modules/types.js";
import type { AIThemeProvider } from "../provider.js";
import {
  MAX_TOKENS,
  SYSTEM_PROMPT,
  parseLooseJson,
  type StructuredCallSpec,
  type StructuredCaller,
} from "./shared.js";

/**
 * Whether a request failed over its `json_schema` response format, which plain
 * JSON mode gets around. Some models don't take one ("does not support response
 * format `json_schema`"), and providers that compile it into a grammar (notably
 * Together) intermittently reject valid schemas ("failed to compile grammar").
 */
function rejectsSchema(err: unknown): boolean {
  if (!(err instanceof OpenAI.APIError)) return false;
  return /grammar|json_schema|response.format|structured.output/i.test(err.message);
}

/**
 * Whether a reply has every field the schema requires. A gateway such as
 * OpenRouter may hand a request to a provider that ignores `response_format`,
 * and what comes back then is JSON of the model's own design.
 */
function hasRequiredFields(value: unknown, schema: Record<string, unknown>): boolean {
  const required = Array.isArray(schema.required) ? schema.required : [];
  return typeof value === "object" && value !== null && required.every((key) => key in value);
}

/**
 * The user turn, with any images after the text, the order OpenRouter asks for.
 * Nothing here can tell whether the model sees them: that a model without
 * vision is an error, never an answer, is up to the gateway. OpenAI and
 * OpenRouter both refuse such a request.
 */
function userMessage(spec: StructuredCallSpec): OpenAI.Chat.ChatCompletionUserMessageParam {
  if (!spec.images?.length) return { role: "user", content: spec.user };
  return {
    role: "user",
    content: [
      { type: "text", text: spec.user },
      ...spec.images.map(({ mediaType, data }) => ({
        type: "image_url" as const,
        image_url: { url: `data:${mediaType};base64,${data}` },
      })),
    ],
  };
}

/**
 * Provider+model+schema combos whose strict `json_schema` output can't be used:
 * the schema is rejected or ignored, or a reasoning model streams prose instead
 * of JSON. Once we've seen one fail, later calls skip the wasted structured
 * attempt and go straight to JSON mode. Process-lifetime only.
 */
const skipStructured = new Set<string>();

type Completion = { content: string; truncated: boolean };

/**
 * OpenAI-compatible structured caller. Works with any provider that speaks the
 * OpenAI chat-completions wire format (OpenAI, OpenRouter, Together, Groq,
 * vLLM, …).
 *
 * Providers that support strict structured output get a grammar-constrained
 * response. When a provider rejects or ignores the schema, we retry once in
 * plain JSON mode (schema embedded in the prompt). Call sites re-validate the
 * parsed result, so the schema is a guide for the model, not the safety
 * boundary — a loose JSON-mode response is still safe.
 */
export function createOpenAiCompatibleCaller(config: AiProviderConfig): StructuredCaller {
  const { apiKey, baseURL, model, extraBody } = config;
  const client = new OpenAI({ apiKey, baseURL });

  const complete = async (
    spec: StructuredCallSpec,
    messages: OpenAI.Chat.ChatCompletionMessageParam[],
    response_format: OpenAI.Chat.ChatCompletionCreateParams["response_format"],
  ): Promise<Completion> => {
    const res = await client.chat.completions.create({
      model,
      // Low default — structured output wants consistency, not creativity.
      temperature: spec.temperature ?? 0.4,
      max_tokens: spec.maxTokens ?? MAX_TOKENS,
      messages,
      response_format,
      ...extraBody,
    });
    const choice = res.choices[0];
    return {
      content: choice.message.content ?? "",
      truncated: choice.finish_reason === "length",
    };
  };

  const generateStructured = (spec: StructuredCallSpec): Promise<Completion> =>
    complete(
      spec,
      [{ role: "system", content: spec.system }, userMessage(spec)],
      {
        type: "json_schema",
        json_schema: { name: spec.schemaName, strict: true, schema: spec.schema },
      },
    );

  // Fallback for providers that reject or ignore the schema, and for reasoning
  // models that stream prose into the content. Plain JSON mode has no
  // constrained decoding (so no grammar step) and keeps a model's
  // chain-of-thought out of `content`.
  const generateJsonMode = (spec: StructuredCallSpec): Promise<Completion> =>
    complete(
      spec,
      [
        {
          role: "system",
          content:
            `${spec.system}\n\n` +
            "Respond with a single JSON object that conforms to this JSON Schema. " +
            (spec.jsonModeInstruction ? `${spec.jsonModeInstruction}\n` : "") +
            JSON.stringify(spec.schema),
        },
        userMessage(spec),
      ],
      { type: "json_object" },
    );

  return {
    async callStructured(spec: StructuredCallSpec): Promise<unknown> {
      // Prefer strict structured output (rock-solid on OpenAI). Fall back to
      // plain JSON mode when the provider rejects the schema, or when the
      // "structured" response is truncated, isn't JSON (e.g. a reasoning model
      // streamed prose instead) or isn't in the schema's shape. Once a model
      // is known to need the fallback, skip the wasted structured attempt.
      const modelKey = `${baseURL}::${model}::${spec.schemaName}`;
      if (!skipStructured.has(modelKey)) {
        try {
          const structured = await generateStructured(spec);
          if (!structured.truncated) {
            const parsed = parseLooseJson(structured.content);
            if (hasRequiredFields(parsed, spec.schema)) return parsed;
          }
          skipStructured.add(modelKey);
        } catch (err) {
          if (!rejectsSchema(err)) throw err;
          skipStructured.add(modelKey);
        }
      }

      const fallback = await generateJsonMode(spec);
      if (fallback.truncated) {
        throw new Error(
          `AI response was truncated at ${spec.maxTokens ?? MAX_TOKENS} tokens before the JSON completed.`,
        );
      }
      const parsed = parseLooseJson(fallback.content);
      if (!parsed) {
        throw new Error("AI returned a response that was not valid JSON.");
      }
      return parsed;
    },
  };
}

/**
 * OpenAI-compatible theme provider — a thin theme-shaped wrapper over
 * {@link createOpenAiCompatibleCaller}. Returns a schema-constrained
 * {@link ThemeDiff}; merging and validation happen at the call site, which
 * owns the current template.
 */
export function createOpenAiCompatibleProvider(config: AiProviderConfig): AIThemeProvider {
  const caller = createOpenAiCompatibleCaller(config);

  return {
    async generateThemeDiff(prompt: string): Promise<ThemeDiff> {
      const value = await caller.callStructured({
        system: SYSTEM_PROMPT,
        user: prompt,
        schemaName: "theme_diff",
        schema: themeDiffJsonSchema as Record<string, unknown>,
        jsonModeInstruction:
          "Every field is optional: include only the fields you want to change and " +
          "use null for anything left unchanged.",
      });
      return value as ThemeDiff;
    },
  };
}
