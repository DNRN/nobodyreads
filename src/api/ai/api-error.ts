/**
 * What an OpenAI-compatible service answered, when that is what went wrong, and
 * otherwise null. Loads the library that knows the difference only then.
 */
export async function apiError(err: unknown) {
  const { APIError } = await import("openai");
  return err instanceof APIError ? err : null;
}
