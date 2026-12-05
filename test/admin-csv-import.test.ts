import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  ADMIN_CSV_MAX_REQUEST_BYTES,
  ADMIN_CSV_MAX_VALUE_CHARACTERS,
  adminCsvCell,
  adminCsvDecodeCell,
  adminCsvPreviewBatches,
  adminCsvEditHeader,
  adminCsvEditRow,
  adminCsvOriginal,
  type AdminCsvChange,
  type AdminCsvResult,
} from "../src/api/admin-csv-contracts.js";
import { parseCsv, readAdminCsv } from "../frontend/admin-csv-parser.js";
import { parseAdminCsvApply, parseAdminCsvPreview } from "../src/http/admin-csv-import.js";
import {
  applyAdminCsvChange,
  previewAdminCsvChange,
} from "../src/db/admin-csv-import-repository.js";
import { migratedSqlite } from "./helpers/migrated-sqlite.js";
import { insertListing } from "./helpers/listing-fixture.js";
import { sqliteD1 } from "./helpers/sqlite-d1.js";
import { refreshListingProjections } from "../src/db/listing-projection-refresh.js";
import { updateListingAdminProduct } from "../src/db/listing-admin-repository.js";
import { reclassifyAdminCsvListings } from "../src/db/knowledge-catalog-repository.js";
import { listProductAuditExportPage } from "../src/db/product-audit-export-repository.js";
import { listKnowledgeCatalogExportPage } from "../src/db/knowledge-catalog-export-repository.js";
import { productAuditCsvHeader, productAuditCsvRow } from "../src/admin/product-audit-csv.js";
import {
  knowledgeCatalogCsvHeader,
  knowledgeCatalogCsvRow,
} from "../src/admin/knowledge-catalog-csv.js";
import { recordingDatabase, queryPlan } from "./helpers/query-plan.js";

const original = adminCsvOriginal("listing", 90001, {
  manufacturer_id: "luxman",
  model: "C10",
  primary_category_id: "AMP.PRE",
});
const change = (model = "C11"): AdminCsvChange => ({
  line: 2,
  original,
  values: { ...original.values, model },
});
const fixtureCsv = () =>
  "\uFEFFlisting_id," +
  adminCsvEditHeader("listing") +
  "\r\n90001," +
  adminCsvEditRow(original) +
  "\r\n";

test("CSV handles BOM, CRLF, quoted commas/newlines and reversible formula escaping", () => {
  assert.deepEqual(
    [...parseCsv('\uFEFFa,b\r\n"x,y","one\n""two"""\r\n')],
    [
      { line: 1, cells: ["a", "b"] },
      { line: 2, cells: ["x,y", 'one\n"two"'] },
    ],
  );
  assert.equal(readAdminCsv(fixtureCsv()).changes.length, 0);
  for (const model of [
    "-Model",
    "+Model",
    "=Model",
    "@Model",
    "'Model",
    "'=Model",
    " =Model",
    "\t=Model",
  ]) {
    const row = adminCsvOriginal("listing", 1, { ...original.values, model });
    const text = "listing_id," + adminCsvEditHeader("listing") + "\n1," + adminCsvEditRow(row);
    assert.equal(readAdminCsv(text).changes.length, 0);
  }
  const cells = [...parseCsv(fixtureCsv())];
  cells[1].cells[3] = "C11";
  const edited = cells.map((row) => row.cells.map(adminCsvCell).join(",")).join("\n");
  assert.deepEqual(readAdminCsv(edited).changes, [change()]);
});

test("CSV rejects duplicate IDs, duplicate headers, missing snapshots, malformed quoting and ID edits", () => {
  assert.throws(() => readAdminCsv("listing_id,model\n1,C10"), /再生成/u);
  assert.throws(() => readAdminCsv("a,a\n1,1"), /重複/u);
  assert.throws(() => [...parseCsv('a\n"broken')], /閉じ/u);
  assert.throws(() => [...parseCsv('a\n"x"oops')], /引用符/u);
  assert.throws(() => [...parseCsv("a\nx\0")], /NUL/u);
  const csv = fixtureCsv();
  assert.throws(() => readAdminCsv(csv + csv.split("\r\n")[1] + "\r\n"), /重複/u);
  assert.throws(() => readAdminCsv(csv.replace("\r\n90001,", "\r\n90002,")), /対象ID/u);
});

test("server validates rows independently of the browser and bounds each request", () => {
  assert.deepEqual(parseAdminCsvPreview({ changes: [change()] }), [change()]);
  assert.equal(parseAdminCsvPreview({ changes: [change(), change()] }), null);
  assert.equal(parseAdminCsvPreview({ changes: Array(21).fill(change()) }), null);
  for (const code of [0, 9, 10, 13, 31, 127]) {
    const model = "C11" + String.fromCharCode(code);
    assert.equal(parseAdminCsvPreview({ changes: [change(model)] }), null);
  }
  assert.equal(
    parseAdminCsvPreview({ changes: [{ ...change(), values: { title: "untrusted" } }] }),
    null,
  );
  assert.equal(
    parseAdminCsvPreview({ changes: [{ ...change(), original: { ...original, id: "90001" } }] }),
    null,
  );
  assert.equal(
    parseAdminCsvApply({ change: change(), revision: "", operationId: "not-a-uuid" }),
    null,
  );
});

test("CSV codec is reversible and preview batches respect UTF-8 JSON byte limits", () => {
  for (const value of [
    "'literal",
    "'=formula",
    " =formula",
    "\t@formula",
    "\r\nvalue",
    'quoted,"value"',
  ]) {
    const encoded = [...parseCsv(adminCsvCell(value))][0].cells[0];
    assert.equal(adminCsvDecodeCell(encoded), value);
    if (value.trimStart().startsWith("=")) assert.ok(encoded.startsWith("'"));
  }
  const wide = "日".repeat(ADMIN_CSV_MAX_VALUE_CHARACTERS);
  const changes = Array.from({ length: 41 }, (_, index) => ({
    line: index + 2,
    original: adminCsvOriginal("catalog", index + 1, {
      manufacturer_id: "luxman",
      canonical_model: wide,
      canonical_name: wide,
      primary_category_id: "AMP.PRE",
      lifecycle_status: "unknown",
    }),
    values: {
      manufacturer_id: "luxman",
      canonical_model: "C11",
      canonical_name: "Correct",
      primary_category_id: "AMP.PRE",
      lifecycle_status: "unknown",
    },
  }));
  const batches = [...adminCsvPreviewBatches(changes)];
  assert.ok(batches.length > 3, "twenty valid rows can exceed the HTTP byte budget");
  assert.deepEqual(batches.flat(), changes);
  for (const batch of batches) {
    assert.ok(batch.length <= 20);
    assert.ok(
      new TextEncoder().encode(JSON.stringify({ changes: batch })).length <=
        ADMIN_CSV_MAX_REQUEST_BYTES,
    );
    assert.deepEqual(parseAdminCsvPreview({ changes: batch }), batch);
  }
  const extra = { ...original, values: { ...original.values, title: "unexpected" } };
  const text = "listing_id," + adminCsvEditHeader("listing") + "\n90001," + adminCsvEditRow(extra);
  assert.throws(() => readAdminCsv(text), /元データ/u);
  assert.equal(parseAdminCsvPreview({ changes: [{ ...change(), original: extra }] }), null);
});

function editCsvCell(text: string, column: string, value: string): string {
  const rows = [...parseCsv(text)];
  rows[1].cells[rows[0].cells.indexOf(column)] = value;
  // These are already formula-protected CSV cells; an editor only re-quotes CSV syntax.
  return rows
    .map(({ cells }) => cells.map((cell) => '"' + cell.replaceAll('"', '""') + '"').join(","))
    .join("\r\n");
}

test("actual listing and catalog exports round-trip long and dirty originals before correction", async () => {
  const { db, sqlite } = database();
  try {
    sqlite.exec(`INSERT INTO knowledge_catalog_products(id,manufacturer_id,canonical_model,normalized_model,
      canonical_name,created_at,updated_at) VALUES (90001,'luxman','C10','C10','LUXMAN C10','2026-09-05','2026-09-05');
      INSERT INTO knowledge_catalog_product_categories(product_id,category_id,is_primary) VALUES(90001,'AMP.PRE',1);`);
    for (const model of ["'C10", "'=C10", " =C10", "\tC10", "C10\nold", "M".repeat(3000)]) {
      sqlite.prepare("UPDATE products SET model=? WHERE id=90001").run(model);
      sqlite
        .prepare("UPDATE knowledge_catalog_products SET canonical_model=? WHERE id=90001")
        .run(model);
      const listing = (
        await listProductAuditExportPage(db, {
          scope: "all",
          afterId: 90000,
          maxId: 90001,
          limit: 1,
        })
      ).items[0];
      const catalog = (
        await listKnowledgeCatalogExportPage(db, { afterId: 90000, maxId: 90001, limit: 1 })
      ).items[0];
      assert.equal(listing.model, model);
      assert.equal(catalog.canonicalModel, model);
      const files = [
        {
          csv: productAuditCsvHeader() + "\r\n" + productAuditCsvRow(listing),
          column: "edit_model",
        },
        {
          csv:
            knowledgeCatalogCsvHeader() +
            "\r\n" +
            knowledgeCatalogCsvRow({
              ...catalog,
              manufacturerCanonicalName: "Name".repeat(2000),
              manufacturerSource: "source".repeat(2000),
              manufacturerProvenanceJson: JSON.stringify({ evidence: "data".repeat(9000) }),
            }),
          column: "edit_canonical_model",
        },
      ];
      for (const { csv, column } of files) {
        assert.equal(readAdminCsv(csv).unchangedRows, 1);
        const changes = readAdminCsv(editCsvCell(csv, column, "C11")).changes;
        assert.equal(changes.length, 1);
        assert.deepEqual(parseAdminCsvPreview({ changes }), changes);
        assert.equal((await previewAdminCsvChange(db, changes[0])).status, "ready");
      }
    }
    const truncated = {
      ...change(),
      original: { ...original, values: { ...original.values, model: "M [truncated]" } },
    };
    const result = await previewAdminCsvChange(db, truncated);
    assert.equal(result.status, "invalid");
    assert.match(result.message, /省略/u);
  } finally {
    sqlite.close();
  }
});

test("model-only CSV correction preserves category membership and distinct manufacturer identifiers", async () => {
  const { db, sqlite } = database();
  try {
    sqlite.exec(`UPDATE products SET manufacturer_id='luxman-legacy',
      category_ids='["AMP.PRE","AMP","PRC.DAC","PRC"]', direct_category_ids='["AMP.PRE","PRC.DAC"]',
      search_aliases='preserved category evidence' WHERE id=90001;
      INSERT OR IGNORE INTO product_categories(product_id,category_id,is_direct)
      VALUES(90001,'AMP.PRE',1),(90001,'AMP',0),(90001,'PRC.DAC',1),(90001,'PRC',0);`);
    const snapshot = () => ({
      ...sqlite
        .prepare(`SELECT manufacturer_id,canonical_manufacturer_id,
      category_ids,direct_category_ids,search_aliases FROM products WHERE id=90001`)
        .get(),
    });
    const before = snapshot();
    assert.equal((await apply(db, change())).status, "applied");
    assert.deepEqual(snapshot(), before);
    const overrides = sqlite
      .prepare(
        "SELECT manufacturer_id,primary_category_id,model FROM product_admin_overrides WHERE listing_product_id=90001",
      )
      .get();
    assert.deepEqual(
      { ...overrides },
      { manufacturer_id: null, primary_category_id: null, model: "C11" },
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) n FROM product_categories WHERE product_id=90001").get()?.n,
      4,
    );
  } finally {
    sqlite.close();
  }
});

function database() {
  const setup = migratedSqlite();
  setup.sqlite.exec(`
    INSERT OR IGNORE INTO knowledge_catalog_manufacturers(id,canonical_name,created_at,updated_at)
    VALUES ('luxman','LUXMAN','2026-09-05','2026-09-05');
  `);
  insertListing(setup.sqlite, {
    at: "2026-09-05",
    id: 90001,
    shop_key: "hifido",
    source_id: "csv-test",
    source_url: "https://example.test/csv-test",
    manufacturer: "LUXMAN",
    raw_manufacturer: "LUXMAN",
    manufacturer_id: "luxman",
    canonical_manufacturer_id: "luxman",
    manufacturer_resolution_status: "resolved",
    model: "C10",
    raw_model: "C10",
    normalized_model: "C10",
    model_resolution_status: "resolved",
    title: "LUXMAN C10",
    price_yen: 100000,
    category: "プリアンプ",
    raw_category: "プリアンプ",
    primary_category_id: "AMP.PRE",
    category_ids: '["AMP.PRE","AMP"]',
    direct_category_ids: '["AMP.PRE"]',
  });
  return setup;
}

async function apply(
  db: ReturnType<typeof database>["db"],
  item: AdminCsvChange,
): Promise<AdminCsvResult> {
  const preview = await previewAdminCsvChange(db, item);
  assert.equal(preview.status, "ready", preview.message);
  const input = {
    change: item,
    revision: preview.revision || "",
    operationId: crypto.randomUUID(),
  };
  let result = await applyAdminCsvChange(db, input);
  for (let count = 0; count < 30 && result.status === "pending"; count += 1) {
    result = await applyAdminCsvChange(db, input);
  }
  return result;
}

test("listing import is no-write on unchanged input and persists overrides without overwriting seller facts", async () => {
  const { db, sqlite } = database();
  try {
    const before = sqlite.prepare("SELECT total_changes() n").get()?.n;
    assert.equal((await previewAdminCsvChange(db, change("C10"))).status, "unchanged");
    assert.equal(sqlite.prepare("SELECT total_changes() n").get()?.n, before);
    const result = await apply(db, change());
    assert.equal(result.status, "applied", result.message);
    const row = sqlite
      .prepare("SELECT model,raw_model,title,price_yen FROM products WHERE id=90001")
      .get();
    assert.deepEqual(
      { ...row },
      { model: "C11", raw_model: "C10", title: "LUXMAN C10", price_yen: 100000 },
    );
    sqlite.exec("UPDATE products SET model='C10', raw_model='C10 seller updated' WHERE id=90001");
    assert.equal(sqlite.prepare("SELECT model FROM products WHERE id=90001").get()?.model, "C11");
    const applied = sqlite.prepare("SELECT total_changes() n").get()?.n;
    assert.equal((await previewAdminCsvChange(db, change())).status, "unchanged");
    assert.equal(sqlite.prepare("SELECT total_changes() n").get()?.n, applied);
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM admin_csv_import_changes").get()?.n, 1);
  } finally {
    sqlite.close();
  }
});

test("conflicts and invalid manufacturer/category IDs cannot mutate the database", async () => {
  const { db, sqlite } = database();
  try {
    const preview = await previewAdminCsvChange(db, change());
    sqlite.exec("UPDATE products SET model='Concurrent' WHERE id=90001");
    const result = await applyAdminCsvChange(db, {
      change: change(),
      revision: preview.revision || "",
      operationId: crypto.randomUUID(),
    });
    assert.equal(result.status, "conflict");
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM admin_csv_import_changes").get()?.n, 0);
    sqlite.exec("UPDATE products SET model='C10' WHERE id=90001");
    for (const values of [
      { ...original.values, manufacturer_id: "missing-brand" },
      { ...original.values, primary_category_id: "unclassified" },
      { ...original.values, primary_category_id: "amp" },
    ]) {
      assert.equal(
        (await previewAdminCsvChange(db, { line: 2, original, values })).status,
        "invalid",
      );
    }
  } finally {
    sqlite.close();
  }
});

test("race inside the write transaction rolls back overrides and the import receipt", async () => {
  const { db, sqlite } = database();
  try {
    const preview = await previewAdminCsvChange(db, change());
    const racing = {
      prepare: db.prepare.bind(db),
      async batch<T = unknown>(statements: D1PreparedStatement[]) {
        sqlite.exec("UPDATE products SET model='Race winner' WHERE id=90001");
        return db.batch<T>(statements);
      },
    };
    const result = await applyAdminCsvChange(racing, {
      change: change(),
      revision: preview.revision || "",
      operationId: crypto.randomUUID(),
    });
    assert.equal(result.status, "failed");
    assert.equal(
      sqlite.prepare("SELECT model FROM products WHERE id=90001").get()?.model,
      "Race winner",
    );
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM admin_csv_import_changes").get()?.n, 0);
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) n FROM product_admin_overrides WHERE listing_product_id=90001")
        .get()?.n,
      0,
    );
  } finally {
    sqlite.close();
  }
});

test("a projection failure leaves a durable receipt that another upload resumes", async () => {
  const { db, sqlite } = database();
  try {
    sqlite.exec("UPDATE products SET is_active=0 WHERE id=90001");
    const preview = await previewAdminCsvChange(db, change());
    let committed = false;
    const failing = {
      prepare(sql: string) {
        if (committed && sql.includes("listing_projection_pending"))
          throw new Error("injected outage");
        return db.prepare(sql);
      },
      async batch<T = unknown>(statements: D1PreparedStatement[]) {
        const result = await db.batch<T>(statements);
        committed = true;
        return result;
      },
    };
    const operationId = crypto.randomUUID();
    const first = await applyAdminCsvChange(failing, {
      change: change(),
      revision: preview.revision || "",
      operationId,
    });
    assert.equal(first.status, "failed");
    assert.equal(
      sqlite.prepare("SELECT remediation_projection_required n FROM products WHERE id=90001").get()
        ?.n,
      1,
    );
    const pending = await previewAdminCsvChange(db, change());
    if (first.status === "failed") {
      assert.equal(pending.status, "pending");
      assert.equal(pending.operationId, operationId);
      const resumed = await applyAdminCsvChange(sqliteD1(sqlite), {
        change: change(),
        revision: pending.revision || "",
        operationId,
      });
      assert.equal(resumed.status, "applied");
    }
    assert.equal(
      sqlite.prepare("SELECT remediation_projection_required n FROM products WHERE id=90001").get()
        ?.n,
      0,
    );
    assert.equal(
      sqlite.prepare("SELECT remediation_projection_token t FROM products WHERE id=90001").get()?.t,
      "",
    );
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM admin_csv_import_changes").get()?.n, 1);
  } finally {
    sqlite.close();
  }
});

test("catalog import edits identity in place, rejects duplicates and retires old identity evidence", async () => {
  const { db, sqlite } = database();
  try {
    sqlite.exec(`
      INSERT INTO knowledge_catalog_products(id,manufacturer_id,canonical_model,normalized_model,
        canonical_name,created_at,updated_at) VALUES (90001,'luxman','CSV-OLD','CSV-OLD','Old name','2026-09-05','2026-09-05');
      INSERT INTO knowledge_catalog_product_categories(product_id,category_id,is_primary)
        VALUES (90001,'AMP.PRE',1),(90001,'AMP',0),(90001,'PRC.DAC',0),(90001,'PRC',0);
      INSERT INTO knowledge_catalog_aliases(product_id,alias,normalized_alias,alias_type,created_at)
        VALUES(90001,'wrong-alias','WRONGALIAS','model','2026-09-05');
      INSERT INTO knowledge_catalog_sources(product_id,source_type,source_url,created_at,updated_at)
        VALUES(90001,'manufacturer_official','https://example.test/old','2026-09-05','2026-09-05');
    `);
    const original = adminCsvOriginal("catalog", 90001, {
      manufacturer_id: "luxman",
      canonical_model: "CSV-OLD",
      canonical_name: "Old name",
      primary_category_id: "AMP.PRE",
      lifecycle_status: "unknown",
    });
    const item: AdminCsvChange = {
      line: 2,
      original,
      values: { ...original.values, canonical_model: "CSV-NEW", canonical_name: "Correct name" },
    };
    const result = await apply(db, item);
    assert.equal(result.status, "applied", result.message);
    assert.equal(
      sqlite.prepare("SELECT canonical_model FROM knowledge_catalog_products WHERE id=90001").get()
        ?.canonical_model,
      "CSV-NEW",
    );
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) n FROM knowledge_catalog_aliases WHERE product_id=90001")
        .get()?.n,
      0,
    );
    assert.equal(
      sqlite
        .prepare(
          "SELECT COUNT(*) n FROM knowledge_catalog_product_categories WHERE product_id=90001",
        )
        .get()?.n,
      4,
      "identity/name-only edits preserve secondary categories",
    );
    const receipt = sqlite.prepare("SELECT before_json FROM admin_csv_import_changes").get();
    const before = JSON.parse(String(receipt?.before_json)) as {
      aliases: { alias: string }[];
      sources: { source_url: string }[];
    };
    // The removed evidence stays JSON arrays, not array text, whatever the SQLite version.
    assert.deepEqual(
      before.aliases.map(({ alias }) => alias),
      ["wrong-alias"],
    );
    assert.deepEqual(
      before.sources.map(({ source_url }) => source_url),
      ["https://example.test/old"],
    );
    assert.equal(
      sqlite
        .prepare(
          "SELECT status FROM knowledge_catalog_sources WHERE source_url='https://example.test/old'",
        )
        .get()?.status,
      "error",
    );
    const again: AdminCsvChange = {
      line: 2,
      original: { ...original, values: item.values },
      values: { ...item.values, canonical_model: "CSV-DUPLICATE" },
    };
    sqlite.exec(`INSERT INTO knowledge_catalog_products(manufacturer_id,canonical_model,normalized_model,created_at,updated_at)
      VALUES('luxman','CSV-DUPLICATE','CSV-DUPLICATE','2026-09-05','2026-09-05')`);
    assert.equal((await previewAdminCsvChange(db, again)).status, "invalid");
  } finally {
    sqlite.close();
  }
});

async function relatedListings(
  db: ReturnType<typeof database>["db"],
  sqlite: ReturnType<typeof database>["sqlite"],
) {
  sqlite.exec(`
    INSERT INTO knowledge_catalog_products(id,manufacturer_id,canonical_model,normalized_model,
      canonical_name,created_at,updated_at) VALUES (90001,'luxman','C10','C10','LUXMAN C10','2026-09-05','2026-09-05');
    INSERT INTO knowledge_catalog_product_categories(product_id,category_id,is_primary)
      VALUES (90001,'AMP.PRE',1),(90001,'AMP',0);
    INSERT INTO products(id,shop_key,source_id,title,manufacturer,manufacturer_id,canonical_manufacturer_id,
      model,normalized_model,raw_model,raw_manufacturer,primary_category_id,category_ids,
      direct_category_ids,classification_status,source_url,first_seen_at,last_seen_at,last_changed_at,is_active)
    SELECT 90002,shop_key,'csv-inactive',title,manufacturer,manufacturer_id,canonical_manufacturer_id,
      model,normalized_model,raw_model,raw_manufacturer,primary_category_id,category_ids,
      direct_category_ids,classification_status,source_url,first_seen_at,last_seen_at,last_changed_at,0
    FROM products WHERE id=90001;
    INSERT INTO products(id,shop_key,source_id,title,manufacturer,manufacturer_id,canonical_manufacturer_id,
      model,normalized_model,raw_model,raw_manufacturer,primary_category_id,category_ids,
      direct_category_ids,classification_status,source_url,first_seen_at,last_seen_at,last_changed_at,is_active)
    SELECT 90003,shop_key,'csv-manual',title,manufacturer,manufacturer_id,canonical_manufacturer_id,
      model,normalized_model,raw_model,raw_manufacturer,primary_category_id,category_ids,
      direct_category_ids,classification_status,source_url,first_seen_at,last_seen_at,last_changed_at,1
    FROM products WHERE id=90001;
    UPDATE products SET manufacturer_resolution_status='resolved', model_resolution_status='resolved'
      WHERE id IN (90002,90003);
  `);
  const rows = await db
    .prepare("SELECT id,shop_key,source_id FROM products WHERE id>=90001")
    .all<{ id: number; shop_key: string; source_id: string }>();
  await refreshListingProjections(db, rows.results, "2026-09-05T00:00:00.000Z");
  return adminCsvOriginal("catalog", 90001, {
    manufacturer_id: "luxman",
    canonical_model: "C10",
    canonical_name: "LUXMAN C10",
    primary_category_id: "AMP.PRE",
    lifecycle_status: "unknown",
  });
}

test("catalog category correction updates active and inactive matches but preserves explicit listing overrides", async () => {
  const { db, sqlite } = database();
  try {
    const original = await relatedListings(db, sqlite);
    assert.equal(
      sqlite
        .prepare(
          "SELECT COUNT(*) n FROM product_identity_resolutions WHERE catalog_product_id=90001",
        )
        .get()?.n,
      3,
    );
    await updateListingAdminProduct(db, 90003, { primaryCategoryId: "AMP.PRE" });
    sqlite.exec(`CREATE TEMP TABLE csv_category_writes(listing_id INTEGER);
      CREATE TEMP TRIGGER csv_category_write AFTER UPDATE OF category_ids ON products
      BEGIN INSERT INTO csv_category_writes VALUES(NEW.id); END;`);
    const recorded = recordingDatabase(db);
    const result = await apply(recorded.db, {
      line: 2,
      original,
      values: { ...original.values, primary_category_id: "PRC.DAC" },
    });
    assert.equal(result.status, "applied", result.message);
    assert.deepEqual(
      sqlite
        .prepare("SELECT listing_id FROM csv_category_writes ORDER BY listing_id")
        .all()
        .map((row) => row.listing_id),
      [90001, 90002],
    );
    const discovery = recorded.executed.filter(({ sql }) => sql.includes("AS matched_catalog_id"));
    assert.equal(discovery.length, 1);
    const plan = queryPlan(sqlite, discovery[0]);
    assert.ok(
      plan.some(({ detail }) => /SEARCH p USING INDEX/u.test(detail)),
      JSON.stringify(plan),
    );
    assert.ok(
      plan.some(({ detail }) => /SEARCH r USING INTEGER PRIMARY KEY/u.test(detail)),
      JSON.stringify(plan),
    );
    const categories = sqlite
      .prepare("SELECT primary_category_id FROM products WHERE id>=90001 ORDER BY id")
      .all();
    assert.deepEqual(
      categories.map((row) => row.primary_category_id),
      ["PRC.DAC", "PRC.DAC", "AMP.PRE"],
    );
    assert.equal(
      sqlite
        .prepare(
          "SELECT catalog_product_id FROM product_identity_resolutions WHERE listing_product_id=90001",
        )
        .get()?.catalog_product_id,
      90001,
    );
    assert.equal(
      sqlite
        .prepare(
          "SELECT category_id FROM product_categories WHERE product_id=90003 AND is_direct=1",
        )
        .get()?.category_id,
      "AMP.PRE",
    );
    assert.equal(
      sqlite.prepare("SELECT is_active FROM products WHERE id=90002").get()?.is_active,
      0,
    );
  } finally {
    sqlite.close();
  }
});

test("catalog name-only CSV edits skip candidate discovery and category writes", async () => {
  const { db, sqlite } = database();
  try {
    const original = await relatedListings(db, sqlite);
    sqlite.exec(`CREATE TEMP TABLE csv_category_writes(listing_id INTEGER);
      CREATE TEMP TRIGGER csv_category_write AFTER UPDATE OF category_ids ON products
      BEGIN INSERT INTO csv_category_writes VALUES(NEW.id); END;`);
    const recorded = recordingDatabase(db);
    assert.equal(
      (
        await apply(recorded.db, {
          line: 2,
          original,
          values: { ...original.values, canonical_name: "Correct name" },
        })
      ).status,
      "applied",
    );
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM csv_category_writes").get()?.n, 0);
    assert.equal(
      recorded.executed.filter(({ sql }) => sql.includes("r.listing_product_id > ?")).length,
      0,
    );
    assert.equal(
      recorded.executed.some(({ sql }) => sql.includes("AS matched_catalog_id")),
      false,
    );
    assert.equal(
      sqlite.prepare("SELECT canonical_name FROM knowledge_catalog_products WHERE id=90001").get()
        ?.canonical_name,
      "Correct name",
    );
  } finally {
    sqlite.close();
  }
});

test("catalog identity correction detaches old listings without rewriting their model to the new identity", async () => {
  const { db, sqlite } = database();
  try {
    const original = await relatedListings(db, sqlite);
    const result = await apply(db, {
      line: 2,
      original,
      values: { ...original.values, canonical_model: "C11" },
    });
    assert.equal(result.status, "applied", result.message);
    assert.equal(
      sqlite
        .prepare(
          "SELECT COUNT(*) n FROM product_identity_resolutions WHERE catalog_product_id=90001",
        )
        .get()?.n,
      0,
    );
    const rows = sqlite
      .prepare(`SELECT model, raw_model, remediation_projection_required AS pending,
        remediation_projection_token AS token FROM products WHERE id>=90001`)
      .all();
    assert.ok(rows.every((row) => row.model === "C10" && row.raw_model === "C10"));
    assert.ok(rows.every((row) => row.pending === 0 && row.token === ""));
  } finally {
    sqlite.close();
  }
});

test("CSV catalog discovery advances through full pages containing only already-refreshed matches", async () => {
  const { db, sqlite } = database();
  try {
    const original = await relatedListings(db, sqlite);
    sqlite.exec(`WITH RECURSIVE ids(id) AS (SELECT 90100 UNION ALL SELECT id+1 FROM ids WHERE id<90120)
      INSERT INTO products(id,shop_key,source_id,title,manufacturer,manufacturer_id,canonical_manufacturer_id,
        model,normalized_model,raw_model,raw_manufacturer,primary_category_id,category_ids,direct_category_ids,
        classification_status,manufacturer_resolution_status,model_resolution_status,
        source_url,first_seen_at,last_seen_at,last_changed_at,is_active)
      SELECT ids.id,p.shop_key,'csv-page-'||ids.id,p.title,p.manufacturer,p.manufacturer_id,p.canonical_manufacturer_id,
        p.model,p.normalized_model,p.raw_model,p.raw_manufacturer,p.primary_category_id,p.category_ids,p.direct_category_ids,
        p.classification_status,'resolved','resolved',p.source_url,p.first_seen_at,p.last_seen_at,p.last_changed_at,1
      FROM ids JOIN products p ON p.id=90001;`);
    const rows = await db
      .prepare("SELECT id,shop_key,source_id FROM products WHERE id>=90100")
      .all<{ id: number; shop_key: string; source_id: string }>();
    await refreshListingProjections(db, rows.results, "2026-09-05T00:00:00.000Z");
    const recorded = recordingDatabase(db);
    assert.equal(
      (
        await apply(recorded.db, {
          line: 2,
          original,
          values: { ...original.values, primary_category_id: "PRC.DAC" },
        })
      ).status,
      "applied",
    );
    const pages = recorded.executed.filter(({ sql }) => sql.includes("AS matched_catalog_id"));
    assert.equal(pages.length, 3, "24 previously refreshed matches still advance the scan cursor");
    assert.equal(
      sqlite
        .prepare(
          "SELECT COUNT(*) n FROM products WHERE id>=90001 AND primary_category_id='PRC.DAC'",
        )
        .get()?.n,
      24,
    );
  } finally {
    sqlite.close();
  }
});

test("CSV catalog reclassification clears observed tokens but preserves a concurrent token", async () => {
  const { db, sqlite } = database();
  try {
    await relatedListings(db, sqlite);
    sqlite.exec(`
      UPDATE products SET primary_category_id='PRC.DAC', category='DAC',
        category_ids='["PRC.DAC","PRC"]' WHERE id>=90001;
    `);
    let raced = false;
    const racing = {
      batch: db.batch.bind(db),
      prepare(sql: string) {
        if (!raced && sql.includes("SET remediation_projection_required = 0")) {
          sqlite.exec(`
            UPDATE products SET remediation_projection_required=1,
              remediation_projection_token='category:concurrent' WHERE id=90003;
          `);
          raced = true;
        }
        return db.prepare(sql);
      },
    };
    await reclassifyAdminCsvListings(racing, [90001, 90002, 90003], "2026-09-05T01:00:00.000Z");
    assert.equal(raced, true);
    const rows = sqlite
      .prepare(`
      SELECT primary_category_id, remediation_projection_required AS pending,
        remediation_projection_token AS token FROM products WHERE id>=90001 ORDER BY id
    `)
      .all();
    assert.deepEqual(
      rows.map((row) => row.primary_category_id),
      ["AMP.PRE", "AMP.PRE", "AMP.PRE"],
    );
    assert.deepEqual(
      rows.map((row) => row.pending),
      [0, 0, 1],
    );
    assert.deepEqual(
      rows.map((row) => row.token),
      ["", "", "category:concurrent"],
    );
  } finally {
    sqlite.close();
  }
});
