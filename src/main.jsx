import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Analytics } from "@vercel/analytics/react";
import "./styles.css";
import "./mealSearch.css";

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

      for (let index = 0; index < 1; index += 1) {
        eyesRef.current.push({
          x: event.clientX + (Math.random() - 0.5) * 38,
          y: event.clientY + (Math.random() - 0.5) * 30,
          vx: (Math.random() - 0.5) * 0.7,
          vy: Math.random() * 0.35 + 0.15,
          size: Math.random() * 12 + 17,
          opacity: 0.8,
          decay: 0.017,
        });
      }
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

function ExternalLinkIcon() {
  return (
    <svg className="external-link-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 13 13 3M7 3h6v6" />
    </svg>
  );
}

// City search with a suggestions dropdown, shared by both tabs.
function LocationPicker({ id, value, onChange }) {
  const [isOpen, setIsOpen] = useState(false);
  const [results, setResults] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const optionsId = `${id}-options`;

  useEffect(() => {
    const query = value.trim();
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
            label: [place.name, place.admin1, place.country]
              .filter(Boolean)
              .join(", "),
          })),
        );
      } catch (searchError) {
        if (searchError.name !== "AbortError") {
          setResults([]);
          setError("Location search is unavailable. Try again shortly.");
        }
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [value]);

  return (
    <div className="location-picker">
      <label className="sr-only" htmlFor={id}>
        Location
      </label>
      <input
        id={id}
        name="location"
        placeholder="Location"
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          setIsOpen(true);
        }}
        onFocus={() => setIsOpen(true)}
        onBlur={() => window.setTimeout(() => setIsOpen(false), 150)}
        autoComplete="off"
        role="combobox"
        aria-expanded={isOpen}
        aria-controls={optionsId}
        aria-autocomplete="list"
      />
      {value && (
        <button
          className="clear-field"
          type="button"
          onClick={() => onChange("")}
          aria-label="Clear location"
        >
          ×
        </button>
      )}
      {isOpen && (
        <ul id={optionsId} className="location-options" role="listbox">
          {value.trim().length < 2 && (
            <li className="no-location">Type at least 2 characters</li>
          )}
          {isLoading && <li className="no-location">Searching locations…</li>}
          {error && <li className="no-location">{error}</li>}
          {!isLoading &&
            !error &&
            value.trim().length >= 2 &&
            results.length === 0 && (
              <li className="no-location">No matching locations</li>
            )}
          {results.map((place) => (
            <li key={place.id} role="option" aria-selected={place.label === value}>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onChange(place.label);
                  setIsOpen(false);
                }}
              >
                {place.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const SEARCH_TABS = [
  { id: "menu", label: "Search for a restaurant's menu" },
  { id: "meal", label: "Search for a meal" },
];

const DIETARY_LABELS = {
  gluten_free: "Gluten-free",
  vegan: "Vegan",
  vegetarian: "Vegetarian",
  dairy_free: "Dairy-free",
  nut_free: "Nut-free",
};

function formatPrice(value) {
  return `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
}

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

// Fewer restaurants than this in the results → invite people to add more.
const FEW_RESTAURANTS = 3;

function MealSearch({ onOpenMenu, onFindMore }) {
  const [query, setQuery] = useState("");
  const [location, setLocation] = useState("");
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [isSearching, setIsSearching] = useState(false);

  const search = async () => {
    const q = query.trim();
    if (!q) return;
    setError("");
    setResult(null);
    setIsSearching(true);

    try {
      const params = new URLSearchParams({ q, location: location.trim() });
      const response = await fetch(`/api/meal-search?${params}`);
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
      setResult(data);
    } catch (searchError) {
      setError(searchError.message || "Meal search failed.");
    } finally {
      setIsSearching(false);
    }
  };

  const parsed = result?.parsed;
  const filters = parsed
    ? [
        parsed.maxPrice != null && `under ${formatPrice(parsed.maxPrice)}`,
        parsed.location && `in ${parsed.location}`,
        ...parsed.dietary.map((tag) => DIETARY_LABELS[tag] ?? tag),
      ].filter(Boolean)
    : [];
  const count = result?.restaurants.length ?? 0;

  return (
    <>
      <div className="search-area">
        <p>Search for any meal</p>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            search();
          }}
        >
          <div className="field-control">
            <label className="sr-only" htmlFor="meal-query">
              Meal
            </label>
            <input
              id="meal-query"
              name="meal"
              placeholder="burger under $20"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              autoComplete="off"
            />
            {query && (
              <button
                className="clear-field"
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear meal search"
              >
                ×
              </button>
            )}
          </div>
          <LocationPicker id="meal-location" value={location} onChange={setLocation} />
          <button
            type="submit"
            disabled={isSearching || !query.trim() || !location.trim()}
          >
            {isSearching ? "Searching…" : "Go!"}
          </button>
        </form>
      </div>

      {(result || error || isSearching) && (
        <section
          className="menu-result meal-result"
          aria-live="polite"
          aria-busy={isSearching}
        >
          {isSearching && <p className="meal-loading">Loading…</p>}
          {error && <p className="search-error">{error}</p>}
          {result && (
            <>
              <h2>{parsed.dish || "Meals"}</h2>
              {filters.length > 0 && (
                <div className="meal-filters">
                  {filters.map((filter) => (
                    <span key={filter}>{filter}</span>
                  ))}
                </div>
              )}

              {count > 0 && (
                <>
                  <p className="meal-count">
                    {count} restaurant{count === 1 ? "" : "s"}, most-searched
                    first
                  </p>

                  <ol className="meal-restaurants">
                    {result.restaurants.map((place, index) => (
                      <li className="meal-card" key={place.key}>
                        <div className="meal-card-heading">
                          <span className="meal-rank" aria-hidden="true">
                            {index + 1}
                          </span>
                          <h3>{place.restaurant}</h3>
                        </div>

                        <ul className="meal-items">
                          {place.items.map((item, itemIndex) => (
                            <li key={`${item.name}-${itemIndex}`}>
                              <div className="menu-item-heading">
                                <strong>{item.name}</strong>
                                {item.price && <span>{item.price}</span>}
                              </div>
                              {item.section && (
                                <p className="meal-item-section">{item.section}</p>
                              )}
                              {item.description && <p>{item.description}</p>}
                              <DietaryTags item={item} />
                            </li>
                          ))}
                        </ul>

                        <div className="meal-card-actions">
                          <button
                            type="button"
                            className="meal-open-menu"
                            onClick={() => onOpenMenu(place.restaurant, place.location)}
                          >
                            See full menu
                          </button>
                          {place.officialWebsite && (
                            <a
                              href={place.officialWebsite}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Restaurant website <ExternalLinkIcon />
                            </a>
                          )}
                        </div>
                      </li>
                    ))}
                  </ol>
                </>
              )}

              {count < FEW_RESTAURANTS && (
                <div className="meal-find-more">
                  <p>
                    {count === 0 ? "No restaurants" : `Only ${count} restaurant${count === 1 ? "" : "s"}`}{" "}
                    in {parsed.location || "your city"}{" "}
                    {count === 1 ? "has" : "have"} been added with{" "}
                    {parsed.dish ? `“${parsed.dish}”` : "this search"} so far.
                    Search more restaurants in your city to add them here.
                  </p>
                  <button
                    type="button"
                    className="meal-open-menu"
                    onClick={() => onFindMore(location)}
                  >
                    Search a restaurant's menu
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      )}
    </>
  );
}

// Popup for restaurants with several locations: pick one to load its menu.
function LocationChoiceDialog({ choices, onChoose, onClose }) {
  const firstChoiceRef = useRef(null);

  useEffect(() => {
    firstChoiceRef.current?.focus();
  }, []);

  useEffect(() => {
    const closeOnEscape = (event) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <div className="location-dialog-backdrop" onClick={onClose}>
      <div
        className="location-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="location-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className="location-dialog-close"
          onClick={onClose}
          aria-label="Close"
        >
          ×
        </button>
        <h2 id="location-dialog-title">Which {choices.restaurant}?</h2>
        <p>This restaurant has {choices.locations.length} locations. Pick one to see its menu.</p>
        <div className="location-choice-list">
          {choices.locations.map((choice, index) => (
            <button
              key={choice.url}
              ref={index === 0 ? firstChoiceRef : null}
              type="button"
              className="location-choice"
              onClick={() => onChoose(choice)}
            >
              {choice.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function App() {
  const [activeTab, setActiveTab] = useState("menu");
  const tabRefs = useRef({});
  const [restaurant, setRestaurant] = useState("");
  const [location, setLocation] = useState("");
  const [searchResult, setSearchResult] = useState(null);
  const [searchError, setSearchError] = useState("");
  const [isSearching, setIsSearching] = useState(false);
  // Set when a restaurant has several locations: { restaurant, place, locations }
  const [locationChoices, setLocationChoices] = useState(null);

  // choice: one of the restaurant's locations, { url, label }, once picked.
  const searchForMenu = async (restaurantName, place, choice = null) => {
    setSearchError("");
    setSearchResult(null);
    setLocationChoices(null);
    setIsSearching(true);

    try {
      const query = new URLSearchParams({
        restaurant: restaurantName,
        location: place,
        ...(choice ? { locationPage: choice.url, locationName: choice.label } : {}),
      });
      const response = await fetch(`/api/menu-search?${query}`);
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(
          data?.error ||
            "The menu service is unavailable. Restart npm run dev and try again.",
        );
      }
      if (!data)
        throw new Error("The menu service returned an invalid response.");
      setSearchResult(data);
      if (data.locations?.length) {
        setLocationChoices({
          restaurant: restaurantName,
          place,
          locations: data.locations,
        });
      }
    } catch (error) {
      setSearchError(error.message || "Menu search failed.");
    } finally {
      setIsSearching(false);
    }
  };

  const submitSearch = (event) => {
    event.preventDefault();
    searchForMenu(restaurant, location);
  };

  // From a meal result: switch tabs and load that restaurant's full menu.
  // The saved restaurant and location match the cache key, so this is a cache hit.
  const openRestaurantMenu = (restaurantName, place) => {
    setRestaurant(restaurantName);
    setLocation(place);
    setActiveTab("menu");
    searchForMenu(restaurantName, place);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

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
    setActiveTab(SEARCH_TABS[next].id);
    tabRefs.current[SEARCH_TABS[next].id]?.focus();
  };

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
        <section className="hero cake-hero" aria-label="Show Me the Menu">
          <h1 className="text-logo" aria-label="Show Me the Restaurant Menu!">
            <span>Show me the</span>
            <span>Restaurant menu!</span>
          </h1>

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
                aria-selected={activeTab === tab.id}
                aria-controls={`${tab.id}-panel`}
                tabIndex={activeTab === tab.id ? 0 : -1}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={onTabKeyDown}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </section>

        {/* Both panels stay mounted so each tab keeps its search and results. */}
        <div
          id="meal-panel"
          className="search-panel"
          role="tabpanel"
          aria-labelledby="meal-tab"
          hidden={activeTab !== "meal"}
        >
          <MealSearch
            onOpenMenu={openRestaurantMenu}
            onFindMore={(place) => {
              // Carry the city over so they only need to type a restaurant.
              if (place.trim()) setLocation(place);
              setActiveTab("menu");
              window.scrollTo({ top: 0, behavior: "smooth" });
              window.setTimeout(() => document.getElementById("restaurant")?.focus(), 0);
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
            <p>I want to see the menu for…</p>

            <form onSubmit={submitSearch}>
              <div className="field-control">
                <label className="sr-only" htmlFor="restaurant">
                  Restaurant
                </label>
                <input
                  id="restaurant"
                  name="restaurant"
                  placeholder="Restaurant"
                  value={restaurant}
                  onChange={(event) => setRestaurant(event.target.value)}
                  autoComplete="off"
                />
                {restaurant && (
                  <button
                    className="clear-field"
                    type="button"
                    onClick={() => setRestaurant("")}
                    aria-label="Clear restaurant"
                  >
                    ×
                  </button>
                )}
              </div>
              <LocationPicker id="location" value={location} onChange={setLocation} />
              <button
                type="submit"
                disabled={isSearching || !restaurant.trim() || !location.trim()}
              >
                {isSearching ? "Searching…" : "Go!"}
              </button>
            </form>
          </div>

        {(searchResult || searchError) && (
          <section className="menu-result" aria-live="polite">
            {searchError && <p className="search-error">{searchError}</p>}
            {searchResult && (
              <div className="result-columns">
                <article className="menu-column">
                  <h2>{searchResult.restaurant}</h2>
                  {searchResult.menuSections ? (
                    <>
                      {searchResult.toastMenuUrl &&
                        searchResult.toastMenuUrl !== searchResult.menuUrl && (
                          <a
                            href={searchResult.toastMenuUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Open Toast menu <ExternalLinkIcon />
                          </a>
                        )}
                      <a
                        href={searchResult.menuUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open menu <ExternalLinkIcon />
                      </a>
                      <div className="menu-sections">
                        {searchResult.menuSections.map((section) => (
                          <section className="menu-section" key={section.title}>
                            <h3>{section.title}</h3>
                            <ul>
                              {section.items.map((item, index) => (
                                <li key={`${item.name}-${index}`}>
                                  <div className="menu-item-heading">
                                    <strong>{item.name}</strong>
                                    {item.price && <span>{item.price}</span>}
                                  </div>
                                  {item.description && (
                                    <p>{item.description}</p>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </section>
                        ))}
                      </div>
                      {searchResult.otherMenus?.length > 0 && (
                        <nav
                          className="other-menus"
                          aria-label="Other menu types"
                        >
                          <p>View a different menu:</p>
                          {searchResult.otherMenus.map((menu) => (
                            <a
                              key={menu.url}
                              href={menu.url}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {menu.label} <ExternalLinkIcon />
                            </a>
                          ))}
                        </nav>
                      )}
                    </>
                  ) : (
                    <>
                      {searchResult.message && <p>{searchResult.message}</p>}
                      {/* Stays on the page if the popup is closed. */}
                      {searchResult.locations?.length > 0 && (
                        <div className="location-choice-list">
                          {searchResult.locations.map((choice) => (
                            <button
                              key={choice.url}
                              type="button"
                              className="location-choice"
                              onClick={() =>
                                searchForMenu(restaurant, location, choice)
                              }
                            >
                              {choice.label}
                            </button>
                          ))}
                        </div>
                      )}
                      {searchResult.squareMenuUrl && (
                        <a
                          href={searchResult.squareMenuUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Open Square menu <ExternalLinkIcon />
                        </a>
                      )}
                      {searchResult.toastMenuUrl && (
                        <a
                          href={searchResult.toastMenuUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Open Toast menu <ExternalLinkIcon />
                        </a>
                      )}
                      <a
                        className="restaurant-link"
                        href={searchResult.officialWebsite}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open restaurant website <ExternalLinkIcon />
                      </a>
                    </>
                  )}
                </article>
                <article
                  className="map-photo-column"
                  aria-label="Google Maps photo one"
                />
                <article
                  className="map-photo-column"
                  aria-label="Google Maps photo two"
                />
              </div>
            )}
          </section>
        )}
        </div>
      </main>
    </>
  );
}

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App />
    <Analytics />
  </StrictMode>,
);