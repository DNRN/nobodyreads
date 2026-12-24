import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";
import type { AiProviderConfig } from "../../../admin/server/modules/types.js";
import { reviewContent } from "../../../moderation/content.js";

/**
 * The adapter against a scripted gateway, over real HTTP, through the caller
 * with the most to lose: content screening. What matters is that the model is
 * shown what it judges, and that nothing but its verdict reads as one.
 */

interface ChatRequest {
  messages: { role: string; content: unknown }[];
  response_format: { type: string };
  provider?: unknown;
}

const verdict = (v: "allow" | "reject") =>
  JSON.stringify({ verdict: v, reason: "because", rule: null, confidence: 0.9 });

let server: Server;
let requests: ChatRequest[];
/** What the gateway answers, in order: a message, or a refusal. */
let replies: ({ content: string } | { status: number; error: string })[];

beforeEach(async () => {
  requests = [];
  replies = [];
  server = createServer(async (req, res) => {
    requests.push((await json(req)) as ChatRequest);
    const reply = replies.shift()!;
    const refused = "error" in reply;
    res.writeHead(refused ? reply.status : 200, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        refused
          ? { error: { message: reply.error } }
          : { choices: [{ message: { content: reply.content }, finish_reason: "stop" }] },
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
});

/** The adapter remembers, per model, which ones failed with a schema. */
let models = 0;

const image = { data: "aGVq", mediaType: "image/png" };
const shownImage = { type: "image_url", image_url: { url: "data:image/png;base64,aGVq" } };

function screenImage(config: Partial<AiProviderConfig> = {}) {
  const { port } = server.address() as AddressInfo;
  return reviewContent({
    ai: {
      provider: "openai-compatible",
      apiKey: "k",
      baseURL: `http://127.0.0.1:${port}/v1`,
      model: `m${models++}`,
      ...config,
    },
    policy: "No cats.",
    subject: { kind: "image", title: "cat.png", image },
  });
}

describe("screening through an OpenAI-compatible gateway", () => {
  it("shows the model the image it judges", async () => {
    replies = [{ content: verdict("reject") }];

    expect((await screenImage()).status).toBe("flagged");
    expect(requests).toHaveLength(1);
    expect(requests[0].messages[1].content).toEqual([
      { type: "text", text: expect.stringContaining("cat.png") },
      shownImage,
    ]);
  });

  it.each([
    ["ignored the schema", { content: '{"safe":true}' }],
    ["refused the schema", { status: 400, error: "This model does not support response format `json_schema`." }],
  ])("asks again with the schema in the prompt when the provider %s, image included", async (_why, first) => {
    replies = [first, { content: verdict("reject") }];

    expect((await screenImage()).status).toBe("flagged");
    const [system, user] = requests[1].messages;
    expect(requests[1].response_format).toEqual({ type: "json_object" });
    expect(system.content).toContain('"verdict"');
    expect(user.content).toContainEqual(shownImage);
  });

  it("reports an image the model can't see as unreviewed, never as clear", async () => {
    replies = [{ status: 404, error: "No endpoints found that support image input" }];

    expect(await screenImage()).toEqual({
      status: "unreviewed",
      reason: expect.stringContaining("image input"),
    });
  });

  it("sends the host's extra fields with every request, the retry too", async () => {
    replies = [{ content: "Looks fine to me!" }, { content: verdict("allow") }];

    expect((await screenImage({ extraBody: { provider: { zdr: true } } })).status).toBe("clear");
    expect(requests.map((r) => r.provider)).toEqual([{ zdr: true }, { zdr: true }]);
  });
});
