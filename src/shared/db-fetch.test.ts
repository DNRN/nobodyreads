import { createClient } from "@libsql/client";
import { createServer as createHttpsServer, type Server } from "node:https";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDatabaseFetch } from "./db-fetch.js";

// TLS with a shared secret, which spares the test a certificate.
const psk = Buffer.from("not a secret");
const tls = { ciphers: "PSK", maxVersion: "TLSv1.2" } as const;

let database: Server;
let sockets: Socket[];
let statements: number;

beforeEach(async () => {
  sockets = [];
  statements = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  database = createHttpsServer({ ...tls, pskCallback: () => psk }, (req, res) => {
    req.resume().on("end", () => {
      statements++;
      const result = { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null };
      const results = [{ type: "execute", result }, { type: "close" }];
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ results: results.map((response) => ({ type: "ok", response })) }));
    });
  });
  await new Promise<void>((resolve) => database.listen(0, resolve));
});

afterEach(() => {
  sockets.forEach((socket) => socket.destroy());
  database.closeAllConnections();
  database.close();
  vi.restoreAllMocks();
});

/** A database client whose nth connection is accepted and then never answered. */
async function clientWithUnanswered(...unanswered: number[]) {
  const proxy = createServer((socket) => {
    sockets.push(socket.on("error", () => {}));
    if (unanswered.includes(sockets.length)) return;
    const upstream = connect((database.address() as AddressInfo).port).on("error", () => {});
    socket.pipe(upstream).pipe(socket);
  });
  await new Promise<void>((resolve) => proxy.listen(0, resolve));
  database.once("close", () => proxy.close());

  return createClient({
    url: `libsql://localhost:${(proxy.address() as AddressInfo).port}`,
    fetch: createDatabaseFetch({
      ...tls,
      timeout: 100,
      pskCallback: () => ({ psk, identity: "test" }),
      checkServerIdentity: () => undefined,
    }),
  });
}

it("runs every statement once when the first connection gets no answer", async () => {
  const client = await clientWithUnanswered(1);

  await Promise.all(Array.from({ length: 4 }, () => client.execute("SELECT 1")));

  expect(statements).toBe(4);
});

it("reports a database that never answers", { timeout: 15_000 }, async () => {
  const client = await clientWithUnanswered(1, 2, 3);

  await expect(client.execute("SELECT 1")).rejects.toThrow("fetch failed");

  expect(sockets).toHaveLength(3);
});
