import { normalizeCategory } from "../../catalog/categories.js";
import type { CategoryEvidenceInput } from "../../catalog/types.js";
import { stripRawTextElements } from "../../html/raw-text.js";
import { availabilityFromSignals } from "../availability.js";
import {
  listingAttribute,
  listingBlocks,
  listingFieldHtml,
  listingFieldText,
} from "../listing-fields.js";
import { cleanText, parseYen, splitManufacturerModel } from "../normalize.js";
import type {
  CrawlPageObject,
  DetailCategoryExtractionInput,
  SellerProduct,
  ShopAdapter,
} from "../types.js";

const SHOP_KEY = "urarakaaudio";
const BASE_URL = "https://shop.urarakaaudio.com";
/** The seller's AUDIO group. Its RECORD group (vinyl) is outside HiFiScout's scope. */
const AUDIO_GROUP_ID = "2014361";
/** Newest first. The storefront lists every SOLD OUT product after all purchasable ones. */
const LISTING_SORT = "n";

/** Leading seller markers such as `【未使用】 / ` are listing context, not part of the name. */
const LEADING_MARKERS_RE = /^((?:【[^【】]{1,20}】\s*)+)(?:[/／]\s*)?/u;
const RESULT_RANGE_RE = /全\s*([0-9][0-9,]*)\s*商品\s*([0-9][0-9,]*)\s*-\s*([0-9][0-9,]*)\s*表示/u;

export interface UrarakaAudioPage extends CrawlPageObject {
  /** 1-based page of the AUDIO group listing. */
  readonly page: number;
}

export function urarakaAudioListingPage(page = 1): UrarakaAudioPage {
  const url = new URL("/", BASE_URL);
  url.searchParams.set("mode", "grp");
  url.searchParams.set("gid", AUDIO_GROUP_ID);
  url.searchParams.set("sort", LISTING_SORT);
  if (page > 1) url.searchParams.set("page", String(page));
  return { url: url.toString(), page };
}

/**
 * The main product grid's cards, or null when the page does not have exactly one grid. The footer's
 * recommendation strip repeats the same card markup under different classes and is never read.
 */
function listingCards(html: string): string[] | null {
  const grids = listingBlocks(stripRawTextElements(html), "ul", "productlist_lists");
  return grids.length === 1 ? listingBlocks(grids[0], "li", "productlist_list") : null;
}

function productIdFromHref(href: string): string | null {
  try {
    const url = new URL(href, `${BASE_URL}/`);
    if (url.origin !== BASE_URL || url.pathname !== "/") return null;
    const pid = url.searchParams.get("pid") || "";
    return /^\d+$/u.test(pid) && [...url.searchParams.keys()].length === 1 ? pid : null;
  } catch {
    return null;
  }
}

/** The card's image and name both link to `?pid=`; a card naming two products is unusable. */
function cardProductId(card: string): string | null {
  const ids = new Set<string>();
  for (const anchor of card.matchAll(/<a\b([^>]*)>/giu)) {
    const id = productIdFromHref(listingAttribute(anchor[1], "href"));
    if (id) ids.add(id);
  }
  return ids.size === 1 ? [...ids][0] : null;
}

/** The storefront prints SOLD OUT in place of the price for every sold product. */
function isSoldCard(card: string): boolean {
  return listingFieldText(card, "item_soldout") !== "";
}

function splitListingMarkers(rawTitle: string): { title: string; markers: string[] } {
  const leading = rawTitle.match(LEADING_MARKERS_RE);
  if (!leading) return { title: rawTitle, markers: [] };
  const markers = [...leading[1].matchAll(/【([^【】]+)】/gu)].map((match) => cleanText(match[1]));
  return { title: cleanText(rawTitle.slice(leading[0].length)), markers };
}

function parseCard(card: string): SellerProduct | null {
  const sourceId = cardProductId(card);
  const rawTitle = listingFieldText(card, "item_name");
  if (!sourceId || !rawTitle) return null;
  const { title, markers } = splitListingMarkers(rawTitle);
  if (!title) return null;

  const soldOut = isSoldCard(card);
  const listedPrice = parseYen(listingFieldText(card, "item_price"));
  const priced = listedPrice != null && listedPrice > 0;
  const { manufacturer, model } = splitManufacturerModel(title, SHOP_KEY);

  return {
    sourceId,
    sourceUrl: `${BASE_URL}/?pid=${sourceId}`,
    title,
    rawManufacturer: manufacturer,
    manufacturer,
    model: model || title,
    // Listing cards carry no category; detail evidence supplies the seller's product type.
    rawCategory: "",
    category: "",
    conditionText: markers.join(" / "),
    priceYen: soldOut || !priced ? null : listedPrice,
    stockStatus: availabilityFromSignals({ soldOut, inStock: priced }),
  };
}

export function parseUrarakaAudioListing(html: string): SellerProduct[] {
  return (listingCards(html) || []).flatMap((card) => parseCard(card) ?? []);
}

function resultRange(html: string): { total: number; last: number } | null {
  const match = cleanText(listingFieldHtml(html, "pagerlist_pos")).match(RESULT_RANGE_RE);
  if (!match) return null;
  return {
    total: Number.parseInt(match[1].replace(/,/g, ""), 10),
    last: Number.parseInt(match[3].replace(/,/g, ""), 10),
  };
}

/** True when the page links to the same AUDIO listing's following page. */
function linksToPage(html: string, page: number): boolean {
  for (const anchor of html.matchAll(/<a\b([^>]*)>/giu)) {
    try {
      const href = listingAttribute(anchor[1], "href").replace(/&amp;/giu, "&");
      const url = new URL(href, `${BASE_URL}/`);
      if (
        url.origin === BASE_URL &&
        url.pathname === "/" &&
        url.searchParams.get("mode") === "grp" &&
        url.searchParams.get("gid") === AUDIO_GROUP_ID &&
        url.searchParams.get("sort") === LISTING_SORT &&
        url.searchParams.get("page") === String(page)
      )
        return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Available products come first, so discovery stops at the first SOLD OUT card. That ordering is
 * the seller's setting, not a guarantee: an unsold card after a sold one makes coverage uncertain
 * instead of leaving later available products unseen and deactivated.
 */
export function discoverUrarakaAudioTargets(
  html: string,
  page: UrarakaAudioPage,
): UrarakaAudioPage[] | null {
  const cards = listingCards(html);
  if (!cards?.length) return null;
  const sold = cards.map(isSoldCard);
  const firstSold = sold.indexOf(true);
  if (firstSold >= 0) return sold.slice(firstSold).every(Boolean) ? [] : null;

  const visible = stripRawTextElements(html);
  if (linksToPage(visible, page.page + 1)) return [urarakaAudioListingPage(page.page + 1)];
  // Without a next link, only the seller's own result range can prove this was the last page.
  const range = resultRange(visible);
  return range && range.total > 0 && range.last === range.total ? [] : null;
}

/**
 * Seller product-type wording without a shared taxonomy alias. Other type lines resolve only through
 * exact shared aliases, never through keyword inference: a `ターンテーブルマット` is not a turntable.
 */
export const URARAKAAUDIO_PRODUCT_TYPE_MAPPING = Object.freeze({
  スピーカーセレクター: "SIG.SELECTOR",
});

// These patterns run on seller text whose whitespace is already collapsed to single spaces. Each
// tries a bounded amount of text at every position, so no line can make them backtrack.
/** The condition suffix the seller appends to a type line, e.g. `プリアンプ（中古）`. */
const TYPE_CONDITION_RE = / ?\((?:中古|新品|未使用|未使用品|未開封|未開封品|展示品|デモ機)\)$/u;
/** One trailing quantity, e.g. `真空管 2本` or `スピーカー ペア`. */
const TYPE_QUANTITY_RE = / ?(?:\d{1,3} ?(?:本|個|台|枚|組|セット)|(?:\d{1,3} ?)?ペア)$/u;
/** A construction qualifier before an exact type, e.g. `真空管 プリアンプ` or `USB D/Aコンバーター`. */
const TYPE_QUALIFIER_RE = /^(?:真空管|管球式|USB|MC|MM|ステレオ|モノラル) ?/u;

function exactTypeCategory(label: string): string | null {
  if (!label) return null;
  const normalized = normalizeCategory({
    rawCategory: label,
    categoryMapping: URARAKAAUDIO_PRODUCT_TYPE_MAPPING,
  });
  return normalized.classificationSource === "shop_mapping" ||
    normalized.classificationSource === "global_alias"
    ? normalized.primaryCategoryId
    : null;
}

function productTypeCategory(line: string): string | null {
  const label = line
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .replace(TYPE_CONDITION_RE, "")
    .replace(TYPE_QUANTITY_RE, "")
    .trim();
  const exact = exactTypeCategory(label);
  if (exact) return exact;
  const unqualified = label.replace(TYPE_QUALIFIER_RE, "").trim();
  return unqualified === label ? null : exactTypeCategory(unqualified);
}

/**
 * The matched product's own type line (`<p class="product_model">`, e.g. `真空管 プリアンプ（中古）`).
 * The seller's category tree mixes types (`カートリッジ / アナログ関連`, `DAC / デジタル機器`) and
 * is not read. The page must show the expected product ID; any other page yields nothing.
 */
export function extractUrarakaAudioDetailCategoryEvidence(
  html: string,
  product: Partial<Pick<DetailCategoryExtractionInput, "sourceId">> = {},
): CategoryEvidenceInput[] {
  const sourceId = cleanText(product.sourceId || "");
  if (!/^\d+$/u.test(sourceId)) return [];
  const area = listingFieldHtml(stripRawTextElements(html), "product_detail_area", "id");
  const shownId = listingFieldText(area, "product_id_uraraka")
    .normalize("NFKC")
    .match(/^商品ID\s*:\s*(\d+)$/u)?.[1];
  if (shownId !== sourceId) return [];

  const evidence: CategoryEvidenceInput[] = [];
  const seen = new Set<string>();
  for (const line of listingFieldHtml(area, "product_model").split(/<br\s*\/?>/iu)) {
    const value = cleanText(line);
    const categoryId = productTypeCategory(value);
    if (!categoryId || seen.has(categoryId)) continue;
    seen.add(categoryId);
    evidence.push({
      categoryIds: [categoryId],
      source: "detail_metadata",
      strength: "authoritative",
      value,
      ruleId: "urarakaaudio.product_type",
    });
  }
  return evidence;
}

export const URARAKAAUDIO_CATEGORY_POLICY = Object.freeze({
  enrichment: Object.freeze({ maxRequestsPerCrawl: 10, cacheHours: 168 }),
});

export const urarakaAudioAdapter = {
  key: SHOP_KEY,
  name: "ウララカオーディオ",
  baseUrl: BASE_URL,
  discovery: {
    // The available products are a complete prefix of the newest-first AUDIO listing; discovery
    // reports uncertainty whenever that prefix cannot be proven, so only then is nothing deactivated.
    coverage: "complete",
    policy: { emptyPage: "stop", itemCountValidation: "coverage", extraPageBudget: 0 },
    *initialTargets() {
      yield urarakaAudioListingPage(1);
    },
    discoverTargets(html, page) {
      return discoverUrarakaAudioTargets(html, page);
    },
  },
  parse(html) {
    return parseUrarakaAudioListing(html);
  },
} satisfies ShopAdapter<UrarakaAudioPage>;
