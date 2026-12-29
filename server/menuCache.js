import { createClient } from "@supabase/supabase-js";
import { waitUntil } from "@vercel/functions";

const DAY = 24 * 60 * 60 * 1000;
// Meal search hides restaurants whose menu is older than this.
const MEAL_SEARCH_MAX_AGE = 30 * DAY;
const EMBEDDING_MODEL = "text-embedding-3-small"; // 1536 dimensions, must match schema.sql

// Connects to the "show-me-the-restaurant-menu" Supabase project through
// SUPABASE_URL and SUPABASE_SECRET_KEY in .env (and in Vercel).
// Created on first use, so the app still runs (without caching) if the
// Supabase environment variables aren't set yet.
let client;
function supabase() {
  if (client !== undefined) return client;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  client =
    url && key
      ? createClient(url, key, { auth: { persistSession: false } })
      : null;
  if (!client) console.warn("Supabase not configured: menu caching is off.");
  return client;
}

export function cacheKey(restaurant, location) {
  const clean = (s) =>
    String(s ?? "")
      .toLowerCase()
      .trim()
      .replace(/\s+/g, " ");
  return `${clean(restaurant)}|${clean(location)}`;
}

// Popularity tiers: 0–9 searches in 7 days → 7 days, 10–49 → 4 days,
// 50+ → 3 days. Menus are never refreshed more often than every 3 days.
// A search that found no menu is retried after 3 days.
function maxAgeFor(searches, status) {
  if (status === "not_found") return 3 * DAY;
  if (searches >= 50) return 3 * DAY;
  if (searches >= 10) return 4 * DAY;
  return 7 * DAY;
}

async function recentSearchCount(db, key) {
  const since = new Date(Date.now() - 7 * DAY).toISOString();
  const { count } = await db
    .from("search_events")
    .select("*", { count: "exact", head: true })
    .eq("cache_key", key)
    .gte("searched_at", since);
  return count ?? 0;
}

// ---------- Turning a parsed menu into searchable rows ----------

function parsePrices(text) {
  const nums = (String(text ?? "").match(/\d+(?:\.\d{1,2})?/g) || [])
    .map(Number)
    .filter((n) => n > 0 && n < 1000);
  return nums.length
    ? { min: Math.min(...nums), max: Math.max(...nums) }
    : { min: null, max: null };
}

const DIETARY_PATTERNS = {
  gluten_free: /\b(gluten[\s-]?free|gf)\b/i,
  vegan: /\bvegan\b/i,
  vegetarian: /\b(vegetarian|veggie)\b/i,
  dairy_free: /\b(dairy[\s-]?free|df)\b/i,
  nut_free: /\bnut[\s-]?free\b/i,
};

function dietaryTags(...texts) {
  const text = texts.filter(Boolean).join(" ");
  return Object.entries(DIETARY_PATTERNS)
    .filter(([, pattern]) => pattern.test(text))
    .map(([tag]) => tag);
}

// MENU_FORMAT in index.js:
// sections[{ title, items[{ name, price, description, dietary, likelyDietary }] }]
function flattenItems(result) {
  const items = [];
  for (const section of result?.menuSections ?? []) {
    const sectionName = section.title?.trim() || null;
    for (const item of section.items ?? []) {
      if (!item.name?.trim()) continue;
      const { min, max } = parsePrices(item.price);
      // Labeled: what OpenAI saw marked on the menu, plus a keyword check as backup.
      const labeled = [
        ...new Set([
          ...(Array.isArray(item.dietary) ? item.dietary : []),
          ...dietaryTags(item.name, item.description, sectionName),
        ]),
      ];
      // Likely: OpenAI's judgment from ingredients, minus anything already labeled.
      const likely = (
        Array.isArray(item.likelyDietary) ? item.likelyDietary : []
      ).filter((tag) => !labeled.includes(tag));
      items.push({
        section: sectionName,
        name: item.name.trim(),
        description: item.description?.trim() || null,
        price_text: item.price?.trim() || null,
        price_min: min,
        price_max: max,
        dietary: labeled,
        dietary_likely: [...new Set(likely)],
      });
    }
  }
  return items;
}

// ---------- Embeddings ----------

async function embed(texts) {
  if (!texts.length) return [];
  const response = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      data?.error?.message || `Embedding failed: ${response.status}`,
    );
  return data.data.map((d) => d.embedding);
}

function embeddingText(item) {
  return [
    item.name,
    item.description,
    item.section && `Section: ${item.section}`,
    item.dietary.length && `Dietary: ${item.dietary.join(", ")}`,
    item.dietary_likely.length && `Likely: ${item.dietary_likely.join(", ")}`,
  ]
    .filter(Boolean)
    .join(". ");
}

// ---------- Saving ----------

async function saveResult(db, key, restaurant, location, result) {
  const items = flattenItems(result);

  // If embedding fails, still save the menu; it gets vectors on the next refresh.
  try {
    const vectors = await embed(items.map(embeddingText));
    items.forEach((item, i) => {
      item.embedding = vectors[i];
    });
  } catch (error) {
    console.error("Embedding skipped:", error.message);
  }

  // A Toast or Square link counts as a found menu, even without parsed items.
  const found = items.length || result?.toastMenuUrl || result?.squareMenuUrl;

  const { error } = await db.rpc("save_menu", {
    p_cache_key: key,
    p_restaurant: restaurant,
    p_location: location,
    p_result: result,
    p_status: found ? "found" : "not_found",
    p_items: items,
  });
  if (error) console.error("save_menu failed:", error.message);
}

async function clearRefreshing(db, key) {
  await db
    .from("menu_cache")
    .update({ refreshing: false })
    .eq("cache_key", key);
}

// ---------- Main entry point ----------

// options: { locationPage, locationName, baseRestaurant } when someone picked
// one of a restaurant's locations; passed through to runMenuSearch.
export async function cachedMenuSearch(
  restaurant,
  location,
  runMenuSearch,
  options = {},
) {
  const db = supabase();
  if (!db) return runMenuSearch(restaurant, location, options);

  const key = cacheKey(restaurant, location);

  let cached = null;
  let searches = 0;
  try {
    const [{ data, error }, count] = await Promise.all([
      db.from("menu_cache").select("*").eq("cache_key", key).maybeSingle(),
      recentSearchCount(db, key),
      db.from("search_events").insert({ cache_key: key }),
    ]);
    if (error) throw error;
    cached = data;
    searches = count;
  } catch (error) {
    // If Supabase is down, fall back to a live search instead of failing.
    console.error("Cache lookup failed:", error.message);
    return runMenuSearch(restaurant, location, options);
  }

  // Never searched: crawl now, return the result, and save it in the background.
  if (!cached) {
    const result = await runMenuSearch(restaurant, location, options);
    waitUntil(saveResult(db, key, restaurant, location, result));
    return { ...result, cache: "miss" };
  }

  const age = Date.now() - new Date(cached.fetched_at).getTime();
  const fresh = age < maxAgeFor(searches, cached.status);

  // Stale: return the saved menu now and refresh it in the background.
  // A saved location menu refreshes from the same location page, even when
  // it's reopened from meal search without the page in the request.
  if (!fresh && !cached.refreshing) {
    const refreshOptions = options.locationPage
      ? options
      : (cached.result?.locationRequest ?? {});
    await db
      .from("menu_cache")
      .update({ refreshing: true })
      .eq("cache_key", key);
    waitUntil(
      runMenuSearch(restaurant, location, refreshOptions)
        .then((result) => saveResult(db, key, restaurant, location, result))
        .catch(() => clearRefreshing(db, key)),
    );
  }

  return { ...cached.result, cache: fresh ? "hit" : "stale" };
}

// ---------- Menu-wide search (next phase) ----------

// includeLikely: also match items OpenAI judged likely to fit, not just
// items the menu labels. Keep false for allergy-critical searches.
export async function searchMenus(
  query,
  { maxPrice, dietary, location, includeLikely = false, limit = 20 } = {},
) {
  const db = supabase();
  if (!db) throw new Error("Supabase is not configured.");
  const [queryEmbedding] = await embed([query]);
  const { data, error } = await db.rpc("search_menu_items", {
    query_embedding: queryEmbedding,
    max_price: maxPrice ?? null,
    dietary_tag: dietary ?? null,
    location_filter: location ?? null,
    include_likely: includeLikely,
    match_count: limit,
  });
  if (error) throw error;
  return data;
}

// ---------- Meal search: "burger under $20 in Austin" ----------

const PRICE_LIMIT_PATTERNS = [
  /\b(?:under|below|less than|cheaper than|up to|at most|no more than|max(?:imum)?)\s*\$?\s*(\d+(?:\.\d{1,2})?)(?:\s*(?:dollars|bucks))?/i,
  /<=?\s*\$?\s*(\d+(?:\.\d{1,2})?)/,
  /\$\s*(\d+(?:\.\d{1,2})?)\s*(?:or less|or under|and under|max)\b/i,
];
const NOT_A_PLACE = /^(me|here|my area|town|the area)$/i;
const LEADING_FILLER =
  /^(?:i want|i'm craving|im craving|craving|find me|find|show me|looking for|and|or|with|a|an|some|the)\s+/i;
const TRAILING_FILLER = /\s+(?:and|or|with|for|that|is|are)$/i;
const STOP_WORDS = new Set([
  "the",
  "and",
  "with",
  "for",
  "some",
  "any",
  "best",
  "good",
  "great",
  "cheap",
  "food",
  "dish",
  "dishes",
  "meal",
  "meals",
  "place",
  "places",
  "spot",
  "spots",
  "restaurant",
  "restaurants",
  "something",
]);

// Splits a free-text meal search into a dish, a price limit, a place and
// dietary needs. Each part is optional.
export function parseMealQuery(text) {
  let rest = ` ${String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()} `;

  let maxPrice = null;
  for (const pattern of PRICE_LIMIT_PATTERNS) {
    const match = rest.match(pattern);
    if (match) {
      maxPrice = Number(match[1]);
      rest = rest.replace(match[0], " ");
      break;
    }
  }

  const dietary = Object.entries(DIETARY_PATTERNS)
    .filter(([, pattern]) => pattern.test(rest))
    .map(([tag]) => tag);
  for (const tag of dietary) {
    rest = rest.replace(new RegExp(DIETARY_PATTERNS[tag].source, "gi"), " ");
  }

  // Use the last "in / near / around", so "chicken in red sauce in Austin"
  // keeps "chicken in red sauce" as the dish.
  let location = null;
  const placeMatch = rest.match(/^(.*)\b(?:in|near|around)\s+(.+?)[\s.,!?]*$/i);
  if (placeMatch) {
    const place = placeMatch[2].trim();
    if (!NOT_A_PLACE.test(place)) location = place;
    rest = placeMatch[1];
  }

  let dish = rest
    .replace(/[^\p{L}\p{N}'&\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  while (LEADING_FILLER.test(dish)) dish = dish.replace(LEADING_FILLER, "");
  while (TRAILING_FILLER.test(dish)) dish = dish.replace(TRAILING_FILLER, "");

  return { dish, maxPrice, location, dietary };
}

// Each search word with its singular form, so "tacos" also finds "Taco".
function searchTerms(dish) {
  return dish
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 3 && !STOP_WORDS.has(word))
    .map((word) => {
      if (/ies$/.test(word) && word.length > 4)
        return [word, `${word.slice(0, -3)}y`];
      if (/(?:ch|sh|ss|x|z)es$/.test(word)) return [word.slice(0, -2)];
      if (/[^s]s$/.test(word) && word.length > 3) return [word.slice(0, -1)];
      return [word];
    });
}

// A search for an animal food shouldn't return dishes tagged as free of it.
// Meat and seafood rule out vegan and vegetarian dishes; eggs, dairy and honey
// rule out vegan ones. Both labeled and "likely" tags count.
const MEAT_OR_SEAFOOD =
  /\b(?:meats?|meaty|beef|steaks?|pork|chicken|lamb|veal|venison|bison|goat|duck|goose|turkey|quail|rabbit|bacon|hams?|prosciutto|salami|pepperoni|sausages?|chorizo|brisket|ribs?|wings?|carnitas|pastrami|meatballs?|fish|salmon|tuna|cod|halibut|trout|bass|snapper|swordfish|mackerel|anchov(?:y|ies)|sardines?|eel|shrimps?|prawns?|crabs?|lobsters?|oysters?|clams?|mussels?|scallops?|octopus|squid|calamari|caviar|roe|seafood|shellfish)\b/i;
const ANIMAL_PRODUCT =
  /\b(?:eggs?|omelett?es?|frittata|quiche|cheeses?|butter|cream|milk|yogh?urt|honey|mayo|mayonnaise|ricotta|mozzarella|parmesan|burrata|feta|cheddar)\b/i;

// "spicy" in a search is a requirement, not just another word to match:
// the dish must say it's spicy or list something hot. (Horseradish and
// black pepper are sharp, not spicy, so they don't count.)
const SPICY_QUERY = /\bspic(?:y|ier|iest)\b/gi;
const SPICY_DISH =
  /\b(?:spic(?:y|ier|iest)|chil(?:i|e|li)(?:es|s)?|jalape[nñ]os?|habaneros?|serranos?|chipotles?|harissa|sriracha|sambal|gochujang|gochugaru|szechuan|sichuan|mala|nduja|buffalo|arrabbiata|diavola|diavolo|cayenne|piri[- ]?piri|peri[- ]?peri|vindaloo|scotch bonnet|hot sauce|hot honey|red pepper flakes|calabrian|aleppo|jerk|wasabi)\b/i;

// Words on the spicy list that aren't spicy in these phrases: buffalo
// mozzarella is cheese from water buffalo, not buffalo-wing sauce.
const NOT_SPICY =
  /\b(?:water[\s-]+)?buffalo[\s-]+(?:mozzarella|burrata|ricotta|milk|cheese|yogh?urt|stracciatella)\b|\bwater[\s-]+buffalo\b/gi;

function looksSpicy(text) {
  return SPICY_DISH.test(text.replace(NOT_SPICY, " "));
}

function excludedDietTags({ dish, dietary }) {
  const excluded = MEAT_OR_SEAFOOD.test(dish)
    ? ["vegan", "vegetarian"]
    : ANIMAL_PRODUCT.test(dish)
      ? ["vegan"]
      : [];
  // Asking for it outright ("vegan cheese") overrides the rule.
  return excluded.filter((tag) => !dietary.includes(tag));
}

// Phrases where a word doesn't mean the food itself: "vanilla bean" isn't
// beans, "cream cheese" isn't a cheese dish, "rice paper" isn't rice.
// These are removed from a dish's text before that word is checked.
const NOT_THE_FOOD = {
  bean: /\b(?:vanilla|coffee|cocoa|cacao|jelly|espresso)[\s-]+beans?\b/gi,
  // Also "ricotta cheesecake", which would otherwise match through "ricotta".
  cheese: /\bcream[\s-]+cheese\b|\b(?:\p{L}+[\s-]+)?cheesecakes?\b/giu,
  rice: /\brice[\s-]+(?:paper|wine|vinegar|flour|crackers?|noodles?)\b/gi,
  // "Nut-free" and "no nuts" mean the opposite; water chestnuts aren't nuts.
  nut: /\b(?:tree[\s-]+)?nuts?[\s-]*free\b|\b(?:no|without|contains\s+no)\s+(?:tree\s+)?nuts?\b|\bwater[\s-]+chestnuts?\b/gi,
  // A splash of fish sauce, or anchovy in a butter or dressing, doesn't make a
  // fish dish.
  fish: /\bfish[\s-]+sauce\b|\banchov(?:y|ies)[\s-]+(?:butter|dressing|aioli|vinaigrette|sauce|oil|crumbs?|breadcrumbs?)\b/gi,
  seafood:
    /\bfish[\s-]+sauce\b|\boyster[\s-]+(?:sauce|mushrooms?)\b|\bclam[\s-]+juice\b/gi,
  shellfish: /\boyster[\s-]+(?:sauce|mushrooms?)\b|\bclam[\s-]+juice\b/gi,
  oyster: /\boyster[\s-]+(?:sauce|mushrooms?)\b/gi,
  // Savory dishes with dessert words: crab cakes, pot pie, Yorkshire pudding,
  // tomato tart.
  dessert:
    /\b(?:crab|fish|rice|potato|corn|salmon|shrimp|lobster|hoe|johnny|griddle)[\s-]+cakes?\b|\b(?:pot|shepherd'?s|cottage|pork|meat|chicken|steak|beef|fish|chicken[\s-]+pot)[\s-]+pies?\b|\b(?:yorkshire|black|blood)[\s-]+puddings?\b|\b(?:tomato|onion|leek|mushroom|cheese|savou?ry)[\s-]+tarts?\b/gi,
};

// Kinds of a food that count as a match for the general word: a "cheese"
// search also finds feta and cheddar dishes. Add words here to widen a search.
const FOOD_FAMILIES = {
  cheese: [
    "cheddar",
    "feta",
    "mozzarella",
    "burrata",
    "ricotta",
    "parmesan",
    "parmigiano",
    "pecorino",
    "gruyere",
    "gruyère",
    "comte",
    "comté",
    "brie",
    "camembert",
    "gouda",
    "manchego",
    "halloumi",
    "gorgonzola",
    "roquefort",
    "stilton",
    "provolone",
    "fontina",
    "taleggio",
    "mascarpone",
    "chevre",
    "chèvre",
    "queso",
    "cotija",
    "paneer",
    "raclette",
    "emmental",
    "havarti",
    "monterey jack",
    "pepper jack",
    "swiss",
    "american",
    "stracciatella",
    "labneh",
    "boursin",
    "fromage",
  ],
  meat: [
    "beef",
    "steak",
    "pork",
    "lamb",
    "veal",
    "venison",
    "bison",
    "goat",
    "duck",
    "chicken",
    "turkey",
    "bacon",
    "ham",
    "prosciutto",
    "salami",
    "pepperoni",
    "sausage",
    "chorizo",
    "brisket",
    "ribs",
    "short rib",
    "carnitas",
    "pastrami",
    "burger",
    "lardon",
    "guanciale",
    "pancetta",
    "mortadella",
  ],
  fish: [
    "salmon",
    "tuna",
    "cod",
    "halibut",
    "trout",
    "bass",
    "snapper",
    "swordfish",
    "mackerel",
    // Anchovy is left out: on menus it's nearly always a seasoning (Caesar
    // dressing, butters, pizza), not the fish a dish is about.
    "sardine",
    "branzino",
    "sole",
    "hamachi",
    "yellowtail",
    "albacore",
    "black cod",
    "sablefish",
    "rockfish",
    "catfish",
    "tilapia",
    "sea bream",
    "dorade",
    "turbot",
    "monkfish",
    "mahi mahi",
    "mahi",
    "barramundi",
    "flounder",
    "fluke",
    "haddock",
    "pollock",
    "herring",
    "lox",
    "gravlax",
    "ahi",
    "bluefin",
    "arctic char",
    "smelt",
    "eel",
    "unagi",
    "sashimi",
    "crudo",
    "poke",
    "ceviche",
    "fishcake",
    "fish and chips",
  ],
  nut: [
    "almond",
    "walnut",
    "pecan",
    "pistachio",
    "cashew",
    "hazelnut",
    "peanut",
    "macadamia",
    "pine nut",
    "pignoli",
    "brazil nut",
    "chestnut",
    "marcona",
    "nutella",
    "praline",
    "marzipan",
    "frangipane",
    "gianduja",
    "romesco",
    "pesto",
    "satay",
    "dukkah",
  ],
  seafood: [
    "fish",
    "salmon",
    "tuna",
    "cod",
    "halibut",
    "shrimp",
    "prawn",
    "crab",
    "lobster",
    "oyster",
    "clam",
    "mussel",
    "scallop",
    "octopus",
    "squid",
    "calamari",
    "uni",
    "caviar",
    "roe",
    "geoduck",
    "langoustine",
    "crawfish",
  ],
  shellfish: [
    "shrimp",
    "prawn",
    "crab",
    "lobster",
    "oyster",
    "clam",
    "mussel",
    "scallop",
    "geoduck",
    "langoustine",
    "crawfish",
  ],
  pasta: [
    "spaghetti",
    "linguine",
    "fettuccine",
    "tagliatelle",
    "pappardelle",
    "rigatoni",
    "penne",
    "fusilli",
    "orecchiette",
    "bucatini",
    "cavatelli",
    "gnocchi",
    "ravioli",
    "tortellini",
    "lasagna",
    "lasagne",
    "agnolotti",
    "mafaldine",
    "paccheri",
    "macaroni",
    "cacio e pepe",
    "carbonara",
  ],
  noodle: [
    "ramen",
    "udon",
    "soba",
    "pho",
    "pad thai",
    "lo mein",
    "chow mein",
    "glass noodle",
  ],
  dessert: [
    "cake",
    "cheesecake",
    "cupcake",
    "brownie",
    "blondie",
    "cookie",
    "pie",
    "tart",
    "crumble",
    "cobbler",
    "sorbet",
    "sorbetto",
    "gelato",
    "ice cream",
    "sundae",
    "affogato",
    "granita",
    "semifreddo",
    "mousse",
    "pudding",
    "panna cotta",
    "custard",
    "flan",
    "creme brulee",
    "crème brûlée",
    "tiramisu",
    "cannoli",
    "churro",
    "donut",
    "doughnut",
    "beignet",
    "macaron",
    "eclair",
    "éclair",
    "profiterole",
    "souffle",
    "soufflé",
    "parfait",
    "trifle",
    "baklava",
    "mochi",
    "halva",
    "fudge",
  ],
  sandwich: [
    "hero",
    "sub",
    "hoagie",
    "club",
    "panini",
    "grilled cheese",
    "melt",
    "blt",
    "banh mi",
    "po boy",
    "po' boy",
    "cubano",
    "reuben",
    "torta",
  ],
  burger: [
    "cheeseburger",
    "hamburger",
    "smashburger",
    "smash burger",
    "veggie burger",
    "baconburger",
  ],
  mushroom: [
    "shiitake",
    "chanterelle",
    "maitake",
    "oyster mushroom",
    "porcini",
    "morel",
    "cremini",
    "portobello",
    "enoki",
    "truffle",
  ],
};

// Seafood covers every kind of fish and shellfish.
FOOD_FAMILIES.seafood = [
  ...new Set([
    ...FOOD_FAMILIES.seafood,
    ...FOOD_FAMILIES.fish,
    ...FOOD_FAMILIES.shellfish,
    "shellfish",
  ]),
];

// Matches a search word as a whole word, plurals included: "cheese" finds
// "cheeses" but not "cheesecake", "egg" not "eggplant", "pea" not "peach".
// Meatballs still count for "meat". Kinds of the food (FOOD_FAMILIES) count too.
function wordMatcher(variants) {
  const words = [
    ...variants,
    ...variants.flatMap((variant) => FOOD_FAMILIES[variant] ?? []),
  ].map((word) => escapeRegExp(word).replace(/ /g, "[\\s-]+"));
  // Letter-aware edges, so accented words like "comté" match as whole words.
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${words.join("|")})(?:s|es|balls?)?(?![\\p{L}\\p{N}])`,
    "iu",
  );
  const ignore = variants.map((variant) => NOT_THE_FOOD[variant]).find(Boolean);
  // Blank out ignored phrases without moving the rest of the text.
  const clean = (text) =>
    ignore ? text.replace(ignore, (phrase) => " ".repeat(phrase.length)) : text;
  return {
    test: (text) => pattern.test(clean(text)),
    // Word numbers where the food is named: "whole grilled branzino" → [2].
    positions: (text) => {
      const cleaned = clean(text);
      const global = new RegExp(pattern.source, "giu");
      return [...cleaned.matchAll(global)].map(
        (match) => (cleaned.slice(0, match.index).match(/[\p{L}\p{N}]+/gu) ?? []).length,
      );
    },
  };
}

// Words of a search must describe each other, so they have to sit close
// together: "whole fish" finds "whole grilled branzino" but not "whole
// prawns ... anchovy butter". A word met in a one-food section heading
// ("Sandwiches" for "chicken sandwich") counts wherever it is.
const NEAR_WORDS = 4;

function wordsAreNear(matchers, row) {
  const section = isMixedSection(row.section) ? "" : (row.section ?? "");
  const ownText = [row.name, row.description].filter(Boolean).join(" ");
  const lists = matchers
    .filter((matcher) => !(section && matcher.test(section)))
    .map((matcher) => matcher.positions(ownText));
  if (lists.length < 2) return true;
  if (lists.some((list) => !list.length)) return false;
  // Is there one position from each list, all within NEAR_WORDS of each other?
  const tryFrom = (index, low, high) => {
    if (high - low > NEAR_WORDS) return false;
    if (index === lists.length) return true;
    return lists[index].some((at) => tryFrom(index + 1, Math.min(low, at), Math.max(high, at)));
  };
  return lists[0].some((at) => tryFrom(1, at, at));
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const asArray = (value) => (Array.isArray(value) ? value : []);

function hasDietaryTag(row, tag, includeLikely) {
  // Rows without tag arrays can't be checked here; the database already
  // filtered on the first tag.
  if (!Array.isArray(row.dietary)) return true;
  return (
    row.dietary.includes(tag) ||
    (includeLikely && asArray(row.dietary_likely).includes(tag))
  );
}

// Add-ons and modifiers: "Add Bacon", "Add-on Avocado", "+ Fried Egg",
// "Side of Ranch", "Extra Cheese", "Substitute Fries", "Make it a Double",
// "Upgrade to Truffle Fries". "Extra Large Pizza" and "Italian Sub" stay.
const ADD_ON_NAME =
  /^\s*(?:\+|add\b|add[\s-]*ons?\b|side\s+of\b|substitute\b|sub\s+(?:in|for|out)\b|swap\b|upgrade\b|make\s+it\b|extra\s+(?!large|long|tall|thick|crispy|spicy|hot\b))/i;
// Whole sections that hold only extras ("Add-Ons", "Extras", "Toppings").
const ADD_ON_SECTION =
  /^\s*(?:add[\s-]*ons?|extras|modifiers|toppings|additions|enhancements|substitutions|make\s+it\s+a\s+meal)\s*$/i;

// Headings that group several foods: "Sandwiches & Burgers", "Soups and
// Salads", "Tacos, Burritos", "Pasta / Risotto".
const MIXED_SECTION = /&|\+|\/|,|\band\b/i;

function isMixedSection(section) {
  return MIXED_SECTION.test(section ?? "");
}

function isAddOn(row) {
  return (
    ADD_ON_NAME.test(row.name ?? "") || ADD_ON_SECTION.test(row.section ?? "")
  );
}

// All-time search counts per restaurant, used to rank results.
async function searchCounts(db, keys) {
  const entries = await Promise.all(
    keys.map(async (key) => {
      const { count } = await db
        .from("search_events")
        .select("*", { count: "exact", head: true })
        .eq("cache_key", key);
      return [key, count ?? 0];
    }),
  );
  return new Map(entries);
}

async function restaurantDetails(db, keys) {
  const { data, error } = await db
    .from("menu_cache")
    .select(
      "cache_key, restaurant, location, fetched_at, officialWebsite:result->>officialWebsite, menuUrl:result->>menuUrl",
    )
    .in("cache_key", keys);
  if (error) throw error;
  return new Map((data ?? []).map((row) => [row.cache_key, row]));
}

// Only dishes the menu itself labels count for dietary filters, since people
// may rely on this for allergies.
export async function searchMeals(text, { location } = {}) {
  const db = supabase();
  if (!db)
    throw new Error(
      "Meal search needs the menu cache, and Supabase is not configured.",
    );

  const includeLikely = false;
  const parsed = parseMealQuery(text);
  // The location field wins over any "in ___" typed into the meal box.
  if (location?.trim()) parsed.location = location.trim();
  const rows = await searchMenus(parsed.dish || String(text).trim(), {
    maxPrice: parsed.maxPrice ?? undefined,
    dietary: parsed.dietary[0],
    location: parsed.location ?? undefined,
    includeLikely,
    limit: 60,
  });

  const excluded = excludedDietTags(parsed);
  const textOf = (row) =>
    [row.name, row.description, row.section].filter(Boolean).join(" ");
  // What a dish is matched on: its name and description, plus its section
  // heading only when the heading is about one food. Under "Burgers", "The
  // Classic" is a burger; under "Sandwiches & Burgers", a chicken club is not.
  const matchText = (row) =>
    [row.name, row.description, isMixedSection(row.section) ? null : row.section]
      .filter(Boolean)
      .join(" ");
  const wantsSpicy = SPICY_QUERY.test(parsed.dish);
  SPICY_QUERY.lastIndex = 0;
  // Words still to match once "spicy" is handled as a requirement.
  const dishWords = parsed.dish
    .replace(SPICY_QUERY, " ")
    .replace(/\s+/g, " ")
    .trim();
  const searchWords = searchTerms(dishWords).flat();
  const mealTimeDish =
    searchWords.length && !/\b(?:breakfast|brunch)\b/i.test(parsed.dish)
      ? new RegExp(
          `\\b(?:breakfast|brunch)[\\s-]+(?:${searchWords.map(escapeRegExp).join("|")})`,
          "i",
        )
      : null;
  const candidates = (rows ?? [])
    .filter((row) => row?.name)
    .filter((row) => {
      if (parsed.maxPrice == null) return true;
      // Use the saved lowest price, or read it from the price text when the
      // search function doesn't return price_min ("32.00" → 32).
      const price = row.price_min ?? parsePrices(row.price_text).min;
      return price != null && Number(price) <= parsed.maxPrice;
    })
    .filter((row) =>
      parsed.dietary.every((tag) => hasDietaryTag(row, tag, includeLikely)),
    )
    .filter((row) => {
      const tags = [...asArray(row.dietary), ...asArray(row.dietary_likely)];
      return !excluded.some((tag) => tags.includes(tag));
    })
    .filter((row) => !wantsSpicy || looksSpicy(textOf(row)))
    // "Breakfast burrito" or "brunch sandwich" in a dish's name is its own
    // dish: left out of a plain "burrito" search, shown when the search says
    // breakfast or brunch.
    .filter((row) => !mealTimeDish || !mealTimeDish.test(row.name ?? ""))
    // "Add Bacon" or "Add Tartar or Coleslaw" is an extra for another dish,
    // not a meal, even when it sits under "Seafood" or "Cheeseburgers".
    .filter((row) => !isAddOn(row));

  // Only show dishes that actually name what was asked for. Embedding search
  // always returns something, so "burger" would otherwise show salads too.
  // No dish names it → no results (the page then invites adding restaurants).
  const matchers = searchTerms(dishWords).map(wordMatcher);
  let matches = candidates;
  let matchType = matchers.length ? "similar" : "all";
  if (matchers.length) {
    const hits = (row) => matchers.filter((m) => m.test(matchText(row))).length;
    const every = candidates.filter(
      (row) => hits(row) === matchers.length && wordsAreNear(matchers, row),
    );
    // Close matches only for longer searches, and only missing one word:
    // "mango rice" needs both words, so plain rice dishes don't show.
    const some =
      matchers.length >= 3
        ? candidates.filter((row) => hits(row) >= matchers.length - 1)
        : [];
    if (every.length) [matches, matchType] = [every, "exact"];
    else if (some.length) [matches, matchType] = [some, "partial"];
    else matches = [];

    // A dish that names the food itself ranks above one that only matched
    // through its section heading (a side listed under "Seafood").
    const ownText = (row) =>
      [row.name, row.description].filter(Boolean).join(" ");
    const direct = (row) =>
      matchers.filter((m) => m.test(ownText(row))).length === hits(row);
    matches = [
      ...matches.filter(direct),
      ...matches.filter((row) => !direct(row)),
    ];
  }

  // Group dishes by restaurant, keeping the database's relevance order.
  const groups = new Map();
  matches.forEach((row, rank) => {
    const key = row.cache_key ?? cacheKey(row.restaurant, row.location);
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        restaurant: row.restaurant ?? null,
        location: row.location ?? null,
        bestRank: rank,
        seen: new Set(),
        items: [],
      });
    }
    const group = groups.get(key);
    const itemId = `${row.name}|${row.price_text ?? ""}`.toLowerCase();
    if (group.seen.has(itemId)) return;
    group.seen.add(itemId);
    group.items.push({
      name: row.name,
      section: row.section ?? null,
      description: row.description ?? null,
      price: row.price_text ?? null,
      dietary: asArray(row.dietary),
      likelyDietary: asArray(row.dietary_likely),
    });
  });

  const keys = [...groups.keys()];
  const [details, counts] = await Promise.all([
    restaurantDetails(db, keys).catch((error) => {
      console.error("Restaurant details failed:", error.message);
      return new Map();
    }),
    searchCounts(db, keys).catch((error) => {
      console.error("Search counts failed:", error.message);
      return new Map();
    }),
  ]);

  // Menus not checked in over 30 days are left out of meal search: their
  // dishes or prices may be out of date. A menu search for the restaurant
  // refreshes it, and its dishes come back.
  const tooOld = (detail) =>
    detail?.fetched_at &&
    Date.now() - new Date(detail.fetched_at).getTime() > MEAL_SEARCH_MAX_AGE;

  const restaurants = [...groups.values()]
    .filter((group) => !tooOld(details.get(group.key)))
    .map(({ seen, ...group }) => {
      const detail = details.get(group.key);
      return {
        ...group,
        restaurant:
          detail?.restaurant ?? group.restaurant ?? "Unknown restaurant",
        location: detail?.location ?? group.location ?? "",
        officialWebsite: detail?.officialWebsite ?? null,
        menuUrl: detail?.menuUrl ?? null,
        searches: counts.get(group.key) ?? 0,
      };
    })
    // Most-searched restaurants first; ties go to the closer match.
    .sort((a, b) => b.searches - a.searches || a.bestRank - b.bestRank)
    .map(({ bestRank, ...restaurant }) => restaurant);

  return { query: String(text).trim(), parsed, matchType, restaurants };
}