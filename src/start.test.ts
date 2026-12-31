import { expect, it, vi } from "vitest";

it("starts without the libraries that only some requests need", async () => {
  const loaded: string[] = [];
  for (const library of ["stripe", "openai", "@anthropic-ai/sdk", "@google/genai", "linkedom", "jszip", "music-metadata", "@google-cloud/storage"]) {
    vi.doMock(library, () => {
      loaded.push(library);
      return { default: class {} };
    });
  }

  await import("./index.js");

  expect(loaded).toEqual([]);
});
