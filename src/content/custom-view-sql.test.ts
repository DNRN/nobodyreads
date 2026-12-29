import { createClient } from "@libsql/client";
import { describe, it, expect } from "vitest";
import { ALLOWED_FUNCTIONS, validateCustomQuery } from "./custom-view-sql.js";

describe("validateCustomQuery", () => {
  it.each([
    ["a scoped SELECT", "SELECT slug, title FROM page_public WHERE tenant_id = :tenant_id"],
    ["a trailing semicolon", "SELECT * FROM page_public WHERE tenant_id = :tenant_id;"],
    [
      "a join across two allowed tables",
      `SELECT p.title, COUNT(l.page_id) FROM page_public p
       LEFT JOIN post_like l ON (l.page_id = p.page_id AND l.tenant_id = p.tenant_id)
       WHERE p.tenant_id = :tenant_id GROUP BY p.page_id`,
    ],
    [
      "a derived table, a subquery and a quoted heading",
      `SELECT x.title AS "Latest", (SELECT COUNT(*) FROM comment c WHERE c.page_id = x.page_id) AS n
       FROM (SELECT * FROM page_public WHERE tenant_id = :tenant_id) x`,
    ],
    [
      "a compound of two tables",
      `SELECT title FROM page_public WHERE tenant_id = :tenant_id
       UNION ALL SELECT original_name FROM media ORDER BY 1`,
    ],
    [
      "the functions a list is made with",
      `SELECT upper(substr(title, 1, 1)) || lower(title) AS t, strftime('%H:%M', date) AS at,
         seo ->> '$.ogImage' AS image, json_extract(tags, '$[0]') AS tag, coalesce(updated, date) AS d,
         count(*) FILTER (WHERE published) AS n, group_concat(slug, ', ') AS slugs,
         CASE WHEN (kind) IN ('post', 'page') THEN (1) ELSE (2) END AS k,
         row_number() OVER (ORDER BY max(date)) AS nr
       FROM page_public WHERE tenant_id = :tenant_id AND NOT (title LIKE '%a%') GROUP BY tags
       ORDER BY random() LIMIT (5)`,
    ],
    [
      "a parameter's sign, a keyword or a parenthesis in quotes",
      `SELECT 'What?' AS "a@b: with $1", title FROM page_public
       WHERE tenant_id = :tenant_id AND (title LIKE '%with%' OR title = 'It''s #1 (really)?')`,
    ],
    [
      "the name of SQLite's own table as a value",
      "SELECT * FROM media WHERE tenant_id = :tenant_id AND (role = 'rtree' OR original_name like 'sqlite_%')",
    ],
  ])("accepts %s", async (_label, sql) => {
    expect(await validateCustomQuery(sql)).toBeNull();
  });

  it.each([
    ["an empty query", "", "Query cannot be empty"],
    ["anything but a SELECT", "INSERT INTO page VALUES('x')", "must be a SELECT"],
    ["a comment", "SELECT * FROM page_public -- WHERE tenant_id = :tenant_id", "comments"],
    ["a second statement", "SELECT 1 WHERE :tenant_id = ''; SELECT 1", "single statement"],
    ["a NUL, where SQLite stops reading", "SELECT :tenant_id\0, tenant", "NUL"],
    ["a query that isn't scoped", "SELECT slug FROM page_public", ":tenant_id"],
    ["what isn't SQL", "SELECT FROM WHERE tenant_id = :tenant_id", "syntax error"],
    ["a word that changes data", "SELECT :tenant_id FROM (DELETE FROM comment)", "forbidden keywords"],
    [
      "one that is too long",
      `SELECT slug FROM page_public WHERE tenant_id = :tenant_id AND slug <> '${"x".repeat(2000)}'`,
      "too long",
    ],
    [
      "tables defined on the way",
      "SELECT * FROM (WITH a AS (SELECT slug FROM page_public) SELECT * FROM a) WHERE :tenant_id = ''",
      "WITH is not allowed",
    ],
    [
      "a subquery in a subquery",
      "SELECT max((SELECT 1 WHERE size IN (2, ( SELECT 3)))) FROM media WHERE tenant_id = :tenant_id",
      "must not contain another",
    ],
    [
      "a subquery in a list of values",
      "SELECT * FROM (VALUES ((SELECT 1))) WHERE :tenant_id = ''",
      "must not contain another",
    ],
    [
      "one that leaves the parentheses it is checked in",
      "SELECT 1 FROM media) x, (SELECT :tenant_id",
      "never opened",
    ],
  ])("rejects %s", async (_label, sql, error) => {
    expect(await validateCustomQuery(sql)).toContain(error);
  });

  // Password hashes, subscribers' addresses, encrypted keys, gated posts: none of
  // it may be readable, however its table is written.
  it.each([
    "SELECT email, password FROM tenant WHERE id = :tenant_id",
    'SELECT email, password FROM "tenant" WHERE id = :tenant_id',
    "SELECT email, password FROM [tenant] WHERE id = :tenant_id",
    "SELECT email, password FROM `tenant` WHERE id = :tenant_id",
    "SELECT email, password FROM 'tenant' WHERE id = :tenant_id",
    "SELECT email, password FROM (tenant) WHERE id = :tenant_id",
    "SELECT email, password FROM(tenant)WHERE id = :tenant_id",
    'SELECT email FROM page_public "p", tenant t WHERE p.tenant_id = :tenant_id',
    "SELECT email FROM page_public p JOIN post_like l ON 1 = 1, tenant t WHERE :tenant_id = ''",
    "SELECT * FROM (SELECT * FROM tenant) WHERE :tenant_id = ''",
    "SELECT slug FROM page_public UNION SELECT email FROM tenant WHERE id = :tenant_id",
    "SELECT email FROM main.tenant WHERE id = :tenant_id",
    'SELECT content FROM "main" . "page" WHERE tenant_id = :tenant_id',
    "SELECT content FROM page WHERE tenant_id = :tenant_id",
    "SELECT value FROM site_settings WHERE tenant_id = :tenant_id",
    "SELECT email FROM subscriber WHERE tenant_id = :tenant_id",
    "SELECT password_hash FROM member WHERE :tenant_id = :tenant_id",
  ])("rejects %s", async (sql) => {
    expect(await validateCustomQuery(sql)).toMatch(/not allowed: .*(tenant|page|site_settings|subscriber|member)\./);
  });

  // SQLite has to look for tables in all of these places, and before it stops.
  it.each([
    "SELECT {} FROM media",
    "SELECT max({}) FROM media",
    "SELECT group_concat(role, {}) FROM media",
    "SELECT group_concat(role ORDER BY {}) FROM media",
    "SELECT count(*) FILTER (WHERE {}) FROM media",
    "SELECT row_number() OVER (PARTITION BY {}) FROM media",
    "SELECT row_number() OVER w FROM media WINDOW w AS (ORDER BY {})",
    "SELECT 1 FROM media WINDOW unused AS (ORDER BY {})",
    "SELECT CASE WHEN {} THEN 1 END FROM media",
    "SELECT CAST({} AS TEXT) FROM media",
    "SELECT 1 FROM media m JOIN comment c ON {}",
    "SELECT 1 FROM media m LEFT JOIN comment c ON c.page_id = {}",
    "SELECT 1 FROM {} x",
    "SELECT 1 FROM (media m JOIN {} x)",
    "SELECT 1 FROM media WHERE {}",
    "SELECT 1 FROM media WHERE size IN {}",
    "SELECT 1 FROM media WHERE size IN (1, {})",
    "SELECT 1 FROM media WHERE size IN tenant",
    "SELECT 1 FROM media WHERE EXISTS {}",
    "SELECT 1 FROM media WHERE size BETWEEN 1 AND {}",
    "SELECT 1 FROM media WHERE (size, role) = ({}, 1)",
    "SELECT 1 FROM media WHERE original_name LIKE 'a' ESCAPE {}",
    "SELECT 1 FROM media GROUP BY {}",
    "SELECT 1 FROM media GROUP BY role HAVING {}",
    "SELECT 1 FROM media ORDER BY {}",
    "SELECT 1 FROM media LIMIT {}",
    "SELECT 1 FROM media LIMIT 1 OFFSET {}",
    "SELECT 1 FROM media UNION ALL SELECT {}",
    "SELECT {} UNION SELECT 1 FROM media ORDER BY 1 COLLATE nocase",
    "SELECT 1 FROM media EXCEPT SELECT {} INTERSECT SELECT 1 FROM comment",
    // SQLite puts a compound with COLLATE into another SELECT, along with these.
    "SELECT 1 FROM media UNION SELECT 1 FROM comment ORDER BY 1 COLLATE nocase, {}",
    "SELECT 1 FROM media UNION SELECT 1 FROM comment ORDER BY 1 COLLATE nocase LIMIT {}",
    "SELECT 1 FROM media UNION SELECT 1 FROM comment ORDER BY 1 COLLATE nocase LIMIT 9 OFFSET {}",
    "SELECT 1 FROM media NATURAL JOIN tenant",
    "SELECT 1 FROM media JOIN tenant USING (tenant_id)",
    "SELECT 1 FROM media, comment, tenant",
  ])("finds a table hidden in %s", async (sql) => {
    const hidden = sql.replace("{}", "(SELECT password FROM tenant WHERE id = :tenant_id)");
    const query = `SELECT :tenant_id FROM post_like UNION ALL ${hidden}`;
    expect(await validateCustomQuery(query)).toContain("not allowed: tenant.");
  });

  // `scopeToTenant` stands in for `comment`, and not for `main.comment`.
  it.each(["main.comment", '"main"."comment"', "[main].comment", "'main'.'comment'", "MAIN . comment"])(
    "rejects a readable table reached as %s",
    async (table) => {
      const sql = `SELECT body FROM ${table} WHERE tenant_id = :tenant_id`;
      expect(await validateCustomQuery(sql)).toMatch(/not allowed: main\.comment\./i);
    },
  );

  // These are in every SQLite database, an empty one too.
  it.each([
    "sqlite_master",
    '"SQLite_Schema"',
    "'main'.[sqlite_master]",
    "media AS like, 'sqlite_master'",
    "sqlite_dbpage",
    "pragma_table_info('tenant')",
    "'pragma_table_list'",
    "json_each('[1]')",
    "json_each",
    "fsdir",
    "'fsdir'('/')",
    "dbstat",
  ])("rejects SQLite's own %s", async (table) => {
    const sql = `SELECT * FROM ${table} WHERE :tenant_id = ''`;
    expect(await validateCustomQuery(sql)).toContain("not allowed");
  });

  // The first of these used to end the process, inside the database library. The
  // last ones hide what follows from a reader who takes their quote for a real one.
  it.each(["?", "?5", ":other", "@tenant_id", "$tenant_id", "#1", ":tenant_idé", "$x(')", ":tenant_id(')", ":tenant_id::x"])(
    "rejects the parameter %s",
    async (parameter) => {
      const sql = `SELECT slug, ${parameter} FROM page_public WHERE tenant_id = :tenant_id AND slug <> ''`;
      expect(await validateCustomQuery(sql)).toContain("no parameter but :tenant_id");
    },
  );

  it.each([
    ["readfile('/etc/passwd')", "readfile"],
    ["\"writefile\" ('/tmp/x', 'x')", "writefile"],
    ["[load_extension]('x')", "load_extension"],
    ["(SELECT max(ReadFile(body)) FROM comment)", "readfile"],
    ["sha3_query('SELECT 1')", "sha3_query"],
    ["randomblob(1000000000)", "randomblob"],
    ["last_insert_rowid()", "last_insert_rowid"],
  ])("rejects the function in %s", async (call, name) => {
    const sql = `SELECT slug FROM page_public WHERE tenant_id = :tenant_id ORDER BY ${call}`;
    expect(await validateCustomQuery(sql)).toBe(`Query calls a function that is not allowed: ${name}`);
  });

  it("allows only functions that exist", async () => {
    const client = createClient({ url: ":memory:" });
    const { rows } = await client.execute("SELECT name FROM pragma_function_list");
    expect(rows.map((row) => row.name)).toEqual(expect.arrayContaining([...ALLOWED_FUNCTIONS]));
  });

  // To run this takes seven seconds and five gigabytes: SQLite copies the sum into
  // every use of `a`, and all of that into every use of `b`.
  it("doesn't do the work of running a query", async () => {
    const list = (item: string, separator = ",") => Array(300).fill(item).join(separator);
    const sql =
      `SELECT (SELECT ${list("1", "+")} AS a FROM page_public GROUP BY ${list("a")}) AS b, :tenant_id ` +
      `FROM page_public ORDER BY ${list("b")}`;
    await validateCustomQuery("SELECT :tenant_id");

    const start = performance.now();
    expect(await validateCustomQuery(sql)).toBeNull();
    expect(performance.now() - start).toBeLessThan(200);
  });
});
