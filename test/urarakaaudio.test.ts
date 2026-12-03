import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  URARAKAAUDIO_CATEGORY_POLICY,
  extractUrarakaAudioDetailCategoryEvidence,
  parseUrarakaAudioListing,
  urarakaAudioAdapter,
  urarakaAudioListingPage,
} from "../src/crawler/shops/urarakaaudio.js";
import { getShopPlugin } from "../src/crawler/shops/index.js";
import { coverageDecision, discoverPages, initialPageQueue } from "../src/crawler/strategies.js";
import { getShopEnabled, getShopMaxPages, getShopRequestDelayMs } from "../src/config.js";
import { isPathAllowed } from "../src/crawler/robots.js";
import { classifyCategoryEvidence } from "../src/catalog/category-classifier.js";
import { collectListingCategoryEvidence } from "../src/catalog/category-evidence.js";

// Minimal factual markup observed 2026-12-03 (Color Me Shop template, already decoded from EUC-JP
// by the transport): product ids, names and prices only, without seller media or descriptions.
// Cards 900-903 are synthetic counterexamples. The markup stays comment-free so hidden-markup
// tests can wrap it in one valid HTML comment, and inline because every tracked file under
// test/fixtures is part of each load-cost sample profile.
const BASE = "https://shop.urarakaaudio.com";
const NEW_ICON =
  "<img class='new_mark_img2' src='https://img.shop-pro.jp/img/new/icons3.gif' style='border:none;display:inline;margin:0px;padding:0px;width:auto;' />";
const SOLD = '<span class="item_soldout show">SOLD OUT</span>';

const plugin = getShopPlugin("urarakaaudio")!;
const firstPage = urarakaAudioListingPage(1);
const secondPage = urarakaAudioListingPage(2);

function price(yen: string): string {
  return `<span class="item_price show">${yen}円(税込)</span>`;
}

/** The storefront repeats the name, NEW icon included, inside the thumbnail's alt attribute. */
function card(pid: string, name: string, state: string): string {
  return `<li class="col col-sm-4 col-lg-3 productlist_list">
          <a href="?pid=${pid}"><img alt="${name} ${NEW_ICON}" class="show item_img" /></a>
          <a href="?pid=${pid}"><span class="item_name show">${name} ${NEW_ICON}</span></a>
          ${state}
        </li>`;
}

function pager(page: number, next: boolean, range: string): string {
  const nextLink = next
    ? `<a href="?mode=grp&gid=2014361&sort=n&page=${page + 1}" class="btn btn-03">Next &gt;</a>`
    : '<span class="btn btn-03 disabled">Next &gt;</span>';
  return `<div class="pagerlist_sp col-md-12 col-lg-12 col visible-phone">
      <div class="pagerlist_pos">全<span>${range.split(" ")[0]}</span>商品&nbsp;${range.split(" ")[1]}表示</div>
      <ul class="unstyled"><li>${nextLink}</li></ul>
    </div>`;
}

function listingHtml(
  cards: readonly string[],
  { page = 1, next = false, range = "1196 1-40" } = {},
): string {
  return `<html><body>
  <div id="header">
    <a href="${BASE}/?mode=grp&gid=2014361&sort=n">AUDIO</a>
    <a href="${BASE}/?mode=grp&gid=2014363&sort=n">RECORD</a>
    <a href="${BASE}/?mode=cate&cbid=2497247&csid=0&sort=n">Amplifier アンプ</a>
  </div>
  <div id="main" class="main col col-md-9 col-sm-12">
    <h2 class="heading productlist_heading">AUDIO<span class="cate">　オーディオ一覧</span></h2>
    ${pager(page, next, range)}
    <ul class="row unstyled productlist_lists">
      ${cards.join("\n      ")}
    </ul>
  </div>
  <div class="footer_recommend">
    <ul class="footer_lists footer_recommend_lists row unstyled">
      <li class="col col-sm-4 footer_list footer_recommend_list ">
        <a href="?pid=194027128"><span class="item_name show">UESUGI U・BROS-333OTL</span></a>
        <span class="item_price show">1,700,000円(税込)</span>
      </li>
    </ul>
  </div>
</body></html>`;
}

const listing = listingHtml(
  [
    card("194141234", "LUXMAN AS-55", price("48,000")),
    card("194958622", "【未使用】 / VERTERE TECHNO MAT 7.0MM", price("26,000")),
    card("192160381", "Acoustic Revive RCA-1.0PA / 1.0ｍ Pair", price("18,000")),
    card(
      "191432677",
      "Transrotor Rondino Nero FMD / Konstant FMD / （アームレス）",
      price("1,600,000"),
    ),
    card("194141390", "LUXMAN DA-150", SOLD),
    card("194308171", "【展示品】 / TRIODE TRS-34", SOLD),
  ],
  { next: true },
);

test("ウララカオーディオ starts from the newest-first AUDIO group listing", () => {
  assert.equal(firstPage.url, `${BASE}/?mode=grp&gid=2014361&sort=n`);
  assert.equal(secondPage.url, `${BASE}/?mode=grp&gid=2014361&sort=n&page=2`);
  assert.deepEqual(initialPageQueue(urarakaAudioAdapter, 5), [firstPage]);
});

test("ウララカオーディオ parses the main grid's cards, not footer recommendations", () => {
  assert.deepEqual(
    plugin.parse(listing, firstPage).map((product) => product.sourceId),
    ["194141234", "194958622", "192160381", "191432677", "194141390", "194308171"],
  );
  // The adapter's own SellerProduct contract, before platform normalization.
  const products = parseUrarakaAudioListing(listing);
  assert.deepEqual(products[0], {
    sourceId: "194141234",
    sourceUrl: `${BASE}/?pid=194141234`,
    title: "LUXMAN AS-55",
    rawManufacturer: "LUXMAN",
    manufacturer: "LUXMAN",
    model: "AS-55",
    rawCategory: "",
    category: "",
    conditionText: "",
    priceYen: 48000,
    stockStatus: "in_stock",
  });
  assert.deepEqual(products[5], {
    sourceId: "194308171",
    sourceUrl: `${BASE}/?pid=194308171`,
    title: "TRIODE TRS-34",
    rawManufacturer: "TRIODE",
    manufacturer: "TRIODE",
    model: "TRS-34",
    rawCategory: "",
    category: "",
    conditionText: "展示品",
    priceYen: null,
    stockStatus: "sold_out",
  });
});

test("ウララカオーディオ keeps condition markers out of names and keeps model details", () => {
  const products = parseUrarakaAudioListing(listing);
  assert.deepEqual(
    products.map(({ title, manufacturer, model, conditionText }) => ({
      title,
      manufacturer,
      model,
      conditionText,
    })),
    [
      { title: "LUXMAN AS-55", manufacturer: "LUXMAN", model: "AS-55", conditionText: "" },
      {
        title: "VERTERE TECHNO MAT 7.0MM",
        manufacturer: "VERTERE",
        model: "TECHNO MAT 7.0MM",
        conditionText: "未使用",
      },
      {
        title: "Acoustic Revive RCA-1.0PA / 1.0ｍ Pair",
        manufacturer: "Acoustic Revive",
        model: "RCA-1.0PA / 1.0m Pair",
        conditionText: "",
      },
      {
        title: "Transrotor Rondino Nero FMD / Konstant FMD / （アームレス）",
        manufacturer: "Transrotor",
        model: "Rondino Nero FMD / Konstant FMD / （アームレス）",
        conditionText: "",
      },
      { title: "LUXMAN DA-150", manufacturer: "LUXMAN", model: "DA-150", conditionText: "" },
      { title: "TRIODE TRS-34", manufacturer: "TRIODE", model: "TRS-34", conditionText: "展示品" },
    ],
  );
  const [stacked] = parseUrarakaAudioListing(
    listingHtml([card("900", "【未開封】【展示品】 SONY STR-DH190", price("30,000"))]),
  );
  assert.equal(stacked.title, "SONY STR-DH190");
  assert.equal(stacked.conditionText, "未開封 / 展示品");
});

test("ウララカオーディオ maps prices, SOLD OUT and contradictory cards to availability", () => {
  const products = parseUrarakaAudioListing(
    listingHtml([
      card("900", "Example A-1", price("10,000")),
      card("901", "Example A-2", `${price("10,000")}${SOLD}`),
      card("902", "Example A-3", '<span class="item_price show">お問い合わせください</span>'),
      card("903", "Example A-4", price("0")),
      card("904", "Example A-5", SOLD),
    ]),
  );
  assert.deepEqual(
    products.map(({ sourceId, priceYen, stockStatus }) => ({ sourceId, priceYen, stockStatus })),
    [
      { sourceId: "900", priceYen: 10000, stockStatus: "in_stock" },
      // A price beside SOLD OUT is contradictory; the price is not an offer.
      { sourceId: "901", priceYen: null, stockStatus: "unknown" },
      // Neither a selling price nor a sold marker proves availability.
      { sourceId: "902", priceYen: null, stockStatus: "unknown" },
      { sourceId: "903", priceYen: null, stockStatus: "unknown" },
      { sourceId: "904", priceYen: null, stockStatus: "sold_out" },
    ],
  );
});

test("ウララカオーディオ skips cards without one own product id or a name", () => {
  const products = parseUrarakaAudioListing(
    listingHtml([
      card("900", "Example A-1", price("10,000")),
      card("901", "Example A-2", price("10,000")).replace(
        '<a href="?pid=901"><span',
        '<a href="?pid=999"><span',
      ),
      card("902", "Example A-3", price("10,000")).replaceAll(
        "?pid=902",
        "https://example.com/?pid=902",
      ),
      card("903", "Example A-4", price("10,000")).replaceAll("?pid=903", "?pid=903&ca=1"),
      card("904", "", price("10,000")),
    ]),
  );
  assert.deepEqual(
    products.map((product) => product.sourceId),
    ["900"],
  );
});

test("ウララカオーディオ stops discovery where SOLD OUT cards begin", () => {
  // The pager names page 2, but every later card is sold.
  assert.deepEqual(discoverPages(urarakaAudioAdapter, listing, firstPage), []);
  const allAvailable = listingHtml(
    [card("900", "Example A-1", price("10,000")), card("901", "Example A-2", price("10,000"))],
    { next: true },
  );
  assert.deepEqual(discoverPages(urarakaAudioAdapter, allAvailable, firstPage), [secondPage]);
  const secondPageHtml = listingHtml(
    [card("902", "Example A-3", price("10,000")), card("903", "Example A-4", SOLD)],
    { page: 2, next: true, range: "1196 41-80" },
  );
  assert.deepEqual(discoverPages(urarakaAudioAdapter, secondPageHtml, secondPage), []);
});

test("ウララカオーディオ reports uncertain coverage when the sold-last order breaks", () => {
  const unordered = listingHtml(
    [
      card("900", "Example A-1", price("10,000")),
      card("901", "Example A-2", SOLD),
      card("902", "Example A-3", price("10,000")),
    ],
    { next: true },
  );
  assert.equal(discoverPages(urarakaAudioAdapter, unordered, firstPage), null);
  // Products are still recorded; only absent listings stay untouched.
  assert.equal(parseUrarakaAudioListing(unordered).length, 3);
  const unknownAfterSold = listingHtml([
    card("900", "Example A-1", SOLD),
    card("901", "Example A-2", '<span class="item_price show">お問い合わせください</span>'),
  ]);
  assert.equal(discoverPages(urarakaAudioAdapter, unknownAfterSold, firstPage), null);
});

test("ウララカオーディオ ends an all-available listing only on the seller's own last-page range", () => {
  const cards = [card("900", "Example A-1", price("10,000"))];
  assert.deepEqual(
    discoverPages(
      urarakaAudioAdapter,
      listingHtml(cards, { range: "41 41-41", page: 2 }),
      secondPage,
    ),
    [],
  );
  // No next link although the range says more products follow: the pager cannot be trusted.
  assert.equal(
    discoverPages(urarakaAudioAdapter, listingHtml(cards, { range: "1196 1-40" }), firstPage),
    null,
  );
  assert.equal(
    discoverPages(
      urarakaAudioAdapter,
      listingHtml(cards).replace(/<div class="pagerlist_pos">[\s\S]*?<\/div>/u, ""),
      firstPage,
    ),
    null,
  );
});

test("ウララカオーディオ follows only the same AUDIO listing's next page", () => {
  const cards = [card("900", "Example A-1", price("10,000"))];
  const own = "?mode=grp&gid=2014361&sort=n&page=2";
  const html = listingHtml(cards, { next: true });
  for (const href of [
    "?mode=grp&gid=2014363&sort=n&page=2",
    "?mode=grp&gid=2014361&sort=p&page=2",
    "?mode=grp&gid=2014361&sort=n&page=3",
    "?mode=cate&cbid=2497247&csid=0&sort=n&page=2",
    "https://example.com/?mode=grp&gid=2014361&sort=n&page=2",
  ]) {
    assert.equal(
      discoverPages(urarakaAudioAdapter, html.replace(own, href), firstPage),
      null,
      href,
    );
  }
  assert.deepEqual(
    discoverPages(
      urarakaAudioAdapter,
      html.replace(own, "?mode=grp&amp;gid=2014361&amp;sort=n&amp;page=2"),
      firstPage,
    ),
    [secondPage],
  );
});

test("ウララカオーディオ fails closed on hidden, empty or unknown layouts", () => {
  const emptyGrid = listingHtml([]);
  assert.equal(discoverPages(urarakaAudioAdapter, emptyGrid, firstPage), null);
  assert.deepEqual(plugin.parse(emptyGrid, firstPage), []);
  for (const hidden of [`<!--${listing}-->`, `<script>${JSON.stringify(listing)}</script>`]) {
    assert.equal(discoverPages(urarakaAudioAdapter, hidden, firstPage), null);
    assert.deepEqual(plugin.parse(hidden, firstPage), []);
    // A hidden copy cannot add cards or change where discovery stops.
    assert.equal(plugin.parse(`${hidden}${listing}`, firstPage).length, 6);
    assert.deepEqual(discoverPages(urarakaAudioAdapter, `${hidden}${listing}`, firstPage), []);
  }
  assert.equal(discoverPages(urarakaAudioAdapter, "<html>maintenance</html>", firstPage), null);
  // Two main grids are not a layout this adapter knows; neither is read.
  const twoGrids = listing.replace(
    "</body>",
    `${listingHtml([card("900", "Example A-1", price("10,000"))])}</body>`,
  );
  assert.deepEqual(plugin.parse(twoGrids, firstPage), []);
  assert.equal(discoverPages(urarakaAudioAdapter, twoGrids, firstPage), null);
});

function detailHtml(sourceId: string, modelLines: string): string {
  return `<html><body>
  <div class="product_area_right col col-md-5 col-sm-12">
    <ul class="pankuzu_lists inline container">
      <li class="pankuzu_list"><a href="${BASE}/">ホーム</a></li>
      <li class="pankuzu_list">&nbsp;&gt;&nbsp;<a href="?mode=cate&cbid=2497291&csid=4&sort=n">その他</a></li>
    </ul>
    <div id="product_detail_area" class="product_detail_area">
      <div class="product_id_uraraka">商品ID：${sourceId}</div>
      <h2 class="product_name">LUXMAN AS-55</h2>
      <p class="product_model">${modelLines}</p>
      <p class="product_price_area"><span class="product_price">48,000円</span></p>
    </div>
  </div>
  <div class="footer_recommend"><p class="product_model">プリメインアンプ</p></div>
</body></html>`;
}

test("ウララカオーディオ detail evidence is the matched product's own type line", () => {
  const html = detailHtml(
    "194141234",
    "ラックスマン<br>スピーカーセレクター（中古）<br>送料無料<br>保証：初期不良のみ",
  );
  assert.deepEqual(extractUrarakaAudioDetailCategoryEvidence(html, { sourceId: "194141234" }), [
    {
      categoryIds: ["SIG.SELECTOR"],
      source: "detail_metadata",
      strength: "authoritative",
      value: "スピーカーセレクター（中古）",
      ruleId: "urarakaaudio.product_type",
    },
  ]);
  // Another product's page, a missing id field and a hidden copy of the right page yield nothing.
  assert.deepEqual(extractUrarakaAudioDetailCategoryEvidence(html, { sourceId: "194141390" }), []);
  assert.deepEqual(extractUrarakaAudioDetailCategoryEvidence(html, {}), []);
  assert.deepEqual(
    extractUrarakaAudioDetailCategoryEvidence(
      html.replace(/<div class="product_id_uraraka">[^<]*<\/div>/u, ""),
      { sourceId: "194141234" },
    ),
    [],
  );
  assert.deepEqual(
    extractUrarakaAudioDetailCategoryEvidence(
      `<!--${html}-->${detailHtml("194141390", "プリメインアンプ")}`,
      { sourceId: "194141234" },
    ),
    [],
  );
});

test("ウララカオーディオ type lines classify only through exact seller or shared labels", () => {
  const classify = (line: string) =>
    classifyCategoryEvidence(
      extractUrarakaAudioDetailCategoryEvidence(detailHtml("900", line), { sourceId: "900" }),
    ).primaryCategoryId;
  for (const [line, expected] of [
    ["真空管 2本（中古）", "ACC.TUBE"],
    ["ターンテーブル (中古)", "ANA.TURNTABLE"],
    ["カノア・オーディオ<br>プリメインアンプ<br>正規品", "AMP.INTEGRATED"],
    ["上杉研究所<br>真空管 プリアンプ（中古）", "AMP.PRE"],
    ["スピーカー ペア（中古）", "SPK.LOUDSPEAKER"],
    ["デジタルケーブル（中古）", "CAB.DIGITAL"],
    ["USB D/Aコンバーター（中古）", "PRC.DAC"],
    // Keyword inference would call these a turntable and nothing respectively.
    ["ヴァルテレ<br>ターンテーブルマット（中古）<br>保証：なし", "unclassified"],
    ["オーディオPC（中古）<br>正規品<br>送料無料<br>保証：3ヶ月", "unclassified"],
    // Repeated quantity words neither classify nor make the type patterns backtrack.
    [`${Array.from({ length: 40 }, () => "ペア").join(" ")}X`, "unclassified"],
  ] as const) {
    assert.equal(classify(line), expected, line);
  }
  // Two different types on one page stay ambiguous instead of picking one.
  const conflicting = classifyCategoryEvidence(
    extractUrarakaAudioDetailCategoryEvidence(
      detailHtml("900", "プリアンプ（中古）<br>パワーアンプ（中古）"),
      { sourceId: "900" },
    ),
  );
  assert.equal(conflicting.classificationStatus, "unclassified");
  assert.deepEqual(conflicting.candidateCategoryIds.sort(), ["AMP.POWER", "AMP.PRE"]);
});

test("ウララカオーディオ detail evidence resolves a listing that its title cannot", () => {
  const [product] = parseUrarakaAudioListing(listing);
  const listingEvidence = collectListingCategoryEvidence({
    title: product.title,
    manufacturer: product.manufacturer,
  }).evidence;
  assert.equal(classifyCategoryEvidence(listingEvidence).classificationStatus, "unclassified");
  const detailEvidence = extractUrarakaAudioDetailCategoryEvidence(
    detailHtml(product.sourceId, "スピーカーセレクター（中古）"),
    product,
  );
  assert.equal(
    classifyCategoryEvidence([...listingEvidence, ...detailEvidence]).primaryCategoryId,
    "SIG.SELECTOR",
  );
  assert.equal(
    plugin.capabilities.detailCategoryEvidence?.extract,
    extractUrarakaAudioDetailCategoryEvidence,
  );
  assert.deepEqual(plugin.capabilities.catalog?.categoryPolicy, URARAKAAUDIO_CATEGORY_POLICY);
  assert.deepEqual(URARAKAAUDIO_CATEGORY_POLICY.enrichment, {
    maxRequestsPerCrawl: 10,
    cacheHours: 168,
  });
});

test("ウララカオーディオ is enabled daily, bounded, and deactivates only after complete discovery", () => {
  assert.equal(plugin.name, "ウララカオーディオ");
  assert.equal(getShopEnabled({}, plugin.definition), true);
  assert.equal(getShopEnabled({ URARAKAAUDIO_ENABLED: "false" }, plugin.definition), false);
  assert.equal(getShopMaxPages({}, plugin.definition, 40), 5);
  assert.equal(getShopRequestDelayMs({}, plugin.definition, 1200), 2000);
  assert.equal(plugin.definition.defaultIntervalMinutes, 1440);
  assert.equal(plugin.definition.scheduleCron, undefined);
  const signals = { reachedEnd: false, coverageIncomplete: false, queueEmpty: true };
  assert.equal(coverageDecision(urarakaAudioAdapter, signals).deactivateMissing, true);
  assert.equal(
    coverageDecision(urarakaAudioAdapter, { ...signals, coverageIncomplete: true })
      .deactivateMissing,
    false,
  );
  // Observed robots.txt (2026-12-03): `*` excludes only /cart/; named AI crawlers additionally
  // exclude `?mode=srh` searches, which this adapter never requests either.
  const robots = [
    "User-agent: *",
    "Disallow: /cart/",
    "",
    "User-agent: ClaudeBot",
    "User-agent: GPTBot",
    "Disallow: /cart/",
    "Disallow: /*?mode=srh",
    "Disallow: /*&mode=srh",
    "",
  ].join("\n");
  const allAvailable = listingHtml([card("900", "Example A-1", price("10,000"))], { next: true });
  const targets = [
    firstPage.url,
    ...(discoverPages(urarakaAudioAdapter, allAvailable, firstPage) ?? []).map((page) => page.url),
    ...parseUrarakaAudioListing(listing).map((product) => product.sourceUrl),
  ];
  assert.equal(targets.length, 8);
  for (const target of targets) {
    assert.equal(isPathAllowed(robots, target), true, target);
    assert.equal(isPathAllowed(robots, target, "ClaudeBot"), true, target);
  }
  assert.equal(isPathAllowed(robots, `${BASE}/cart/`), false);
});
