import { StrictMode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { Analytics } from "@vercel/analytics/react";
import "./styles.css";
import "./mealSearch.css";

// ---------- Small helpers ----------

const prefersReducedMotion = () =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
const scrollBehavior = () => (prefersReducedMotion() ? "auto" : "smooth");

// "Austin, Texas, United States" → "Austin"
const shortPlace = (place) =>
  String(place ?? "")
    .split(",")[0]
    .trim();

// Menus often start lowercase ("chef's spring creation"). Show the first
// letter capitalized, after any opening quote. Text that starts
// with a number ("6oz. patty") is left as it is.
const startCapitalized = (text) =>
  String(text ?? "").replace(
    /^([\s"“'‘¡¿]*)(\p{Ll})/u,
    (_, lead, letter) => `${lead}${letter.toLocaleUpperCase()}`,
  );

// Dish names in title case: "eggs & anchovies" → "Eggs & Anchovies",
// "BLACKENED SALMON FILET SANDWICH" → "Blackened Salmon Filet Sandwich".
// Small joining words stay lowercase ("Cacio e Pepe", "Steak with Fries"),
// known abbreviations keep their capitals (BLT, BBQ), words with numbers stay
// as written ("6oz"), and names that already mix capitals ("McDonald's
// Classic") keep them.
const SMALL_WORDS = new Set([
  "a",
  "an",
  "and",
  "or",
  "of",
  "the",
  "with",
  "in",
  "on",
  "to",
  "for",
  "by",
  "at",
  "de",
  "del",
  "della",
  "di",
  "da",
  "du",
  "e",
  "y",
  "et",
  "la",
  "le",
  "les",
  "el",
  "al",
  "alla",
  "au",
  "aux",
  "à",
  "con",
  "n",
  "n'",
  "'n'",
]);
const KEEP_CAPITALS = new Set([
  "BLT",
  "BBQ",
  "NY",
  "NYC",
  "LA",
  "SF",
  "USA",
  "GF",
  "DF",
  "VG",
  "IPA",
  "PB&J",
  "XL",
  "XO",
]);

function dishTitle(name) {
  const text = String(name ?? "").trim();
  const letters = text.replace(/[^\p{L}]/gu, "");
  const shouting = letters.length > 1 && letters === letters.toLocaleUpperCase();
  let wordNumber = 0;
  return text.replace(/[\p{L}\p{N}]['’\p{L}\p{N}]*/gu, (word) => {
    const isFirst = wordNumber++ === 0;
    if (/\p{N}/u.test(word)) return word;
    if (shouting && KEEP_CAPITALS.has(word)) return word;
    // A word the menu already capitalized on purpose stays as it is.
    if (!shouting && word !== word.toLocaleLowerCase()) return word;
    const lower = word.toLocaleLowerCase();
    if (!isFirst && SMALL_WORDS.has(lower)) return lower;
    return lower.charAt(0).toLocaleUpperCase() + lower.slice(1);
  });
}

const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;

// Remembered between visits: last city, recent searches. Storage can be
// missing or full (private browsing), so every read and write is guarded.
const STORAGE_KEYS = {
  location: "smtm:location",
  recentMenus: "smtm:recent-menus",
  recentPlaces: "smtm:recent-places",
};

function readStored(key, fallback) {
  try {
    const value = window.localStorage.getItem(key);
    return value == null ? fallback : JSON.parse(value);
  } catch {
    return fallback;
  }
}

function writeStored(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Storage unavailable: nothing is remembered, everything still works. */
  }
}

function useStoredState(key, initial) {
  const [value, setValue] = useState(() => readStored(key, initial));
  useEffect(() => writeStored(key, value), [key, value]);
  return [value, setValue];
}

// The current search lives in the address bar, so a menu can be shared,
// bookmarked or reloaded, and the Back button works between searches.
function readUrl() {
  const params = new URLSearchParams(window.location.search);
  return {
    tab: params.get("tab") === "meal" ? "meal" : "menu",
    restaurant: params.get("restaurant") || "",
    location: params.get("location") || "",
    q: params.get("q") || "",
    locationPage: params.get("locationPage") || "",
    locationName: params.get("locationName") || "",
  };
}

function writeUrl(values, { push = false } = {}) {
  const params = new URLSearchParams();
  Object.entries(values).forEach(([key, value]) => {
    if (value) params.set(key, value);
  });
  const search = params.toString();
  const next = `${window.location.pathname}${search ? `?${search}` : ""}`;
  if (next === `${window.location.pathname}${window.location.search}`) return;
  window.history[push ? "pushState" : "replaceState"](null, "", next);
}

// Scroll a result into view only when it would otherwise be off screen.
function revealSoon(ref) {
  window.requestAnimationFrame(() => {
    const element = ref.current;
    if (!element) return;
    const { top } = element.getBoundingClientRect();
    if (top < 0 || top > window.innerHeight * 0.65) {
      element.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
    }
  });
}

// ---------- Icons ----------

function ExternalLinkIcon() {
  return (
    <svg className="external-link-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 13 13 3M7 3h6v6" />
    </svg>
  );
}

function ArrowUpIcon() {
  return (
    <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" />
      <path d="m10.5 10.5 3.5 3.5" />
    </svg>
  );
}

function ClockIcon() {
  return (
    <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3l2 1.5" />
    </svg>
  );
}

// ---------- Decoration ----------

function EyesTrail() {
  const canvasRef = useRef(null);
  const eyesRef = useRef([]);
  const animationFrameRef = useRef(null);
  const lastSpawnRef = useRef(0);

  useEffect(() => {
    if (
      !window.matchMedia("(pointer: fine)").matches ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return undefined;

    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return undefined;

    const resize = () => {
      const pixelRatio = window.devicePixelRatio || 1;
      canvas.width = window.innerWidth * pixelRatio;
      canvas.height = window.innerHeight * pixelRatio;
      canvas.style.width = `${window.innerWidth}px`;
      canvas.style.height = `${window.innerHeight}px`;
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    };

    const addEyes = (event) => {
      const now = performance.now();
      // One pair of eyes at most every 250 ms keeps the trail light.
      if (now - lastSpawnRef.current < 250) return;
      lastSpawnRef.current = now;
      eyesRef.current.push({
        x: event.clientX + (Math.random() - 0.5) * 38,
        y: event.clientY + (Math.random() - 0.5) * 30,
        vx: (Math.random() - 0.5) * 0.7,
        vy: Math.random() * 0.35 + 0.15,
        size: Math.random() * 12 + 17,
        opacity: 0.8,
        decay: 0.017,
      });
    };

    const animate = () => {
      context.clearRect(0, 0, window.innerWidth, window.innerHeight);
      const eyes = eyesRef.current;

      for (let index = eyes.length - 1; index >= 0; index -= 1) {
        const eye = eyes[index];
        eye.x += eye.vx;
        eye.y += eye.vy;
        eye.opacity -= eye.decay;
        eye.size *= 0.992;

        if (eye.opacity <= 0) {
          eyes.splice(index, 1);
          continue;
        }

        context.save();
        context.globalAlpha = eye.opacity;
        context.font = `${eye.size}px "Apple Color Emoji", "Segoe UI Emoji", sans-serif`;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText("👀", eye.x, eye.y);
        context.restore();
      }

      animationFrameRef.current = window.requestAnimationFrame(animate);
    };

    resize();
    window.addEventListener("resize", resize);
    document.addEventListener("mousemove", addEyes);
    animationFrameRef.current = window.requestAnimationFrame(animate);

    return () => {
      document.removeEventListener("mousemove", addEyes);
      window.removeEventListener("resize", resize);
      window.cancelAnimationFrame(animationFrameRef.current);
      eyesRef.current = [];
    };
  }, []);

  return <canvas ref={canvasRef} className="eyes-trail" aria-hidden="true" />;
}

// ---------- Form fields ----------

function TextField({
  id,
  label,
  value,
  onChange,
  inputRef,
  invalid,
  hintId,
  clearLabel,
  ...inputProps
}) {
  return (
    <div className="field-control">
      <label className="sr-only" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        ref={inputRef}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? hintId : undefined}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="search"
        {...inputProps}
      />
      {value && (
        <button
          className="clear-field"
          type="button"
          onClick={() => {
            onChange("");
            inputRef?.current?.focus();
          }}
          aria-label={clearLabel}
        >
          ×
        </button>
      )}
    </div>
  );
}

// City search with suggestions, shared by both tabs. Arrow keys move through
// the list, Enter picks, Escape closes. With an empty box it offers the
// places searched before.
function LocationPicker({ id, value, onChange, inputRef, recentPlaces = [], invalid, hintId }) {
  const [isOpen, setIsOpen] = useState(false);
  const [results, setResults] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const optionsId = `${id}-options`;
  const query = value.trim();

  const showingRecent = query.length < 2;
  const options = showingRecent
    ? recentPlaces.map((label) => ({ id: `recent-${label}`, label }))
    : results;

  useEffect(() => {
    setActiveIndex(-1);
    if (query.length < 2) {
      setResults([]);
      setError("");
      setIsLoading(false);
      return undefined;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setIsLoading(true);
      setError("");

      try {
        const response = await fetch(
          `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=8&language=en&format=json`,
          { signal: controller.signal },
        );
        if (!response.ok) throw new Error("Location search failed");

        const data = await response.json();
        setResults(
          (data.results ?? []).map((place) => ({
            id: `${place.id}-${place.latitude}-${place.longitude}`,
            label: [place.name, place.admin1, place.country].filter(Boolean).join(", "),
          })),
        );
      } catch (searchError) {
        if (searchError.name !== "AbortError") {
          setResults([]);
          setError("Suggestions aren't loading. You can still type your city and press Go.");
        }
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const choose = (label) => {
    onChange(label);
    setIsOpen(false);
    setActiveIndex(-1);
  };

  const onKeyDown = (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!options.length) return;
      event.preventDefault();
      setIsOpen(true);
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((index) => (index + step + options.length) % options.length);
    } else if (event.key === "Enter" && isOpen && options[activeIndex]) {
      event.preventDefault();
      choose(options[activeIndex].label);
    } else if (event.key === "Escape" && isOpen) {
      event.preventDefault();
      setIsOpen(false);
    }
  };

  const status = showingRecent
    ? ""
    : isLoading
      ? "Finding places…"
      : error ||
        (results.length === 0
          ? "No matching places. You can still search with what you typed."
          : "");
  const hasDropdown = isOpen && (options.length > 0 || status);

  return (
    <div className="location-picker">
      <label className="sr-only" htmlFor={id}>
        City
      </label>
      <input
        id={id}
        ref={inputRef}
        name="location"
        placeholder="City"
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          setIsOpen(true);
        }}
        onFocus={() => setIsOpen(true)}
        onBlur={() => window.setTimeout(() => setIsOpen(false), 150)}
        onKeyDown={onKeyDown}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="search"
        role="combobox"
        aria-expanded={Boolean(hasDropdown)}
        aria-controls={optionsId}
        aria-autocomplete="list"
        aria-activedescendant={
          hasDropdown && options[activeIndex] ? `${optionsId}-${activeIndex}` : undefined
        }
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? hintId : undefined}
      />
      {value && (
        <button
          className="clear-field"
          type="button"
          onClick={() => {
            onChange("");
            setIsOpen(true);
            inputRef?.current?.focus();
          }}
          aria-label="Clear city"
        >
          ×
        </button>
      )}
      {hasDropdown && (
        <div className="location-options">
          {showingRecent && options.length > 0 && (
            <p className="location-options-label">Recent places</p>
          )}
          {status && (
            <p className="no-location" role="status">
              {status}
            </p>
          )}
          <ul id={optionsId} role="listbox" aria-label="Places">
            {options.map((place, index) => (
              <li
                key={place.id}
                id={`${optionsId}-${index}`}
                role="option"
                aria-selected={index === activeIndex}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => choose(place.label)}
              >
                {place.label}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ---------- Shared result pieces ----------

const DIETARY_LABELS = {
  gluten_free: "Gluten-free",
  vegan: "Vegan",
  vegetarian: "Vegetarian",
  dairy_free: "Dairy-free",
  nut_free: "Nut-free",
};

// A labeled tag that already covers others: vegan means vegetarian and dairy-free.
const IMPLIED_TAGS = { vegan: ["vegetarian", "dairy_free"] };

function DietaryTags({ item }) {
  const labeled = item.dietary ?? [];
  const covered = new Set(labeled.flatMap((tag) => [tag, ...(IMPLIED_TAGS[tag] ?? [])]));
  const likely = (item.likelyDietary ?? []).filter((tag) => !covered.has(tag));
  if (!labeled.length && !likely.length) return null;
  return (
    <div className="dietary-tags">
      {labeled.map((tag) => (
        <span className="dietary-tag" key={tag}>
          {DIETARY_LABELS[tag] ?? tag}
        </span>
      ))}
      {likely.map((tag) => (
        <span
          className="dietary-tag is-likely"
          key={tag}
          title="Not labeled on the menu. Judged from the listed ingredients."
        >
          Likely {(DIETARY_LABELS[tag] ?? tag).toLowerCase()}
        </span>
      ))}
    </div>
  );
}

function formatPrice(value) {
  return `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
}

// A live search can't report its progress, so these steps are paced to how
// long each part usually takes. Saved menus come back before the first step
// changes.
const MENU_STEPS = [
  { at: 0, text: (name) => `Finding ${name}'s website…` },
  { at: 5, text: () => "Opening the restaurant's website…" },
  { at: 10, text: () => "Looking for the menu page…" },
  { at: 18, text: () => "Reading the dishes and prices…" },
  { at: 32, text: () => "Still reading. Menus in PDFs or photos take a little longer." },
  { at: 55, text: () => "Almost there…" },
];

function SearchProgress({ steps, subject, note, onCancel }) {
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    const start = Date.now();
    const timer = window.setInterval(
      () => setSeconds(Math.floor((Date.now() - start) / 1000)),
      500,
    );
    return () => window.clearInterval(timer);
  }, []);

  const step = [...steps].reverse().find((entry) => seconds >= entry.at) ?? steps[0];
  // Fills quickly at first and never quite reaches the end on its own.
  const progress = 4 + 90 * (1 - Math.exp(-seconds / 20));

  return (
    <div className="search-progress">
      <p className="search-progress-step" role="status" aria-live="polite">
        {step.text(subject)}
      </p>
      <div className="progress-track" aria-hidden="true">
        <div className="progress-fill" style={{ width: `${progress}%` }} />
      </div>
      <div className="search-progress-meta">
        <span>
          <ClockIcon /> {note}
        </span>
        {onCancel && (
          <button type="button" className="text-button" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

function ErrorCard({ title = "That search didn't work", message, onRetry, onEdit }) {
  return (
    <div className="error-card" role="alert">
      <p className="error-title">{title}</p>
      <p className="error-message">{message}</p>
      <div className="button-row">
        {onRetry && (
          <button type="button" className="primary-button" onClick={onRetry}>
            Try again
          </button>
        )}
        {onEdit && (
          <button type="button" className="secondary-button" onClick={onEdit}>
            Change search
          </button>
        )}
      </div>
    </div>
  );
}

// ---------- Restaurant menu results ----------

// "Also on their website" only lists links that are clearly another menu
// (lunch, brunch, happy hour, drinks, kids…), not pages that happen to be
// linked near the menu ("French flavors", "Announcements", "Order online").
const OTHER_MENU_WORDS =
  /\b(?:menus?|lunch|dinner|brunch|breakfast|happy[\s-]*hours?|desserts?|drinks?|wines?|cocktails?|beers?|bar|beverages?|kids|children|late[\s-]*night|prix[\s-]*fixe|tasting|catering|take[\s-]*out|to[\s-]*go|specials?|weekend|holiday|bottles?|sake|spirits|carte|d[ée]jeuner|d[îi]ner|casse[\s-]*cro[uû]te|ap[ée]ro|all[\s-]*day|supper)\b/i;

function isOtherMenu(link) {
  const label = String(link?.label ?? "").trim();
  // "View menu" is the stand-in name for a link with no words of its own:
  // judge that one by its address instead (/lunch, /happy-hour.html).
  if (!label || /^view menu$/i.test(label)) {
    try {
      return OTHER_MENU_WORDS.test(new URL(link.url).pathname.replace(/[-_/.]+/g, " "));
    } catch {
      return false;
    }
  }
  return OTHER_MENU_WORDS.test(label);
}

function MenuView({ data, place }) {
  const [activeSection, setActiveSection] = useState(0);
  const sectionRefs = useRef(new Map());
  const navListRef = useRef(null);

  const sections = data.menuSections;
  const totalItems = useMemo(
    () => sections.reduce((count, section) => count + (section.items?.length ?? 0), 0),
    [sections],
  );
  const visibleSections = useMemo(
    () =>
      sections
        .map((section, index) => ({ ...section, index, items: section.items ?? [] }))
        .filter((section) => section.items.length),
    [sections],
  );

  // Highlight the section being read in the section list.
  useEffect(() => {
    if (!("IntersectionObserver" in window)) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((first, second) => first.boundingClientRect.top - second.boundingClientRect.top);
        if (visible[0]) setActiveSection(Number(visible[0].target.dataset.index));
      },
      { rootMargin: "-15% 0px -70% 0px" },
    );
    sectionRefs.current.forEach((element) => element && observer.observe(element));
    return () => observer.disconnect();
  }, [visibleSections]);

  // Keep the highlighted section visible inside the section list.
  useEffect(() => {
    const list = navListRef.current;
    const link = list?.querySelector(`[data-index="${activeSection}"]`);
    if (!list || !link) return;
    if (list.scrollWidth > list.clientWidth + 1) {
      list.scrollTo({
        left: link.offsetLeft - list.clientWidth / 2 + link.offsetWidth / 2,
        behavior: scrollBehavior(),
      });
    } else if (list.scrollHeight > list.clientHeight + 1) {
      list.scrollTo({
        top: link.offsetTop - list.clientHeight / 2 + link.offsetHeight / 2,
        behavior: scrollBehavior(),
      });
    }
  }, [activeSection]);

  const jumpTo = (event, index) => {
    event.preventDefault();
    const element = sectionRefs.current.get(index);
    if (!element) return;
    element.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
    element.querySelector("h3")?.focus({ preventScroll: true });
    setActiveSection(index);
  };

  const otherMenus = (data.otherMenus ?? []).filter(isOtherMenu);
  const showToast = data.toastMenuUrl && data.toastMenuUrl !== data.menuUrl;

  return (
    <article className="menu-view">
      <header className="result-header">
        <h2>{data.restaurant}</h2>
        <p className="result-subtitle">
          {[
            shortPlace(place),
            plural(totalItems, "dish", "dishes"),
            plural(sections.length, "section"),
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        <div className="result-actions">
          {data.menuUrl && (
            <a className="action-link" href={data.menuUrl} target="_blank" rel="noreferrer">
              Original menu <ExternalLinkIcon />
            </a>
          )}
          {showToast && (
            <a className="action-link" href={data.toastMenuUrl} target="_blank" rel="noreferrer">
              Order on Toast <ExternalLinkIcon />
            </a>
          )}
          {data.officialWebsite && (
            <a className="action-link" href={data.officialWebsite} target="_blank" rel="noreferrer">
              Restaurant website <ExternalLinkIcon />
            </a>
          )}
        </div>
        {otherMenus.length > 0 && (
          <nav className="other-menus" aria-label="Other menus on their website">
            <span>Also on their website:</span>
            {otherMenus.map((menu) => (
              <a key={menu.url} href={menu.url} target="_blank" rel="noreferrer">
                {menu.label} <ExternalLinkIcon />
              </a>
            ))}
          </nav>
        )}
      </header>

      <div className="menu-layout">
        {visibleSections.length > 1 && (
          <nav className="section-nav" aria-label="Menu sections">
            <p className="section-nav-title">Jump to</p>
            <ul className="section-nav-list" ref={navListRef}>
              {visibleSections.map((section) => (
                <li key={section.index}>
                  <a
                    href={`#menu-section-${section.index}`}
                    data-index={section.index}
                    aria-current={activeSection === section.index ? "true" : undefined}
                    onClick={(event) => jumpTo(event, section.index)}
                  >
                    {section.title || "Menu"}
                    <span className="section-nav-count">{section.items.length}</span>
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        )}

        <div className="menu-body">
          <div className="menu-sections">
            {visibleSections.map((section) => (
              <section
                className="menu-section"
                key={section.index}
                id={`menu-section-${section.index}`}
                data-index={section.index}
                ref={(element) => {
                  if (element) sectionRefs.current.set(section.index, element);
                  else sectionRefs.current.delete(section.index);
                }}
                aria-labelledby={`menu-section-title-${section.index}`}
              >
                <h3 id={`menu-section-title-${section.index}`} tabIndex={-1}>
                  {section.title || "Menu"}
                </h3>
                <ul>
                  {section.items.map((item, index) => (
                    <li key={`${item.name}-${index}`}>
                      <div className="menu-item-heading">
                        <strong>{dishTitle(item.name)}</strong>
                        {item.price && <span>{item.price}</span>}
                      </div>
                      {item.description && <p>{startCapitalized(item.description)}</p>}
                      <DietaryTags item={item} />
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>

          <p className="result-note">
            Dishes and prices come from the restaurant's own website and may have changed.
          </p>
        </div>
      </div>
    </article>
  );
}

function NoMenuFound({ data, place, onChooseLocation, onEditSearch }) {
  const locations = data.locations ?? [];
  const external = data.toastMenuUrl
    ? { url: data.toastMenuUrl, name: "Toast" }
    : data.squareMenuUrl
      ? { url: data.squareMenuUrl, name: "Square" }
      : null;

  return (
    <article className="no-menu">
      <header className="result-header">
        <h2>{data.restaurant}</h2>
        {place && <p className="result-subtitle">{shortPlace(place)}</p>}
      </header>

      {locations.length > 0 ? (
        <>
          <p className="no-menu-lead">
            This restaurant has {locations.length} locations. Which one do you want?
          </p>
          <div className="location-choice-list">
            {locations.map((choice) => (
              <button
                key={choice.url}
                type="button"
                className="location-choice"
                onClick={() => onChooseLocation(choice)}
              >
                {choice.label}
              </button>
            ))}
          </div>
        </>
      ) : external ? (
        <p className="no-menu-lead">
          Their menu is on {external.name}, the restaurant's ordering site. Open it there to see the
          dishes and prices.
        </p>
      ) : (
        <p className="no-menu-lead">
          We couldn't find a menu we could read on the restaurant's website.
        </p>
      )}

      <div className="result-actions">
        {data.toastMenuUrl && (
          <a
            className={`action-link${external?.name === "Toast" ? " is-primary" : ""}`}
            href={data.toastMenuUrl}
            target="_blank"
            rel="noreferrer"
          >
            Open Toast menu <ExternalLinkIcon />
          </a>
        )}
        {data.squareMenuUrl && (
          <a
            className={`action-link${external?.name === "Square" ? " is-primary" : ""}`}
            href={data.squareMenuUrl}
            target="_blank"
            rel="noreferrer"
          >
            Open Square menu <ExternalLinkIcon />
          </a>
        )}
        {data.officialWebsite && (
          <a
            className={`action-link${!external && !locations.length ? " is-primary" : ""}`}
            href={data.officialWebsite}
            target="_blank"
            rel="noreferrer"
          >
            Restaurant website <ExternalLinkIcon />
          </a>
        )}
      </div>

      {!external && !locations.length && (
        <div className="tips-box">
          <p className="tips-title">Things to try</p>
          <ul>
            <li>Check the spelling of the restaurant's name.</li>
            <li>Add the neighborhood, like “Joe's Pizza Greenwich Village”.</li>
            <li>Open their website and look for a link called “Menu”.</li>
          </ul>
          <button type="button" className="secondary-button" onClick={onEditSearch}>
            Change search
          </button>
        </div>
      )}
    </article>
  );
}

// Popup for restaurants with several locations: pick one to load its menu.
function LocationChoiceDialog({ choices, onChoose, onClose }) {
  const dialogRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const previouslyFocused = document.activeElement;
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    dialogRef.current?.querySelector(".location-choice")?.focus();

    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !dialogRef.current) return;
      // Keep keyboard focus inside the popup.
      const focusable = [...dialogRef.current.querySelectorAll("button")];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = overflow;
      previouslyFocused?.focus?.({ preventScroll: true });
    };
  }, []);

  return (
    <div className="location-dialog-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        className="location-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="location-dialog-title"
        aria-describedby="location-dialog-text"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="location-dialog-title">Which {choices.restaurant}?</h2>
        <p id="location-dialog-text">
          There are {choices.locations.length} locations. Pick one to see its menu.
        </p>
        <div className="location-choice-list">
          {choices.locations.map((choice) => (
            <button
              key={choice.url}
              type="button"
              className="location-choice"
              onClick={() => onChoose(choice)}
            >
              {choice.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="location-dialog-close"
          onClick={onClose}
          aria-label="Close"
        >
          ×
        </button>
      </div>
    </div>
  );
}

// ---------- "Search for a meal" tab ----------

const MEAL_EXAMPLES = [
  "burgers under $20",
  "spicy noodles",
  "whole fish",
  "pasta under $25",
  "dairy-free dessert",
];

// Fewer restaurants than this in the results → invite people to add more.
const FEW_RESTAURANTS = 3;

function MealSearch({
  location,
  onLocationChange,
  recentPlaces,
  onPlaceUsed,
  onOpenMenu,
  onFindMore,
  onSearched,
  command,
  queryRef,
  resultsTarget,
  onStatusChange,
}) {
  const [query, setQuery] = useState(command?.q ?? "");
  const [state, setState] = useState({ status: "idle" });
  const [hint, setHint] = useState(null);
  const locationRef = useRef(null);
  const resultRef = useRef(null);
  const requestRef = useRef(null);

  const search = async (rawQuery = query, { push = true } = {}) => {
    const q = rawQuery.trim();
    const place = location.trim();
    if (!q) {
      setHint({
        field: "meal",
        text: "Type a dish you're craving, like “ramen” or “tacos under $15”.",
      });
      queryRef.current?.focus();
      return;
    }
    if (!place) {
      setHint({ field: "location", text: "Add your city so we know where to look." });
      locationRef.current?.focus();
      return;
    }
    setHint(null);

    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setState({ status: "loading", q });
    onSearched(q, place, { push });
    revealSoon(resultRef);

    try {
      const params = new URLSearchParams({ q, location: place });
      const response = await fetch(`/api/meal-search?${params}`, { signal: controller.signal });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        // No JSON error means the request never reached the meal-search route
        // (old server still running, or the route isn't deployed yet).
        throw new Error(
          data?.error ||
            (response.status === 404
              ? "Meal search isn't running on the server yet (404). Restart npm run dev or redeploy."
              : `Meal search is unavailable right now (${response.status}).`),
        );
      }
      if (!data) throw new Error("The meal search returned an invalid response.");
      if (requestRef.current !== controller) return;
      onPlaceUsed(place);
      setState({ status: "done", q, data });
    } catch (searchError) {
      if (searchError.name === "AbortError") return;
      setState({ status: "error", q, error: searchError.message || "Meal search failed." });
    }
  };

  // Runs a search the app asks for (a shared link, or the Back button).
  useEffect(() => {
    if (!command) return;
    setQuery(command.q);
    search(command.q, { push: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [command]);

  useEffect(() => () => requestRef.current?.abort(), []);

  // Lets the app hide the "How it works" block once there are results.
  useEffect(() => onStatusChange?.(state.status), [state.status, onStatusChange]);

  const result = state.data;
  const parsed = result?.parsed;
  const filters = parsed
    ? [
        parsed.maxPrice != null && `under ${formatPrice(parsed.maxPrice)}`,
        parsed.location && `in ${shortPlace(parsed.location)}`,
        ...parsed.dietary.map((tag) => DIETARY_LABELS[tag] ?? tag),
      ].filter(Boolean)
    : [];
  const count = result?.restaurants.length ?? 0;
  const dishCount =
    result?.restaurants.reduce((total, place) => total + place.items.length, 0) ?? 0;

  return (
    <>
      <div className="search-area">
        <p className="search-prompt">I'm craving…</p>

        <form
          className="search-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            search();
          }}
        >
          <TextField
            id="meal-query"
            label="Meal"
            name="meal"
            placeholder="burger under $20"
            value={query}
            onChange={(value) => {
              setQuery(value);
              if (hint?.field === "meal") setHint(null);
            }}
            inputRef={queryRef}
            invalid={hint?.field === "meal"}
            hintId="meal-form-hint"
            clearLabel="Clear meal search"
          />
          <LocationPicker
            id="meal-location"
            value={location}
            onChange={(value) => {
              onLocationChange(value);
              if (hint?.field === "location") setHint(null);
            }}
            inputRef={locationRef}
            recentPlaces={recentPlaces}
            invalid={hint?.field === "location"}
            hintId="meal-form-hint"
          />
          <button type="submit" className="go-button">
            Go!
          </button>
        </form>
        {hint && (
          <p id="meal-form-hint" className="form-hint" role="alert">
            {hint.text}
          </p>
        )}

        {state.status === "idle" && (
          <div className="suggestion-row">
            <p className="suggestion-label">Try</p>
            <ul>
              {MEAL_EXAMPLES.map((example) => (
                <li key={example}>
                  <button
                    type="button"
                    className="chip"
                    onClick={() => {
                      setQuery(example);
                      search(example);
                    }}
                  >
                    <SearchIcon />
                    {example}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {state.status !== "idle" &&
        resultsTarget &&
        createPortal(
          <section
            ref={resultRef}
            className="menu-result meal-result"
            aria-busy={state.status === "loading"}
            aria-label="Meal results"
          >
            {state.status === "loading" && (
              <>
                <p className="sr-only" role="status">
                  Searching menus…
                </p>
                <div className="meal-skeleton" aria-hidden="true">
                  {[0, 1, 2].map((index) => (
                    <div className="skeleton-card" key={index}>
                      <span />
                      <span />
                      <span />
                      <span />
                    </div>
                  ))}
                </div>
              </>
            )}

            {state.status === "error" && (
              <ErrorCard
                message={state.error}
                onRetry={() => search(state.q)}
                onEdit={() => queryRef.current?.focus()}
              />
            )}

            {state.status === "done" && (
              <>
                <header className="result-header">
                  <h2>{parsed.dish || state.q}</h2>
                  {filters.length > 0 && (
                    <div className="meal-filters" aria-label="Search understood as">
                      {filters.map((filter) => (
                        <span key={filter}>{filter}</span>
                      ))}
                    </div>
                  )}
                  {count > 0 && (
                    <p className="result-subtitle" role="status">
                      {plural(dishCount, "dish", "dishes")} at {plural(count, "restaurant")} · most
                      searched first
                    </p>
                  )}
                  {count > 0 && result.matchType === "partial" && (
                    <p className="result-note">
                      No dish matched every word, so these are the closest matches.
                    </p>
                  )}
                </header>

                {count > 0 && (
                  <ol className="meal-restaurants">
                    {result.restaurants.map((place, index) => (
                      <li className="meal-card" key={place.key}>
                        <div className="meal-card-heading">
                          <span className="meal-rank" aria-hidden="true">
                            {index + 1}
                          </span>
                          <div>
                            <h3>{place.restaurant}</h3>
                            {place.location && (
                              <p className="meal-card-location">{shortPlace(place.location)}</p>
                            )}
                          </div>
                        </div>

                        <ul className="meal-items">
                          {place.items.map((item, itemIndex) => (
                            <li key={`${item.name}-${itemIndex}`}>
                              <div className="menu-item-heading">
                                <strong>{dishTitle(item.name)}</strong>
                                {item.price && <span>{item.price}</span>}
                              </div>
                              {item.section && <p className="meal-item-section">{item.section}</p>}
                              {item.description && <p>{startCapitalized(item.description)}</p>}
                              <DietaryTags item={item} />
                            </li>
                          ))}
                        </ul>

                        <div className="meal-card-actions">
                          <button
                            type="button"
                            className="primary-button"
                            onClick={() => onOpenMenu(place.restaurant, place.location || location)}
                          >
                            See full menu
                          </button>
                          {place.officialWebsite && (
                            <a href={place.officialWebsite} target="_blank" rel="noreferrer">
                              Website <ExternalLinkIcon />
                            </a>
                          )}
                        </div>
                      </li>
                    ))}
                  </ol>
                )}

                {count < FEW_RESTAURANTS && (
                  <div className="meal-find-more">
                    <p>
                      {count === 0
                        ? `No restaurants in ${
                            shortPlace(parsed.location) || "your city"
                          } have been added with this exact search so far.`
                        : `Only ${plural(count, "restaurant")} in ${
                            shortPlace(parsed.location) || "your city"
                          } ${count === 1 ? "has" : "have"} been added with this exact search so far.`}{" "}
                      Every restaurant menu you look up gets added here.
                    </p>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => onFindMore(location)}
                    >
                      Look up a restaurant
                    </button>
                  </div>
                )}
              </>
            )}
          </section>,
          resultsTarget,
        )}
    </>
  );
}

// ---------- Before a search: how it works ----------

// The three steps of each search, in plain words (the FAQ says the same).
const HOW_IT_WORKS = {
  menu: [
    {
      title: "Search by name and city",
      text: "Enter the restaurant's name and its city, then press Go. No account needed.",
    },
    {
      title: "We read it for you",
      text: "Whether the menu is a web page, a PDF or a photo, we pull out the dishes and prices.",
    },
    {
      title: "Browse it easily",
      text: "Jump between sections and spot diet labels at a glance. A link to the original menu is always there.",
    },
  ],
  meal: [
    {
      title: "Tell us what you'd like",
      text: "Type a dish and your city, like “whole fish” or “chicken sandwich”.",
    },
    {
      title: "We check menus in your city",
      text: "We search every menu that's been looked up nearby, straight from the restaurants' websites.",
    },
    {
      title: "Compare and choose",
      text: "See matching dishes and prices side by side, with the most-searched restaurants first.",
    },
  ],
};

// Before a search: a drawing of what you'll get (a menu, or meal results)
// beside the three steps. Shown until the open tab has results.
function MenuPreview({ mode = "menu" }) {
  const steps = HOW_IT_WORKS[mode] ?? HOW_IT_WORKS.menu;
  const dish = (nameWidth, descWidth, tag) => (
    <div className="art-item">
      <div className="art-line">
        <span className="art-name" style={{ maxWidth: `${nameWidth}%` }} />
        <span className="art-price" />
      </div>
      <span className="art-desc" style={{ width: `${descWidth}%` }} />
      {tag && <span className={`art-tag${tag === "likely" ? " is-likely" : ""}`} />}
    </div>
  );
  const place = (nameWidth, dishes) => (
    <div className="art-card">
      <span className="art-rank" />
      <div className="art-card-body">
        <span className="art-place" style={{ width: `${nameWidth}%` }} />
        {dishes.map(([width, tag], index) => (
          <div key={index}>{dish(width, width + 20, tag)}</div>
        ))}
      </div>
    </div>
  );

  return (
    <section className="intro" aria-labelledby="intro-title">
      <div className="intro-art" aria-hidden="true">
        {mode === "meal" ? (
          <>
            <span className="art-title" />
            <div className="art-pills">
              <span />
              <span />
            </div>
            {place(54, [[44, "labeled"]])}
            {place(42, [[50], [36, "likely"]])}
          </>
        ) : (
          <>
            <span className="art-title" />
            <span className="art-sub" />
            <span className="art-rule" />
            {dish(46, 72, "labeled")}
            <span className="art-divider" />
            {dish(38, 60)}
            <span className="art-divider" />
            {dish(52, 66, "likely")}
          </>
        )}
      </div>

      <div className="intro-copy">
        <h2 id="intro-title">How it works</h2>
        <ol>
          {steps.map((step, index) => (
            <li key={step.title}>
              <span className="step-number" aria-hidden="true">
                {index + 1}
              </span>
              <div>
                <h3>{step.title}</h3>
                <p>{step.text}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

// ---------- Back to top ----------

function BackToTop() {
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    const onScroll = () => setIsVisible(window.scrollY > 900);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <button
      type="button"
      className={`back-to-top${isVisible ? " is-visible" : ""}`}
      onClick={() => window.scrollTo({ top: 0, behavior: scrollBehavior() })}
      aria-label="Back to top"
      aria-hidden={!isVisible}
      tabIndex={isVisible ? 0 : -1}
    >
      <ArrowUpIcon />
    </button>
  );
}

// ---------- App ----------

const SEARCH_TABS = [
  { id: "menu", label: "Search for a restaurant's menu", short: "Restaurant menu" },
  { id: "meal", label: "Search for a meal", short: "Find a meal" },
];

function App() {
  const initialUrl = useMemo(readUrl, []);
  const [activeTab, setActiveTab] = useState(initialUrl.tab);
  const tabRefs = useRef({});
  const restaurantRef = useRef(null);
  const menuLocationRef = useRef(null);
  const mealQueryRef = useRef(null);
  const menuResultRef = useRef(null);
  const menuRequestRef = useRef(null);
  // The last search of each tab, so switching tabs keeps the right address.
  const tabUrls = useRef({ menu: { tab: "menu" }, meal: { tab: "meal" } });

  const [restaurant, setRestaurant] = useState(initialUrl.restaurant);
  // One city for both tabs, remembered from the last search.
  const [location, setLocation] = useState(
    () => initialUrl.location || readStored(STORAGE_KEYS.location, ""),
  );
  const [recentPlaces, setRecentPlaces] = useStoredState(STORAGE_KEYS.recentPlaces, []);
  const [recentMenus, setRecentMenus] = useStoredState(STORAGE_KEYS.recentMenus, []);
  const [menuHint, setMenuHint] = useState(null);
  // { status: idle | loading | done | error, restaurant, place, choice, data?, error? }
  const [menuState, setMenuState] = useState({ status: "idle" });
  // Set when a restaurant has several locations: { restaurant, place, locations }
  const [locationChoices, setLocationChoices] = useState(null);
  // Meal results are drawn into this box, below the search box.
  const [mealResultsEl, setMealResultsEl] = useState(null);
  const [mealStatus, setMealStatus] = useState("idle");
  // A meal search for the meal tab to run (from a shared link or the Back button).
  const [mealCommand, setMealCommand] = useState(() =>
    initialUrl.tab === "meal" && initialUrl.q ? { q: initialUrl.q, id: 0 } : null,
  );

  const rememberPlace = (place) => {
    writeStored(STORAGE_KEYS.location, place);
    setRecentPlaces((current) =>
      [place, ...current.filter((own) => own.toLowerCase() !== place.toLowerCase())].slice(0, 5),
    );
  };

  // choice: one of the restaurant's locations, { url, label }, once picked.
  const searchForMenu = async (restaurantName, place, choice = null, { push = true } = {}) => {
    menuRequestRef.current?.abort();
    const controller = new AbortController();
    menuRequestRef.current = controller;

    setMenuHint(null);
    setLocationChoices(null);
    setMenuState({ status: "loading", restaurant: restaurantName, place, choice });
    const urlValues = {
      restaurant: restaurantName,
      location: place,
      locationPage: choice?.url,
      locationName: choice?.label,
    };
    tabUrls.current.menu = urlValues;
    writeUrl(urlValues, { push });
    revealSoon(menuResultRef);

    try {
      const query = new URLSearchParams({
        restaurant: restaurantName,
        location: place,
        ...(choice ? { locationPage: choice.url, locationName: choice.label } : {}),
      });
      const response = await fetch(`/api/menu-search?${query}`, { signal: controller.signal });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(
          data?.error || "The menu service is unavailable. Restart npm run dev and try again.",
        );
      }
      if (!data) throw new Error("The menu service returned an invalid response.");
      if (menuRequestRef.current !== controller) return;

      setMenuState({ status: "done", restaurant: restaurantName, place, choice, data });
      rememberPlace(place);
      if (data.menuSections || data.toastMenuUrl || data.squareMenuUrl) {
        const entry = {
          restaurant: restaurantName,
          location: place,
          choice,
          label: data.restaurant,
        };
        setRecentMenus((current) =>
          [
            entry,
            ...current.filter(
              (own) =>
                !(
                  own.label?.toLowerCase() === entry.label?.toLowerCase() &&
                  own.location.toLowerCase() === place.toLowerCase()
                ),
            ),
          ].slice(0, 6),
        );
      }
      if (data.locations?.length) {
        setLocationChoices({ restaurant: restaurantName, place, locations: data.locations });
      }
    } catch (error) {
      if (error.name === "AbortError") return;
      setMenuState({
        status: "error",
        restaurant: restaurantName,
        place,
        choice,
        error: error.message || "Menu search failed.",
      });
    }
  };

  // The logo goes back to a fresh start: no searches, no results, the
  // restaurant tab open. The remembered city and recent searches stay.
  const [mealResetKey, setMealResetKey] = useState(0);
  const resetAll = (event) => {
    // Let Cmd/Ctrl-click and middle-click open a new tab as usual.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    menuRequestRef.current?.abort();
    menuRequestRef.current = null;
    setMenuState({ status: "idle" });
    setMenuHint(null);
    setLocationChoices(null);
    setRestaurant("");
    setMealCommand(null);
    setMealResetKey((key) => key + 1);
    setActiveTab("menu");
    tabUrls.current = { menu: { tab: "menu" }, meal: { tab: "meal" } };
    if (window.location.search) window.history.pushState(null, "", window.location.pathname);
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
  };

  const cancelMenuSearch = () => {
    menuRequestRef.current?.abort();
    menuRequestRef.current = null;
    setMenuState({ status: "idle" });
    restaurantRef.current?.focus();
  };

  const editMenuSearch = () => {
    restaurantRef.current?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
    restaurantRef.current?.focus({ preventScroll: true });
    restaurantRef.current?.select();
  };

  const submitSearch = (event) => {
    event.preventDefault();
    const name = restaurant.trim();
    const place = location.trim();
    if (!name) {
      setMenuHint({ field: "restaurant", text: "Type the restaurant's name first." });
      restaurantRef.current?.focus();
      return;
    }
    if (!place) {
      setMenuHint({ field: "location", text: "Add the city so we find the right restaurant." });
      menuLocationRef.current?.focus();
      return;
    }
    searchForMenu(name, place);
  };

  const switchTab = (id) => {
    setActiveTab(id);
    writeUrl(tabUrls.current[id]);
  };

  // From a meal result: switch tabs and load that restaurant's full menu.
  // The saved restaurant and location match the cache key, so this is a cache hit.
  const openRestaurantMenu = (restaurantName, place) => {
    setRestaurant(restaurantName);
    setLocation(place);
    setActiveTab("menu");
    searchForMenu(restaurantName, place);
  };

  // Shared links and the Back button: load the search in the address bar.
  useEffect(() => {
    const applyUrl = () => {
      const url = readUrl();
      setActiveTab(url.tab);
      if (url.location) setLocation(url.location);
      if (url.tab === "menu") {
        tabUrls.current.menu = url;
        if (url.restaurant && url.location) {
          setRestaurant(url.restaurant);
          const choice = url.locationPage
            ? { url: url.locationPage, label: url.locationName || "Selected location" }
            : null;
          searchForMenu(url.restaurant, url.location, choice, { push: false });
        } else {
          menuRequestRef.current?.abort();
          setMenuState({ status: "idle" });
        }
      } else {
        tabUrls.current.meal = url;
        if (url.q) setMealCommand({ q: url.q, id: Date.now() });
      }
    };

    if (initialUrl.tab === "menu" && initialUrl.restaurant && initialUrl.location) applyUrl();
    window.addEventListener("popstate", applyUrl);
    return () => window.removeEventListener("popstate", applyUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // "/" jumps to the search box, as on many search sites.
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.target.closest?.("input, textarea, select, [contenteditable='true']")) return;
      event.preventDefault();
      (activeTab === "menu" ? restaurantRef : mealQueryRef).current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeTab]);

  const onTabKeyDown = (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const current = SEARCH_TABS.findIndex((tab) => tab.id === activeTab);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? SEARCH_TABS.length - 1
          : (current + (event.key === "ArrowRight" ? 1 : -1) + SEARCH_TABS.length) %
            SEARCH_TABS.length;
    switchTab(SEARCH_TABS[next].id);
    tabRefs.current[SEARCH_TABS[next].id]?.focus();
  };

  const retryMenuSearch = () =>
    searchForMenu(menuState.restaurant, menuState.place, menuState.choice);

  return (
    <>
      <EyesTrail />
      {locationChoices && (
        <LocationChoiceDialog
          choices={locationChoices}
          onChoose={(choice) =>
            searchForMenu(locationChoices.restaurant, locationChoices.place, choice)
          }
          onClose={() => setLocationChoices(null)}
        />
      )}
      <main className="poster">
        <h1 className="text-logo">
          <a href="/" onClick={resetAll} aria-label="Show me the Restaurant Menu! Start over">
            <span>Show me the</span> <span>Restaurant menu!</span>
          </a>
        </h1>

        <section className="search-card" aria-label="Search">
          <div className="mode-tabs" role="tablist" aria-label="Search type">
            {SEARCH_TABS.map((tab) => (
              <button
                key={tab.id}
                id={`${tab.id}-tab`}
                ref={(element) => {
                  tabRefs.current[tab.id] = element;
                }}
                type="button"
                role="tab"
                className="mode-tab"
                aria-label={tab.label}
                aria-selected={activeTab === tab.id}
                aria-controls={`${tab.id}-panel`}
                tabIndex={activeTab === tab.id ? 0 : -1}
                onClick={() => switchTab(tab.id)}
                onKeyDown={onTabKeyDown}
              >
                <span className="tab-label-long" aria-hidden="true">
                  {tab.label}
                </span>
                <span className="tab-label-short" aria-hidden="true">
                  {tab.short}
                </span>
              </button>
            ))}
          </div>

          {/* Both panels stay mounted so each tab keeps its search and results. */}
          <div
            id="meal-panel"
            className="search-panel"
            role="tabpanel"
            aria-labelledby="meal-tab"
            hidden={activeTab !== "meal"}
          >
            <MealSearch
              key={mealResetKey}
              location={location}
              onLocationChange={setLocation}
              recentPlaces={recentPlaces}
              onPlaceUsed={rememberPlace}
              onOpenMenu={openRestaurantMenu}
              onSearched={(q, place, options) => {
                const values = { tab: "meal", q, location: place };
                tabUrls.current.meal = values;
                writeUrl(values, options);
              }}
              command={mealCommand}
              queryRef={mealQueryRef}
              resultsTarget={mealResultsEl}
              onStatusChange={setMealStatus}
              onFindMore={(place) => {
                // Carry the city over so they only need to type a restaurant.
                if (place.trim()) setLocation(place);
                switchTab("menu");
                window.setTimeout(editMenuSearch, 0);
              }}
            />
          </div>

          <div
            id="menu-panel"
            className="search-panel"
            role="tabpanel"
            aria-labelledby="menu-tab"
            hidden={activeTab !== "menu"}
          >
            <div className="search-area">
              <p className="search-prompt">I want to see the menu for…</p>

              <form className="search-form" onSubmit={submitSearch} noValidate>
                <TextField
                  id="restaurant"
                  label="Restaurant"
                  name="restaurant"
                  placeholder="Restaurant"
                  value={restaurant}
                  onChange={(value) => {
                    setRestaurant(value);
                    if (menuHint?.field === "restaurant") setMenuHint(null);
                  }}
                  inputRef={restaurantRef}
                  invalid={menuHint?.field === "restaurant"}
                  hintId="menu-form-hint"
                  clearLabel="Clear restaurant"
                  autoCapitalize="words"
                />
                <LocationPicker
                  id="location"
                  value={location}
                  onChange={(value) => {
                    setLocation(value);
                    if (menuHint?.field === "location") setMenuHint(null);
                  }}
                  inputRef={menuLocationRef}
                  recentPlaces={recentPlaces}
                  invalid={menuHint?.field === "location"}
                  hintId="menu-form-hint"
                />
                <button type="submit" className="go-button">
                  Go!
                </button>
              </form>
              {menuHint && (
                <p id="menu-form-hint" className="form-hint" role="alert">
                  {menuHint.text}
                </p>
              )}

              {menuState.status === "idle" && recentMenus.length > 0 && (
                <div className="suggestion-row">
                  <p className="suggestion-label">Recent</p>
                  <ul>
                    {recentMenus.map((item) => (
                      <li key={`${item.label}|${item.location}`}>
                        <button
                          type="button"
                          className="chip"
                          onClick={() => {
                            setRestaurant(item.restaurant);
                            setLocation(item.location);
                            searchForMenu(item.restaurant, item.location, item.choice);
                          }}
                        >
                          <ClockIcon />
                          {item.label || item.restaurant}
                          <span className="chip-sub">{shortPlace(item.location)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  <button type="button" className="text-button" onClick={() => setRecentMenus([])}>
                    Clear
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Results sit below the search box, one area per tab. */}
        <div hidden={activeTab !== "menu"}>
          {menuState.status !== "idle" && (
            <section
              ref={menuResultRef}
              className="menu-result"
              aria-busy={menuState.status === "loading"}
              aria-label="Menu"
            >
              {menuState.status === "loading" && (
                <SearchProgress
                  key={`${menuState.restaurant}|${menuState.place}|${menuState.choice?.url ?? ""}`}
                  steps={MENU_STEPS}
                  subject={
                    menuState.choice
                      ? `${menuState.restaurant} (${menuState.choice.label})`
                      : menuState.restaurant
                  }
                  note="A first search can take up to a minute. Menus looked up before load right away."
                  onCancel={cancelMenuSearch}
                />
              )}
              {menuState.status === "error" && (
                <ErrorCard
                  message={menuState.error}
                  onRetry={retryMenuSearch}
                  onEdit={editMenuSearch}
                />
              )}
              {menuState.status === "done" &&
                (menuState.data.menuSections ? (
                  <MenuView
                    key={`${menuState.data.restaurant}|${menuState.data.menuUrl}`}
                    data={menuState.data}
                    place={menuState.place}
                  />
                ) : (
                  <NoMenuFound
                    data={menuState.data}
                    place={menuState.place}
                    onChooseLocation={(choice) =>
                      searchForMenu(menuState.restaurant, menuState.place, choice)
                    }
                    onEditSearch={editMenuSearch}
                  />
                ))}
            </section>
          )}
        </div>
        <div ref={setMealResultsEl} hidden={activeTab !== "meal"} />

        {(activeTab === "menu" ? menuState.status : mealStatus) === "idle" && (
          <MenuPreview mode={activeTab} />
        )}

        <footer className="site-footer">
          <nav aria-label="More about Show me the Restaurant Menu">
            <a href="/faq.html">FAQ</a>
            <a href="/faq.html#contact">Contact us</a>
          </nav>
          <p>Menus come from each restaurant's own website.</p>
        </footer>
      </main>
      <BackToTop />
    </>
  );
}

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App />
    <Analytics />
  </StrictMode>,
);