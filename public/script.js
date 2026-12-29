import { statusBucket, isClosedStatus, isRideableStatus } from "/status-buckets.js";
import { TRAILS as trails } from "/trails.js";
import { TRAIL_STATS } from "/trail-stats.js";

// Staging-only visual marker so the two environments are easy to tell apart.
if (location.hostname.includes("staging")) {
  const h1 = document.querySelector("h1");
  if (h1) {
    // Appended as an element, not via textContent, which would flatten the
    // title's styled spans.
    const tag = document.createElement("span");
    tag.className = "staging-tag";
    tag.textContent = "Staging";
    h1.append(" ", tag);
    h1.classList.add("staging-title");
  }
  document.title += " STAGING";
  // Red mountains in the tab, so a staging tab is never mistaken for the live
  // site. Both environments serve the same files, so the icon is swapped here.
  // The PNG fallbacks are dropped rather than duplicated in red: every browser
  // that runs this module also takes an SVG favicon.
  document.querySelectorAll('link[rel="icon"]').forEach((link) => link.remove());
  const icon = document.createElement("link");
  icon.rel = "icon";
  icon.type = "image/svg+xml";
  icon.href = "/favicon-staging.svg";
  document.head.append(icon);
}

const SECTION_ORDER = ["North Dallas Region", "East Dallas Region", "South Dallas Region", "Mid-Cities Region", "Far North Region", "Fort Worth", "Tyler", "Waco", "Weatherford"];

const SECTION_DISPLAY = {
  "Weatherford": "Weatherford Region",
  "Fort Worth": "Fort Worth Region",
  "Tyler": "Tyler Region"
};

const LTA_LINKS = {
  "Barber Hills Trail Association": "https://visitparistexas.com/cycling-destination/",
  "DORBA": "https://dorba.org/",
  "Dallas Off Road Bicycle Association": "https://dorba.org/",
  "FWMBA": "https://fwmba.org/",
  "MTM Youth Ranch & Bike Park": "https://mtmyouth.org/bike-park/",
  "Brazos River Authority": "https://brazos.org/About-Us/Reservoirs/Possum-Kingdom-Lake/Amenities/Hike-Bike-Trails",
  "WMBC": "https://www.wmbctx.com/",
  "WBC": "https://www.wacobicycleclub.com/",
  "ETXTA": "https://www.trailforks.com/directory/10525/",
  "Burleson MTB Riders": "https://www.facebook.com/groups/579687176161531",
  "Denton Trails": "https://www.dentontrails.org/home",
  "DT": "https://www.dentontrails.org/home",
  "Hachie MTB Trail Riders": "https://www.facebook.com/groups/HachieMTB",
  "Waco Bicycle Club": "https://www.wacobicycleclub.com/",
  "City of Murphy": "https://www.murphytx.org/295/Preserve-at-Maxwell-Creek",
  "Bridgeport": "https://www.facebook.com/HikeBikeBridgeport/"
};

const groupsEl = document.querySelector("#trail-groups");
const searchEl = document.querySelector("#trail-search");
const filterButtons = [...document.querySelectorAll("[data-filter]")];
const statusFilterButtons = [...document.querySelectorAll("[data-status-filter]")];
const difficultyButtons = [...document.querySelectorAll("[data-difficulty]")];
let activeFilters = new Set();
let activeStatusFilter = "all";
let activeDifficulty = "all";
let statuses = {};
// Hourly rain forecast from /api/weather, refreshed by the weather cron. Shape
// mirrors the KV value exactly: one shared `times` array of epoch seconds plus a
// per-trail-key block of parallel arrays. Empty until loadWeather() resolves, and
// stays empty if it fails — every reader goes through rainOutlook(), which
// returns null and lets the UI fall back to a placeholder.
let forecast = { times: [], weather: {} };
// Reopening / closing estimates from /api/predictions (predictions.js, hourly).
// Empty until loadPredictions() resolves, and stays empty if it fails; every
// reader goes through predictionInfo(), which returns null and renders nothing.
let predictions = { bandHours: null, predictions: {} };
// There is no view switcher since 2026-12-15: the map and the list are one
// page, map on top, and every render draws both. A `view` left in a returning
// visitor's saved filters is simply ignored.
const collapsedSections = new Set();
// Trail keys whose mobile stats panel is expanded. Deliberately in memory only,
// like collapsedSections — this is transient "look at this one" state, not a
// curated preference the way favourites are. A Set (not a single key) so several
// trailheads can be open at once for comparison.
const openStats = new Set();
const favoritedTrails = new Set(JSON.parse(localStorage.getItem('ntxmtb-favorites') || '[]'));

function saveFavorites() {
  localStorage.setItem('ntxmtb-favorites', JSON.stringify([...favoritedTrails]));
}

// --- Filter persistence -----------------------------------------------------
// Region, status and difficulty survive a reload, so a returning rider keeps
// the area and grade they ride. The search text deliberately does not (the
// owner's call, 2026-12-18): a word typed last week would silently hide most
// trails on the next visit. A `search` saved before then is ignored.
const FILTERS_KEY = 'ntxmtb-filters';

function saveFilters() {
  localStorage.setItem(FILTERS_KEY, JSON.stringify({
    regions: [...activeFilters],
    status: activeStatusFilter,
    difficulty: activeDifficulty
  }));
}

// Reflect current filter state onto the controls. Also used on restore, so the
// buttons can never disagree with the state they represent.
function syncFilterControls() {
  filterButtons.forEach((btn) => {
    const f = btn.dataset.filter;
    btn.classList.toggle("active", f === "all" ? activeFilters.size === 0 : activeFilters.has(f));
  });
  statusFilterButtons.forEach((btn) => btn.classList.toggle("active", btn.dataset.statusFilter === activeStatusFilter));
  difficultyButtons.forEach((btn) => btn.classList.toggle("active", btn.dataset.difficulty === activeDifficulty));
  searchClearEl.classList.toggle("hidden", searchEl.value === "");
}

function restoreFilters() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(FILTERS_KEY) || 'null');
  } catch {
    saved = null; // corrupt entry: fall back to defaults rather than throwing
  }
  if (saved) {
    // Only accept values the controls still offer. A region renamed in
    // trails.js or a retired difficulty band would otherwise leave someone
    // filtered to nothing with no active button explaining why.
    const regions = new Set(filterButtons.map((b) => b.dataset.filter));
    for (const r of saved.regions || []) if (regions.has(r) && r !== "all") activeFilters.add(r);
    if (statusFilterButtons.some((b) => b.dataset.statusFilter === saved.status)) activeStatusFilter = saved.status;
    if (difficultyButtons.some((b) => b.dataset.difficulty === saved.difficulty)) activeDifficulty = saved.difficulty;
  }
  // Some browsers refill a form field on reload; start every visit with an
  // empty search box.
  searchEl.value = "";
  syncFilterControls();
}

groupsEl.addEventListener("click", (e) => {
  const favBtn = e.target.closest(".fav-btn");
  if (favBtn) {
    const key = favBtn.dataset.key;
    if (favoritedTrails.has(key)) {
      favoritedTrails.delete(key);
    } else {
      favoritedTrails.add(key);
    }
    saveFavorites();
    render();
    return;
  }

  const statsBtn = e.target.closest(".stats-btn");
  if (statsBtn) {
    const key = statsBtn.dataset.key;
    const open = !openStats.has(key);
    if (open) openStats.add(key);
    else openStats.delete(key);
    // Toggle in place rather than re-rendering: render() would rebuild all 58
    // rows and destroy the button just tapped, dropping focus and the
    // aria-expanded announcement. A favourited trail renders twice (Favorites
    // section and its city section), so update every copy or they disagree.
    groupsEl.querySelectorAll(`.trail-row[data-key="${key}"]`).forEach((row) => {
      row.classList.toggle("stats-open", open);
      row.querySelector(".stats-btn")?.setAttribute("aria-expanded", String(open));
    });
    return;
  }

  const h2 = e.target.closest("h2");
  if (!h2) return;
  const section = h2.closest(".city-section");
  if (!section) return;
  const city = section.dataset.city;
  if (collapsedSections.has(city)) {
    collapsedSections.delete(city);
    section.classList.remove("collapsed");
  } else {
    collapsedSections.add(city);
    section.classList.add("collapsed");
  }
});

document.querySelector("main").addEventListener("click", (e) => {
  const h2 = e.target.closest(".manual-checks h2");
  if (!h2) return;
  h2.closest(".manual-checks").classList.toggle("collapsed");
});

function trailStatusWidgetUrl(trailId) {
  const params = new URLSearchParams({
    trailid: trailId,
    width: "100%",
    height: "80",
    displaytype: "table",
    noheader: "1",
    cols: "status,trail,date,condition,report"
  });

  return `https://www.trailforks.com/widgets/trails_status/?${params.toString()}`;
}

function getVisibleTrails() {
  const search = searchEl.value.trim().toLowerCase();
  return trails.filter((trail) => {
    const matchesCity = activeFilters.size === 0 || activeFilters.has(trail.city);
    const cityForSearch = statuses[trail.key]?.city || trail.city;
    const matchesSearch = `${cityForSearch} ${trail.name} ${trail.statusArea}`.toLowerCase().includes(search);
    const status = statuses[trail.key]?.status || "";
    const matchesStatus =
      activeStatusFilter === "all" ||
      (activeStatusFilter === "rideable" && isRideableStatus(status)) ||
      (activeStatusFilter === "closed" && isClosedStatus(status));
    // Uses the same label the column shows, so a manual override filters as it
    // reads. Trailheads with neither an override nor data show only under "All".
    const difficulty = difficultyLabel(trail);
    const matchesDifficulty =
      activeDifficulty === "all" ||
      (difficulty != null && difficulty.toLowerCase() === activeDifficulty);
    return matchesCity && matchesSearch && matchesStatus && matchesDifficulty;
  });
}

// Both views are always on the page. `fit` is passed to renderMap(): false
// keeps a map the visitor has already panned where they left it.
function renderCurrentView(fit = true) {
  renderMap(fit);
  render();
}

function render() {
  const visibleTrails = getVisibleTrails();

  const sections = SECTION_ORDER.filter(city => visibleTrails.some(t => t.city === city));

  let favHtml = "";
  const favTrails = visibleTrails.filter(t => favoritedTrails.has(t.key));
  if (favTrails.length > 0) {
    const isCollapsed = collapsedSections.has("__favorites__");
    favHtml = `
      <section class="city-section favorites-section${isCollapsed ? " collapsed" : ""}" data-city="__favorites__">
        <h2>Favorites</h2>
        <div class="trail-table" role="table" aria-label="Favorite trails">
          <div class="trail-heading" role="row">
            <span>Trail Name</span>
            <span>Status</span>
            <span>Rain 8h</span>
            <span>Updated</span>
            <span>City</span>
            <span>Avg Difficulty</span>
            <span>Trail Org</span>
            <span>Trail Info and Directions</span>
          </div>
          <div class="trail-list">${favTrails.map(renderRow).join("")}</div>
        </div>
      </section>
    `;
  }

  groupsEl.innerHTML = favHtml + sections
    .map((city) => {
      const sectionTrails = visibleTrails
        .filter(t => t.city === city)
        .sort((a, b) => a.name.localeCompare(b.name));
      const rowsHtml = sectionTrails.map(renderRow).join("");

      return `
        <section class="city-section${collapsedSections.has(city) ? " collapsed" : ""}" data-city="${city}">
          <h2>${SECTION_DISPLAY[city] || city}</h2>
          <div class="trail-table" role="table" aria-label="${SECTION_DISPLAY[city] || city} trail statuses">
            <div class="trail-heading" role="row">
              <span>Trail Name</span>
              <span>Status</span>
              <span>Rain 8h</span>
              <span>Updated</span>
              <span>City</span>
              <span>Avg Difficulty</span>
              <span>Trail Org</span>
              <span>Trail Info and Directions</span>
            </div>
            <div class="trail-list">${rowsHtml}</div>
          </div>
        </section>
      `;
    })
    .join("");
}

// --- Trail stats (generated from Trailforks by scripts/extract-trail-stats.js) ---

// avgDifficulty is a 0.5-3.5 mean: white .5, green 1, blue 2, black 3, dbl black
// and pro 3.5. Each trailhead is named by band so the number has a plain-English
// anchor; upper bound, first match wins. The three bands match the Avg Difficulty
// picker's options exactly — a band with no filter option would be unreachable,
// and an option with no band would be permanently empty.
const DIFFICULTY_BANDS = [
  [1.4, "Beginner"],
  [2.2, "Intermediate"],
  [Infinity, "Expert"]
];

function difficultyBand(avg) {
  return DIFFICULTY_BANDS.find(([max]) => avg <= max)[1];
}

// Trailforks rates a number of these parks wrongly, so a trails.js entry may
// carry a `difficulty` override ("Beginner" | "Intermediate" | "Expert") which
// wins over the computed band. The numeric average is still shipped in
// trail-stats.js — it is simply never displayed. Returns null when there is
// neither an override nor any sub-trail data.
function difficultyLabel(trail) {
  if (trail.difficulty) return trail.difficulty;
  const stats = TRAIL_STATS[trail.key];
  return stats ? difficultyBand(stats.avgDifficulty) : null;
}

// variant "popup" is the map detail popup, which drops the trail count and
// spells out "Total Climb"; "tip" is the list-view hover.
function statsRows(trail, variant = "tip") {
  const s = TRAIL_STATS[trail.key];
  if (!s) return null;
  const rows = [
    ["Avg Difficulty", difficultyLabel(trail) ?? "—"],
    ["Distance", `${s.totalMiles.toFixed(1)} mi`],
    [variant === "popup" ? "Total Climb" : "Climb", `${s.totalClimbFt.toLocaleString()} ft`],
    ["Per mile", `${s.ftPerMile.toLocaleString()} ft/mi`]
  ];
  if (variant !== "popup") rows.push(["Trails", String(s.trailCount)]);
  return rows;
}

function statGridHtml(rows) {
  return rows
    .map(([label, value]) => `<span class="stat-label">${label}:</span><span class="stat-value">${value}</span>`)
    .join("");
}

function statsTipHtml(trail) {
  const rows = statsRows(trail, "tip");
  if (!rows) return "";
  // No role: on desktop this is a hover tooltip, but on mobile it is a
  // tap-toggled disclosure panel owned by .stats-btn's aria-expanded, and
  // role="tooltip" would be wrong for that (tooltips are transient and
  // non-interactive).
  return `<div class="trail-stats-tip"><div class="stat-title">${trail.name}</div><div class="stat-grid">${statGridHtml(rows)}</div></div>`;
}

function statsPopupHtml(trail) {
  const rows = statsRows(trail, "popup");
  if (!rows) return "";
  return `<div class="map-popup-stats"><div class="stat-grid">${statGridHtml(rows)}</div></div>`;
}

// List-view Avg Difficulty column — band name only; the number stays in the
// data but is never rendered.
function difficultyCell(trail) {
  return difficultyLabel(trail) ?? "—";
}

// List-view Parking column. Same Google Maps directions links the map popup
// uses; renders an inert placeholder when a trailhead has no parking pin, so
// the grid keeps its column count.
//
// A trailhead with several lots gets one numbered button each, labelled by
// position rather than name — the names vary in length and the last grid track
// is a fixed 280px, so anything content-sized would overflow it. The full name
// lives in the title/aria-label, and the map popup spells them out.
function parkingCell(trail) {
  const lots = parkingLots(trail);
  if (lots.length === 0) return `<span class="parking-link parking-none">—</span>`;
  if (lots.length === 1) {
    return `<a class="parking-link" href="${parkingDirectionsUrl(lots[0])}" target="_blank" rel="noopener" title="Directions to parking">🅿️ Directions</a>`;
  }
  return lots
    .map((lot, i) => {
      const label = lot.name || `Parking ${i + 1}`;
      return `<a class="parking-link parking-multi" href="${parkingDirectionsUrl(lot)}" target="_blank" rel="noopener" title="Directions to ${label}" aria-label="Directions to ${label}">🅿️${i + 1}</a>`;
    })
    .join("");
}

// Map marker hover: name plus the two headline numbers, no status (the marker
// colour already carries status).
function markerTooltipText(trail) {
  const s = TRAIL_STATS[trail.key];
  if (!s) return trail.name;
  return `${trail.name} — ${s.totalMiles.toFixed(1)} mi · ${s.totalClimbFt.toLocaleString()} ft climb`;
}

// --- Rain forecast (from /api/weather; see public/weather.js and the weather cron) ---

// How many hours the UI shows. public/weather.js fetches FORECAST_HOURS (12) so
// that a cache written up to an hour ago can still fill all 8 slots — that
// margin is the only reason the two numbers differ, so never raise this past 12
// without raising the fetch too.
const RAIN_HOURS = 8;

// Deliberately NOT the status palette. Green/amber/red already mean
// open/caution/closed on this page, and a red rain bar would read as a closure.
const RAIN_BANDS = [
  [20, "dry"],
  [50, "low"],
  [70, "mod"],
  [Infinity, "high"]
];

function rainBand(pop) {
  return RAIN_BANDS.find(([limit]) => pop < limit)[1];
}

// All trailheads are in Central time and the forecast is requested in it, so the
// label is pinned to America/Chicago rather than the visitor's clock — someone
// checking North Texas trails from another timezone wants trail-local hours.
function hourLabel(epochSeconds) {
  return new Date(epochSeconds * 1000).toLocaleTimeString("en-US", {
    hour: "numeric",
    timeZone: "America/Chicago"
  });
}

// Weather.com resolves a lat/lng straight to that location's city page — the
// trailhead coordinates above land on "Hourly Weather Forecast for Weatherford,
// Texas". Coordinates rather than the city name on purpose: `city` is scraped
// from Trailforks and is occasionally a region rather than a town, whereas
// lat/lng is exact and is already the same input the forecast itself uses.
function weatherPageUrl(trail) {
  return `https://weather.com/weather/hourbyhour/l/${trail.lat},${trail.lng}`;
}

// The ONE accessor for forecast data — nothing else reads `forecast` directly,
// the way parkingLots() is the only reader of the two parking shapes.
//
// The cron writes hourly but the page is read continuously, so the window is
// sliced here rather than at write time: take the hours at or after the current
// one, up to RAIN_HOURS of them. Returns null when there is no data for this
// trailhead or the cached block has aged out entirely, which is what makes every
// caller's placeholder path the same one.
function rainOutlook(trail) {
  const entry = forecast.weather[trail.key];
  if (!entry || !forecast.times.length) return null;
  const currentHour = Math.floor(Date.now() / 3600000) * 3600;
  const hours = [];
  for (let i = 0; i < forecast.times.length && hours.length < RAIN_HOURS; i++) {
    if (forecast.times[i] < currentHour) continue;
    hours.push({
      label: hourLabel(forecast.times[i]),
      pop: entry.pop?.[i] ?? 0,
      precip: entry.precip?.[i] ?? 0
    });
  }
  if (!hours.length) return null;
  return { hours, peak: Math.max(...hours.map((h) => h.pop)) };
}

// Shared by the list column and the map popup so the two can't drift apart.
// aria-hidden because BOTH callers now wrap the strip in an anchor that carries
// its own aria-label — without this a screen reader would read the link's name
// and then the strip again, on every row of the page. The per-bar title stays
// for pointer hover, and the hourly numbers live in the anchor's title.
function rainBarsHtml(outlook) {
  const bars = outlook.hours
    .map((h) => `<span class="rain-bar rain-${rainBand(h.pop)}" style="--pop:${Math.max(h.pop, 4)}%" title="${h.label} — ${h.pop}% chance of rain"></span>`)
    .join("");
  return `<span class="rain-bars" aria-hidden="true">${bars}</span>`;
}

// One link description, used by both views. aria-label stays short — it is read
// out on all 58 rows — while the hour-by-hour numbers go in `title`, where they
// are available on hover without being announced every time.
function rainLinkAttrs(trail, outlook) {
  const hourly = outlook.hours.map((h) => `${h.label} ${h.pop}%`).join(", ");
  return `href="${weatherPageUrl(trail)}" target="_blank" rel="noopener"` +
    ` title="Rain next ${outlook.hours.length}h — ${hourly}. Opens Weather.com."` +
    ` aria-label="${trail.name}: rain next ${outlook.hours.length} hours, peak ${outlook.peak}%. Opens the hourly forecast on Weather.com."`;
}

// List-view Rain 8h column. Renders an inert placeholder when there is no
// forecast, exactly as parkingCell() does, so the row keeps its cell count and
// the two grids stay aligned.
// The ENTIRE cell is one anchor — percentage, icon and all eight bars — so a
// click anywhere in the column goes to the forecast. One anchor rather than
// several: they would all point at the same page, and a screen reader would
// announce the same link repeatedly on every row. Everything inside is therefore
// decoration (aria-hidden or unlabelled); the anchor alone carries the name.
//
// The icon is what widened the column's track from 110px to 126px (styles.css).
// The track stays FIXED, which is the part that matters: a content-sized track
// here would resolve differently in the heading grid than in the row grid.
//
// Nothing to link when there is no forecast, so the placeholder stays inert —
// the map popup carries a Weather link that works either way.
function rainCell(trail) {
  const outlook = rainOutlook(trail);
  if (!outlook) return `<span class="trail-rain rain-none">—</span>`;
  return `<a class="trail-rain rain-link rain-text-${rainBand(outlook.peak)}" ${rainLinkAttrs(trail, outlook)}><span class="rain-peak">${outlook.peak}%</span><span class="rain-icon" aria-hidden="true">🌧</span>${rainBarsHtml(outlook)}</a>`;
}

// Map popup block. Has room the column does not, so it labels both ends of the
// strip and puts the Weather link on its own line UNDER the bars, rather than
// down in the shared links row with Trailforks and Directions.
//
// The percentage is plain text here — the link below it goes to the same page,
// and the column's trick of making the number itself the link exists only to
// save width this popup has plenty of.
//
// The block renders even with no forecast, carrying just the link: it needs only
// coordinates, and a trailhead missing forecast data is exactly the one whose
// visitor most wants somewhere else to look.
function rainPopupHtml(trail) {
  const outlook = rainOutlook(trail);
  // A SPAN, not an anchor: the whole block is the anchor now, and nesting one
  // inside another is invalid HTML that browsers silently unnest. It keeps the
  // .map-popup-link class, which is styled by class rather than by element, so it
  // still reads as the link it visually is.
  const cta = `<span class="map-popup-link map-popup-weather">🌧 Weather</span>`;
  if (!outlook) {
    const label = `Hourly forecast for ${trail.name} on Weather.com`;
    return `<a class="map-popup-rain map-popup-rain-empty" href="${weatherPageUrl(trail)}" target="_blank" rel="noopener" title="${label}" aria-label="${label}">${cta}</a>`;
  }
  const first = outlook.hours[0].label;
  const last = outlook.hours[outlook.hours.length - 1].label;
  return `
    <a class="map-popup-rain" ${rainLinkAttrs(trail, outlook)}>
      <span class="rain-title">Rain next ${outlook.hours.length}h<span class="rain-peak rain-text-${rainBand(outlook.peak)}">${outlook.peak}%</span></span>
      ${rainBarsHtml(outlook)}
      <span class="rain-scale"><span>${first}</span><span>${last}</span></span>
      ${cta}
    </a>
  `;
}

function renderRow(trail) {
  const current = statuses[trail.key];
  const hasWidgetStatus = trail.rid || trail.trailId;
  const status = current?.status || "Loading";
  const statusClass = statusClassFor(status);
  const sourceText = trail.rid || trail.trailId ? `${trail.statusType}: ${trail.statusArea}` : "Manual lookup";
  const statusUrl = trail.sourceUrl || (trail.trailId ? trailStatusWidgetUrl(trail.trailId) : trail.url);
  const updated = formatUpdated(current?.updated || "", { staleNote: !trail.updatedNote });
  const linkText = statusUrl.includes("trailforks.com") ? "Trailforks" : "Find status";

  const isFav = favoritedTrails.has(trail.key);
  const favBtn = `<button class="fav-btn" data-key="${trail.key}" aria-label="${isFav ? "Remove from favorites" : "Add to favorites"}">${isFav ? "★" : "☆"}</button>`;

  // Derive the toggle from the panel: statsTipHtml() is empty for a trailhead
  // with no sub-trail data, so no button is offered where nothing would open.
  // aria-expanded is re-emitted from openStats so the state survives the
  // full render() that a favourite toggle forces.
  const tip = statsTipHtml(trail);
  const isOpen = openStats.has(trail.key);
  const statsBtn = tip
    ? `<button class="stats-btn" type="button" data-key="${trail.key}" aria-expanded="${isOpen}" aria-label="Trail stats for ${trail.name}">ⓘ</button>`
    : "";

  return `
    <article class="trail-row${isOpen ? " stats-open" : ""}" data-key="${trail.key}" data-city="${trail.city}" role="row">
      <div class="trail-name-cell">${favBtn}<a class="trail-name" href="${trail.url}" title="${sourceText}" target="_blank" rel="noopener">${trail.name}</a>${statsBtn}${accessNoteHtml(trail)}</div>
      <span class="status-pill ${statusClass}">${status}</span>
      ${rainCell(trail)}
      <span class="status-updated">${trail.updatedNote ? `<span class="updated-note" tabindex="0" data-tooltip="${trail.updatedNote}">${updated}</span>` : updated}${predictionLine(trail)}</span>
      <span class="trail-city">${trail.displayCity || statuses[trail.key]?.city || trail.city}</span>
      <span class="trail-difficulty">${difficultyCell(trail)}</span>
      <span class="trail-lta">${renderLTA(statuses[trail.key]?.lta || trail.lta || "Unknown")}</span>
      <div class="row-links">
        <a class="status-link" href="${statusUrl}" target="_blank" rel="noopener">${linkText}</a>
        ${parkingCell(trail)}
      </div>
      ${tip}
    </article>
  `;
}

// Shorter display names for orgs whose Trailforks name would stack over
// several lines in the narrow Trail Org column. The full name stays in title.
const LTA_SHORT = {
  "MTM Youth Ranch & Bike Park": "MTM Youth Ranch",
};

function renderLTA(lta) {
  const url = LTA_LINKS[lta];
  const short = LTA_SHORT[lta];
  const text = short || lta;
  const title = short ? ` title="${lta}"` : "";
  if (url) return `<a href="${url}"${title} target="_blank" rel="noopener">${text}</a>`;
  return short ? `<span${title}>${text}</span>` : lta;
}

// A trail whose access has a condition (a pass, a waiver) carries
// `accessNote: { text, title, url }` in trails.js. Shown as a small link under
// the name in the list, and as an Access row in the map popup. It sits inside
// the name cell so the list grid keeps its cell count (see CLAUDE.md).
function accessNoteHtml(trail) {
  const note = trail.accessNote;
  if (!note) return "";
  return `<a class="access-note" href="${note.url}" title="${note.title || note.text}" target="_blank" rel="noopener">${note.text}</a>`;
}

// `staleNote: false` drops the "No recent update" tooltip — for a trail whose
// own updatedNote already explains the date. Nesting both made two tooltips
// draw over each other on hover (Oak Cliff, 2026-12-15).
function formatUpdated(updated, { staleNote = true } = {}) {
  if (!updated) return "Unknown";
  if (/^(today|yesterday|\d+\s+(minute|hour|day|week)s?)$/i.test(updated)) return updated;
  const date = new Date(updated);
  // Guard against scraped page/menu text leaking into the UI: an unparseable
  // value is only shown if it's short enough to plausibly be a date.
  if (isNaN(date.getTime())) return String(updated).length <= 24 ? updated : "Unknown";
  const sixWeeksAgo = new Date();
  sixWeeksAgo.setDate(sixWeeksAgo.getDate() - 42);
  if (date < sixWeeksAgo && staleNote) {
    return `<span class="stale-date" tabindex="0" data-tooltip="No recent update. Check with trail org for conditions or closures.">${updated}</span>`;
  }
  return updated;
}

// The buckets themselves live in status-buckets.js so the archive tooling and
// the reopening alerts cannot draw this line differently than the page does.
// ---- Drying-model estimates (see predictions.js / drying-model.js) ----
// "Thu afternoon", "today morning", "tomorrow evening" — coarse on purpose: the model is good
// to about a day, so a minute would claim a precision it does not have.
function dayName(ts, long) {
  const d = new Date(ts * 1000);
  const tz = "America/Chicago";
  const ymd = (x) => x.toLocaleDateString("en-CA", { timeZone: tz });
  const today = new Date();
  const tomorrow = new Date(today.getTime() + 86400000);
  return ymd(d) === ymd(today) ? "today"
    : ymd(d) === ymd(tomorrow) ? "tomorrow"
    : d.toLocaleDateString("en-US", { timeZone: tz, weekday: long ? "long" : "short" });
}

function dayPart(ts, long) {
  const d = new Date(ts * 1000);
  const tz = "America/Chicago";
  const day = dayName(ts, long);
  const hour = Number(d.toLocaleString("en-US", { timeZone: tz, hour: "2-digit", hour12: false })) % 24;
  // Whole words in both forms (2026-12-13): the short form used to be AM / PM /
  // eve, and "PM" (noon to 5) beside "eve" (5 to midnight) read as two wordings
  // of one time. Only the day name shortens ("Thu" vs "Thursday").
  const part = hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening";
  return `${day} ${part}`;
}

// { kind, short, long } for the trail's current estimate, or null. An estimate
// is shown only while the live status still agrees with it — predictions are
// up to an hour old, and a reopening estimate on a trail that has since opened
// would be noise.
function predictionInfo(trail) {
  const p = predictions.predictions?.[trail.key];
  if (!p) return null;
  const bucket = statusBucket(statuses[trail.key]?.status || "");
  // "Based on", not "Estimated from": the popup already labels this text
  // "Estimate:", and it read "Estimate: Estimated reopening... Estimated from..."
  // No "(typically within ±50 h)" since 2026-12-14, the owner's call: more
  // detail than riders need, and meaningless on the "Likely muddy" note.
  const basis = "Based on radar rain and evaporation. Trail stewards make the call.";
  // A standing schedule is a calendar fact, not an estimate, so it gets the hour.
  if (bucket === "closed" && p.basis === "scheduled" && p.reopenAt) {
    const at = new Date(p.reopenAt * 1000).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric" });
    return { kind: "reopen", short: `Reopens ${dayName(p.reopenAt)} ${at}`, long: `Closed on its regular schedule; reopens ${dayName(p.reopenAt, true)} at ${at}.` };
  }
  if (bucket === "closed" && p.overdue) {
    // "Due to reopen", not "Should be dry" (2026-12-12): the model predicts when
    // stewards reopen, and never observes the ground — it cannot tell a dry trail
    // awaiting its steward from a wet one it dried too fast.
    // Worded for the rider, not the model's timetable (owner's wording,
    // 2026-12-15): it may open soon, and the wait may be deliberate.
    return { kind: "reopen", short: "Due to reopen", long: "This trail is usually reopened by now. It may open soon, or the steward may be waiting for it to dry more." };
  }
  // "Estimated to reopen", not a bare "Reopen" (2026-12-13): beside the exact
  // "Reopens Tue 1 AM" of a scheduled closure, the bare form read as a fact.
  if (bucket === "closed" && p.reopenAt) {
    return { kind: "reopen", short: `Estimated to reopen ~${dayPart(p.reopenAt)}`, long: `Reopening around ${dayPart(p.reopenAt, true)}. ${basis}` };
  }
  if (bucket === "closed" && p.reopenAfter) {
    return { kind: "reopen", short: `Estimated to reopen after ${dayPart(p.reopenAfter).split(" ")[0]}`, long: `Not expected to dry out before ${dayPart(p.reopenAfter, true)}. ${basis}` };
  }
  // A trail whose steward never posts closures, after real rain: "Open" on
  // Trailforks, but the model says it would be shut if stewarded like the rest.
  // Gone once the predicted dry time passes, even before the next hourly run.
  if (bucket !== "closed" && p.basis === "muddy" && !(p.muddyUntil && p.muddyUntil * 1000 < Date.now())) {
    const until = p.muddyUntil ? ` until ~${dayPart(p.muddyUntil)}` : "";
    const untilLong = p.muddyUntil ? ` until about ${dayPart(p.muddyUntil, true)}` : "";
    return {
      kind: "muddy",
      short: `Likely muddy${until}`,
      long: `This trail's steward doesn't post rain closures, so it stays Open even when wet. It got heavy rain recently and is probably muddy${untilLong}. Riding wet trails damages them, so use your best judgement.`
    };
  }
  if (bucket !== "closed" && p.closeAt) {
    return { kind: "close", short: `May close ${dayPart(p.closeAt)}`, long: `Forecast rain may close this trail ${dayPart(p.closeAt, true)}. ${basis}` };
  }
  return null;
}

function predictionLine(trail) {
  const info = predictionInfo(trail);
  if (!info) return "";
  return `<span class="prediction prediction-${info.kind}" title="${info.long}">${info.short}</span>`;
}

function predictionPopupHtml(trail) {
  const info = predictionInfo(trail);
  if (!info) return "";
  return `<div class="map-popup-meta prediction-${info.kind}"><strong>Estimate:</strong> ${info.long}</div>`;
}

function statusClassFor(status) {
  return `status-${statusBucket(status)}`;
}

// ---- Map view (Leaflet) ----
const mapEl = document.querySelector("#trail-map");
let map = null;
let markerLayer = null;

function ensureMap() {
  if (map) {
    map.invalidateSize();
    return;
  }
  // The map sits mid-page above the list, so a mouse wheel passing over it
  // must scroll the PAGE, not zoom (2026-12-15). Clicking the map hands the
  // wheel to it until the pointer leaves; the +/- buttons and pinch always zoom.
  map = L.map(mapEl, { scrollWheelZoom: false }).setView([32.75, -97.1], 8);
  map.on("click focus", () => map.scrollWheelZoom.enable());
  map.on("mouseout blur", () => map.scrollWheelZoom.disable());
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(map);
  markerLayer = L.layerGroup().addTo(map);
}

function markerClassFor(status) {
  return statusClassFor(status).replace("status-", "marker-");
}

// Normalises the two shapes trails.js allows into one array, so every consumer
// below can ignore the difference: a multi-lot entry carries `parking`
// [{ name, lat, lng }, ...]; the other 57 carry a single parkingLat/parkingLng
// and become a one-element array with no name. Empty when there is no pin at all.
// Order is meaningful — the first lot is the primary one.
function parkingLots(trail) {
  if (Array.isArray(trail.parking)) {
    return trail.parking.filter(p => typeof p.lat === "number" && typeof p.lng === "number");
  }
  if (typeof trail.parkingLat === "number" && typeof trail.parkingLng === "number") {
    // trail-level parkingPlusCode is the single-lot equivalent of a lot's
    // plusCode; fold it in so the shapes stay interchangeable downstream.
    return [{ name: "", lat: trail.parkingLat, lng: trail.parkingLng, plusCode: trail.parkingPlusCode }];
  }
  return [];
}

// Prefer the parking coordinates for the marker; fall back to the trail's
// approximate geocoded position when no parking pin was found. One trailhead is
// still one marker, so with several lots exactly one is pinned: the lot flagged
// `primary`, else the first. The flag exists because display order and marker
// position are different questions — Northshore lists its lots in the order a
// rider would consider them, but only lot 2 is actually on the trail (lot 1 is
// 3.4 km away), so ordering the array to fix the marker would misnumber the
// buttons.
//
// `markerLat`/`markerLng` override all of that, and move only the dot — the
// parking buttons keep routing to the lot. It exists for two entries sharing a
// lot: Katie Jackson's DORBA trail and its skill park both park on Haverwood
// Ln, so the skill park's dot sits on the north (Yellow Loop) half instead.
// Erwin Park and its skills area share the south lot the same way: the skills
// area's dot is at its own Trailforks position and the main trails' dot at the
// Erwin Park trail start, ~430 m apart.
function markerLatLng(trail) {
  if (typeof trail.markerLat === "number" && typeof trail.markerLng === "number") {
    return [trail.markerLat, trail.markerLng];
  }
  const lots = parkingLots(trail);
  const pin = lots.find(lot => lot.primary) || lots[0];
  return pin ? [pin.lat, pin.lng] : [trail.lat, trail.lng];
}

// Google Maps driving directions to one parking lot. A raw coordinate is the
// default, but Google sometimes snaps one to the nearest road rather than the
// lot itself — Northshore's MADD Shelter routed to the wrong spot that way. A
// lot may therefore carry a `plusCode` (Open Location Code), which names a place
// Google resolves exactly; when present it is the destination instead.
//
// The code MUST be percent-encoded: its "+" would otherwise be read as a space
// in the query string and the destination would not resolve at all. Coordinates
// keep their unencoded form, so the other 57 links are unchanged.
function parkingDirectionsUrl(lot) {
  const destination = lot.plusCode ? encodeURIComponent(lot.plusCode) : `${lot.lat},${lot.lng}`;
  return `https://www.google.com/maps/dir/?api=1&destination=${destination}`;
}

function mapPopupHtml(trail) {
  const current = statuses[trail.key];
  const status = current?.status || "Loading";
  const statusClass = statusClassFor(status);
  const updated = formatUpdated(current?.updated || "");
  const statusUrl = trail.sourceUrl || (trail.trailId ? trailStatusWidgetUrl(trail.trailId) : trail.url);
  const linkText = statusUrl.includes("trailforks.com") ? "Trailforks" : "Find status";
  const city = trail.displayCity || statuses[trail.key]?.city || trail.city;
  const lta = renderLTA(statuses[trail.key]?.lta || trail.lta || "Unknown");
  // One lot keeps the original single link; several are spelled out by name,
  // since the popup has room the list-view column does not.
  const lots = parkingLots(trail);
  const parkingLink = lots
    .map((lot, i) => {
      const label = lots.length === 1
        ? "Directions to parking"
        : `${lot.name || `Parking ${i + 1}`}`;
      const cls = lots.length === 1 ? "" : " map-popup-parking-multi";
      return `<a class="map-popup-link map-popup-parking${cls}" href="${parkingDirectionsUrl(lot)}" target="_blank" rel="noopener">🅿️ ${label}</a>`;
    })
    .join("");
  return `
    <div class="map-popup">
      <a class="map-popup-name" href="${trail.url}" target="_blank" rel="noopener">${trail.name}</a>
      <div class="map-popup-row"><span class="status-pill ${statusClass}">${status}</span></div>
      <div class="map-popup-meta"><strong>Updated:</strong> ${updated}</div>
      ${predictionPopupHtml(trail)}
      <div class="map-popup-meta"><strong>City:</strong> ${city}</div>
      <div class="map-popup-meta"><strong>Trail org:</strong> ${lta}</div>
      ${trail.accessNote ? `<div class="map-popup-meta"><strong>Access:</strong> ${accessNoteHtml(trail)}</div>` : ""}
      ${statsPopupHtml(trail)}
      ${rainPopupHtml(trail)}
      <div class="map-popup-links">
        <a class="map-popup-link" href="${statusUrl}" target="_blank" rel="noopener">${linkText}</a>
        ${parkingLink}
      </div>
    </div>
  `;
}

function renderMap(fitBounds = true) {
  if (!map || !markerLayer) return;
  markerLayer.clearLayers();
  const visible = getVisibleTrails().filter((t) => {
    const [lat, lng] = markerLatLng(t);
    return typeof lat === "number" && typeof lng === "number";
  });
  const points = [];
  visible.forEach((trail) => {
    const status = statuses[trail.key]?.status || "Loading";
    const icon = L.divIcon({
      className: "trail-marker-wrap",
      html: `<span class="trail-marker ${markerClassFor(status)}"></span>`,
      iconSize: [18, 18],
      iconAnchor: [9, 9],
      popupAnchor: [0, -9]
    });
    const latLng = markerLatLng(trail);
    // bindTooltip, not the native `title` attribute: the browser delays title
    // tooltips ~1s, whereas Leaflet shows this the instant the pointer lands.
    const marker = L.marker(latLng, { icon })
      .bindTooltip(markerTooltipText(trail), { direction: "top", offset: [0, -10], className: "trail-marker-tip" })
      .bindPopup(mapPopupHtml(trail));
    markerLayer.addLayer(marker);
    points.push(latLng);
  });
  if (fitBounds && points.length) {
    map.fitBounds(points, { padding: [40, 40], maxZoom: 12 });
  }
}

async function loadStatuses() {
  try {
    const response = await fetch("/api/status");
    if (!response.ok) {
      throw new Error(`Status request failed with ${response.status}`);
    }

    const data = await response.json();
    statuses = data.statuses || {};
  } catch (error) {
    statuses = Object.fromEntries(
      trails.map((trail) => [
        trail.key,
        {
          status: "Unavailable",
          detail: "Status feed unavailable",
          updated: ""
        }
      ])
    );
  }

  updateOpenCount();
  renderCurrentView();
}

// The live line under the title: "34 of 58 trails open", counted over every
// trailhead (filters do not change it). "Open" is the open bucket only —
// caution is not counted. With no real status at all (the feed is down), it
// says so rather than claiming none are open.
function updateOpenCount() {
  const el = document.getElementById("open-count");
  if (!el) return;
  const buckets = trails.map((t) => statusBucket(statuses[t.key]?.status || ""));
  const known = buckets.filter((b) => b === "open" || b === "caution" || b === "closed").length;
  const open = buckets.filter((b) => b === "open").length;
  el.textContent = known ? `${open} of ${trails.length} trails open` : "Status feed unavailable";
  el.closest(".title-live")?.classList.toggle("title-live-down", !known);
}

// Weather is fetched separately from status and never awaited by it: a forecast
// outage must not delay or break the thing people actually came for. Failure is
// silent by design — rainOutlook() already renders a placeholder for missing data.
async function loadWeather() {
  try {
    const response = await fetch("/api/weather");
    if (!response.ok) throw new Error(`Weather request failed with ${response.status}`);
    const data = await response.json();
    if (!data?.times?.length) return;
    forecast = { times: data.times.map(Number), weather: data.weather || {} };
  } catch (error) {
    return;
  }
  // No refit: weather arriving a moment after status must not yank a map the
  // visitor may already have moved.
  renderCurrentView(false);
}

// Same contract as loadWeather(): parallel, never awaited, silent on failure.
async function loadPredictions() {
  try {
    const response = await fetch("/api/predictions");
    if (!response.ok) throw new Error(`Predictions request failed with ${response.status}`);
    const data = await response.json();
    if (!data?.predictions) return;
    predictions = data;
  } catch (error) {
    return;
  }
  renderCurrentView(false);
}

// First draw: the list at once, the map once its container has been laid out,
// since Leaflet measures it.
function initialRender() {
  render();
  ensureMap();
  requestAnimationFrame(() => {
    map.invalidateSize();
    renderMap();
  });
}

filterButtons.forEach((button) => {
  button.addEventListener("click", () => {
    const filter = button.dataset.filter;
    if (filter === "all") {
      activeFilters.clear();
      collapsedSections.clear();
    } else {
      if (activeFilters.has(filter)) {
        activeFilters.delete(filter);
      } else {
        activeFilters.add(filter);
        collapsedSections.delete(filter);
      }
    }
    syncFilterControls();
    saveFilters();
    renderCurrentView();
  });
});

statusFilterButtons.forEach((button) => {
  button.addEventListener("click", () => {
    activeStatusFilter = button.dataset.statusFilter;
    statusFilterButtons.forEach((item) => item.classList.toggle("active", item === button));
    saveFilters();
    renderCurrentView();
  });
});

difficultyButtons.forEach((button) => {
  button.addEventListener("click", () => {
    activeDifficulty = button.dataset.difficulty;
    difficultyButtons.forEach((item) => item.classList.toggle("active", item === button));
    saveFilters();
    renderCurrentView(); // a filter, so it thins the map markers too
  });
});

const searchClearEl = document.querySelector("#search-clear");

searchEl.addEventListener("input", () => {
  searchClearEl.classList.toggle("hidden", searchEl.value === "");
  renderCurrentView();
});

searchClearEl.addEventListener("click", () => {
  searchEl.value = "";
  searchClearEl.classList.add("hidden");
  searchEl.focus();
  renderCurrentView();
});
restoreFilters(); // before the first render, so it draws the saved selection
initialRender();
loadStatuses();
loadWeather(); // in parallel, deliberately not awaited by loadStatuses()
loadPredictions(); // likewise

const infoBtn = document.getElementById('info-btn');
const infoModal = document.getElementById('info-modal');
const infoClose = document.getElementById('info-close');
infoBtn.addEventListener('click', () => infoModal.classList.remove('hidden'));
infoClose.addEventListener('click', () => infoModal.classList.add('hidden'));
infoModal.addEventListener('click', e => { if (e.target === infoModal) infoModal.classList.add('hidden'); });

const donateBtn = document.getElementById('donate-btn');
const donateModal = document.getElementById('donate-modal');
const donateClose = document.getElementById('donate-close');
donateBtn.addEventListener('click', () => donateModal.classList.remove('hidden'));
donateClose.addEventListener('click', () => donateModal.classList.add('hidden'));
donateModal.addEventListener('click', e => { if (e.target === donateModal) donateModal.classList.add('hidden'); });

const alertsBtn = document.getElementById('alerts-btn');
const alertsModal = document.getElementById('alerts-modal');
const alertsClose = document.getElementById('alerts-close');
const alertsTrailsEl = document.getElementById('alerts-trails');
const alertsFormEl = document.getElementById('alerts-form');
const alertsEmailEl = document.getElementById('alerts-email');
const alertsCountEl = document.getElementById('alerts-count');
const alertsClearEl = document.getElementById('alerts-clear');
const alertsStatusEl = document.getElementById('alerts-status');

// The most trails one address may follow. Keep in step with
// MAX_TRAILS_PER_SUBSCRIPTION in alerts.js, which refuses more (that file is not
// served, so the number is restated here).
const ALERT_MAX_TRAILS = 3;

// Show the Alerts button on staging only, for review before launch. Production
// keeps it hidden until the launch steps in private/ are done.
if (location.hostname.includes("staging")) alertsBtn.hidden = false;

// Grouped by the same sections the list view uses, so the picker reads in the
// order someone already knows the trails in. Favourites seed it, but only the
// first ALERT_MAX_TRAILS of them in page order.
function alertsTrailsHtml() {
  const sections = [...SECTION_ORDER, ...new Set(trails.map((t) => t.city))]
    .filter((city, i, all) => all.indexOf(city) === i);
  let seeded = 0;
  return sections
    .map((city) => {
      const inCity = trails.filter((t) => t.city === city);
      if (inCity.length === 0) return "";
      const rows = inCity
        .map((trail) => {
          const seed = favoritedTrails.has(trail.key) && seeded < ALERT_MAX_TRAILS;
          if (seed) seeded += 1;
          return (
            `<label class="alerts-trail"><input type="checkbox" value="${trail.key}"` +
            `${seed ? " checked" : ""}> ${trail.name}</label>`
          );
        })
        .join("");
      return `<div class="alerts-group"><h3>${SECTION_DISPLAY[city] || city}</h3>${rows}</div>`;
    })
    .join("");
}

function alertsChecked() {
  return [...alertsTrailsEl.querySelectorAll("input:checked")].map((el) => el.value);
}

// Also enforces the limit: at ALERT_MAX_TRAILS ticks, the other boxes are
// disabled until one is unticked.
function syncAlertsCount() {
  const n = alertsChecked().length;
  alertsCountEl.textContent = `${n} of ${ALERT_MAX_TRAILS} trails selected`;
  const full = n >= ALERT_MAX_TRAILS;
  alertsTrailsEl.querySelectorAll("input[type=checkbox]").forEach((el) => {
    el.disabled = full && !el.checked;
  });
}

// Built on open rather than at load, so the checkboxes reflect whatever is
// favourited right now. Favourites are the closest thing the site already has to
// "trails I care about", so they seed the picker and make the common case one
// click; unticking is cheaper than hunting for four trails in a list of 58.
function openAlerts() {
  alertsTrailsEl.innerHTML = alertsTrailsHtml();
  alertsStatusEl.textContent = "";
  alertsStatusEl.className = "alerts-status";
  syncAlertsCount();
  alertsModal.classList.remove("hidden");
}

alertsBtn.addEventListener('click', openAlerts);
alertsClose.addEventListener('click', () => alertsModal.classList.add('hidden'));
alertsModal.addEventListener('click', e => { if (e.target === alertsModal) alertsModal.classList.add('hidden'); });
alertsTrailsEl.addEventListener('change', syncAlertsCount);
alertsClearEl.addEventListener('click', () => {
  alertsTrailsEl.querySelectorAll("input:checked").forEach((el) => { el.checked = false; });
  syncAlertsCount();
});

alertsFormEl.addEventListener('submit', async (e) => {
  e.preventDefault();
  const trailKeys = alertsChecked();
  if (trailKeys.length === 0) {
    alertsStatusEl.textContent = "Pick at least one trail first.";
    alertsStatusEl.className = "alerts-status alerts-error";
    return;
  }

  const submit = document.getElementById('alerts-submit');
  submit.disabled = true;
  alertsStatusEl.textContent = "Sending...";
  alertsStatusEl.className = "alerts-status";
  try {
    const response = await fetch("/api/alerts/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: alertsEmailEl.value, trails: trailKeys })
    });
    if (response.status === 409) {
      alertsStatusEl.textContent = "Alerts are full for now while we try them out. Check back soon.";
      alertsStatusEl.className = "alerts-status alerts-error";
      return;
    }
    if (!response.ok) throw new Error(`subscribe failed with ${response.status}`);
    // Deliberately not "you're subscribed" — nothing is subscribed until the
    // link is clicked, and saying otherwise is how people conclude the alerts
    // are broken when the confirmation is sitting unread.
    alertsStatusEl.textContent = "Check your email for a confirmation link. Alerts start once you click it.";
    alertsStatusEl.className = "alerts-status alerts-ok";
    alertsFormEl.reset();
    syncAlertsCount();
  } catch (error) {
    alertsStatusEl.textContent = "That did not go through. Try again in a moment.";
    alertsStatusEl.className = "alerts-status alerts-error";
  } finally {
    submit.disabled = false;
  }
});

document.addEventListener('keydown', e => { if (e.key === 'Escape') { infoModal.classList.add('hidden'); donateModal.classList.add('hidden'); alertsModal.classList.add('hidden'); } });
