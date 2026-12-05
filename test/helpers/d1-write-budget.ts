import { migrationSources } from "./migrations.js";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { normalizeCatalogProduct } from "../../src/catalog/product-normalizer.js";
import { asQueryableDatabase } from "./d1.js";

const AT = "2026-09-05T00:00:00.000Z";
const NEXT = "2026-09-05T01:00:00.000Z";

/**
 * Miniflare runs `prepare()` and `bind()` as synchronous round trips, so preparing a large crawl's
 * writes can block the event loop for minutes, during which workerd may close the idle connection
 * that asynchronous calls reuse. One event-loop turn lets undici retire that socket before
 * `batch()` would write to it and fail with EPIPE. Statements and measured metrics are unchanged.
 */
function batchAfterEventLoopTurn<T extends object>(binding: T): T {
  return new Proxy(binding, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key !== "batch") return value.bind(target);
      return async (...args: unknown[]) => {
        await new Promise((resolve) => setImmediate(resolve));
        return Reflect.apply(value, target, args);
      };
    },
  });
}

/** Real workerd rows_written includes indexes, triggers and AUTOINCREMENT's sqlite_sequence. */
async function database({ before }: { before?: string } = {}) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response('test'); } }",
      compatibilityDate: "2026-01-01",
      d1Databases: ["DB"],
    }),
  );
  try {
    const db = asQueryableDatabase(batchAfterEventLoopTurn(await mf.getD1Database("DB")));
    for (const migration of migrationSources) {
      if (migration.name === before) break;
      const sql = migration.sql.replace(/^\s*--[^\n]*$/gm, "").trim();
      if (sql) await db.prepare(sql).run();
    }
    await db.prepare("DELETE FROM knowledge_catalog_products").run();
    return { db, dispose: () => mf.dispose() };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}

const listing = (sourceId: string) =>
  normalizeCatalogProduct({
    sourceId,
    manufacturer: "LUXMAN",
    model: "C10",
    title: "LUXMAN C10",
    conditionText: "中古",
    priceYen: 100000,
    stockStatus: "in_stock",
    sourceUrl: `https://example.test/${sourceId}`,
  });

export { AT, NEXT, database, listing };
