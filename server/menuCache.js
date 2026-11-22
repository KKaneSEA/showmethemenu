import { createClient } from "@supabase/supabase-js";
import { waitUntil } from "@vercel/functions";

const DAY = 24 * 60 * 60 * 1000;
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
  client = url && key
    ? createClient(url, key, { auth: { persistSession: false } })
    : null;
  if (!client) console.warn("Supabase not configured: menu caching is off.");
  return client;
}

export function cacheKey(restaurant, location) {
  const clean = (s) => String(s ?? "").toLowerCase().trim().replace(/\s+/g, " ");
  return `${clean(restaurant)}|${clean(location)}`;
}

// Popularity tiers: 0–4 searches in 7 days → 5 days, 5–19 → 2 days, 20+ → 1 day.
function maxAgeFor(searches, status) {
  if (status === "not_found") return 1 * DAY;
  if (searches >= 20) return 1 * DAY;
  if (searches >= 5) return 2 * DAY;
  return 5 * DAY;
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
      const labeled = [...new Set([
        ...(Array.isArray(item.dietary) ? item.dietary : []),
        ...dietaryTags(item.name, item.description, sectionName),
      ])];
      // Likely: OpenAI's judgment from ingredients, minus anything already labeled.
      const likely = (Array.isArray(item.likelyDietary) ? item.likelyDietary : [])
        .filter((tag) => !labeled.includes(tag));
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
    throw new Error(data?.error?.message || `Embedding failed: ${response.status}`);
  return data.data.map((d) => d.embedding);
}

function embeddingText(item) {
  return [
    item.name,
    item.description,
    item.section && `Section: ${item.section}`,
    item.dietary.length && `Dietary: ${item.dietary.join(", ")}`,
    item.dietary_likely.length && `Likely: ${item.dietary_likely.join(", ")}`,
  ].filter(Boolean).join(". ");
}

// ---------- Saving ----------

async function saveResult(db, key, restaurant, location, result) {
  const items = flattenItems(result);

  // If embedding fails, still save the menu; it gets vectors on the next refresh.
  try {
    const vectors = await embed(items.map(embeddingText));
    items.forEach((item, i) => { item.embedding = vectors[i]; });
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
  await db.from("menu_cache").update({ refreshing: false }).eq("cache_key", key);
}

// ---------- Main entry point ----------

export async function cachedMenuSearch(restaurant, location, runMenuSearch) {
  const db = supabase();
  if (!db) return runMenuSearch(restaurant, location);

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
    return runMenuSearch(restaurant, location);
  }

  // Never searched: crawl now, return the result, and save it in the background.
  if (!cached) {
    const result = await runMenuSearch(restaurant, location);
    waitUntil(saveResult(db, key, restaurant, location, result));
    return { ...result, cache: "miss" };
  }

  const age = Date.now() - new Date(cached.fetched_at).getTime();
  const fresh = age < maxAgeFor(searches, cached.status);

  // Stale: return the saved menu now and refresh it in the background.
  if (!fresh && !cached.refreshing) {
    await db.from("menu_cache").update({ refreshing: true }).eq("cache_key", key);
    waitUntil(
      runMenuSearch(restaurant, location)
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