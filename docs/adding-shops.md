# Adding a shop

A shop is a plugin, not a change to the crawler. Discovery, transport, normalization, identity,
persistence, search projection, product search grouping, evidence, and data quality are platform
behavior. A shop contributes only definition metadata, a discovery policy, seller-fact parsing,
availability mapping, optional capabilities, fixtures, and tests.

Adding a normal shop must not require editing `run.ts`, `dispatch.ts`, a repository, or a shop-name
type union in `src/crawler/types.ts`.

Use the scaffold generator:

```bash
vp run create-shop \
  --key example-audio \
  --name "Example Audio" \
  --base-url https://example.com \
  --transport direct \
  --interval 60
```

Supported transports are `direct`, `relay`, and `browser`. The base URL must be an `https` origin.
The generator creates the adapter, fixture, parser test and registry entry. The generated parser is
empty and its registration is `defaultEnabled: false`, so a scaffold cannot go live merely by being
merged.

## Universal adapter contract

Every shop uses the same contract:

```ts
interface ShopAdapter<TPage extends CrawlPage = CrawlPage> {
  key: string;
  name: string;
  baseUrl: string;
  discovery: DiscoveryCapability<TPage>;
  parse(html: string, page?: TPage): SellerProduct[];
}
```

The parser does **not** control pagination and discovery does **not** parse products. This separation
is enforced by the type contract and by platform tests.

## Discovery and coverage

Discovery returns typed targets. The target may be a URL string or an object with `url` plus
shop-local context used by that shop's parser.

```ts
interface DiscoveryCapability<TPage extends CrawlPage> {
  coverage: "complete" | "partial" | "unknown";
  policy: {
    emptyPage: "stop" | "continue";
    itemCountValidation: "coverage" | "always";
    extraPageBudget: number;
  };
  initialTargets(context: DiscoveryContext): Iterable<TPage>;
  discoverTargets?(html: string, page: TPage): readonly TPage[] | null;
  isConfirmedEmptyPage?(html: string, page: TPage): boolean;
}
```

Use the coverage value deliberately:

- `complete`: the discovered target set is a full snapshot. Only this mode may deactivate missing
  products, and only after bounded discovery finishes without uncertainty.
- `partial`: the shop intentionally exposes a subset such as new arrivals or recent pages. Missing
  products are never deactivated from that crawl.
- `unknown`: the configured target set cannot prove whether it covers all seller inventory. Missing
  products are never deactivated.

A `partial` or `unknown` shop that would otherwise keep sold listings public can add an
`inventoryRecheck` capability and declare `defaultStaleListingExpiry`; see
[stale-listing expiry](crawl-orchestration.md#stale-listing-expiry). Choose horizons longer than the
longest time a still-listed product can go unseen by the shop's crawl.

The platform owns the safety rules: it bounds target count using `maxPages` plus
`policy.extraPageBudget`, validates every target against the shop's configured HTTPS origin, suppresses duplicate
URLs, and tracks incomplete discovery. A shop must never fetch another listing page from inside
`parse()` or `discoverTargets()`.

`discoverTargets()` returns:

- `[]` when that page conclusively exposes no additional targets;
- additional typed targets when pagination/category expansion is known;
- `null` when the page layout prevents the adapter from knowing whether discovery is complete.

An optional `isConfirmedEmptyPage()` may recognize explicit seller evidence that this category has
no listings. It is trusted only with a zero-product parse and `discoverTargets()` returning `[]`.
This preserves collection safety for a valid empty category in both direct and resumable crawls;
missing/malformed markup, uncertain pagination and an entirely empty crawl still fail closed.

Legacy pagination flags are not accepted. Empty-page behavior, item-count validation, and the
additional page budget are expressed only through the typed `discovery.policy` object.

## Seller-product fields

Every parser returns the strict `SellerProduct` shape. `rawManufacturer`, `rawCategory`, and
`category` are required keys even when the seller provides no value; use `""` rather than omitting
them.

```ts
interface SellerProduct {
  sourceId: string;
  sourceUrl: string;
  title: string;
  rawManufacturer: string;
  manufacturer: string;
  model: string;
  rawCategory: string;
  category: string;
  conditionText: string;
  priceYen: number | null;
  stockStatus: "in_stock" | "sold_out" | "unknown";
  sourcePublishedAt?: string | null;
  metadata?: Record<string, unknown>;
}
```

The registry validates seller products at runtime before central catalog normalization. Persistence
fields such as `shop_key`, `is_active`, or timestamps are rejected at this boundary. Parsers therefore
cannot accidentally become a second persistence model.

`rawManufacturer` and `rawCategory` preserve the seller's wording when available. `manufacturer`
and `category` are parser candidates/hints; the catalog layer owns canonical manufacturer/category
resolution, product identity and persistence.

Scope extraction to each seller card or table row before reading price, availability or identity.
Prefer separately labeled manufacturer/model fields and structured Product data to title heuristics;
ignore navigation, comments and script text. `src/crawler/listing-fields.ts` provides bounded card
and nested field readers, including repeated cards with missing closing tags.

Sanitize comments and raw script/style elements **before** scanning for cards, rows or anchors;
stripping only the extracted inner text is too late because the hidden wrapper has already been
lost. Use `stripRawTextElements` at a custom parser's entry boundary. Anchor offsets and the HTML
sliced with them must refer to the same sanitized string. Keep the generic parser's separate JSON-LD
reader intact. Each shop has a visible-control/hidden-markup regression in
`test/crawl-audit-prevention.test.ts`; hidden entries must neither create listings nor change a
visible listing's maker, model, price or availability.

Retain model revisions, cable lengths, impedance, quantities and bundled accessories. Parentheses
are not inherently sales annotations: the central model resolver removes only recognized notes and
records their provenance. Cover adjacent products with different makers/prices/stock states, unknown
multi-word brands, and Japanese model names using minimal fixtures based on the seller's markup.
Fujiya's fallback may remove a bilingual manufacturer spelling only when it matches a known alias
of the same maker. Japanese model names and bracketed SKUs must remain together. If a shop supplies
no category field, leave `rawCategory` empty; a model-name guess belongs only in the parser hint.

Explicit `+` bundles retain one seller listing and one price. The model resolver stores each
component's manufacturer/model/finish in `metadata.modelNormalization.bundleComponents`, removes
manufacturer prefixes within each component, and leaves the bundle in candidate status so it cannot
attach to a single-product catalog entry. Manufacturer-first titles such as
`THORENS+JELCO TD-321+SA-750` are paired only when the known manufacturer and model counts agree.
Unspecified component manufacturers stay unspecified; model suffixes such as `MC-3+USB` and
`NEO+α`, revisions, raw evidence and ambiguous combinations are retained.

## Availability

Listing parsers and detail-page inventory rechecks use one canonical vocabulary:

```text
in_stock | sold_out | unknown
```

Use `src/crawler/availability.ts` for shared evidence combination. Confirmed contradictory evidence
maps to `unknown`; parser success alone never means `in_stock`. Shop-specific seller semantics stay at
the adapter boundary. Examples:

- a seller that says `商談中` remains purchasable may map it to `in_stock`;
- a seller that treats `商談中` as uncertain maps it to `unknown`;
- an explicit sold marker maps to `sold_out`;
- conflicting sold and available markers map to `unknown`.

The persisted vocabulary remains the existing D1-compatible tri-state. The generic inventory-recheck
lifecycle interprets a detail-page `unknown` as an ambiguous recheck outcome and retries according to
its policy; it does not invent a fourth persisted status.

## Configuration

Shop settings are derived from the definition. The key's SCREAMING_SNAKE_CASE form becomes the
environment prefix and the platform reads:

| Variable | Meaning | Default |
| --- | --- | --- |
| `<PREFIX>_ENABLED` | kill switch | `defaultEnabled`, else on |
| `<PREFIX>_INTERVAL_MINUTES` | health and interval-based eligibility | `defaultIntervalMinutes` |
| `<PREFIX>_REQUEST_DELAY_MS` | per-request pacing | `defaultRequestDelayMs`, else global |
| `<PREFIX>_MAX_PAGES` | discovery ceiling | `defaultMaxPages`, else global |
| `<PREFIX>_INVENTORY_RECHECK_*` | recheck settings; `_BATCH_SIZE` rechecks per crawl | off unless capability enabled; batch `defaultInventoryRecheckBatchSize`, else 1 |
| `<PREFIX>_STALE_LISTING_*` | stale-listing expiry horizons, run floor, batch and kill switch | `defaultStaleListingExpiry`, else off |

Declare a value in `wrangler.jsonc` only when it differs from the default above; an enabled shop always
declares its `<PREFIX>_ENABLED` kill switch. Workers Free accepts at most 64 variables per Worker
(secrets and text combined) and rejects the whole deployment otherwise, so
`test/worker-variable-limit.test.ts` keeps the deployed set under that cap. The prefix is always
derived from the shop key; aliases and
custom prefix overrides are not supported. For example, `u-audio` always uses `U_AUDIO_*`. Shop-owned
discovery inputs such as an entry URL are ordinary env variables read inside that shop module.

Setting `<PREFIX>_ENABLED=false` prevents both new dispatches and DO start commands, including forced
or replayed commands. Existing DO Alarms park the exact execution/cursor and delete the Alarm before
seller preparation, detail/inventory requests, or D1 work. No listings, history, or catalog data are
deleted. Re-enabling requires an explicit configuration change; parked work may then be woken or
re-delivered through the normal control path. A request already in flight in the old deployment
cannot be recalled by this setting.

Shops without `scheduleCron` take one slot in the shared 17:00 JST pass. The generator defaults their
nominal interval to 720 minutes; changing the interval alone does not change Cron frequency. See
[Crawl orchestration](./crawl-orchestration.md#daily-shop-schedules) for selection and overnight rules.

`defineShopPlugin` validates the definition, discovery policy, and declared capabilities at module load.
Invalid keys, non-HTTPS origins, invalid coverage/policies, negative budgets, unsupported transports,
or duplicate crons fail CI rather than a scheduled crawl. Registered definitions, discovery policies,
capabilities, plugins and the registry are frozen.

## Category evidence and shop policy

Category classification remains deterministic and evidence-based. Do not add shop/model branches to
the shared taxonomy and do not encode seller merchandising buckets as canonical categories unless the
seller label is authoritative.

Seller-category policy may be `authoritative`, `corroborative`, or `ignore`. Category mapping/policy is
registered under `capabilities.catalog`; optional detail enrichment is registered under
`capabilities.detailCategoryEvidence`. It returns product-specific evidence, never the final category
decision. Detail requests are bounded by the platform and only unresolved products need them.

Detail extraction must first match the expected product, then read bounded product information.
Fujiya uses product-specific metadata/lead segments, excluding navigation, related headings and
accessory rows. Ippinkan reads the matched product's explicit `カテゴリー` table/definition field,
not its global menu or accessory list. Budgets and cache durations remain shop policy in
`src/crawler/shops/index.ts` and the corresponding adapter; do not fetch every detail page.

Set `capabilities.detailCategoryEvidence.version` when changing extraction semantics (omitted means
version 1). Positive and negative detail caches are reused only for the current shop-local version;
this avoids invalidating other shops or scheduling a catalog-wide replay. A cache entry belongs to the
stored identity (title, model and the manufacturer id the listing row stores, which for an unresolved
manufacturer is its filter id); comparing against the empty canonical id instead missed every entry,
so those listings re-fetched details on every crawl and flipped classification at the budget edge. Structured staged results
carry that version too. If a deployment crosses a run, an old committed result retains its request
fence but cannot be stamped as current evidence or a negative cache hit; the next ordinary crawl
retries within its existing request budget. Manual overrides and verified catalog authority remain
ahead of optional detail enrichment.

Taxonomy v3 uses canonical product-type leaves, separate facets, and capabilities. `unclassified`
means evidence is insufficient; it is internal and non-filterable. There is no canonical `other`
product type. Legacy IDs are compatibility inputs, not new adapter output. Candidate categories
from unresolved products must not leak into canonical category filters.

The per-shop Durable Object builds the detail-enrichment plan once per run and advances a cursor
over immutable target chunks. Preserve product-specific evidence, the durable detail-page fence,
and positive/negative caching when adding a capability. Do not reload the full staged inventory or
re-resolve every product on each Alarm; see [Crawl orchestration](./crawl-orchestration.md).

## Shop-specific metadata

Shop-specific factual fields belong in `metadata`, not new `products` columns:

```ts
{
  sourceId: "123",
  rawManufacturer: "Example Audio Co., Ltd.",
  manufacturer: "Example Audio",
  model: "Model 1",
  title: "Example Audio Model 1",
  rawCategory: "Control Amplifier",
  category: "プリアンプ",
  conditionText: "A",
  priceYen: 100_000,
  stockStatus: "in_stock",
  sourceUrl: "https://example.com/used/123",
  metadata: {
    storeName: "Tokyo",
    warranty: "6 months",
    accessories: ["remote", "box"],
  },
}
```

Only factual seller information belongs here. Do not copy descriptions, staff comments, images, or
other editorial content.

## Before enabling a collector

1. Replace the generated fixture with representative sanitized listing HTML: normal, sold,
   negotiating/unknown, pagination termination, malformed/empty page.
2. Implement `discovery.initialTargets()`, optional `discoverTargets()`, and choose explicit coverage.
3. Implement `parse()` returning the complete `SellerProduct` contract including raw fields.
4. Map seller availability to the canonical tri-state and test contradictory/uncertain cases.
5. Define seller-category mapping/policy and optional detail evidence where listing evidence is weak.
6. Add parser assertions for raw fields, availability, classification and factual metadata.
7. Run `vp run verify` and `vp run build`. Architecture validation is already included in `verify`.
8. Check robots.txt and the site's current terms.
9. Declare the shop's `<PREFIX>_ENABLED` kill switch, and any `<PREFIX>_*` value that differs from
   its definition default, in `wrangler.jsonc`; relay collectors also require `CRAWL_RELAY_URL` and
   `CRAWL_RELAY_TOKEN`.
10. Remove `defaultEnabled: false` only after the implementation and CI are green.


## AudioUnion collection

The October 28, 2026 storefront renewal replaced `/ct/detail/used/<id>/` links with
`/shop/g/g<goods-code>/` and the old new-arrivals route redirects to a search page excluded by
the seller's robots.txt. Collection now starts from the public categories' **used-only** routes
(`/shop/c/c<category>_lS/`) and follows only the immediate next page of the same category, up to
`AUDIOUNION_CATEGORY_PAGE_DEPTH` pages per category (`src/crawler/shops/audiounion.ts`).
The category list lives in `src/crawler/shops/audiounion-urls.ts`, shared with the relay allowlist.
An obsolete legacy entry override selects these defaults; other explicit entry overrides remain
subject to normal origin and robots checks.

The existing total page ceiling and seller pacing still apply. Initial category pages precede
their continuation pages, and an empty category does not stop the other categories. Every
category's followed pages together stay within the configured ceiling (a test checks
`wrangler.jsonc`): the staged finalizer treats a frontier truncated by the ceiling as unreliable
coverage, so a catalog deeper than the ceiling would otherwise defer stale-listing aging on every
run. A lower ceiling still truncates and fails closed. Coverage stays
**partial**, including when all observed links end: neither omitted goods nor a truncated category
can deactivate stored inventory. The small home-page new-arrivals carousel is not a substitute for
the category feeds. The existing schedule/continuation and inventory-recheck load contracts retain
their ceilings; this changes discovery within that budget, not dispatch frequency or recheck volume.

Cards must explicitly identify `class1=S`. Maker, model, category and selling price come from the
same card; MSRP and buyback quotes are not selling prices. Inquiry-only prices remain unknown.
New source IDs use `goods:<goods-code>` because the seller supplies no verified mapping to the
old numeric IDs. Legacy rows are not merged by model name, and legacy route disappearance is not
sold evidence: inventory rechecks select the new URL prefix only. Existing bounded stale-listing
aging remains subject to its collection-quality guards (including ambiguous empty or truncated pages).
The storefront's explicit empty-category notice is a valid zero-item page, so it does not by itself
prevent aging after an otherwise reliable collection.

Retired legacy routes no longer reach a product page. After deployment, the confirmed-production
maintenance workflow (`apply-manual-category-authority.yml`) runs
`scripts/retire-audiounion-legacy-listings.ts` once per change: active `/ct/detail/used/` rows become
inactive in bounded batches, in-stock rows become `unknown` rather than sold, and other states are
kept. It refuses an unexpectedly large scope, does not merge rows into new goods, and a repeated run
changes nothing; new listings appear only through collection. It is not a migration because a data
statement in every test database's migration replay changes the measured D1 workloads.

Detail availability requires the stored goods code to match the used detail's own code and stock
controls. Warranty, accessories and condition facts come only from its explicit labeled fields and
are read only when the same goods code matches, since rechecks keep facts for ambiguous pages too.
The relay deployment probes a public category and one of its current detail links through the normal
robots-aware PREPARE/FETCH flow, without relying on old D1 URLs.

## e☆イヤホン collection

`e-earphone` reads the public `/collections/recently-used` HTML feed. It shares the normal
11:00/17:00 JST rotation when enabled; current page and pacing limits are its shop-definition defaults.
Coverage is deliberately **partial**: reaching the page ceiling or the end of recent arrivals cannot
deactivate absent listings, and older inventory is not a complete, continuously rechecked snapshot.
The collector makes no product-detail requests and does not retrieve images or seller descriptions.

The adapter scopes manufacturer, title, selling price and collection membership to each product card.
Membership must match both the card's product ID and handle. Seller collection IDs provide category,
known rank and positive availability evidence; unknown/missing IDs stay unknown. The combined
amp/DAC bucket stays corroborative, so it cannot force a headphone-amplifier classification.
Sale prices take
precedence over crossed-out prices. Only recognized trailing store names and the leading used marker
are removed from the model, preserving revisions, bracketed SKUs, bundles and missing-accessory notes.

At the project operator's request on 2026-09-22, production excludes this shop with
`E_EARPHONE_ENABLED=false`. This supersedes the earlier enablement decision; the registry also retains
`defaultEnabled: false`. The adapter, parser fixtures, existing listings, price history, and catalog
remain intact, but retaining them does not authorize or enable further collection. Do not re-enable
without a new explicit operator instruction and confirmation of the consent required by
[the seller's terms, Article 15](https://www.e-earphone.jp/policies/terms-of-service).
Revalidate the current markup, collection IDs and robots policy before any future enablement.
The observed robots policy
allows the feed and ordinary `?page=` pagination but disallows collection `sort_by` URLs; the
adapter follows only the immediate next page and keeps the platform's robots/redirect/body guards.

## SOUNDPIT+ collection

`soundpitplus` (Nagoya, `https://soundpit-plus.com`) is a WordPress shop unrelated to the existing
`soundpit` adapter for `sound-pit.jp`. It starts from the unfiltered `/used-products/` listing and
follows the pages named in that listing's own `?sp_page=` navigation; category filters
(`?sp_category=`) are not crawled. Listing cards carry a name, a post id and the seller's
`product_status` terms but no price, so every card becomes a `/products/<slug>/` detail target and
listing pages parse no products. It joins the shared 11:00/17:00 JST rotation; page and pacing
limits are the shop-definition defaults in `src/crawler/shops/index.ts`.

Coverage is **partial**: a price-less listing page already marks the run's coverage incomplete and
one failed detail fetch cannot prove a sale, so absent listings are never deactivated. The seller
keeps sold products listed with its explicit SOLD term instead, which maps to `sold_out` with an
unknown price when no evidence conflicts. `in_stock` requires USED without SOLD or other status
terms on both the listing card and the detail post, and no negotiating marker in the title or full
price field. Conflicting SOLD evidence or an unknown status term on either page stays `unknown`.
Inquiry-only `ASK` prices stay unknown, and a detail page whose post id differs from its card
yields nothing.

Facts come from the matched post's header title and its labelled `item-price` / `付属品：` /
`元箱：` / `カラー：` paragraphs, never from the neighbouring-product navigation, images or
descriptions. A leading `【委託品】` marker is removed from the title and kept as consignment
metadata. The seller's lead (`<メーカー>の<種別>「<型番>」の中古品です。`) is read only when its
full quoted model matches the title's model component (or its first bundle component), rather than
a different revision sharing a prefix; the words before it are the maker, and the type phrase
becomes `rawCategory` when it is a recognized seller label. Otherwise the broad
AMPLIFIER / PLAYER / SPEAKER / ACCESSORY bucket remains the corroborative raw category; it is
always kept in metadata. The observed robots.txt (2026-11-08) disallows only `/wp-admin/`, and the
site publishes no terms of use beyond its privacy policy.

## ウララカオーディオ collection

`urarakaaudio` (`https://shop.urarakaaudio.com`) is a Color Me Shop storefront whose EUC-JP pages
the transport decodes. It reads only the seller's newest-first AUDIO group listing
(`?mode=grp&gid=2014361&sort=n`); the RECORD group (vinyl) and the category listings are not
crawled. It takes one slot in the shared 17:00 JST pass; page and pacing limits are the
shop-definition defaults in `src/crawler/shops/index.ts`.

The storefront prints SOLD OUT in place of the price and lists every sold product after the
purchasable ones, so purchasable stock is a prefix of the listing, normally one page. Discovery
follows the listing's own next page only while every card on the page is unsold and stops on the
page where SOLD OUT cards begin. Coverage is **complete**, so absent listings are deactivated only
when that prefix is proven: an unsold card after a sold one, a missing or repeated product grid, an
empty page, or a page without a next link whose `全N商品 A-B表示` range does not end the listing
reports uncertain coverage instead, as does reaching the page ceiling.

Cards come only from the main `productlist_lists` grid, not the footer recommendations that repeat
the card markup. A displayed selling price maps to `in_stock` and SOLD OUT to `sold_out` with an
unknown price; a price beside SOLD OUT, an inquiry-only or a zero price stays `unknown`. Leading
markers such as `【未使用】 / ` or `【展示品】 / ` move to `conditionText`; lengths, quantities,
variants and bundles stay in the model. Listing cards carry no category, so bounded detail
enrichment reads a product page only when its `商品ID` matches the listing, and only that product's
own type line (`<p class="product_model">`, e.g. `真空管 プリアンプ（中古）`). After removing the
condition suffix, a trailing quantity and a construction qualifier, the line classifies only
through an exact shared category alias or the shop's reviewed mapping, never keyword inference.
The seller's category tree mixes types (`カートリッジ / アナログ関連`, `DAC / デジタル機器`) and is
not read. The observed robots.txt (2026-12-03) disallows only `/cart/` for all crawlers (named AI
crawlers also exclude `?mode=srh` searches, which are never requested), and the shop's legal notice,
privacy policy and guide pages contain no crawling restriction.

## Optional capabilities

A normal shop does not need either capability. Seller-specific diagnostics and threshold tuning are
registered explicitly at the composition boundary; do not add flat hooks to `ShopAdapter` and do
not branch on a shop key inside the generic crawler or Data Quality evaluator.

```ts
defineShopPlugin(adapter, definition, {
  diagnostics: {
    diagnosePage: (html, page) => diagnoseSellerMarkup(html, page),
  },
  dataQuality: {
    thresholds: {
      inventoryUnknownRate: { warning: 0.1, critical: 0.25 },
    },
  },
});
```

`diagnostics.diagnosePage` may return seller-specific explanatory metadata, but the generic crawl
lifecycle treats that value as opaque. `dataQuality.thresholds` may tune the shared metrics only;
shops must not replace or duplicate the common evaluator. If a new quality concept should apply to
all shops, add it to the platform instead.


### Capability composition

The adapter itself stays universal and minimal. Transport selection, catalog hints, detail evidence,
inventory recheck, diagnostics, Data Quality thresholds, and activity semantics are attached only at
`defineShopPlugin(...)` in the composition root. A normal shop must not add a new optional field to
`ShopAdapter`.
