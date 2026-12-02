import "dotenv/config";
import { load } from "cheerio";
import express from "express";
import { cachedMenuSearch, searchMeals, searchMenus } from "./menuCache.js";

const app = express();
const blockedHostnames = new Set(["localhost", "0.0.0.0", "127.0.0.1", "::1"]);
const menuLinkPattern =
  /\b(menu|food|dining|dinner|lunch|brunch|breakfast|eat|drink|order|casse-cro[uû]te|carte|le\s+déjeuner|le\s+dejeuner|le\s+dîner|le\s+diner)\b/i;

function validExternalUrl(value) {
  try {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !blockedHostnames.has(url.hostname.toLowerCase()) &&
      !url.hostname.endsWith(".local")
    );
  } catch {
    return false;
  }
}

// Node's fetch only says "fetch failed". Name the site and the reason instead,
// and retry once when a connection drops.
const RETRYABLE_NETWORK_ERROR =
  /ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT/;

async function fetchOrExplain(url, { timeoutMs, label, ...options }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      const code = error.cause?.code || error.cause?.name || "";
      if (attempt === 1 && RETRYABLE_NETWORK_ERROR.test(code)) continue;
      const host = new URL(url).hostname;
      throw new Error(
        error.name === "TimeoutError"
          ? `${label} (${host}) took too long to respond.`
          : `Couldn't reach ${label} (${host})${code ? `: ${code}` : ""}.`,
      );
    }
  }
}

async function fetchPage(url, redirectsLeft = 5) {
  if (!validExternalUrl(url))
    throw new Error("The selected website is not a valid public URL.");
  const response = await fetchOrExplain(url, {
    headers: { "User-Agent": "ShowMeTheMenu/1.0 (+menu discovery)" },
    redirect: "manual",
    timeoutMs: 10_000,
    label: "the restaurant website",
  });

  if ([301, 302, 303, 307, 308].includes(response.status)) {
    if (redirectsLeft <= 0) throw new Error("The restaurant website redirects too many times.");
    return fetchPage(
      new URL(response.headers.get("location"), url).toString(),
      redirectsLeft - 1,
    );
  }
  if (!response.ok)
    throw new Error(`The restaurant website returned ${response.status}.`);
  if (!(response.headers.get("content-type") || "").includes("text/html")) {
    throw new Error("This menu is not an HTML page.");
  }
  return { url: response.url, html: await response.text() };
}

function visibleText($, selector) {
  const node = $(selector).first().clone();
  node.find("script, style, noscript, svg, nav, header, footer, form").remove();
  return node.text().replace(/\s+/g, " ").trim().slice(0, 12_000);
}

function menuLinks(pageUrl, html) {
  const $ = load(html);
  const links = new Map();
  const origin = new URL(pageUrl).origin;
  $("a[href]").each((_, element) => {
    const anchor = $(element);
    if (!menuLinkPattern.test(`${anchor.text()} ${anchor.attr("href")}`))
      return;
    try {
      const url = new URL(anchor.attr("href"), pageUrl);
      const label = anchor.text().replace(/\s+/g, " ").trim();
      if (
        url.origin === origin &&
        validExternalUrl(url.toString()) &&
        !links.has(url.toString())
      ) {
        links.set(url.toString(), label || "View menu");
      }
    } catch {
      /* Ignore malformed links. */
    }
  });

  // Older sites navigate with image maps, onclick handlers or JavaScript
  // (e.g. location.href='menu.html') instead of plain <a href> links.
  $("area[href]").each((_, element) => {
    try {
      const area = $(element);
      const url = new URL(area.attr("href"), pageUrl);
      const label = (area.attr("alt") || area.attr("title") || "").trim();
      if (
        url.origin === origin &&
        menuLinkPattern.test(`${label} ${url.pathname}`) &&
        !links.has(url.toString())
      ) {
        links.set(url.toString(), label || "View menu");
      }
    } catch {
      /* Ignore malformed image-map links. */
    }
  });
  const scriptedPagePattern =
    /['"]([^'"\s<>]*(?:menu|dinner|lunch|brunch|food|carte)[^'"\s<>]*\.(?:html?|php|aspx?))['"]/gi;
  for (const match of html.matchAll(scriptedPagePattern)) {
    try {
      const url = new URL(match[1], pageUrl);
      if (url.origin === origin && !links.has(url.toString())) {
        links.set(url.toString(), "View menu");
      }
    } catch {
      /* Ignore malformed scripted links. */
    }
  }

  return [...links].map(([url, label]) => ({ url, label }));
}

// ---------- Restaurants with several locations ----------

// Above this many, it's a chain: skip the picker and search as usual.
const MAX_LOCATION_CHOICES = 10;
const LOCATION_SECTION = "(?:locations?|restaurants|our-restaurants|visit(?:-us)?|find-us|stores)";
const LOCATION_INDEX_PATH = new RegExp(`^/${LOCATION_SECTION}/?$`, "i");
const LOCATION_PAGE_PATH = new RegExp(`^/${LOCATION_SECTION}/[^/]+/?$`, "i");
const GENERIC_LINK_TEXT = /^(?:view|learn|more|details|see|menu|directions|order|visit|book|reserve)\b/i;

const siteHost = (value) => new URL(value).hostname.toLowerCase().replace(/^www\./, "");

function slugLabel(url) {
  const slug = new URL(url).pathname.replace(/\/$/, "").split("/").pop() || "";
  return decodeURIComponent(slug)
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

// Links like /locations/queen-anne on the same site, plus the /locations
// index page if there is one.
function locationLinksOnPage(pageUrl, html) {
  const $ = load(html);
  const host = siteHost(pageUrl);
  const found = new Map();
  let indexUrl = null;

  $("a[href]").each((_, element) => {
    try {
      const url = new URL($(element).attr("href"), pageUrl);
      url.hash = "";
      url.search = "";
      if (!["http:", "https:"].includes(url.protocol) || siteHost(url) !== host) return;
      if (LOCATION_INDEX_PATH.test(url.pathname)) {
        indexUrl ||= url.toString();
        return;
      }
      if (!LOCATION_PAGE_PATH.test(url.pathname)) return;
      const key = url.pathname.replace(/\/$/, "").toLowerCase();
      const text = $(element).text().replace(/\s+/g, " ").trim();
      const label = text && !GENERIC_LINK_TEXT.test(text) && text.length <= 60 ? text : "";
      const existing = found.get(key);
      if (!existing || (!existing.label && label)) found.set(key, { url: url.toString(), label });
    } catch {
      /* Ignore malformed links. */
    }
  });

  return { indexUrl, locations: [...found.values()] };
}

async function findLocationPages(homePage) {
  let { indexUrl, locations } = locationLinksOnPage(homePage.url, homePage.html);
  if (locations.length < 2 && indexUrl) {
    try {
      const index = await fetchPage(indexUrl);
      locations = locationLinksOnPage(index.url, index.html).locations;
    } catch {
      /* No index page; keep what the homepage had. */
    }
  }
  return locations.map(({ url, label }) => ({ url, label: label || slugLabel(url) }));
}

// ---------- Menu widgets hosted by other companies ----------

// Menu services whose embed scripts load the menu from their own servers.
// Their files are read even though they're on another site.
// iMenuPro: a loader on imenupro.com plus one file per menu on Amazon S3,
// e.g. https://s3.amazonaws.com/menupro/imp_<account>/<menu>.js
function isMenuWidgetUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return (
      /(?:^|\.)imenupro\.com$/.test(host) ||
      host === "menupro.s3.amazonaws.com" ||
      (host === "s3.amazonaws.com" && url.pathname.startsWith("/menupro/"))
    );
  } catch {
    return false;
  }
}

// Widget data files named anywhere in a page or script.
const WIDGET_FILE_PATTERN =
  /(?:https?:)?\/\/(?:[\w-]+\.)*(?:imenupro\.com|s3\.amazonaws\.com\/menupro|menupro\.s3\.amazonaws\.com)\/[^'"\s<>()\\]+?\.(?:js|json)(?:\?[^'"\s<>()\\]*)?(?=['"\s<>()\\]|$)/gi;

function widgetFileUrls(text, baseUrl) {
  const urls = [];
  for (const match of text.matchAll(WIDGET_FILE_PATTERN)) {
    try {
      urls.push(new URL(match[0], baseUrl).toString());
    } catch {
      /* Ignore malformed widget URLs. */
    }
  }
  return urls;
}

function menuWidgetUrls(pageUrl, html) {
  const $ = load(html);
  const urls = new Set();
  $("script[src], iframe[src]").each((_, element) => {
    try {
      const url = new URL($(element).attr("src"), pageUrl).toString();
      if (isMenuWidgetUrl(url) && validExternalUrl(url)) urls.add(url);
    } catch {
      /* Ignore malformed widget URLs. */
    }
  });
  widgetFileUrls(html, pageUrl).forEach((url) => urls.add(url));
  return [...urls].slice(0, 6);
}

// Menu text inside a widget file. iMenuPro keeps the menu as escaped HTML in
// a JavaScript string; unescape it and strip the tags.
function widgetPlainText(source) {
  const unescaped = source
    .replace(/\\\r?\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\(['"/])/g, "$1");
  // A space before each tag keeps "Fries</span><span>3.00" from becoming
  // "Fries3.00", where the price can't be found.
  const text = load(`<div>${unescaped.replace(/</g, " <")}</div>`)
    .text()
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n");
  const prices = [...text.matchAll(pricePattern)];
  if (prices.length < 3) return null;
  const start = Math.max(0, prices[0].index - 4_000);
  const end = Math.min(text.length, prices[prices.length - 1].index + 2_000);
  return text.slice(start, end).slice(0, 30_000);
}

// Text, images and the files read, from a page's menu widgets (if any).
// Follows widget files that load other widget files, up to six in all.
async function menuWidgetContent(pageUrl, html) {
  const queue = menuWidgetUrls(pageUrl, html);
  const fetched = [];
  const texts = [];
  const images = new Set();

  while (queue.length && fetched.length < 6) {
    const url = queue.shift();
    if (fetched.includes(url)) continue;
    fetched.push(url);
    // S3 often serves these without a JavaScript content type, so accept any.
    const source = await fetchTextFile(url, { anyType: true });
    if (!source) continue;

    widgetFileUrls(source, url)
      .filter((next) => !fetched.includes(next) && !queue.includes(next))
      .forEach((next) => queue.push(next));

    const text = widgetPlainText(source);
    if (text) texts.push(text);

    for (const match of source.matchAll(
      /(?:https?:)?\/\/[^'"()\s<>\\]+\.(?:jpe?g|png|webp)(?:\?[^'"()\s<>\\]*)?/gi,
    )) {
      try {
        const image = new URL(match[0], url).toString();
        if (!/logo|icon|favicon|sprite|powered-by|badge/i.test(image)) images.add(image);
      } catch {
        /* Ignore malformed image URLs. */
      }
    }
  }

  return {
    files: fetched,
    text: texts.join("\n\n").slice(0, 30_000) || null,
    images: [...images].slice(0, 8),
  };
}

function menuCandidates(pageUrl, html) {
  const links = menuLinks(pageUrl, html).map((link) => link.url);

  const conventionalMenuPaths = [
    "/menu",
    "/dinner-menu",
    "/dinner",
    "/food",
    "/menu.html",
    "/menu.htm",
    "/menus",
    "/dinner.html",
  ].map((path) => new URL(path, pageUrl).toString());

  return [...new Set([...links, ...conventionalMenuPaths, pageUrl])].slice(
    0,
    14,
  );
}

function menuPagePriority(url) {
  const path = new URL(url).pathname.toLowerCase();
  if (/dinner|diner|déjeuner|dejeuner/.test(path)) return 0;
  if (/menu|food|eat/.test(path)) return 1;
  if (/lunch|brunch|breakfast/.test(path)) return 2;
  if (/drink|cocktail|wine|bar/.test(path)) return 10;
  return 5;
}

function isBeverageMenuUrl(url) {
  if (!url) return false;
  const path = new URL(url).pathname.toLowerCase();
  return /drink|cocktail|wine|bar|beverage/.test(path);
}

function pdfMenuCandidates(pageUrl, html) {
  const $ = load(html);
  const links = new Set();

  $("a[href], iframe[src], embed[src], object[data]").each((_, element) => {
    try {
      const source =
        $(element).attr("href") ||
        $(element).attr("src") ||
        $(element).attr("data");
      const url = new URL(source, pageUrl);
      if (
        validExternalUrl(url.toString()) &&
        url.pathname.toLowerCase().endsWith(".pdf")
      ) {
        links.add(url.toString());
      }
    } catch {
      /* Ignore malformed PDF links. */
    }
  });

  return [...links].slice(0, 4);
}

function squareMenuUrl(pageUrl, html) {
  const $ = load(html);
  let foundUrl = null;

  $("a[href]").each((_, element) => {
    if (foundUrl) return;
    try {
      const url = new URL($(element).attr("href"), pageUrl);
      const label = `${$(element).text()} ${url.pathname}`;
      if (url.hostname.endsWith(".square.site") && menuLinkPattern.test(label))
        foundUrl = url.toString();
    } catch {
      /* Ignore malformed Square links. */
    }
  });

  return foundUrl;
}

function toastMenuUrl(pageUrl, html) {
  const $ = load(html);
  let foundUrl = null;

  $("a[href]").each((_, element) => {
    if (foundUrl) return;
    try {
      const url = new URL($(element).attr("href"), pageUrl);
      // Toast pages that aren't menus: reservations ("Reserve a Table" →
      // tables.toasttab.com/.../findTime), gift cards (/giftcards, and
      // /findcard for "Gift Card Lookup"), rewards and sign-ups.
      const notAMenu =
        /^(?:tables|reservations?|giftcards?|pos|central)\./i.test(url.hostname) ||
        /\/(?:findtime|reservations?|e?giftcards?|findcard|gift-?cards?|jobs|careers)\b/i.test(
          url.pathname,
        ) ||
        // Also "rewardsSignup", "marketing-signup" and the like.
        /\/(?:rewards|loyalty|marketing|signup)/i.test(url.pathname);
      if (
        !notAMenu &&
        (url.hostname === "order.toasttab.com" ||
          url.hostname.endsWith(".toasttab.com"))
      ) {
        foundUrl = url.toString();
      }
    } catch {
      /* Ignore malformed Toast links. */
    }
  });

  return foundUrl;
}

async function extractPdfText(url) {
  if (!validExternalUrl(url)) return null;
  const response = await fetch(url, {
    headers: { "User-Agent": "ShowMeTheMenu/1.0 (+menu discovery)" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) return null;

  const file = Buffer.from(await response.arrayBuffer());
  if (file.length === 0 || file.length > 15 * 1024 * 1024) return null;

  // Load PDF parsing only when a PDF is actually found. This keeps the
  // serverless function's startup path small and compatible with Vercel.
  const { PDFParse } = await import("pdf-parse");
  const parser = new PDFParse({ data: file });
  try {
    const result = await parser.getText();
    return result.text.replace(/\s+/g, " ").trim().slice(0, 20_000) || null;
  } finally {
    await parser.destroy();
  }
}

function extractMenuText(html) {
  const $ = load(html);
  // Prefer a deliberate menu anchor before generic class names. Many sites use
  // classes such as "main-menu" for their navigation, which is not menu content.
  const exactMenuSection = $("#menu, [data-menu]")
    .filter((_, element) => $(element).text().trim().length > 80)
    .first();
  const genericMenuSections = $('[id*="menu" i], [class*="menu" i]')
    .filter((_, element) => $(element).text().trim().length > 80)
    .toArray()
    .sort((first, second) => $(second).text().length - $(first).text().length);
  const menuSection = exactMenuSection.length
    ? exactMenuSection
    : $(genericMenuSections[0]);
  let text = visibleText($, menuSection.length ? menuSection : "main, body");
  // Some site builders (e.g. Squarespace tabbed menus) split a menu over
  // several blocks, so the block picked above can hold only the first section
  // ("Small Plates"). When it has few prices and the page has at least twice
  // as many, read the page's main content instead.
  if (menuSection.length) {
    const countPrices = (value) => [...value.matchAll(pricePattern)].length;
    const sectionPrices = countPrices(text);
    const pageText = visibleText($, "main, body");
    if (sectionPrices < 15 && countPrices(pageText) >= Math.max(2 * sectionPrices, 6)) {
      text = pageText;
    }
  }
  return text.length >= 80 ? text : null;
}

function responseOutputText(data) {
  return (data.output || [])
    .flatMap((item) => item.content || [])
    .filter((item) => item.type === "output_text")
    .map((item) => item.text)
    .join("");
}

async function openaiResponse(body) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey)
    throw new Error(
      "OpenAI search is not configured. Add OPENAI_API_KEY to .env.",
    );

  const response = await fetchOrExplain("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    // Reading menu images takes longer than plain text.
    timeoutMs: 60_000,
    label: "OpenAI",
    body: JSON.stringify({
      model: process.env.OPENAI_SEARCH_MODEL || "gpt-5.4-mini",
      ...body,
    }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      data?.error?.message || "OpenAI request could not be completed.",
    );
  return data;
}

async function findOfficialWebsite(restaurant, location) {
  const data = await openaiResponse({
    tools: [{ type: "web_search" }],
    input: `Find the official website for the restaurant named "${restaurant}" in "${location}". Use web search. Do not return directory, review, delivery, social-media, reservation, or map URLs. Return null if you cannot identify the official restaurant website.`,
    text: {
      format: {
        type: "json_schema",
        name: "official_restaurant_website",
        strict: true,
        schema: {
          type: "object",
          properties: { officialWebsite: { type: ["string", "null"] } },
          required: ["officialWebsite"],
          additionalProperties: false,
        },
      },
    },
  });

  try {
    const officialWebsite = JSON.parse(
      responseOutputText(data),
    ).officialWebsite;
    return validExternalUrl(officialWebsite) ? officialWebsite : null;
  } catch {
    throw new Error("OpenAI web search returned an invalid website result.");
  }
}

const DIETARY_TAGS = [
  "gluten_free",
  "vegan",
  "vegetarian",
  "dairy_free",
  "nut_free",
];

const MENU_FORMAT = {
  type: "json_schema",
  name: "restaurant_menu",
  strict: true,
  schema: {
    type: "object",
    properties: {
      sections: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  price: { type: "string" },
                  description: { type: "string" },
                  dietary: {
                    type: "array",
                    description:
                      "Dietary labels the menu itself explicitly marks for this item (symbols, abbreviations like GF/V/VG, or words).",
                    items: { type: "string", enum: DIETARY_TAGS },
                  },
                  likelyDietary: {
                    type: "array",
                    description:
                      "Dietary categories this item very likely fits based on its name and listed ingredients, even though the menu does not label it. Leave empty when unsure.",
                    items: { type: "string", enum: DIETARY_TAGS },
                  },
                },
                required: ["name", "price", "description", "dietary", "likelyDietary"],
                additionalProperties: false,
              },
            },
          },
          required: ["title", "items"],
          additionalProperties: false,
        },
      },
    },
    required: ["sections"],
    additionalProperties: false,
  },
};

function menuInstructions(restaurant, source) {
  return `You are preparing a restaurant FOOD menu for display. The following is ${source} from ${restaurant}'s website. Organize its food into menu sections and items. Preserve every item name, price, option, and description exactly where possible. Keep variant pricing (such as Chicken 15; Prawns 18) together in the price field. If this contains both food and beverages, return the food sections only: exclude wine, cocktails, beer, coffee, and other beverage-only sections. Remove navigation, marketing copy, contact details, legal text, and unrelated content. Business hours, opening times, and schedules are never a menu. For each item, put dietary labels the menu explicitly marks (including symbol or abbreviation legends such as GF, V, VG, DF) in "dietary". Put categories the item very likely fits from its listed ingredients, but that the menu does not label, in "likelyDietary"; be conservative and leave it empty when ingredients are unclear (for example, a sauce or batter that may contain gluten or dairy). Never put the same tag in both. If this does not contain an actual food menu (for example, it is only a photo of food or a logo, or it is programming code), return an empty sections array. Never turn source code into menu items.`;
}

async function menuSectionsFromInput(input) {
  const data = await openaiResponse({ input, text: { format: MENU_FORMAT } });
  try {
    const sections = JSON.parse(responseOutputText(data)).sections;
    return Array.isArray(sections) &&
      sections.some((section) => section.items?.length)
      ? sections
      : null;
  } catch {
    return null;
  }
}

async function normalizeMenuText(pageText, restaurant) {
  return menuSectionsFromInput(
    `${menuInstructions(restaurant, "visible text fetched")}\n\nWEBSITE TEXT:\n${pageText}`,
  );
}

// Some restaurant sites publish the menu as scanned images (JPG/PNG, often
// as CSS backgrounds) instead of text or a PDF. Collect those images.
function imageSource($, element) {
  const image = $(element);
  const largestFromSrcset = (image.attr("srcset") || "")
    .split(",")
    .map((entry) => entry.trim().split(/\s+/)[0])
    .filter(Boolean)
    .pop();
  return (
    largestFromSrcset ||
    image.attr("data-src") ||
    image.attr("data-lazy-src") ||
    image.attr("src")
  );
}

function menuImageCandidates(pageUrl, html) {
  const $ = load(html);
  // url → priority (0 = inside the page's menu section, 1 = anywhere else)
  const urls = new Map();
  const add = (value, priority = 1) => {
    if (!value || value.startsWith("data:")) return;
    try {
      const url = fullSizeImageUrl(new URL(value.trim(), pageUrl).toString());
      if (
        validExternalUrl(url) &&
        !/\.svg$|logo|icon|favicon|sprite|spacer|1x1|placeholder|blank\./i.test(
          new URL(url).pathname,
        ) &&
        (!urls.has(url) || urls.get(url) > priority)
      ) {
        urls.set(url, priority);
      }
    } catch {
      /* Ignore malformed image URLs. */
    }
  };

  // Images inside the menu section come first, so hero photos and galleries
  // don't use up the image limit. The section is the #menu anchor target, or
  // the block around a heading like "On the Menu".
  const menuHeadings = $("h1, h2, h3, h4").filter((_, heading) =>
    /\bmenus?\b/i.test($(heading).text()),
  );
  const menuSectionImages = new Set(
    $("#menu, [data-menu]")
      .add(menuHeadings.parent())
      .find("img, input[type=image]")
      .toArray(),
  );

  $("img, input[type=image]").each((_, element) =>
    add(imageSource($, element), menuSectionImages.has(element) ? 0 : 1),
  );
  $("a[href]").each((_, element) => {
    const href = $(element).attr("href") || "";
    if (/\.(jpe?g|png|webp|gif)(\?|$)/i.test(href)) add(href);
  });

  const css = [
    $("style").text(),
    ...$("[style], [background]")
      .map((_, element) => `${$(element).attr("style") || ""} url(${$(element).attr("background") || ""})`)
      .get(),
  ].join(" ");
  for (const match of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
    add(match[1]);
  }

  // Wix lists each picture's file name in page data ("uri":"cf77b4_…~mv2.jpg");
  // the full picture is on static.wixstatic.com/media/.
  if (/wixstatic\.com/.test(html)) {
    for (const match of html.matchAll(/"uri"\s*:\s*"([\w~.-]+\.(?:jpe?g|png|webp))"/gi)) {
      add(`https://static.wixstatic.com/media/${match[1]}`);
    }
  }

  // Catch images referenced only from JavaScript (rollovers, sliders, etc.).
  for (const match of html.matchAll(
    /['"(]([^'"()\s<>]+\.(?:jpe?g|png|webp|gif))(?:\?[^'"()\s<>]*)?['")]/gi,
  )) {
    add(match[1]);
  }

  // The same first 8 images as before (page order), plus up to 4 images from
  // the menu section that those missed.
  const pageOrder = [...urls.keys()].slice(0, 8);
  const extraMenuImages = [...urls]
    .filter(([url, priority]) => priority === 0 && !pageOrder.includes(url))
    .map(([url]) => url)
    .slice(0, 4);
  return [...pageOrder, ...extraMenuImages];
}

// Wix serves resized or blurred copies, e.g.
// static.wixstatic.com/media/<file>/v1/fill/w_49,h_63,blur_2/<file>; the part
// before "/v1/" is the full-size picture. Other images are left as they are.
function fullSizeImageUrl(value) {
  try {
    const url = new URL(value);
    if (url.hostname === "static.wixstatic.com" && url.pathname.includes("/v1/")) {
      return `${url.origin}${url.pathname.slice(0, url.pathname.indexOf("/v1/"))}`;
    }
  } catch {
    /* Leave it as it is. */
  }
  return value;
}

// Download the image ourselves and send it as a data URL, so hotlink
// protection or slow hosts do not stop OpenAI from seeing it.
async function imageAsDataUrl(url) {
  if (!validExternalUrl(url)) return null;
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "ShowMeTheMenu/1.0 (+menu discovery)" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const type = (response.headers.get("content-type") || "").split(";")[0];
    if (!/^image\/(jpeg|png|webp|gif)$/.test(type)) return null;
    const file = Buffer.from(await response.arrayBuffer());
    // Skip tiny decorative images and anything too large to send.
    if (file.length < 15 * 1024 || file.length > 8 * 1024 * 1024) return null;
    return `data:${type};base64,${file.toString("base64")}`;
  } catch {
    return null;
  }
}

// Fetch a same-site script or data file as text (JS, JSON, plain text, HTML).
async function fetchTextFile(url, { anyType = false } = {}) {
  if (!validExternalUrl(url)) return null;
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "ShowMeTheMenu/1.0 (+menu discovery)" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const type = response.headers.get("content-type") || "";
    if (!anyType && !/javascript|json|text\/|ecmascript/.test(type)) return null;
    const text = await response.text();
    return text.length > 3_000_000 ? null : text;
  } catch {
    return null;
  }
}

const pricePattern = /(?:\$|€|£)\s?\d{1,3}(?:[.,]\d{2})?|\b\d{1,3}\.\d{2}\b|market\s+price/gi;

// Keep only the part of a script or data file that looks like menu content,
// so a large JavaScript bundle doesn't crowd the menu out of the prompt.
function menuRelevantText(source) {
  const strings = [...source.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n]){2,}?)\1/g)]
    .map((match) => match[2])
    .filter((value) => /[a-zà-ÿ]{3}|\d/i.test(value));
  // Data files (JSON/HTML/text) are useful as-is; for code, use its strings.
  const text = /^\s*[{[<]/.test(source) || strings.length < 5
    ? source
    : strings.join("\n");
  const prices = [...text.matchAll(pricePattern)];
  if (prices.length < 3) return null;
  const start = Math.max(0, prices[0].index - 4_000);
  const end = Math.min(text.length, prices[prices.length - 1].index + 2_000);
  return text.slice(start, end).slice(0, 30_000);
}

// Menus built with JavaScript: the HTML is an empty shell and the dishes live
// in a same-site script or in a data file that a script loads.
async function scriptedMenuText(pageUrl, html) {
  const $ = load(html);
  const origin = new URL(pageUrl).origin;
  const urls = new Set();
  const add = (value) => {
    if (!value) return;
    try {
      const url = new URL(value, pageUrl);
      if (url.origin === origin && validExternalUrl(url.toString()))
        urls.add(url.toString());
    } catch {
      /* Ignore malformed script URLs. */
    }
  };

  $("script[src]").each((_, element) => add($(element).attr("src")));
  const inlineScripts = $("script:not([src])")
    .map((_, element) => $(element).html() || "")
    .get()
    .join("\n");
  for (const match of inlineScripts.matchAll(
    /['"`]([^'"`\s<>]+\.(?:json|txt|js|html?|xml|csv))(?:\?[^'"`\s<>]*)?['"`]/gi,
  )) {
    if (new URL(match[1], pageUrl).toString() !== pageUrl) add(match[1]);
  }

  const files = [...urls]
    .filter((url) => !/jquery|bootstrap|analytics|gtag|google|polyfill|modernizr/i.test(url))
    .slice(0, 8);
  const parts = [];
  const inlineMenu = menuRelevantText(inlineScripts);
  if (inlineMenu) parts.push(inlineMenu);
  for (const file of files) {
    const source = await fetchTextFile(file);
    const relevant = source && menuRelevantText(source);
    if (relevant) parts.push(relevant);
  }
  return { files, text: parts.join("\n\n").slice(0, 30_000) || null };
}

async function normalizeMenuImages(imageUrls, restaurant) {
  const images = (await Promise.all(imageUrls.map(imageAsDataUrl))).filter(
    Boolean,
  );
  if (!images.length) return null;
  return menuSectionsFromInput([
    {
      role: "user",
      content: [
        {
          type: "input_text",
          text: menuInstructions(restaurant, "a set of images"),
        },
        ...images.map((image_url) => ({
          type: "input_image",
          image_url,
          detail: "high",
        })),
      ],
    },
  ]);
}

function isActualMenu(sections) {
  const titles = sections
    .map((section) => section.title.trim())
    .filter(Boolean);
  const items = sections.flatMap((section) => section.items || []);
  const itemText = items
    .map((item) => `${item.name} ${item.price} ${item.description}`)
    .join(" ");

  // Minified JavaScript can slip through as "dishes"; reject menus that are
  // mostly code.
  // Only patterns menus never use: semicolons, braces and "(GF)"-style
  // brackets are common in real dish descriptions, so they don't count.
  const looksLikeCode = (text) =>
    /\)\s*\{|\bfunction\s*\(|=>|&&|\|\||[!=]==|\breturn\s+[\w!([]|\bvar\s+\w+\s*=|\bundefined\b/.test(
      text,
    );
  const codeItems = items.filter((item) => looksLikeCode(`${item.name} ${item.description}`));
  if (items.length && codeItems.length / items.length >= 0.3) return false;

  return (
    titles.length > 0 &&
    !titles.every((title) => /\b(hours?|schedule)\b/i.test(title)) &&
    !(items.length <= 2 && /\b(corkage|privacy|cookie|terms)\b/i.test(itemText))
  );
}

async function findMenuPage(restaurant, officialWebsite, candidateUrls) {
  const data = await openaiResponse({
    tools: [{ type: "web_search" }],
    input: `Find the menu page for ${restaurant}. The official restaurant website is ${officialWebsite}. First choose a menu-tab URL from this list of links found on the official website: ${candidateUrls.join(", ") || "(none found)"}. If no menu-tab URL is available, search only the official website in this exact fallback order: a page titled or clearly serving as "Le Déjeuner", then "Le Dîner", then "Dinner Menu", then "Dinner", then "Food". Return only a URL on the exact same official website domain, or null.`,
    text: {
      format: {
        type: "json_schema",
        name: "restaurant_menu_page",
        strict: true,
        schema: {
          type: "object",
          properties: { menuUrl: { type: ["string", "null"] } },
          required: ["menuUrl"],
          additionalProperties: false,
        },
      },
    },
  });

  try {
    const menuUrl = JSON.parse(responseOutputText(data)).menuUrl;
    if (!validExternalUrl(menuUrl)) return null;
    return new URL(menuUrl).origin === new URL(officialWebsite).origin
      ? menuUrl
      : null;
  } catch {
    return null;
  }
}

// The full live search: find the website, crawl it, and parse the menu.
// Returns the result object, or throws if the search can't run.
async function runMenuSearch(
  restaurant,
  location,
  { debug: debugMode = false, locationPage = null, locationName = null } = {},
) {
    const officialWebsite = await findOfficialWebsite(restaurant, location);
    if (!officialWebsite) throw new Error("No restaurant website was found.");
    // A chosen location page must be on the restaurant's own website.
    if (
      locationPage &&
      (!validExternalUrl(locationPage) || siteHost(locationPage) !== siteHost(officialWebsite))
    ) {
      throw new Error("That location page isn't on the restaurant's website.");
    }
    // With a location chosen, its page takes the homepage's place.
    const homePage = await fetchPage(locationPage || officialWebsite);
    let menuUrl = null;
    let menuSections = null;
    const squareUrl = squareMenuUrl(homePage.url, homePage.html);
    let toastUrl = toastMenuUrl(homePage.url, homePage.html);
    const displayName = locationPage ? `${restaurant} (${locationName})` : restaurant;
    const locationRequest = locationPage
      ? { locationPage, locationName, baseRestaurant: restaurant }
      : null;

    // Several locations, each with its own menu page. The picker is only a
    // fallback: it's offered when the usual search finds no readable menu,
    // so restaurants that already worked are unchanged.
    const locations = locationPage ? [] : await findLocationPages(homePage);
    const offerLocations = locations.length >= 2 && locations.length <= MAX_LOCATION_CHOICES;
    const locationPicker = () => ({
      restaurant,
      officialWebsite: homePage.url,
      menuUrl: null,
      menuSections: null,
      squareMenuUrl: squareUrl,
      toastMenuUrl: toastUrl,
      otherMenus: [],
      locations,
      message: `${restaurant} has ${locations.length} locations. Choose one to see its menu.`,
    });

    // Toast is the restaurant's live ordering menu. Prefer it over short menu
    // teasers or business details copied onto the restaurant's own website:
    // with a Toast link, the homepage isn't read as a menu, but dedicated menu
    // pages (like /menu) still are. If none has a readable menu, the result is
    // the Toast link, as before. (A location page is always read.)
    const toastOnHomepage = Boolean(toastUrl) && !locationPage;

    const debug = debugMode ? [] : null;
    const trace = (entry) => debug?.push(entry);
    trace({ officialWebsite, homePage: homePage.url, locationPage });
    const pdfCandidates = new Set();
    const discoveredMenuLinks = menuLinks(homePage.url, homePage.html);
    let pagesToCheck;
    let selectedMenuUrl = null;
    // Pages to add once the first ones are checked (see below).
    let laterPages = null;

    if (locationPage) {
      // The location page first (its menu is often on it), then its own menu
      // links. Site-wide paths like /menu may belong to another location.
      const withoutHash = (value) => {
        const url = new URL(value);
        url.hash = "";
        return url.toString();
      };
      pagesToCheck = [
        ...new Set([homePage.url, ...discoveredMenuLinks.map((link) => withoutHash(link.url))]),
      ].slice(0, 8);
    } else {
      const candidates = menuCandidates(homePage.url, homePage.html);
      // A homepage often has a short menu teaser. Check dedicated menu pages before it,
      // so a teaser cannot be mistaken for the restaurant's full menu.
      const dedicatedCandidates = candidates
        .filter((url) => url !== homePage.url)
        .sort(
          (first, second) => menuPagePriority(first) - menuPagePriority(second),
        );
      const foodCandidates = dedicatedCandidates.filter(
        (url) => !isBeverageMenuUrl(url),
      );
      const beverageCandidates = dedicatedCandidates.filter(isBeverageMenuUrl);
      pagesToCheck = [...new Set(foodCandidates)];
      // The page OpenAI picks (a web search) is only checked after the food
      // pages above, so it's only looked up when none of them had a menu.
      // Same pages in the same order as before; the search is just skipped
      // when it couldn't change the result.
      laterPages = async () => {
        try {
          selectedMenuUrl = await findMenuPage(restaurant, homePage.url, candidates);
        } catch (error) {
          // Carry on with the remaining pages instead of failing the search.
          trace({ findMenuPageError: error.message });
        }
        const preferredMenuUrl =
          selectedMenuUrl && selectedMenuUrl !== homePage.url
            ? selectedMenuUrl
            : null;
        trace({ selectedMenuUrl });
        return [
          ...new Set(
            [
              !isBeverageMenuUrl(preferredMenuUrl || "") && preferredMenuUrl,
              homePage.url,
              ...beverageCandidates,
              isBeverageMenuUrl(preferredMenuUrl || "") && preferredMenuUrl,
            ].filter(Boolean),
          ),
        ];
      };
    }

    const checked = new Set();
    const usable = (urls) =>
      urls.filter(
        (url) => !checked.has(url) && !(toastOnHomepage && url === homePage.url),
      );
    const queue = usable(pagesToCheck);
    trace({ pagesToCheck: queue, toastOnHomepage });
    while (true) {
      if (!queue.length) {
        if (menuSections || !laterPages) break;
        const more = usable(await laterPages());
        laterPages = null;
        trace({ laterPages: more });
        if (!more.length) break;
        queue.push(...more);
      }
      const candidate = queue.shift();
      checked.add(candidate);
      const step = { candidate };
      trace(step);
      try {
        const page =
          candidate === homePage.url ? homePage : await fetchPage(candidate);
        toastUrl ||= toastMenuUrl(page.url, page.html);
        const pagePdfCandidates = pdfMenuCandidates(page.url, page.html);
        pagePdfCandidates.forEach((url) => pdfCandidates.add(url));
        // Drinks PDFs (e.g. WineNov25.pdf) aren't read ahead of the page's own
        // text; they're still tried at the very end if nothing else works.
        for (const pdfUrl of pagePdfCandidates.filter((url) => !isBeverageMenuUrl(url))) {
          const pdfText = await extractPdfText(pdfUrl);
          if (!pdfText) continue;
          const sections = await normalizeMenuText(pdfText, restaurant);
          if (sections && isActualMenu(sections)) {
            menuUrl = pdfUrl;
            menuSections = sections;
            break;
          }
        }
        if (menuSections) break;
        const pageText = extractMenuText(page.html);
        step.fetched = page.url;
        step.textLength = pageText?.length || 0;
        step.pdfs = pagePdfCandidates;
        if (pageText) {
          const sections = await normalizeMenuText(pageText, restaurant);
          if (sections && isActualMenu(sections)) {
            menuUrl = page.url;
            menuSections = sections;
            break;
          }
        }
        // Pages other than the homepage (a chosen location page counts) get the
        // slower checks below. Skipping the homepage keeps hero photos out.
        const deepCheck = Boolean(locationPage) || page.url !== homePage.url;
        // Menu services such as iMenuPro insert the menu with their own script.
        const widget = deepCheck
          ? await menuWidgetContent(page.url, page.html)
          : { files: [], text: null, images: [] };
        step.widgetFiles = widget.files;
        step.widgetImages = widget.images;
        step.widgetTextLength = widget.text?.length || 0;
        if (widget.text) {
          const sections = await normalizeMenuText(widget.text, restaurant);
          step.widgetSections = sections?.length || 0;
          if (sections && isActualMenu(sections)) {
            menuUrl = page.url;
            menuSections = sections;
            break;
          }
        }
        // No usable text or PDF: the menu may be built by JavaScript from a
        // script or data file on the same site.
        if (deepCheck) {
          const scripted = await scriptedMenuText(page.url, page.html);
          step.scripts = scripted.files;
          step.scriptTextLength = scripted.text?.length || 0;
          if (scripted.text) {
            const sections = await normalizeMenuText(scripted.text, restaurant);
            step.scriptSections = sections?.length || 0;
            if (sections && isActualMenu(sections)) {
              menuUrl = page.url;
              menuSections = sections;
              break;
            }
          }
        }
        // Still nothing: the menu may be published as images.
        if (deepCheck) {
          // The page's own images first (as before), then any from a menu widget.
          const imageUrls = [
            ...new Set([...menuImageCandidates(page.url, page.html), ...widget.images]),
          ].slice(0, 16);
          step.images = imageUrls;
          if (imageUrls.length) {
            const sections = await normalizeMenuImages(imageUrls, restaurant);
            step.imageSections = sections?.length || 0;
            if (sections && isActualMenu(sections)) {
              menuUrl = page.url;
              menuSections = sections;
              break;
            }
          }
        }
      } catch (error) {
        step.error = error.message;
        /* Try the next menu page. */
      }
    }

    if (!menuSections) {
      // Food PDFs first, drinks PDFs last.
      const orderedPdfs = [...pdfCandidates].sort(
        (first, second) => Number(isBeverageMenuUrl(first)) - Number(isBeverageMenuUrl(second)),
      );
      for (const pdfUrl of orderedPdfs) {
        try {
          const pdfText = await extractPdfText(pdfUrl);
          if (!pdfText) continue;
          const sections = await normalizeMenuText(pdfText, restaurant);
          if (sections && isActualMenu(sections)) {
            menuUrl = pdfUrl;
            menuSections = sections;
            break;
          }
        } catch {
          /* Try the next linked PDF. */
        }
      }
    }

    if (!menuSections && offerLocations) return locationPicker();

    return {
      restaurant: displayName,
      ...(locationRequest ? { locationRequest } : {}),
      officialWebsite: homePage.url,
      menuUrl,
      menuSections,
      squareMenuUrl: squareUrl,
      toastMenuUrl: toastUrl,
      otherMenus:
        menuSections && discoveredMenuLinks.length > 1
          ? discoveredMenuLinks
              .filter(
                (link) => link.url !== menuUrl && link.url !== homePage.url,
              )
              .slice(0, 5)
          : [],
      ...(debug ? { debug } : {}),
      message: menuSections
        ? null
        : toastOnHomepage
          ? "Toast menu found for this restaurant."
          : squareUrl
          ? "Square menu found for this restaurant."
          : toastUrl
            ? "Toast menu found for this restaurant."
            : "A readable HTML, PDF, or image menu was not found on the restaurant website.",
    };
}

// Runs a live search. A location search crawls that location's page, using
// the plain restaurant name to confirm the official website.
function menuSearchRunner(name, place, options = {}) {
  return options.locationPage
    ? runMenuSearch(options.baseRestaurant || name, place, options)
    : runMenuSearch(name, place, { debug: options.debug });
}

app.get("/api/menu-search", async (request, response) => {
  const restaurant = String(request.query.restaurant || "").trim();
  const location = String(request.query.location || "").trim();
  if (!restaurant || !location)
    return response
      .status(400)
      .json({ error: "Enter both a restaurant and city, state, or country." });

  // Set when someone picks one of a restaurant's locations.
  const locationPage = String(request.query.locationPage || "").trim();
  const locationName =
    String(request.query.locationName || "").trim().slice(0, 80) || "Selected location";
  const options = locationPage
    ? { locationPage, locationName, baseRestaurant: restaurant }
    : {};
  // Each location is cached as its own restaurant, e.g. "Taylor Shellfish (Queen Anne)",
  // so it also shows that way in meal search.
  const name = locationPage ? `${restaurant} (${locationName})` : restaurant;

  try {
    // ?debug=1 skips the cache so you can trace a live crawl.
    const data = request.query.debug
      ? await menuSearchRunner(name, location, { ...options, debug: true })
      : await cachedMenuSearch(name, location, menuSearchRunner, options);
    response.json(data);
  } catch (error) {
    response
      .status(502)
      .json({ error: error.message || "Menu search failed." });
  }
});

// "Search for a meal" tab: searches dishes already saved in the menu cache,
// e.g. ?q=burger under $20&location=Austin, Texas, United States.
// Restaurants come back most-searched first.
app.get("/api/meal-search", async (request, response) => {
  const q = String(request.query.q || "").trim();
  const location = String(request.query.location || "").trim();
  if (!q || !location)
    return response
      .status(400)
      .json({ error: "Enter both a meal and a city, state, or country." });
  if (q.length > 200 || location.length > 200)
    return response.status(400).json({ error: "Keep the search under 200 characters." });

  try {
    response.json(await searchMeals(q, { location }));
  } catch (error) {
    response.status(502).json({ error: error.message || "Meal search failed." });
  }
});

// Temporary test route for menu-wide search. Only enabled when
// ENABLE_SEARCH_TEST=true, because every call spends an OpenAI request.
app.get("/api/search-test", async (request, response) => {
  if (process.env.ENABLE_SEARCH_TEST !== "true")
    return response.status(404).json({ error: "Not found." });
  const { q, maxPrice, dietary, location, likely } = request.query;
  if (!q) return response.status(400).json({ error: "Add ?q=..." });
  try {
    response.json(
      await searchMenus(String(q), {
        maxPrice: maxPrice ? Number(maxPrice) : undefined,
        dietary: dietary ? String(dietary) : undefined,
        location: location ? String(location) : undefined,
        includeLikely: likely === "true",
      }),
    );
  } catch (error) {
    response.status(500).json({ error: error.message || "Search failed." });
  }
});

export default app;