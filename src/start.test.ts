import { expect, it, vi } from "vitest";

it("starts without the libraries that only a payment, an AI request, an import or a recording needs", async () => {
  const loaded: string[] = [];
  for (const library of ["stripe", "openai", "@anthropic-ai/sdk", "@google/genai", "linkedom", "jszip", "music-metadata"]) {
    vi.doMock(library, () => {
      loaded.push(library);
      return { default: class {} };
    });
  }

  await import("./index.js");

  expect(loaded).toEqual([]);
});
