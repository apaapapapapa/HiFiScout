import {
  ADMIN_CSV_FIELDS,
  type AdminCsvApplyInput,
  type AdminCsvChange,
  type AdminCsvKind,
  type AdminCsvResult,
  type AdminCsvValues,
} from "../api/admin-csv-contracts.js";
import { categoryIdForClassification, getCategory } from "../catalog/categories.js";
import { normalizeCatalogModel } from "../catalog/knowledge-catalog.js";
import { catalogIdentityKey } from "../catalog/knowledge-catalog-identity.js";
import { normalizeIdentityModel } from "../catalog/product-identity.js";
import { updateListingAdminProduct } from "./listing-admin-repository.js";
import { refreshListingProjections } from "./listing-projection-refresh.js";
import { reclassifyAdminCsvListings } from "./knowledge-catalog-repository.js";
import {
  clearProjectionPendingForToken,
  replayAdminCsvListings,
} from "./data-quality-remediation-service.js";
import { loadCatalogRemediationTarget } from "./knowledge-catalog-remediation-repository.js";
import {
  catalogAdminCategoryIds,
  propagateCatalogCategoryToMatchedListings,
} from "./knowledge-catalog-admin-repository.js";
import { UNKNOWN_ADMIN_ACTOR, trustedActor } from "../api/admin-actor.js";
import type { QueryableDatabase, ReadableDatabase } from "./types.js";
import { firstMeasured } from "./read-accounting.js";
import { catalogCsvBootstrapManufacturer } from "./admin-csv-catalog-manufacturer.js";
import {
  catalogCsvCreationRevision,
  createCatalogCsvProduct,
  loadCatalogCsvCreation,
} from "./admin-csv-catalog-create.js";

const REPLAY_PAGE_SIZE = 10;
const CATALOG_PRIMARY =
  "(SELECT category_id FROM knowledge_catalog_product_categories WHERE product_id = p.id AND is_primary = 1 LIMIT 1)";
const STATE_SQL: Record<AdminCsvKind, string> = {
  listing: `
    SELECT json_object('manufacturer_id', p.canonical_manufacturer_id, 'model', p.model,
                       'primary_category_id', p.primary_category_id) AS values_json,
           json_array(p.canonical_manufacturer_id, p.manufacturer_id, p.manufacturer, p.model,
             p.normalized_model, p.primary_category_id, p.category_ids, p.direct_category_ids,
             p.classification_status, p.presentation_color, p.raw_manufacturer, p.raw_model,
             p.raw_category, p.title, COALESCE(o.updated_at, '')) AS revision,
           p.shop_key, p.source_id, p.remediation_projection_required AS pending,
           p.remediation_projection_token AS projection_token,
           '' AS verification_status
    FROM products p LEFT JOIN product_admin_overrides o ON o.listing_product_id = p.id
    WHERE p.id = ?
  `,
  catalog: `
    SELECT json_object('manufacturer_id', p.manufacturer_id, 'canonical_model', p.canonical_model,
             'canonical_name', p.canonical_name, 'primary_category_id', COALESCE(${CATALOG_PRIMARY}, ''),
             'lifecycle_status', p.lifecycle_status) AS values_json,
           json_array(p.manufacturer_id, p.canonical_model, p.normalized_model, p.canonical_name,
             p.lifecycle_status, p.verification_status, p.updated_at,
             json((SELECT json_group_array(json_array(category_id, is_primary))
              FROM (SELECT category_id, is_primary FROM knowledge_catalog_product_categories
                    WHERE product_id = p.id ORDER BY category_id)))) AS revision,
           '' AS shop_key, '' AS source_id, 0 AS pending, '' AS projection_token,
           p.verification_status
    FROM knowledge_catalog_products p WHERE p.id = ?
  `,
};

interface State {
  values_json: string;
  revision: string;
  shop_key: string;
  source_id: string;
  pending: number;
  projection_token: string;
  verification_status: string;
}

interface Receipt {
  operation_id: string;
  target_kind: AdminCsvKind;
  target_id: number;
  before_json: string;
  after_json: string;
  revision: string;
  status: "pending" | "applied";
  phase: number;
  after_listing_id: number;
  created_at: string;
}

function valuesFor(change: AdminCsvChange): AdminCsvValues {
  return Object.fromEntries(
    ADMIN_CSV_FIELDS[change.original.kind].map((field) => [
      field,
      change.values[field] === change.original.values[field]
        ? change.values[field]
        : change.values[field].trim(),
    ]),
  );
}

function same(kind: AdminCsvKind, left: AdminCsvValues, right: AdminCsvValues): boolean {
  return ADMIN_CSV_FIELDS[kind].every((field) => left[field] === right[field]);
}

function result(
  change: AdminCsvChange,
  status: AdminCsvResult["status"],
  message: string,
  extra: Partial<AdminCsvResult> = {},
): AdminCsvResult {
  return {
    line: change.line,
    id: change.original.id,
    kind: change.original.kind,
    status,
    message,
    ...(change.original.kind === "catalog"
      ? {
          catalogIdentityKey: catalogIdentityKey(
            change.values.manufacturer_id,
            change.values.canonical_model,
          ),
        }
      : {}),
    ...extra,
  };
}

async function loadState(
  db: ReadableDatabase,
  kind: AdminCsvKind,
  id: number,
): Promise<State | null> {
  return firstMeasured<State>(db.prepare(STATE_SQL[kind]).bind(id));
}

async function revisionToken(revision: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(revision));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function transactionGuard(
  db: QueryableDatabase,
  kind: AdminCsvKind,
  id: number,
  revision: string,
): D1PreparedStatement {
  // This statement is inside the SAME D1 batch as the changes and receipt. An absent/changed row
  // produces malformed JSON, aborting the entire transaction, including override deletion.
  return db
    .prepare(`SELECT json(CASE WHEN
    (SELECT revision FROM (${STATE_SQL[kind]})) = ?
    THEN 'true' ELSE 'csv_import_conflict' END)`)
    .bind(id, revision);
}

async function pendingReceipt(
  db: ReadableDatabase,
  change: AdminCsvChange,
  values: AdminCsvValues,
  targetId = change.original.id,
): Promise<Receipt | null> {
  return firstMeasured<Receipt>(
    db
      .prepare(`SELECT * FROM admin_csv_import_changes
    WHERE target_kind = ? AND target_id = ? AND status = 'pending' AND after_json = ?
      ${change.original.id === null ? "AND json_extract(before_json, '$.created') = 1" : ""}
    LIMIT 1`)
      .bind(change.original.kind, targetId, JSON.stringify(values)),
  );
}

async function invalidReason(
  db: ReadableDatabase,
  change: AdminCsvChange,
  values: AdminCsvValues,
): Promise<string | null> {
  const before = change.original.values;
  const kind = change.original.kind;
  for (const field of ADMIN_CSV_FIELDS[kind]) {
    if (change.original.id !== null && values[field] === before[field]) continue;
    const value = values[field];
    if (value.includes("[truncated]"))
      return "省略された値は更新できません。元情報を確認してください。";
    if (field === "manufacturer_id") {
      if (!value && kind === "listing") continue;
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value) || value.length > 100) {
        return "メーカーは検証済みのメーカーIDを指定してください。";
      }
      const manufacturer = await firstMeasured<{ verification_status: string }>(
        db
          .prepare(`SELECT verification_status FROM knowledge_catalog_manufacturers WHERE id = ?`)
          .bind(value),
      );
      // Crawls already trust the code registry without requiring an operational DB row. New
      // catalog rows may materialize that evidence on apply; explicit DB decisions always win.
      const verified = manufacturer
        ? manufacturer.verification_status === "verified"
        : kind === "catalog" &&
          change.original.id === null &&
          Boolean(catalogCsvBootstrapManufacturer(value));
      if (!verified) return "指定したメーカーIDは未登録、または未検証です。";
    } else if (field === "primary_category_id") {
      if (!getCategory(value)?.classifiable || categoryIdForClassification(value) !== value) {
        return "カテゴリは分類可能な現在のカテゴリIDを指定してください。";
      }
    } else if (field === "lifecycle_status") {
      if (!["unknown", "active", "discontinued"].includes(value)) return "製品状態の値が不正です。";
    } else if (field === "canonical_name") {
      if (!value || value.length > 300) return "正式名称は1〜300文字で入力してください。";
    } else if (
      value.length > 200 ||
      (value && !normalizeIdentityModel(value)) ||
      (kind === "catalog" && !normalizeCatalogModel(value))
    ) {
      return "型番は有効な文字列を200文字以内で入力してください。";
    }
  }
  if (
    kind === "catalog" &&
    change.original.id !== null &&
    (values.manufacturer_id !== before.manufacturer_id ||
      values.canonical_model !== before.canonical_model)
  ) {
    const duplicate = await firstMeasured<{ id: number }>(
      db
        .prepare(`SELECT id FROM knowledge_catalog_products
      WHERE manufacturer_id = ? AND normalized_model = ? AND id <> ? LIMIT 1`)
        .bind(
          values.manufacturer_id,
          normalizeCatalogModel(values.canonical_model),
          change.original.id,
        ),
    );
    if (duplicate)
      return (
        "同じメーカー・型番のカタログ #" +
        duplicate.id +
        " が存在します。統合画面で確認してください。"
      );
  }
  return null;
}

export async function previewAdminCsvChange(
  db: ReadableDatabase,
  change: AdminCsvChange,
): Promise<AdminCsvResult> {
  if (change.original.id === null) {
    const values = valuesFor(change);
    const invalid = await invalidReason(db, change, values);
    if (invalid) return result(change, "invalid", invalid);
    const creation = await loadCatalogCsvCreation(db, values);
    if (creation.overflow || creation.ids.length > 1)
      return result(
        change,
        "invalid",
        "同じ型番の候補が複数あります。カタログの統合画面で確認してください。",
      );
    const id = creation.ids[0];
    if (id !== undefined) {
      const state = await loadState(db, "catalog", id);
      if (
        state?.verification_status === "verified" &&
        same("catalog", JSON.parse(state.values_json) as AdminCsvValues, values)
      ) {
        const pending = await pendingReceipt(db, change, values, id);
        if (pending)
          return result(change, "pending", "追加済みです。関連商品の反映を再開できます。", {
            id,
            operationId: pending.operation_id,
            revision: pending.revision,
          });
        return result(change, "unchanged", "同じ内容のカタログが登録済みです。", { id });
      }
      return result(
        change,
        "invalid",
        "同じメーカー・型番のカタログ #" +
          id +
          " が存在します。既存行のedit_列で修正してください。",
        { id },
      );
    }
    return result(change, "ready", "新規追加できます。", {
      revision: await revisionToken(catalogCsvCreationRevision(values, creation.snapshot)),
    });
  }
  if (Object.values(change.original.values).some((value) => value.includes("[truncated]"))) {
    return result(
      change,
      "invalid",
      "元データが省略されているためCSVでは更新できません。個別編集で修正してください。",
    );
  }
  const state = await loadState(db, change.original.kind, change.original.id);
  if (!state) return result(change, "invalid", "対象IDが存在しません。");
  const values = valuesFor(change);
  const current = JSON.parse(state.values_json) as AdminCsvValues;
  if (same(change.original.kind, current, values)) {
    const pending = await pendingReceipt(db, change, values);
    if (pending)
      return result(change, "pending", "データは更新済みです。関連商品の反映を再開できます。", {
        operationId: pending.operation_id,
        revision: pending.revision,
      });
    return result(change, "unchanged", "現在のデータと一致しています。");
  }
  if (!same(change.original.kind, current, change.original.values)) {
    return result(
      change,
      "conflict",
      "CSV出力後にデータが変更されています。最新のCSVで再確認してください。",
    );
  }
  const invalid = await invalidReason(db, change, values);
  if (invalid) return result(change, "invalid", invalid);
  return result(change, "ready", "更新できます。", {
    revision: await revisionToken(state.revision),
  });
}

function receiptStatement(
  db: QueryableDatabase,
  input: AdminCsvApplyInput,
  values: AdminCsvValues,
  now: string,
  actor: string,
): D1PreparedStatement {
  const { original } = input.change;
  if (original.id === null) throw new Error("csv_import_update_requires_id");
  // Preserve removed alias/source evidence with the before-image, inside the atomic write.
  // json() keeps each subquery array a JSON value; SQLite 3.54 would otherwise embed it as text.
  const before =
    original.kind === "catalog"
      ? `json_object('values', json(?),
        'aliases', json((SELECT json_group_array(json_object('alias', alias, 'normalized_alias',
          normalized_alias, 'alias_type', alias_type)) FROM knowledge_catalog_aliases WHERE product_id = ?)),
        'sources', json((SELECT json_group_array(json_object('source_type', source_type, 'source_url',
          source_url, 'status', status)) FROM knowledge_catalog_sources WHERE product_id = ?)))`
      : "json_object('values', json(?))";
  const parameters: (string | number)[] = [
    input.operationId,
    original.kind,
    original.id,
    JSON.stringify(original.values),
  ];
  if (original.kind === "catalog") parameters.push(original.id, original.id);
  parameters.push(JSON.stringify(values), input.revision, now, now, trustedActor(actor));
  return db
    .prepare(`INSERT INTO admin_csv_import_changes(
    operation_id, target_kind, target_id, before_json, after_json, revision, status, created_at, updated_at, actor
  ) VALUES (?, ?, ?, ${before}, ?, ?, 'pending', ?, ?, ?)`)
    .bind(...parameters);
}

async function updateCatalog(
  db: QueryableDatabase,
  input: AdminCsvApplyInput,
  values: AdminCsvValues,
  now: string,
  revision: string,
  actor: string,
): Promise<void> {
  const { original } = input.change;
  const id = original.id;
  if (id === null) throw new Error("csv_import_update_requires_id");
  const before = original.values;
  const identityChanged =
    before.manufacturer_id !== values.manufacturer_id ||
    normalizeCatalogModel(before.canonical_model) !== normalizeCatalogModel(values.canonical_model);
  const statements = [
    transactionGuard(db, "catalog", id, revision),
    receiptStatement(db, input, values, now, actor),
    db
      .prepare(`UPDATE knowledge_catalog_products
      SET manufacturer_id = ?, canonical_model = ?,
          normalized_model = CASE WHEN ? THEN ? ELSE normalized_model END, canonical_name = ?,
          lifecycle_status = ?, review_status = 'current', last_reviewed_at = ?, updated_at = ?
      WHERE id = ?`)
      .bind(
        values.manufacturer_id,
        values.canonical_model,
        values.canonical_model !== before.canonical_model ? 1 : 0,
        normalizeCatalogModel(values.canonical_model),
        values.canonical_name,
        values.lifecycle_status,
        now,
        now,
        id,
      ),
  ];
  if (before.primary_category_id !== values.primary_category_id) {
    statements.push(
      db.prepare("DELETE FROM knowledge_catalog_product_categories WHERE product_id = ?").bind(id),
    );
    for (const category of catalogAdminCategoryIds(values.primary_category_id)) {
      statements.push(
        db
          .prepare(`INSERT INTO knowledge_catalog_product_categories(product_id, category_id, is_primary)
        VALUES (?, ?, ?)`)
          .bind(id, category, category === values.primary_category_id ? 1 : 0),
      );
    }
  }
  if (identityChanged) {
    statements.push(
      db.prepare("DELETE FROM knowledge_catalog_aliases WHERE product_id = ?").bind(id),
      db
        .prepare(`UPDATE knowledge_catalog_sources SET status = 'error', updated_at = ?
        WHERE product_id = ? AND status = 'active'`)
        .bind(now, id),
      db
        .prepare(`UPDATE knowledge_catalog_candidates
        SET catalog_product_id = NULL, review_status = 'pending', updated_at = ?
        WHERE catalog_product_id = ?`)
        .bind(now, id),
    );
  }
  statements.push(
    db
      .prepare(`INSERT INTO knowledge_catalog_sources(
    product_id, source_type, source_url, retrieved_at, content_hash, status, created_at, updated_at
  ) VALUES (?, 'manual_verified', ?, ?, '', 'active', ?, ?)`)
      .bind(id, "manual://csv-import/" + input.operationId, now, now, now),
  );
  await db.batch(statements);
}

async function resumeReceipt(
  db: QueryableDatabase,
  input: AdminCsvApplyInput,
  receipt: Receipt,
  now: string,
): Promise<AdminCsvResult> {
  const { change } = input;
  const state = await loadState(db, receipt.target_kind, receipt.target_id);
  const desired = JSON.parse(receipt.after_json) as AdminCsvValues;
  const created = (JSON.parse(receipt.before_json) as { created?: boolean }).created === true;
  if (
    !state ||
    (created && state.verification_status !== "verified") ||
    !same(receipt.target_kind, JSON.parse(state.values_json) as AdminCsvValues, desired)
  ) {
    return result(
      change,
      "conflict",
      "適用後に別の変更がありました。最新データを再確認してください。",
    );
  }
  if (receipt.status === "applied") return result(change, "applied", "適用済みです。");
  const before = (JSON.parse(receipt.before_json) as { values: AdminCsvValues }).values;
  const identityChanged =
    receipt.target_kind === "catalog" &&
    (before.manufacturer_id !== desired.manufacturer_id ||
      normalizeCatalogModel(before.canonical_model) !==
        normalizeCatalogModel(desired.canonical_model));
  const categoryChanged = before.primary_category_id !== desired.primary_category_id;
  const needsReclassification = identityChanged || categoryChanged;
  const needsProjection =
    needsReclassification || before.canonical_model !== desired.canonical_model;
  if (receipt.target_kind === "listing") {
    await refreshListingProjections(
      db,
      [
        {
          id: receipt.target_id,
          shop_key: state.shop_key,
          source_id: state.source_id,
        },
      ],
      now,
    );
    if (state.pending === 1) {
      await clearProjectionPendingForToken(db, receipt.target_id, state.projection_token);
    }
  } else {
    const phaseCount = needsReclassification ? 3 : needsProjection ? 1 : 0;
    let phase = receipt.phase;
    let afterId = receipt.after_listing_id;
    // Skip at most three empty phases here. One request still processes at most one nonempty page.
    while (phase < phaseCount) {
      let scanned: {
        id: number;
        shop_key: string;
        source_id: string;
        matched_catalog_id?: number | null;
      }[] = [];
      if (phase < 2) {
        const column = phase === 0 ? "catalog_product_id" : "candidate_catalog_product_id";
        const rows = await db
          .prepare(`
        SELECT p.id, p.shop_key, p.source_id FROM product_identity_resolutions r
        JOIN products p ON p.id = r.listing_product_id
        WHERE r.${column} = ? AND r.listing_product_id > ?
        ORDER BY r.listing_product_id LIMIT ?`)
          .bind(receipt.target_id, afterId, REPLAY_PAGE_SIZE)
          .all<{ id: number; shop_key: string; source_id: string }>();
        scanned = rows.results || [];
      } else {
        const target = await loadCatalogRemediationTarget(db, receipt.target_id);
        if (target?.identityModels.length) {
          const rows = await db
            .prepare(`SELECT p.id, p.shop_key, p.source_id, r.catalog_product_id AS matched_catalog_id
          FROM products p LEFT JOIN product_identity_resolutions r ON r.listing_product_id = p.id
          WHERE p.canonical_manufacturer_id = ? AND p.normalized_model IN (${target.identityModels.map(() => "?").join(",")})
            AND COALESCE(p.canonical_manufacturer_id, '') <> ''
            AND COALESCE(p.normalized_model, '') <> ''
            AND p.id > ?
          ORDER BY p.id LIMIT ?`)
            .bind(target.manufacturerId, ...target.identityModels, afterId, REPLAY_PAGE_SIZE)
            .all<{
              id: number;
              shop_key: string;
              source_id: string;
              matched_catalog_id: number | null;
            }>();
          scanned = rows.results || [];
        }
      }
      if (!scanned.length) {
        phase += 1;
        afterId = 0;
        continue;
      }
      // Filter AFTER a bounded indexed page, and advance by scanned IDs even when all are skipped.
      // Matches to this catalog were already refreshed in the reference phases (or by another writer).
      const selected =
        phase === 2
          ? scanned.filter((row) => row.matched_catalog_id !== receipt.target_id)
          : scanned;
      const propagatedCategory = !identityChanged && phase === 0 && categoryChanged;
      if (propagatedCategory) {
        await propagateCatalogCategoryToMatchedListings(
          db,
          receipt.target_id,
          catalogAdminCategoryIds(desired.primary_category_id),
          now,
          selected.map((row) => row.id),
        );
      } else if (identityChanged) {
        await replayAdminCsvListings(
          db,
          selected.map((row) => row.id),
          now,
          undefined,
          { forceProjection: true },
        );
      } else {
        await refreshListingProjections(db, selected, now);
      }
      // Propagation already refreshed these listings. Name/lifecycle edits cannot change category
      // authority; only identity/category changes need candidate discovery and reclassification.
      if (needsReclassification && !propagatedCategory) {
        await reclassifyAdminCsvListings(
          db,
          selected.map((row) => row.id),
          now,
        );
      }
      const nextPhase = scanned.length < REPLAY_PAGE_SIZE ? phase + 1 : phase;
      const cursor = nextPhase === phase ? scanned.at(-1)?.id || 0 : 0;
      if (nextPhase >= phaseCount) break;
      // A retry/concurrent tab can only advance the cursor it actually observed.
      await db
        .prepare(`UPDATE admin_csv_import_changes SET phase = ?, after_listing_id = ?, updated_at = ?
      WHERE operation_id = ? AND status = 'pending' AND phase = ? AND after_listing_id = ?`)
        .bind(nextPhase, cursor, now, receipt.operation_id, receipt.phase, receipt.after_listing_id)
        .run();
      return result(change, "pending", "関連商品と検索表示を反映しています。", {
        operationId: receipt.operation_id,
      });
    }
  }
  const completed = db
    .prepare(`UPDATE admin_csv_import_changes SET status = 'applied', updated_at = ?
    WHERE operation_id = ? AND status = 'pending'`)
    .bind(now, receipt.operation_id);
  if (created) {
    await db.batch([
      db
        .prepare(`UPDATE knowledge_catalog_products
        SET last_remediated_at = ?, remediation_after_listing_id = 0, updated_at = ?
        WHERE id = ? AND last_verified_at = ?
          AND (last_remediated_at IS NULL OR last_remediated_at < ?)`)
        .bind(receipt.created_at, now, receipt.target_id, receipt.created_at, receipt.created_at),
      completed,
    ]);
  } else await completed.run();
  return result(change, "applied", "更新と検索表示への反映が完了しました。", {
    operationId: receipt.operation_id,
  });
}

export async function applyAdminCsvChange(
  db: QueryableDatabase,
  input: AdminCsvApplyInput,
  actor = UNKNOWN_ADMIN_ACTOR,
): Promise<AdminCsvResult> {
  const { change } = input;
  const values = valuesFor(change);
  const now = new Date().toISOString();
  try {
    let receipt = await firstMeasured<Receipt>(
      db
        .prepare("SELECT * FROM admin_csv_import_changes WHERE operation_id = ?")
        .bind(input.operationId),
    );
    if (receipt) {
      if (
        receipt.target_kind !== change.original.kind ||
        (change.original.id === null
          ? (JSON.parse(receipt.before_json) as { created?: boolean }).created !== true
          : receipt.target_id !== change.original.id) ||
        receipt.after_json !== JSON.stringify(values)
      ) {
        return result(change, "invalid", "操作IDと修正内容が一致しません。");
      }
    } else {
      const preview = await previewAdminCsvChange(db, change);
      if (preview.status !== "ready") return preview;
      if (preview.revision !== input.revision) {
        return result(
          change,
          "conflict",
          "差分確認後にデータが変更されました。再確認してください。",
        );
      }
      if (change.original.id === null) {
        const creation = await loadCatalogCsvCreation(db, values);
        if (
          (await revisionToken(catalogCsvCreationRevision(values, creation.snapshot))) !==
          input.revision
        )
          return result(
            change,
            "conflict",
            "差分確認後にカタログが変更されました。再確認してください。",
          );
        await createCatalogCsvProduct(db, input, values, now, creation.snapshot, actor);
      } else {
        const state = await loadState(db, change.original.kind, change.original.id);
        if (!state || (await revisionToken(state.revision)) !== input.revision) {
          return result(
            change,
            "conflict",
            "差分確認後にデータが変更されました。再確認してください。",
          );
        }
        if (change.original.kind === "listing") {
          const before = change.original.values;
          await updateListingAdminProduct(
            db,
            change.original.id,
            {
              ...(values.manufacturer_id !== before.manufacturer_id
                ? { manufacturerId: values.manufacturer_id }
                : {}),
              ...(values.model !== before.model ? { model: values.model } : {}),
              ...(values.primary_category_id !== before.primary_category_id
                ? { primaryCategoryId: values.primary_category_id }
                : {}),
            },
            now,
            [
              transactionGuard(db, "listing", change.original.id, state.revision),
              receiptStatement(db, input, values, now, actor),
            ],
          );
          // The existing listing path has already completed all projections. Only recovery
          // after a partial failure needs to replay them via resumeReceipt.
          await db
            .prepare(`UPDATE admin_csv_import_changes SET status = 'applied', updated_at = ?
          WHERE operation_id = ? AND status = 'pending'`)
            .bind(now, input.operationId)
            .run();
          return result(change, "applied", "更新と検索表示への反映が完了しました。", {
            operationId: input.operationId,
          });
        } else {
          await updateCatalog(db, input, values, now, state.revision, actor);
        }
      }
      receipt = await firstMeasured<Receipt>(
        db
          .prepare("SELECT * FROM admin_csv_import_changes WHERE operation_id = ?")
          .bind(input.operationId),
      );
    }
    if (!receipt) return result(change, "failed", "更新結果を確認できません。再試行してください。");
    return { ...(await resumeReceipt(db, input, receipt, now)), id: receipt.target_id };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "admin_csv_import_failed",
        operationId: input.operationId,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    const receipt = await firstMeasured<{ target_id: number }>(
      db
        .prepare("SELECT target_id FROM admin_csv_import_changes WHERE operation_id = ?")
        .bind(input.operationId),
    );
    if (receipt)
      return result(
        change,
        "failed",
        "一部反映済みです。同じCSVで再試行すると続きから再開します。",
        {
          operationId: input.operationId,
          id: receipt.target_id,
        },
      );
    return result(
      change,
      "failed",
      "更新できませんでした。データ競合または利用上限の可能性があります。再確認してください。",
    );
  }
}
