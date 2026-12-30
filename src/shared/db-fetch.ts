import { Agent, buildConnector, errors, fetch } from "undici";

/** A healthy connection is up in a tenth of a second. */
const CONNECT_TIMEOUT_MS = 2_500;
const MAX_ATTEMPTS = 3;

/**
 * The `fetch` that `initDb()` gives the client of a hosted database.
 *
 * Once in a while a new connection is never answered. Node's own `fetch` waits
 * ten seconds for it and then fails the query, and from Node 26 on every other
 * query waits behind it. This one gives up sooner and opens another connection.
 * Nothing has been sent by then, so no statement can run twice.
 */
export function createDatabaseFetch(connect: buildConnector.BuildOptions = {}) {
  const dispatcher = new Agent({
    // While a connection might turn out to speak HTTP/2, all queries wait for it.
    allowH2: false,
    connect: { timeout: CONNECT_TIMEOUT_MS, ...connect },
  });

  return async (request: Request) => {
    const init = {
      method: request.method,
      headers: [...request.headers],
      body: request.body && (await request.arrayBuffer()),
      dispatcher,
    };

    for (let attempt = 1; ; attempt++) {
      try {
        return await fetch(request.url, init);
      } catch (err) {
        const unanswered = err instanceof Error && err.cause instanceof errors.ConnectTimeoutError;
        if (!unanswered || attempt === MAX_ATTEMPTS) throw err;
        console.warn("[database] a connection got no answer, trying another");
      }
    }
  };
}
