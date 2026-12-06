import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { createD1RestDatabase } from "../scripts/lib/d1-rest-database.js";
import { listManufacturerAliasEvidence } from "../src/db/manufacturer-repository.js";
import { migratedSqlite } from "./helpers/migrated-sqlite.js";

interface CapturedRequest {
  url: string;
  authorization: string;
  body: unknown;
}

function jsonResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json");
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

test("D1 REST adapter binds numbered, repeated and anonymous parameters using SQLite indexes", async () => {
  const bodies: unknown[] = [];
  const db = createD1RestDatabase({
    accountId: "account",
    databaseId: "database",
    apiToken: "token",
    fetchImpl: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as unknown);
      return jsonResponse({ success: true, result: [{ success: true, results: [] }] });
    },
  });

  await db.prepare("SELECT ?1, ?2, ?3").bind("generation", -1, "snapshot").all();
  await db.prepare("SELECT ?2, ?1, ?2, ?, ?01").bind("O'Brien ?3", 42, null).all();
  await db.prepare("SELECT ?, ?1, ?3, ?, ?2").bind(true, "two", false, 4).all();
  await db
    .prepare("SELECT ?10, ?, ?1")
    .bind(...Array.from({ length: 11 }, (_, i) => i + 1))
    .all();
  await db.prepare("SELECT hex(?1), hex(?1)").bind(Uint8Array.of(0, 255).buffer).all();

  assert.deepEqual(bodies, [
    { sql: "SELECT 'generation', -1, 'snapshot'" },
    { sql: "SELECT 42, 'O''Brien ?3', 42, NULL, 'O''Brien ?3'" },
    { sql: "SELECT 1, 1, 0, 4, 'two'" },
    { sql: "SELECT 10, 11, 1" },
    { sql: "SELECT hex(X'00ff'), hex(X'00ff')" },
  ]);
});

test("D1 REST adapter leaves numbered markers in SQL literals, identifiers and comments intact", async () => {
  let body: unknown;
  const db = createD1RestDatabase({
    accountId: "account",
    databaseId: "database",
    apiToken: "token",
    fetchImpl: async (_input, init) => {
      body = JSON.parse(String(init?.body)) as unknown;
      return jsonResponse({ success: true, result: [{ success: true, results: [] }] });
    },
  });

  await db
    .prepare(`SELECT '?9', 'it''s ?8', "?7", "a""?6", \`?5\`, \`a\`\`?4\`, [?3], ?1
    -- ?8
    /* ?9 */ , ?`)
    .bind("first", "second")
    .all();

  assert.deepEqual(body, {
    sql: `SELECT '?9', 'it''s ?8', "?7", "a""?6", \`?5\`, \`a\`\`?4\`, [?3], 'first'
    -- ?8
    /* ?9 */ , 'second'`,
  });
});

test("D1 REST adapter rejects invalid indexes and bind counts before sending any batch", async () => {
  let calls = 0;
  const db = createD1RestDatabase({
    accountId: "account",
    databaseId: "database",
    apiToken: "token",
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ success: true, result: [] });
    },
  });

  for (const sql of ["SELECT ?0", "SELECT ?9007199254740992", "SELECT ?999999999999999999999"]) {
    await assert.rejects(() => db.prepare(sql).bind(1).all(), /invalid SQL parameter index/);
  }
  for (const sql of ["SELECT ?2", "SELECT ?1, ?", "SELECT ?, ?"]) {
    await assert.rejects(() => db.prepare(sql).bind(1).all(), /fewer bind values/);
  }
  for (const sql of ["SELECT ?1", "SELECT ?", "SELECT 1"]) {
    await assert.rejects(() => db.prepare(sql).bind(1, 2).all(), /bind count mismatch/);
  }
  await assert.rejects(
    () =>
      db.batch([
        db.prepare("UPDATE example SET value = ?1").bind(1),
        db.prepare("SELECT ?2").bind(1),
      ]),
    /fewer bind values/,
  );
  assert.equal(calls, 0);
});

test("approved audit manufacturer evidence builds and reuses its snapshot through the REST adapter", async () => {
  const { sqlite } = migratedSqlite();
  let calls = 0;
  const db = createD1RestDatabase({
    accountId: "account",
    databaseId: "database",
    apiToken: "token",
    fetchImpl: async (_input, init) => {
      calls += 1;
      const { sql } = JSON.parse(String(init?.body)) as { sql: string };
      const statement = sqlite.prepare(sql);
      const result = statement.columns().length
        ? { success: true, results: statement.all(), meta: { changes: 0 } }
        : { success: true, results: [], meta: { changes: Number(statement.run().changes) } };
      return jsonResponse({ success: true, result: [result] });
    },
  });

  try {
    const aliases = await listManufacturerAliasEvidence(db);
    assert.ok(aliases.some((alias) => alias.manufacturerId === "ediscreation"));
    assert.equal(calls, 3, "read revision, scan aliases and persist the snapshot");
    assert.equal(
      sqlite.prepare("SELECT count(*) AS n FROM manufacturer_alias_evidence_snapshot").get()?.n,
      1,
    );
    const writes = sqlite.prepare("SELECT total_changes() AS n").get()?.n;
    calls = 0;
    assert.deepEqual(await listManufacturerAliasEvidence(db), aliases);
    assert.equal(calls, 1, "a warm read needs only the revision lookup");
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get()?.n, writes);
  } finally {
    sqlite.close();
  }
});

test("D1 REST adapter sends bound queries directly to the database API", async () => {
  const captured: CapturedRequest[] = [];
  const fakeFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const headers = new Headers(init?.headers);
    captured.push({
      url: String(input),
      authorization: headers.get("authorization") || "",
      body: JSON.parse(String(init?.body || "{}")) as unknown,
    });
    return jsonResponse({
      success: true,
      result: [
        {
          success: true,
          results: [{ id: 7, manufacturer: "Accuphase" }],
          meta: { changes: 0 },
        },
      ],
      errors: [],
    });
  };
  const db = createD1RestDatabase({
    accountId: "account-id",
    databaseId: "database-id",
    apiToken: "secret-token",
    fetchImpl: fakeFetch as typeof fetch,
  });

  const result = await db
    .prepare("SELECT id, manufacturer FROM products WHERE id = ? AND is_active = ?")
    .bind(7, true)
    .all<{ id: number; manufacturer: string }>();

  assert.deepEqual(result.results, [{ id: 7, manufacturer: "Accuphase" }]);
  assert.equal(captured.length, 1);
  assert.equal(
    captured[0]?.url,
    "https://api.cloudflare.com/client/v4/accounts/account-id/d1/database/database-id/query",
  );
  assert.equal(captured[0]?.authorization, "Bearer secret-token");
  assert.deepEqual(captured[0]?.body, {
    sql: "SELECT id, manufacturer FROM products WHERE id = 7 AND is_active = 1",
  });
});

test("D1 REST adapter renders NULL and quoted strings without replacing literal question marks", async () => {
  let body: unknown;
  const fakeFetch = async (
    _input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    body = JSON.parse(String(init?.body || "{}")) as unknown;
    return jsonResponse({
      success: true,
      result: [{ success: true, results: [], meta: { changes: 1 } }],
      errors: [],
    });
  };
  const db = createD1RestDatabase({
    accountId: "account",
    databaseId: "database",
    apiToken: "token",
    fetchImpl: fakeFetch as typeof fetch,
  });

  await db
    .prepare("UPDATE example SET value = ?, optional = ? WHERE marker = '?' AND id = ? -- ?")
    .bind("O'Brien", null, 9)
    .run();

  assert.deepEqual(body, {
    sql: "UPDATE example SET value = 'O''Brien', optional = NULL WHERE marker = '?' AND id = 9 -- ?",
  });
});

test("D1 REST adapter preserves D1 batch semantics in one API request", async () => {
  const captured: CapturedRequest[] = [];
  const fakeFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const headers = new Headers(init?.headers);
    captured.push({
      url: String(input),
      authorization: headers.get("authorization") || "",
      body: JSON.parse(String(init?.body || "{}")) as unknown,
    });
    return jsonResponse({
      success: true,
      result: [
        { success: true, results: [], meta: { changes: 1 } },
        { success: true, results: [], meta: { changes: 2 } },
      ],
      errors: [],
    });
  };
  const db = createD1RestDatabase({
    accountId: "account",
    databaseId: "database",
    apiToken: "token",
    fetchImpl: fakeFetch as typeof fetch,
  });

  const results = await db.batch([
    db.prepare("UPDATE products SET model = ?2 WHERE id = ?1 OR id = ?1").bind(1, "C-3900"),
    db.prepare("DELETE FROM product_feature_facts WHERE product_id = ?").bind(1),
  ]);

  assert.equal(results[0]?.meta?.changes, 1);
  assert.equal(results[1]?.meta?.changes, 2);
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0]?.body, {
    batch: [
      { sql: "UPDATE products SET model = 'C-3900' WHERE id = 1 OR id = 1" },
      { sql: "DELETE FROM product_feature_facts WHERE product_id = 1" },
    ],
  });
});

test("D1 REST adapter honors Retry-After on API rate limiting", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const fakeFetch = async (): Promise<Response> => {
    calls += 1;
    if (calls === 1) {
      return jsonResponse(
        { success: false, errors: [{ code: 10000, message: "rate limited" }] },
        429,
        { "Retry-After": "2" },
      );
    }
    return jsonResponse({
      success: true,
      result: [{ success: true, results: [{ count: 1 }], meta: { changes: 0 } }],
      errors: [],
    });
  };
  const db = createD1RestDatabase({
    accountId: "account",
    databaseId: "database",
    apiToken: "token",
    fetchImpl: fakeFetch as typeof fetch,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
  });

  const row = await db.prepare("SELECT 1 AS count").first<{ count: number }>();

  assert.deepEqual(row, { count: 1 });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2000]);
});

test("D1 REST adapter does not leak the API token in errors", async () => {
  const fakeFetch = async (): Promise<Response> =>
    jsonResponse(
      { success: false, errors: [{ code: 7500, message: "database unavailable" }] },
      503,
    );
  const db = createD1RestDatabase({
    accountId: "account",
    databaseId: "database",
    apiToken: "super-secret-token",
    fetchImpl: fakeFetch as typeof fetch,
  });

  await assert.rejects(
    () => db.prepare("SELECT 1").all(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /HTTP 503/);
      assert.match(error.message, /database unavailable/);
      assert.doesNotMatch(error.message, /super-secret-token/);
      return true;
    },
  );
});
