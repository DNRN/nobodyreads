/**
 * What author-written custom view SQL may read.
 *
 * A custom view lets a plot author write a raw `SELECT` that is executed
 * server-side and rendered into a **public** page via `{{collection:slug}}`. That
 * makes this file a security boundary, not a convenience check: whatever a
 * query can read, an anonymous visitor can read.
 *
 * Two things hold it, and both leave it to SQLite to find the tables in a query.
 * Looking for them in the text can't work: there are too many ways to write one.
 *
 * 1. `validateCustomQuery` has SQLite look up the tables in an empty database that
 *    knows only the readable ones, so any other is an error there. What every
 *    database knows, functions and SQLite's own tables, goes by name.
 * 2. `scopeToTenant` puts definitions of the readable tables in front of the query,
 *    with one tenant's rows and only the listed columns in them.
 *
 * Imports nothing from `content/` or `shared/`, so both `content/db.ts`
 * (execution) and `shared/db.ts` (the boot-time audit) can use it without an
 * import cycle.
 */
import { randomBytes } from "node:crypto";
import { createClient, type Client } from "@libsql/client";

/**
 * The tables and views a custom query may read, and of each the columns. A
 * column that isn't listed doesn't exist for a query, so a new one stays
 * unreadable until it is added here.
 *
 * `page` is **not** here — it carries the full markdown `content`, which after
 * paywalling is exactly the thing a gate exists to withhold. Authors read
 * `page_public` instead, a view over `page` with `content` projected away.
 */
export const READABLE_COLUMNS: Record<string, readonly string[]> = {
  page_public: [
    "page_id", "tenant_id", "slug", "title", "excerpt", "tags", "date", "updated",
    "published", "seo", "kind", "nav_label", "nav_order", "comments_enabled",
    "in_feed", "access_tier", "price_amount", "content_type", "episode_number",
    "season_number",
  ],
  post_like: ["tenant_id", "page_id", "member_issuer", "member_subject", "created_at"],
  comment: [
    "comment_id", "tenant_id", "page_id", "parent_id", "member_issuer", "member_subject",
    "author_name", "body", "created_at", "updated_at", "deleted_at", "pinned_at", "held_at",
  ],
  content_view: ["content_view_id", "tenant_id", "slug", "title", "kind", "published", "updated"],
  media: [
    "media_id", "tenant_id", "storage_key", "original_name", "mime_type", "size",
    "duration_seconds", "width", "height", "status", "role", "source_media_id", "created_at",
  ],
};

export const CUSTOM_VIEW_ALLOWED_TABLES = Object.keys(READABLE_COLUMNS);

/**
 * What a query gets for a readable column that not every row gives out. The
 * address of a video's original follows from its key, and nobody is told that one
 * (`servedFile`). The files made from the video keep theirs.
 */
const WITHHELD: Record<string, string> = {
  "media.storage_key": "iif(role = 'source', NULL, storage_key)",
};

/**
 * The functions a custom query may call. A list, because some of the others reach
 * out of the query: a local database can come with `readfile` and `writefile`.
 */
export const ALLOWED_FUNCTIONS = new Set([
  // Text
  "char", "concat", "concat_ws", "format", "glob", "hex", "instr", "length", "like", "lower",
  "ltrim", "printf", "quote", "rtrim", "substr", "substring", "trim", "unicode", "upper",
  // Dates
  "date", "datetime", "julianday", "strftime", "time", "timediff", "unixepoch",
  // Numbers
  "abs", "ceil", "ceiling", "floor", "max", "min", "power", "random", "round", "sign", "sqrt",
  // Choosing a value
  "coalesce", "ifnull", "iif", "nullif", "typeof",
  // JSON, as in `tags` and `seo`
  "json", "json_array", "json_array_length", "json_extract", "json_object", "json_quote",
  "json_type", "json_valid",
  // Many rows at once
  "avg", "count", "group_concat", "json_group_array", "json_group_object", "string_agg", "sum",
  "total", "cume_dist", "dense_rank", "first_value", "lag", "last_value", "lead", "nth_value",
  "ntile", "percent_rank", "rank", "row_number",
]);

/** The words that can stand before a parenthesis without being a function. */
const NOT_A_FUNCTION = new Set([
  "all", "and", "as", "between", "by", "case", "cast", "distinct", "else", "escape", "exists",
  "filter", "from", "having", "in", "is", "join", "limit", "not", "offset", "on", "or", "over",
  "select", "then", "using", "values", "when", "where",
]);

/**
 * The longest query. SQLite copies what an alias stands for into every place that
 * uses it, and each subquery inside another multiplies that: hence this, and the
 * rule against nesting them. They are no limit on what a query costs the database
 * it runs on. A few hundred uses of an alias still take gigabytes, and a join of
 * many tables any time at all.
 */
const MAX_QUERY_LENGTH = 2000;

/**
 * What SQLite's tokenizer makes of a query: quoted text whole, then words, then
 * any other character by itself. Words can have letters beyond ASCII.
 */
const TOKEN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[\w$\u0080-\uffff]+|\S/g;
const QUOTED = /^['"`[]/;

/** What a token can be the name of, in lower case. SQLite takes a string for one too. */
function nameIn(token: string): string | null {
  if (QUOTED.test(token)) return token.slice(1, -1).toLowerCase();
  return /^[\w$\u0080-\uffff]/.test(token) ? token.toLowerCase() : null;
}

/**
 * The query with every readable table narrowed to the rows of `:tenant_id`: a
 * name defined in `WITH` takes the place of the table it is named after. Holds
 * for a query that passed `validateCustomQuery`, which can't say `main.comment`.
 */
export function scopeToTenant(sql: string): string {
  const tables = Object.entries(READABLE_COLUMNS).map(([table, columns]) => {
    const values = columns.map((column) => `${WITHHELD[`${table}.${column}`] ?? column} AS ${column}`);
    return `${table} AS (SELECT ${values.join(", ")} FROM main.${table} WHERE tenant_id = :tenant_id)`;
  });
  return `WITH ${tables.join(", ")} ${sql.trim()}`;
}

/**
 * Validate that a SQL string is a safe, read-only SELECT over the readable
 * tables. Returns an error message if invalid, or null if valid.
 */
export async function validateCustomQuery(sql: string): Promise<string | null> {
  const query = sql.trim();
  const error = textError(query);
  if (error) return error;

  const tokens = query.match(TOKEN) ?? [];
  return tokenError(tokens) ?? tableError(query, tokens);
}

/** What the text alone rules out. */
function textError(query: string): string | null {
  if (!query) return "Query cannot be empty";

  if (query.length > MAX_QUERY_LENGTH) {
    return `Query is too long (at most ${MAX_QUERY_LENGTH} characters)`;
  }

  if (!/^SELECT\b/i.test(query)) {
    return "Query must be a SELECT statement";
  }

  if (/--|\/\*/.test(query)) {
    return "SQL comments are not allowed in custom view queries";
  }

  // SQLite stops reading at a NUL, so nothing after one would be checked.
  if (query.includes("\0")) {
    return "Query must not contain a NUL character";
  }

  // One statement only. A trailing semicolon is fine; anything after it is not.
  if (/;\s*\S/.test(query)) {
    return "Query must be a single statement";
  }

  const forbidden =
    /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|PRAGMA|VACUUM)\b/i;
  if (forbidden.test(query)) {
    return "Query contains forbidden keywords (only SELECT is allowed)";
  }

  // Says what a query is about to whoever reads it. What keeps tenants apart is
  // `scopeToTenant`: a query can mention the parameter without using it.
  if (!/:tenant_id\b/.test(query)) {
    return "Query must scope results with :tenant_id (e.g. WHERE tenant_id = :tenant_id)";
  }

  return null;
}

/**
 * The parameters, functions and nesting a query may not use. Some operators call a
 * function too, like `REGEXP` and `->`. They only look at the values beside them.
 */
function tokenError(tokens: readonly string[]): string | null {
  /** The parentheses open so far, and whether each holds a subquery. */
  const open: boolean[] = [];

  for (const [i, token] of tokens.entries()) {
    const next = tokens[i + 1];

    if (token === "(") open.push(/^(select|values)$/i.test(next ?? ""));
    if (token === ")" && open.pop() === undefined) {
      return "Query closes a parenthesis that it never opened";
    }
    if (open.filter(Boolean).length > 1) {
      return "A subquery must not contain another one";
    }

    // Every way to start a parameter. One can go on after its name, in `(…)` or
    // `::`, and hold a quote there that isn't one: hence the look at what follows.
    if (/^[?@#$:]/.test(token)) {
      if (token !== ":" || next !== "tenant_id" || /^[(:]/.test(tokens[i + 2] ?? "")) {
        return "Query may use no parameter but :tenant_id";
      }
    }

    const name = nameIn(token);
    const keyword = !QUOTED.test(token);

    // Tables defined there can build on each other, each twice as large as the
    // one before.
    if (keyword && name === "with") {
      return "WITH is not allowed in custom view queries";
    }
    if (name !== null && next === "(" && !ALLOWED_FUNCTIONS.has(name)) {
      if (keyword && NOT_A_FUNCTION.has(name)) continue;
      return `Query calls a function that is not allowed: ${name}`;
    }
  }
  return null;
}

interface Sandbox {
  client: Client;
  /** Functions that act as a table, like `json_each`. An empty database has them too. */
  tableFunctions: ReadonlySet<string>;
}

let sandbox: Promise<Sandbox> | undefined;

/** A table that exists nowhere. No query can guess its name. */
const NO_TABLE = `no_table_${randomBytes(8).toString("hex")}`;

/**
 * Why SQLite gives up on a query in the empty database. Before anything else it
 * looks up the tables: one entry of a FROM after the other, each with everything
 * in it. The query is the first entry here, in parentheses it can't leave. The
 * second doesn't exist, so SQLite gets no further than that. It must not: to
 * compile a query can take minutes and gigabytes, and this process serves everyone.
 */
async function lookUpTables(client: Client, query: string): Promise<string> {
  try {
    await client.execute(`EXPLAIN SELECT 1 FROM (${query.replace(/;$/, "")}), ${NO_TABLE}`);
    return "the check didn't work";
  } catch (err) {
    return err instanceof Error ? err.message.replace(/^SQLITE_ERROR: /, "") : String(err);
  }
}

/**
 * An empty database with the readable tables as views without data. They are
 * temporary ones, so that `main.comment` names nothing in it.
 */
async function openSandbox(): Promise<Sandbox> {
  const client = createClient({ url: ":memory:" });
  await client.executeMultiple(
    Object.entries(READABLE_COLUMNS)
      .map(
        ([table, columns]) =>
          `CREATE TEMP VIEW ${table} AS SELECT ${columns.map((c) => `NULL AS ${c}`).join(", ")};`,
      )
      .join("\n"),
  );
  const { rows } = await client.execute("PRAGMA module_list");

  // Better no custom views than unchecked ones, should another version of SQLite
  // go about it in another order. This is the place it gets to last.
  const missing = await lookUpTables(
    client,
    `SELECT 1 FROM comment UNION SELECT 1 FROM comment
     ORDER BY 1 COLLATE nocase LIMIT (SELECT 1 FROM unknown)`,
  );
  if (missing !== "no such table: unknown") {
    throw new Error(`Custom view queries can't be checked with this SQLite: ${missing}`);
  }
  return { client, tableFunctions: new Set(rows.map((row) => String(row.name))) };
}

/** A table that a query may not read, or any other reason SQLite has against it. */
async function tableError(query: string, tokens: readonly string[]): Promise<string | null> {
  const { client, tableFunctions } = await (sandbox ??= openSandbox());
  const notAllowed = (table: string) =>
    `Query reads tables that are not allowed: ${table}. ` +
    `Allowed: ${CUSTOM_VIEW_ALLOWED_TABLES.join(", ")}. Use page_public instead of page.`;

  // A string after a comparison, as in `title = 'rtree'`, can't name a table.
  const isValue = (token: string, i: number) =>
    token.startsWith("'") && /^([=<>]|like|glob)$/i.test(tokens[i - 1] ?? "");
  const builtIn = tokens
    .filter((token, i) => !isValue(token, i))
    .map(nameIn)
    .find((name) => name && (/^(sqlite|pragma)_/.test(name) || tableFunctions.has(name)));
  if (builtIn) return notAllowed(builtIn);

  // What SQLite's parser drops unseen, as in `0 AND (…)`, it drops from the real
  // query as well.
  const message = await lookUpTables(client, query);
  const table = /^no such table: (.+)/.exec(message)?.[1];
  if (table === NO_TABLE) return null;
  return table ? notAllowed(table) : `Query can't run: ${message}`;
}
