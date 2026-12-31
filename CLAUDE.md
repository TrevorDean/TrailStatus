# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

North Texas MTB Trail Status — a single-page site showing open/closed status for 60 mountain bike trailheads, with a list view and a map view. The live site is **https://trailstatus.bike/** (www too), the Worker's custom domain since 2026-12-13 — registered on Cloudflare Registrar, declared as `routes` in `wrangler.toml`. The old https://ntx.trailstatus.workers.dev/ still serves the same Worker, but its **page** redirects to trailstatus.bike (`public/move-origin.js`, a blocking classic script in `<head>`). Favourites and filters live in `localStorage`, which is per-origin, so the redirect carries them in the URL fragment (never sent to the server) and the new address writes them back only where it has none of its own, then strips the fragment. `/api/*` still answers on the old address. `workers_dev = true` in `wrangler.toml` is load-bearing: declaring `routes` turns the workers.dev address off by default.

This is a public repo. Project TODOs and drafts live in the gitignored `private/` directory (local machine only) — keep them and anything else non-public out of tracked files. Status data is scraped from Trailforks trail/region pages by regex-parsing their HTML (there is no Trailforks API in use). Everything runs on Cloudflare; there is no build step, no framework, and no linter — plain JS, HTML, and CSS. Tests are the `verify/` harnesses and the Playwright layout tests in `ui-tests/`.

## Commands

```bash
npm run dev        # wrangler dev --port 8788  (local dev; site at localhost:8788, API at /api/status)
npm run deploy     # runs the layout tests (predeploy), then wrangler deploy — deploy the live site (Worker "ntx")
npx wrangler deploy --env staging   # deploy to ntx-staging.trailstatus.workers.dev
node scripts/update-trail-status.js # manually run the status scraper (needs CLOUDFLARE_API_TOKEN env var)
curl -s https://trailstatus.bike/api/weather | head -c 300   # the forecast in KV (Worker cron writes it hourly)
node scripts/extract-trail-stats.js --local   # re-parse saved HTML in dump/ offline (no network)
npm run check:parking                        # verify hand-corrected parking hasn't been reverted (exit 1 on drift)
node scripts/check-manual-parking.js --update # deliberately accept new hand-corrected values
npm run verify                               # run the verify/ harnesses (see below)
npm run test:ui                              # layout tests in real Chromium + WebKit (ui-tests/; see "Layout tests")
npm run history -- --remote                  # read the status history archive (no UI by design)
node scripts/backfill-weather.js --dry-run    # fetch 92 days of past weather and report — writes nothing
node scripts/backfill-weather.js --days 20 --apply  # ...and load it into D1 (larger chunks are REFUSED — free-tier write limit)
npx wrangler d1 info ntx-history                # rows_written_24h — the real quota number, NOT the dashboard
npx wrangler tail ntx                           # live scheduled()/cron errors from production
npx wrangler d1 execute ntx-history --remote --command "SELECT source, COUNT(*)/58 AS hours, datetime(MAX(hour_ts),'unixepoch') FROM rain_hourly GROUP BY source"  # rain archive: radar hours vs NBM fills
npx wrangler dev --remote --test-scheduled      # run the real Worker against the REAL bindings
node scripts/build-episodes.js --remote       # derive the closure-episode training table (read-only)
npx wrangler secret put RESEND_API_KEY          # the alert sender's key (production)
npx wrangler secret put RESEND_API_KEY --env staging   # ...and staging; separate secret stores
CI=true npx wrangler d1 migrations apply ntx-history --remote           # apply migrations (CI=true is LOAD-BEARING)
CI=true npx wrangler d1 migrations apply TRAIL_HISTORY --env staging --remote  # staging is addressed by BINDING name
node scripts/build-episodes.js --remote --csv # ...as CSV, for plotting elsewhere
node scripts/fit-drying-model.js --remote     # fit the drying model + report its error (read-only)
node scripts/fit-drying-model.js --remote --write  # ...and regenerate public/drying-params.js (after each storm; add --close <in> to override the fitted close line, --window <from>-<to> the learned steward hours)
curl https://trailstatus.bike/api/predictions  # the live reopen/close estimates (KV, refreshed hourly)
npx wrangler d1 execute ntx-history --remote --command "SELECT trail_key, datetime(made_at,'unixepoch') made, basis, status, datetime(reopen_at,'unixepoch') reopen, datetime(close_at,'unixepoch') close FROM prediction_log WHERE made_at > strftime('%s','now','-7 days') ORDER BY trail_key, made_at"  # every estimate shown this week — grade against status_events
scripts/local-copy.sh                         # the weekly review's data: newest daily backup → ~/.cache/trailstatus/ntx-history.sqlite (0 D1 reads); then --db that file on the grade, refit and scoreboard
node scripts/grade-predictions.js --remote    # the weekly review: grade estimates since the last refit (read-only)
node scripts/grade-predictions.js --remote --since 2026-11-01 --until 2026-12-01   # ...any window
node scripts/accuracy-scoreboard.js --remote --write   # is the model getting better? one row per storm -> ACCURACY.md (read-only, ~120k reads)
node scripts/check-backups.js                 # age of the newest daily backup (exit 1 past 30 h)
scripts/verify-backup.sh                      # the restore drill: newest backup → scratch SQLite → counts + fit/grader diff vs live
BACKUP_DEST=<synced folder> scripts/backup-pull.sh   # weekly second copy, plus an encrypted private/
node scripts/extract-soil.js                  # re-check soil against scripts/soil.lock.json (exit 1 on drift)
node scripts/extract-soil.js --write          # look up soil and splice it into trails.js (one-time)
CI=true npx wrangler d1 migrations apply ntx-history --remote   # apply a new migrations/ file to the real archive
CI=true npx wrangler d1 migrations apply TRAIL_HISTORY --env staging --remote  # same for staging — by BINDING name, not db name
curl "http://localhost:8788/__scheduled?cron=*/5+*+*+*+*"  # fire the history cron by hand (needs `wrangler dev --test-scheduled`)
```

`CI=true` on the migration commands is not decoration. `wrangler d1 migrations
apply` asks "continue?" and, without a TTY to answer it, **exits having applied
nothing while still printing its explanatory blurb** — it looks like it worked.
`CI=true` makes it take the non-interactive fallback (`yes`). Always confirm with
`wrangler d1 migrations list` afterwards rather than trusting the output.

`staging` and `prod` are Cloudflare **deploy targets**, not git branches — they
are selected by the `--env` flag, not by which branch is checked out. Both share
the same KV namespace, so staging reads production's status data. There is no
deploy-on-push CI: pushing to `main` deploys nothing, and every deploy is manual.

The Cloudflare API token lives only in the GitHub Actions secret `CLOUDFLARE_API_TOKEN`; the cron injects it at runtime. It is not stored locally, so to run the scraper by hand pass it inline: `CLOUDFLARE_API_TOKEN=… node scripts/update-trail-status.js`.

That token is only needed for the **scraper's KV writes**. `wrangler` itself is separately authenticated with a stored OAuth session (`wrangler whoami` to check), so `wrangler dev` and `wrangler deploy` work locally without it.

## Architecture

Seven moving parts, connected by Cloudflare KV and D1 (namespace binding `TRAIL_CACHE`, id `84a3ba80...`):

### Weather data sources at a glance

Every weather number on this project, where it comes from, and how fresh it is. Details are in items 3, 5 and 6 below.

| What | Source | Grid | Updates | Where it lands |
| --- | --- | --- | --- | --- |
| **Rain received** (the rain of record) | **NOAA MRMS** radar QPE, `conus_QPE_01H`, via the NWS image service | 1 km | hourly, ~4 min after the hour; **only the newest hour is ever available** | `rain_hourly`, `source = 'mrms'` |
| Rain received, **backup** for any missed MRMS hour | **Open-Meteo NBM** (`models=ncep_nbm_conus`) | ~2.5 km | hourly; 46 h of past hours reachable | `rain_hourly`, `source = 'nbm'` |
| **Chance of rain**, next 8 h (the Rain 8h column) | Open-Meteo `best_match` → `precipitation_probability`, which is **NBM's** probability | ~2.5 km | cron hourly (see item 3) | KV `trail_weather` |
| Forecast vintages for backtesting | The predictor's own 7-day Open-Meteo `best_match` forecast: rain amount (HRRR), chance of rain (NBM), ET0 | ~3 km | one snapshot a day, ~12:00 UTC (since 2026-12-13) | `forecast_snapshots` |
| Temperature, ET0, humidity, wind, radiation | Open-Meteo `best_match` → **HRRR** | ~3 km | written once per hour, never revised | `weather_hourly` |
| Soil moisture (3 depths), soil temperature | Open-Meteo `best_match` → **ICON** (HRRR has no soil data) | ~11 km | written once per hour, never revised | `weather_hourly` |
| Model rain (**no longer the rain of record**) | Open-Meteo `best_match` → **HRRR** | ~3 km | written once per hour, never revised | `weather_hourly.precip_in` — fallback for hours before 2026-10-01, and for comparison |

**Why these sources (owner's decision, 2026-09-30).** The site owner chose MRMS for rain received, NBM as its backup, and Open-Meteo (whose rain probability is NBM's) for forecasts because they gave **the most accurate data when checked against a local rain gauge on Weather Underground**. That verification was the owner's own, done outside this repo; there is no Weather Underground integration here and none is planned (its API is not free for non-station-owners).

The comparison Claude ran the same day, for Big Cedar on 2026-09-30 (midnight to ~6 PM CDT), is kept here because it shows how far apart the options are:

| Source | Kind | Distance | Rain |
| --- | --- | --- | --- |
| NWS Redbird airport ASOS (KRBD) | gauge | 8.9 km | 0.35 in |
| TexMesonet Alvarado | gauge | 36 km | 0.24 in |
| USGS Joe Pool Lake (08049800) | gauge | 4.1 km | 0.08 in |
| **NOAA MRMS** (radar-only) | radar | trailhead | **0.19 in** |
| **Open-Meteo NBM** | model | trailhead | **0.17 in** |
| Open-Meteo ECMWF / ICON / GFS | model | 13–25 km cells | 0.21 / 0.06 / 0.03 in |
| HRRR as stored in D1 / as Open-Meteo served it later | model | 0.7 km | 0.28 / 0.10 in |

Two gauges 5 km apart differed 4×, which is the point: no single nearby gauge can stand in for a trail, and a model's first guess can differ from its own later answer by nearly 3×. Sources that were looked at and **not** used: USGS rain gauges (127 in the area, 15-min, free — but a gauge only speaks for its own spot, and the legacy `waterservices.usgs.gov` API returned 503s and is being replaced); CoCoRaHS (daily only, ~7 AM); NCEI GHCN-Daily (2–3 days behind); IEM's Stage IV/MRMS point API (its hourly endpoint already held values for hours that had not happened yet); Synoptic Data (needs an API token).

1. **Scraper (write side):** `.github/workflows/trail-status-cron.yml` runs every 5 minutes and executes `scripts/update-trail-status.js` — a plain Node script that fetches each Trailforks page with browser-like headers, regex-parses status/city/LTA out of the tag-stripped HTML, and writes two KV values via the Cloudflare REST API: `trail_statuses_1` and `trail_statuses_2` (the source list is split in half to stay under time limits). Each value is `{ updatedAt, statuses: { [key]: { status, updated, detail, city?, lta? } } }`. City/LTA from the previous run are preserved when a fetch doesn't return them.

2. **Site (read side):** the worker serves static assets from `public/` and handles `GET /api/status`, which merges the two KV parts. (On a cold/empty KV it falls back to scraping live from the Worker — but since Trailforks blocks Cloudflare, expect that fallback to return "Unavailable" statuses.) `public/script.js` fetches `/api/status`, matches results to the `TRAILS` array from `public/trails.js` by `key`, and renders rows grouped into city sections (`SECTION_ORDER`). `LTA_LINKS` in `script.js` maps trail-association names to clickable URLs.

3. **Weather (write side, hourly): `forecast-cache.js`, from the Worker's own `scheduled()`.** On the first 5-minute tick of each clock hour, `recordForecast()` fetches **Open-Meteo** and writes the KV value `trail_weather` through the `TRAIL_CACHE` binding — no API key, no token, and one request carries every trailhead's coordinates, so there is no batching. The request building and response shaping live in `public/weather.js`, imported by **both** `forecast-cache.js` and `handleWeather()` in `worker.js`, so the two cannot drift. The value is `{ updatedAt, times: [24 epoch seconds], weather: { [key]: { pop, precip, temp } } }` — one shared `times` array, since every location comes from a single request. **A failed fetch writes nothing**, leaving the last good forecast in place, and since the block is still from an earlier hour the next tick five minutes later simply tries again — the retry comes free with the cadence. `forecastIsDue()` is the hourly guard (pure; `verify/verify-forecast-cache.mjs`), and like the archives it is `waitUntil`-ed separately and swallows its own failure, so an Open-Meteo outage never touches status.

   Trailheads are grouped by coordinates rounded to 2 decimals (~1.1 km, finer than the model's own resolution) before the request, and the result is fanned back out to every key in the group — the skill parks share their parent region's coordinates, so this shrinks the request without changing an output value.

   **The chance-of-rain percentage is NBM's, not HRRR's.** The request names no model, and HRRR is deterministic (it has no probability), so Open-Meteo fills `precipitation_probability` from the NWS National Blend of Models — measured 2026-09-30, `best_match` matched `ncep_nbm_conus` exactly while raw ECMWF/ICON/GFS read far higher (43–93% vs 23–38%). The rain *amounts* in the same response are HRRR. This is the forecast source the owner chose (see "Weather data sources at a glance"), but it is **not pinned**: Open-Meteo could change what `best_match` uses without notice. Add `models=ncep_nbm_conus` to `weatherRequestUrl()` if that ever needs guaranteeing.

   Unlike the status scrape, this one **works fine from a Worker**: Open-Meteo does not block Cloudflare the way Trailforks does, which is why `GET /api/weather` can fall back to fetching live, and why `wrangler dev` shows a real forecast locally.

   **This used to be a GitHub Actions workflow, and was moved on 2026-11-24.** `.github/workflows/weather-cron.yml` ran `scripts/update-weather.js`, driven by a cron-job.org pinger hitting the `workflow_dispatch` API at `10 * * * *` with GitHub `schedule:` as a backup — because GitHub alone fired once in 20 hours on 2026-08-28. Even so, 50 of 400 runs failed on a single attempt (44 were undici's 10 s connect timeout from the runner, 3 were 429s from runners' shared IPs, 2 were 503s), each one emailing the owner; adding retries (2026-11-23) still lost a run on 2026-11-24 02:10 UTC when one runner could not connect for 90 s, while this Worker reached Open-Meteo every hour that evening. The Worker's own cron, meanwhile, fired all 288 ticks a day for 14 straight days. The workflow, the script and the cron-job.org weather job were retired together. **Open-Meteo does not block Cloudflare; Trailforks does** — this is not a precedent for moving the status scrape (see Legacy).

   **`handleWeather()` is still self-healing**, as a backstop rather than a mechanism: it treats a cached block with fewer than `DISPLAY_HOURS` future hours left — `futureHourCount()` in `public/weather.js` — as no better than an empty one and re-fetches live, falling back to the short cached block if Open-Meteo itself is down. `FORECAST_HOURS` stays **24** (displaying 8), so a stalled cron has a full day of margin before the UI notices.

   **Staging has no cron** (`crons = []`), so it never writes this key; fired by hand it would write the shared `trail_weather`, which is harmless here — unlike predictions, the forecast is identical whichever Worker fetches it.

   **The PAT is a single point of failure for the status scraper.** The fine-grained token (created 2026-08-10, `Actions: Read and write`, ~1-year expiry) authenticates the two cron-job.org status-batch jobs. When it expires they start returning 401 and **fail silently**: cron-job.org keeps firing, GitHub keeps refusing, and nothing surfaces in the Actions log because no run is ever created — and **status has no fallback**, since Trailforks blocks Cloudflare, so `/api/status` would quietly serve a frozen scrape. Rotation is tracked in `private/TODO.md` for July 2027.

4. **Status history (archive, every 5 min):** the Worker's `scheduled()` handler calls `recordStatusChanges()` in **`history.js`**, which reads the same two KV parts `/api/status` does, diffs them against the `trail_state` table in **D1** (`ntx-history`, binding `TRAIL_HISTORY`), and records anything that changed. Schema and reasoning: `migrations/0001_status_history.sql`. **Transitions, not samples** — an unchanged status writes nothing, so a normal run inserts one `scrape_runs` heartbeat row and no more.

   **The archive begins at `2026-08-30T05:15:07.609Z`** (2026-08-30 00:15 CDT, local) — the first `scrape_runs` heartbeat and the first batch of `status_events`, written the night the D1 database was created. **There is no data before that instant, and every trail's oldest row is a first observation, not a transition** (`prev_status` is NULL): the status it records had already been in effect for an unknown time. Any "how long has this trail been open/closed" question over a window reaching back past 2026-08-30 is therefore answering a shorter window than asked, and an initial `Closed` stretch is a lower bound, never the real duration. Confirm the true span before quoting a number:

   ```sql
   SELECT MIN(ran_at), MAX(ran_at), COUNT(*) FROM scrape_runs;
   ```

   The same query catches heartbeat gaps — a stretch with no runs is the scraper being down, not a trail holding its status, which is exactly the distinction `scrape_runs` exists to preserve.

   **This is the Cloudflare Cron Trigger that was deferred for weather, and here it is clearly right.** It touches `scripts/update-trail-status.js` zero times — that script is the load-bearing one and this feature deliberately does not go near it — and it needs no `D1: Edit` on `CLOUDFLARE_API_TOKEN`, because a Worker uses a **binding**, not a token. Nothing is scraped: the data is already in KV, so "Trailforks blocks Cloudflare" never applies.

   **`Unknown` and `Unavailable` are not statuses — they are the absence of an observation**, and `isRealStatus()` rejects both. `fetchStatus()` returns `Unavailable` on any fetch error, and with 58 trails polled every 5 minutes, recording `Open → Unavailable → Open` on every transient 403 would bury the real transitions within days. Skipping them is also why the diff compares against **`trail_state` in D1 rather than the previous KV value**: KV holds whatever was last scraped, D1 holds the last *real* status, so `Open → Unavailable (3h) → Closed` correctly records one `Open → Closed`. The two are not interchangeable.

   Statuses are stored **verbatim** (`Ideal`, `Very Dry`, `Prevalent Mud`, …), never collapsed into the three buckets `statusClassFor()` uses for the UI — bucketing is lossy and a future reader can always bucket, never unbucket. Writes go through one `db.batch()`, which is a single implicit transaction, so a run lands completely or not at all; a half-written run would leave `trail_state` ahead of `status_events` and silently swallow the next real transition.

   **There is no read endpoint and no UI, on purpose** — the archive is collected but not published. Read it with `npm run history` (add `--remote` for the real one). **Staging has its own database** (`ntx-history-staging`) and **no cron trigger**: staging shares production's KV, so a shared archive would mean two Workers recording the same transitions. Note the wrangler quirk — a staging migration is addressed by the **binding** name (`TRAIL_HISTORY --env staging`), not the database name, which fails with "Couldn't find a D1 DB".

5. **Weather archive (training data, hourly):** the same `scheduled()` handler also calls `recordWeatherHour()` in **`weather-history.js`**, which fetches Open-Meteo and writes one row per trailhead per hour into `weather_hourly` in the same D1 database. Schema and reasoning: `migrations/0002_weather_history.sql`. This exists to answer one question — **when will a closed trail reopen?** — and nothing reads it yet.

   **It fetches, where `history.js` only reads KV.** That is allowed here for the same reason `/api/weather` may fall back to a live fetch: Open-Meteo does not block Cloudflare. The "do not move scraping back onto a Worker" rule in Legacy is about **Trailforks only**.

   **Each hour is written ONCE, and never revised.** The first cron tick of an hour writes that hour; `MAX(hour_ts)` then makes every later tick skip, and the 48-hour catch-up only reaches hours *after* the newest stored one. So a stored value is the model's first estimate, minutes old, and Open-Meteo's later corrections never reach D1 — on 2026-09-30 Big Cedar's stored HRRR rain was 0.28 in while Open-Meteo was serving 0.10 in for the same hours an hour later. That is the main reason rain received moved to item 6. The unexplained step changes in the soil-moisture series come from the same mechanism: each hour is a snapshot of whichever ICON run was newest, and consecutive runs do not join smoothly.

   **`best_match` is TWO models, not one, and the response hides it.** HRRR (~3 km) supplies precipitation, temperature, ET0, humidity, wind and radiation; it publishes **no soil data at all**, so all three soil-moisture depths and soil temperature come from **ICON (~11 km)**. The payload reports a single lat/lng — the HRRR cell — so it looks like one grid. Measured 2026-09-04: 55 distinct HRRR cells vs **43 distinct ICON cells** for the 58 trailheads, soil sampled a median **4.94 km** (max 8.49 km) from the trailhead and a median **5.08 km** from its own rain cell. Two consequences: soil moisture is roughly 4× coarser than the rainfall it is paired with, and because Open-Meteo picks the model, **a change on their side would move the soil columns to another source mid-series with nothing in the data to mark it**. Pin `models=` if that provenance ever needs to be guaranteed.

   Soil moisture is also **not independent evidence**: it is ICON's own land-surface bookkeeping, downstream of ICON's rainfall and radiation, so its errors correlate with the model's rather than cancelling them. It is a pre-computed water balance, not a measurement — there is no soil probe at any trailhead — and it knows nothing about the specific dirt, which is what `hydGroup` is for. The only ground truth in this database is `status_events`: the steward's own decision. Everything on the weather side is a model output.

   **Rain and temperature are the wrong feature set, which is why the columns look the way they do.** Drying is a water balance — rain in, evapotranspiration out — so the archive stores `et0_in` (FAO Penman-Monteith, which already folds temperature, humidity, wind and solar radiation into one number) and **modelled soil moisture at three depths**, which is very nearly the quantity a steward is judging when they walk the trail. `ARCHIVE_VARS` in `public/weather.js` is the canonical list and **its order is the column order** of both the INSERT and the migration; append to it, never insert into the middle.

   What is stored, one row per trailhead per hour, keyed `(trail_key, hour_ts)` — `hour_ts` is epoch seconds at the top of the hour, UTC:

   | Column | Open-Meteo variable | Unit | Model | Why it is here |
   | --- | --- | --- | --- | --- |
   | `precip_in` | `precipitation` | inches | HRRR ~3 km | The model's rain, this hour only. **No longer the rain of record** — since 2026-10-01 that is `rain_hourly` (item 6); this stays as the fallback for older hours and for comparison |
   | `temp_f` | `temperature_2m` | °F | HRRR ~3 km | Context. Weak as a drying predictor on its own, which is the whole reason `et0_in` exists |
   | `et0_in` | `et0_fao_evapotranspiration` | **inches** | HRRR ~3 km | Water **out** — FAO Penman-Monteith reference evapotranspiration, already folding temperature, humidity, wind and radiation into one number |
   | `humidity_pct` | `relative_humidity_2m` | % | HRRR ~3 km | An ET0 input, kept raw in case a model wants it directly |
   | `wind_kmh` | `wind_speed_10m` | km/h | HRRR ~3 km | Surface drying. **Not** affected by `temperature_unit` |
   | `radiation_wm2` | `shortwave_radiation` | W/m² | HRRR ~3 km | Sun actually landing on the trail — the nearest thing to a shade proxy until canopy data exists |
   | `soil_moist_0_1` | `soil_moisture_0_to_1cm` | m³/m³ | **ICON ~11 km** | The surface a tyre meets |
   | `soil_moist_1_3` | `soil_moisture_1_to_3cm` | m³/m³ | **ICON ~11 km** | Just beneath it |
   | `soil_moist_3_9` | `soil_moisture_3_to_9cm` | m³/m³ | **ICON ~11 km** | The slow layer, which still holds water after the surface looks dry |
   | `soil_temp_f` | `soil_temperature_0cm` | **°F** | **ICON ~11 km** | Drying rate, and the freeze-thaw closures that are a different mode entirely |

   **Three depths rather than one, because the lag between them is the closure.** Big Cedar through the July storms:

   ```
                     precip   et0     RH    sm 0-1cm   sm 3-9cm
   2026-07-13 13:00   2.323   0.001   99%     0.492      0.286   first storm
   2026-07-15 21:00   2.425   0.002   90%     0.496      0.411   second storm
   2026-09-04 03:00   0.000   0.004   57%     0.168      0.226   seven weeks dry
   ```

   The surface saturates instantly and recovers fast; 3-9 cm lags badly on the first storm and only fills on the second. A trail whose surface has dried over a still-full subsoil ruts under a tyre, and a single-depth feature cannot see that difference.

   **Units are not per-variable, and this is the trap.** Open-Meteo applies `precipitation_unit` to **ET0** as well as rainfall, and `temperature_unit` to **soil temperature** as well as air temperature. So ET0 arrives in inches (~0.19 in/day, which reads like a broken number until you realise it is 4.75 mm/day) and soil temperature in Fahrenheit. Inches for ET0 is worth keeping — rainfall and ET0 in one unit makes the water balance a plain `precip_in - et0_in` subtraction — but changing either unit in `weather.js` silently rescales a stored column, so rename it in the same commit if that ever happens.

   **`forecast_snapshots` is the only table here that cannot be backfilled.** `past_days` returns the model's after-the-fact *analysis*, never the forecast that was actually available at the time, so backtesting "what would we have predicted on Tuesday" against the analysis grades the model with hindsight it never had and every score comes out flattering. One vintage per trail per day is captured, by the first prediction run at or after 12:00 UTC (`snapshotDue()` in `predictions.js`), from **the same 7-day forecast the predictor used**: raw rain, chance of rain and ET0, so a backtest can replay a prediction exactly (the predictor's weighting, amount × chance, can be redone from the two arrays). **Snapshots before 2026-12-13 were deleted** (migration 0006, the owner's call): they were cut from this item's archive request at ~9 PM Central and each held only 1–2 forecast hours in 72, with no chance of rain. Copies are in the backups taken before that date.

   Everything else here **is** backfillable, but **`past_days=92` does not mean 92 days of data.** Open-Meteo returns the full 92-day time axis and pads the far end with nulls: the real data starts **2026-07-04 08:00 UTC** for the HRRR variables and **2026-07-06 14:00 UTC** for the ICON soil ones. Everything before that is a row of NULLs — 38,686 of the 129,398 rows, about a third. Query `WHERE precip_in IS NOT NULL` (86,072 rows) when you want the usable record, and do not read `COUNT(*)` as coverage.

   This is exactly why `shapeArchiveResponse()` preserves NULL instead of coercing to 0. Coercing would have written 38,686 hours of confident, fabricated *zero rainfall* into the training set, in a region where zero rainfall is the common case and would therefore have looked entirely plausible. The empty rows are left in place rather than deleted so a later ERA5 backfill can `INSERT OR REPLACE` straight over them.

   To reach further back the ERA5 archive endpoint (`archive-api.open-meteo.com`, ~9-11 km, ~5-day lag, 1940 onward) is the option — but note it is a different model on a different grid, so it would put a seam in the features, and there is no status history before 2026-08-30 to join it to anyway. `scripts/backfill-weather.js` pulls 92 days (Open-Meteo's cap, asserted as `MAX_PAST_DAYS`) from the same endpoint and the same model as the live cron, so there is no seam. **The write budget is enforced by the script, and it bit once already** — see the incident below. `--days 20` is the safe bite; anything over ~28 days is refused unless you pass `--force`.

   **The D1 free-tier write limit, and the outage it caused on 2026-09-04.** The free tier allows **100,000 row writes per day**, reset at **00:00 UTC**. The first full backfill spent ~270,000 and took the status archive down for 17 hours. Four things made it worse than it should have been, and all four are now guarded:

   - **A row is not a write.** `weather_hourly` is `WITHOUT ROWID` with a composite primary key *and* `idx_weather_hour`, so every row costs about **two** writes. Sizing a chunk by row count understates it by half. `backfill-weather.js` now computes the real cost and **refuses** rather than warning. (The index was dropped on 2026-12-13, migration 0006 — its two queries now use the primary key — but the script still budgets two writes a row, because a backfill mostly replaces rows.)
   - **The blast radius is the whole account, not the script.** Once over, D1 refuses writes account-wide until midnight UTC — so the *Worker's* `scheduled()` writes started failing hours later, far from whoever ran the backfill.
   - **The two archives failed differently, and that is a design lesson.** `recordWeatherHour()` guards on `MAX(hour_ts)` and re-derives its catch-up window, so a rejected write is retried and every hour of 2026-09-04 is present. The status heartbeat is fire-and-forget — one row per run, no retry — so **every rejected run is a permanent hole in `scrape_runs`**. No `status_events` were lost only because no trail happened to change status. An idempotent writer survives a quota outage; a fire-and-forget one does not.
   - **The Cloudflare dashboard will not show you this.** Its analytics count writes through the **Workers binding**; the quota also counts **REST-API** writes, which is what `wrangler d1 execute` makes. The dashboard read 7k rows for the week while the quota was 2.7× blown. **`wrangler d1 info` (`rows_written_24h`) is the number that tells the truth** — it read 272,278 and was correct.

   Steady-state operation is nowhere near the limit: ~3,500 writes/day, about **3.5%** (~5,000 before `idx_weather_hour` was dropped) (all the daily quotas are in "Cloudflare free-plan limits" below). Only backfills are dangerous. To diagnose a repeat, `npx wrangler tail ntx` shows the scheduled runs and the D1 error verbatim; `wrangler dev --remote --test-scheduled` reproduces the production path exactly, against the real bindings.

   **Two chunk sizes, two unrelated limits — do not copy one to the other.** `weather-history.js` binds parameters, and **D1 caps bound parameters per statement at 100**, not rows: 12 columns means 8 rows per INSERT, derived from `COLUMNS.length` rather than hardcoded so adding a column narrows it automatically. Hardcoding 40 there failed at runtime with "too many SQL variables" and was invisible until the cron actually ran. `backfill-weather.js` writes SQL *literals* to a file instead, so its limit is request size, not parameters.

   The cron fires every 5 minutes because the status diff wants that cadence; `recordWeatherHour()` guards on `MAX(hour_ts)` so 11 of every 12 runs do one cheap SELECT and stop. A gap heals itself by catching up to **48 hours**, capped so an outage cannot produce an unbounded write burst. The two archives are `waitUntil`-ed **separately and each swallows its own failure** — status is load-bearing, and an Open-Meteo 503 must never cost a transition.

   **`status_events.reported_ts`** was added by the same migration. `reported_at` stays verbatim (it is the raw record); `reported_ts` resolves it to an absolute time, because Trailforks' string is the **steward's action time** and that is the correct label for a model predicting steward behaviour, where `observed_at` is only when the scraper noticed. **The precision is self-describing and callers must respect it**: a 10-character value is day-granular (`"Jul 17, 2026"`), anything longer is a resolved relative time (`"2 mins"`). Prefer `observed_at` for transitions this archive actually watched; `reported_ts` is for seeding events that predate 2026-08-30.

   **Trailhead coordinates are good enough for this — with one exception that matters.** Measured 2026-09-03: the 58 trailheads resolve to **55 distinct Open-Meteo grid cells**, median offset from true coordinates **1.25 km**, max 1.95 km (HRRR ~3 km; `models=gfs_hrrr` returns the identical cell, so `best_match` is already using it). The 2-decimal rounding in `groupByLocation()` collapses 58 into 55 and all three collapsed groups are genuinely co-located — **leave the rounding alone**. Temperature, ET0 and soil moisture vary smoothly over 3 km, and the offset is smaller than the trail systems themselves. **Rainfall is the weak link**, and it is what the model leans on hardest: North Texas convection drops 2″ on one cell and 0.1″ three miles away, and `past_days` is *model output, not a gauge reading*. That upgrade has now been made — rain received comes from NOAA MRMS radar since 2026-10-01; see item 6.

   **Soil is the largest non-weather driver.** `soilSeries`, `drainageClass` and `hydGroup` are on every entry in `trails.js`, looked up once from USDA NRCS SSURGO by `scripts/extract-soil.js` (free, no key, works anywhere — unlike the Trailforks tooling it needs no Actions runner). The spread is the whole point: **A=3, B=8, C=17, D=30**. Big Cedar is Stephen silty clay, group **D** (highest runoff, slowest to drain); Lindsey Park in Tyler is Pickton loamy fine sand, group **A**. Identical rain on those two does not produce remotely similar reopening times. Values are pinned in `scripts/soil.lock.json` and a bare `node scripts/extract-soil.js` exits 1 on drift, same discipline as `check:parking`. Note that trailhead coordinates are not survey markers — Tyler State Park's landed in a lake — so the lookup falls back through the parking coordinate and then a ring of offsets before giving up.

   **`scripts/build-episodes.js` derives the training table** — one row per closure episode, weather joined, written nowhere. An episode whose start predates the archive is flagged `start_known: 0`, because its duration is a **lower bound, not a duration**, and averaging those in biases every fit downward. `isClosedStatus()` there mirrors `statusClassFor()` in `script.js` (Wet and Prevalent Mud count as closed); that is a **modelling choice, not a fact about the data**, and if it changes in one place it must change in both.

   **Some closures are scheduled, and they must not be fitted as drying events.** Big Cedar is closed **every Sunday morning (reopening about 1pm) and all day Monday** — a standing steward closure with nothing to do with weather, recorded from the steward on 2026-09-04. It is encoded as `scheduledClosure: { windows: [{ day: 0, from: 0, to: 13 }, { day: 1, from: 0, to: 25 }] }` on that entry in `trails.js` — local weekday (0 = Sunday) and local hours, `to` past 24 running into the next day (Monday's closure ends 1am Tuesday). **Hours, not whole days** (changed 2026-10-15): with `days: [0, 1]` a rain closure at 3pm Sunday was written off as routine and got no estimate. `inScheduledClosure()`, `scheduledReopen()` and `pastSchedule()` in `closure-classify.js` are the readers, and `build-episodes.js` sets `scheduled: 1` on any episode the schedule fully explains. It **flags rather than filters** — excluding data is the modeller's call at fit time, and a mis-set schedule that silently deleted rows would be far harder to spot than one that mislabels them.

   Two details there are load-bearing. The weekday is **local (America/Chicago), never UTC**: the Monday closure begins around 9:40pm Sunday local, which is already Monday in UTC, so a UTC weekday gets it exactly backwards. And there is a **six-hour trailing grace**, because the steward reopens at 1:00am Tuesday rather than at midnight — without it that one hour of Tuesday rejects the whole episode. The grace is one-sided (the closure must still *start* inside a window, or within `LEAD_GRACE_H` before one), so a genuine weather closure that happens to begin on a Sunday and run to Thursday is not written off.

   **Classify the closure before predicting anything — `closure-classify.js`.** "When will this trail open next?" is only a weather question for closures the weather caused. A standing schedule is a calendar lookup, a concert is unknowable, a trail shut since March is not drying at all. `classifyClosure()` returns one of `weather` / `scheduled` / `known-non-weather` / `stale` / `unexplained`, and **only `weather` is `predictable`**; everything else must decline to answer rather than emit a date it cannot justify.

   It deliberately uses **only what is knowable at closure time** — no reopen — because a live predictor will not have one, and a labeller that used it would train on information prediction never has. The same module is imported by `scripts/build-episodes.js` and by the live predictor (`predictions.js`, item 7), so the training labels and the live path cannot drift.

   **Its rain window runs `RAIN_AFTER_CLOSE_H` (24 h) PAST the closure.** Stewards close as the rain starts or ahead of the forecast: Big Cedar closed at 3:26pm on 2026-09-30, in the middle of the 0.16 in hour that closed it, and a window ending at `closedTs` saw 0.008 in and labelled it `unexplained`. Widening it to 3 h moved that episode (and Arbor Hills') to `weather` — 36 usable episodes became 37. **Widened again to 24 h on 2026-12-03**, the owner's call, when Big Cedar closed at 8:20am on a forecast: 0.047 in by then, 0.114 in by 3pm, and the 3 h window still called it `unexplained`. 24 h is `WET_BY` in `drying-model.js`, so the classifier and `wasWetted()` now agree on which rain belongs to a closure. Only **observed** rain counts — the live path never passes the forecast in — so a closure ahead of the rain reads `unexplained` until the rain falls, then flips to `weather` on the next hourly run. The cost is the opposite error: a non-weather closure followed within a day by rain is now labelled `weather` (the `knownNonWeatherClosures` override still wins). `CLOSE_LEAD_H` (3 h) survives as a **separate** constant: it is where the fit reads the bucket level at closure, and changing it would move the fitted `close` threshold.

   **The status field cannot tell you the trail is wet.** 55 of 58 trailheads are Trailforks *regions*, which report a bare `Open`/`Closed` with no condition; only `trinity-track`, `western-heritage-park` and `erwin-park-skill-park` report the `Ideal`/`Dry`/`Wet`/`Prevalent Mud` vocabulary. For 95% of the network wetness has to be **inferred from `weather_hourly`** — which is the entire reason that table exists.

   **Measure drying from when the ground last got wet, not from `closed_at`.** `wetted_at` / `hours_drying` anchor to the last hour with rain, so a storm that continues after the gate shuts restarts the clock. Anchoring to `closed_at` assumes drying began the instant the trail closed, which is wrong in exactly the multi-day storm case where the answer matters most.

   **A scheduled closure does not start at midnight, and that cost us a false positive.** Big Cedar's *Sunday* closure was observed beginning **11:28pm Saturday** local. A bare weekday test called that Saturday, missed the schedule, and promoted a routine closure to the archive's only "usable drying event" — with zero rainfall behind it. `LEAD_GRACE_H` (6 hours) now leads the window as `REOPEN_GRACE` trails it; both are one-sided, so an ordinary weekday closure is still not swallowed.

   **A closure with no weather behind it is not a drying event, and must never be fitted as one.** If a trail closed and the archive shows **no meaningful rain AND no rise in soil moisture**, the weather did not cause it — something else did, and including it teaches the model that trails close out of a clear sky. `build-episodes.js` flags these as `no_weather_signal` and reports them separately from usable episodes.

   **Judge it on BOTH signals, never rainfall alone.** Rain is MRMS radar (HRRR `precip_in` before 2026-10-01) and `soil_moist_*` is ICON, and they genuinely disagree: at Mineola on 2026-09-03 HRRR recorded **0.03 in** while ICON recorded **0.80 in** — 27-fold, same day, same trail, and the soil moisture quadrupled in line with ICON. A rain-only rule would therefore also discard **real** rain closures that HRRR happened to miss, which is the more expensive error because those are the rows the model actually needs. Episodes where rainfall says nothing but the ground got wetter are flagged `model_disagreement` — investigate, do not discard.

   **And no automated rule is sufficient, which is the real lesson.** Mineola's 2026-09-04 closure was a **concert**. The `no_weather_signal` test did *not* catch it: ICON rain had fallen two days earlier, so the ground genuinely was wetter and the episode reads like an honest drying event. Only the site owner knew otherwise. Hence `knownNonWeatherClosures` on a `trails.js` entry — `[{ from, to, reason }]`, `to: null` meaning still open-ended — which records a cause no column can show and always overrides the inferred flags. Expect to keep adding these; races, trail work and park events all close trails, and the data cannot tell you so.

   **Expect the model to be a year away, and expect the first surprise to be a data-quality one.** (Written 2026-09-04; the Oct 1 storm changed this — a first model now exists, see item 7 — but the statistical point below still governs how far to trust it.) As of 2026-09-04 the archive holds 2 completed episodes, both Big Cedar, **both with zero rain in the preceding 72 hours, and both explained by the standing schedule above** — the archive currently contains *no* weather closures at all. Trail work, races and park events close trails too, and if those land in the training set the model learns that rain sometimes does not matter. Budget for hand-labelling the first season. The other constraint is statistical: every trail in a region sees the same storm, so 58 trails × 20 storms is **not** 1,160 samples — the effective count is nearer 20–30 independent events per year, which rules out machine learning and argues for a few-parameter physical model pooled across trails.

6. **Observed rain (archive, hourly): `rain-history.js` → `rain_hourly`.** The rain of record — "how much rain did this trail actually get" — is **NOAA MRMS radar**, with the **NWS National Blend of Models (NBM)** filling any hour MRMS was missed; `source` on every row says which (`mrms` / `nbm`). Open-Meteo is still the source for every *forecast* (the Rain 8h column, `forecast_snapshots`); this replaces only rain already received. Schema and reasoning: `migrations/0004_rain_hourly.sql`.

   **Why:** measured 2026-09-30 at Big Cedar, the stored HRRR value was 0.28 in, while the Redbird airport gauge (9 km) caught 0.35 in and the USGS Joe Pool Lake gauge (4 km) 0.08 in; Open-Meteo itself later revised that same HRRR hour to 0.10. `weather_hourly` keeps the model's *first guess*, captured minutes into the hour and never revised, so it is not an observation of anything.

   **MRMS source:** the NWS image service `mapservices.weather.noaa.gov/raster/rest/services/obs/mrms_qpe/ImageServer`, layer `conus_QPE_01H` (1 km, last hour's accumulation, published ~4 min after the hour). One `getSamples` POST with a multipoint returns every trailhead in ~0.5 s. The raw MRMS GRIB2 feed was rejected because a Worker cannot decode a 24-million-pixel PNG-packed grid inside its CPU limit. Four things about this service are load-bearing:

   - **It is radar-only, not gauge-corrected** — its own description says so. It under-read the Redbird gauge by half on 2026-09-30 (0.17 vs 0.35 in). The gauge-corrected MRMS Pass2 exists only as GRIB2; moving to it means a non-Worker job.
   - **Its pixel values are millimetres, although its legend says inches.** `mmToIn()` converts. 4.7 "inches" at Big Cedar would have been a flood; gauges read 0.08–0.35 in.
   - **It keeps only the newest hour.** Hour T is served from ~T+4 min until the next layer replaces it ~T+1h+4 min; after that it is gone from MRMS for good. That is what the NBM fill is for.
   - **A bad layer name returns HTTP 200 with an `error` body**, and a point outside coverage is simply absent from `samples`. `shapeSamples()` handles both; don't "simplify" it into trusting the status code.

   **The NBM fill (`hoursToFill()`):** an hour is filled from Open-Meteo `models=ncep_nbm_conus` once MRMS can no longer supply it — when the clock reaches T+2h, or as soon as a later MRMS hour is written — and only if it is absent. NBM was chosen over HRRR/best_match because it read closest to the radar and gauges on 2026-09-30 (0.17 in at Big Cedar vs MRMS 0.19). Three limits: a fill **never reaches before the archive's first hour** (it repairs gaps, it is not a backfill); it reaches back at most **`FILL_LOOKBACK_H` = 46 h** (Open-Meteo `past_days=2`), so a longer outage leaves hours with no row at all; and an **NBM hour is a model value**, not an observation — filter on `source` when that matters. The fill still runs when MRMS itself is down, so a radar outage degrades to NBM rather than to nothing. Fills are logged (`filled N missed MRMS hour(s) from NBM`) to `wrangler tail`.

   A row with `rain_in` NULL = fetched, no value for that point. A missing row = neither source covered the hour. Neither is zero.

   **Sampled at the trail's own point, not the Open-Meteo cell** — for both sources. 1 km pixels differ a lot inside a storm (Big Cedar on 2026-09-30: 4.7 mm at the trailhead, 9.6 mm at the 2-decimal rounded point 0.3 km away). `rainPoint()` uses the same precedence as `markerLatLng()` in `script.js` — primary lot, first lot, trail-level parking pin, then `lat`/`lng` — because ~17 `lat`/`lng` pairs are city-centre geocodes. It is restated in `rain-history.js` because `script.js` is browser-only; **change one, change both**.

   **Hour convention:** `hour_ts` is the **end** of the hour — the raster's `idp_validendtime` (never the clock), and what Open-Meteo's `precipitation` means — so `rain_hourly` joins `weather_hourly` on `(trail_key, hour_ts)` directly. `scripts/build-episodes.js` does exactly that in `mergeRain()`, putting each hour on its row as `rain_obs_in` + `rain_obs_source`.

   **Consumers:** `observedRain()` in `closure-classify.js` is the one accessor — `rain_obs_in` when present, else the HRRR `precip_in`, because every hour before 2026-10-01 has no archive row. An archive **zero** is a real observation and is *not* overruled by HRRR. `classifyClosure()` reports `rain_source` (`mrms` / `nbm` / `hrrr` / `mixed` / `none`) for its 72-hour window, and `build-episodes.js` carries it onto each episode, so a fit can tell radar-measured closures from modelled ones. **Episodes before 2026-10-01 are necessarily `hrrr`.**

   **Cost:** WITHOUT ROWID with only a primary key, so **one write per row** (weather_hourly costs two): 58 rows/hour ≈ 1,400 writes/day, ~1.4% of the free tier; a full 46-hour fill is ~2,700. Which hours exist is read from **one trail's** rows by primary key (~48 reads), because every hour is written for all trails in one batch — `MAX(hour_ts)` over the whole table would scan every row every tick. Once the current hour is stored, the rest of that hour's ticks skip without fetching. Waited on separately in `scheduled()`, swallowing its own failure, like the other archives. Staging has the table but, as ever, no cron.

7. **Drying model and live predictions: `drying-model.js` → `predictions.js` → KV `trail_predictions` → `GET /api/predictions`.** Estimates when a closed trail reopens and when an open one is about to close, shown as a second line in the list's Updated cell and an Estimate row in the map popup.

   **The model is one water bucket per trail** (`drying-model.js`, pure, shared by the fit, the Worker and `verify/`): every hour `W ← min(cap, max(0, W + rain − k·ET0))`; a trail closes when `W` rises through `close` and reopens when it drains to `open`, snapped forward to the steward's daylight reopening window. That window is **learned** by the fit (the middle 90% of real reopen hours, 6 AM–7 PM as of 2026-12-12) and only decides where a guess is *placed* — reopenings outside it still count. The owner proposed 5 AM–11 PM on 2026-12-12; the practice test called it a tie (best-model reopen error 35.5 h vs 35.2 h learned, slightly earlier bias), so the learned window was kept. `--window` overrides it if that ever changes. `rain` is `observedRain()` — never restated. `k` is per soil `hydGroup` times a per-trail multiplier shrunk toward 1.

   **Every trail has its own numbers (2026-12-09, the owner's call — four soil groups were too coarse).** Three per trail, each starting at the shared value and pulled toward the trail's own best fit by `n / (n + S)`, `n` its closures: a **drying multiplier** (`trailMult`; shade, slope, drainage), a **steward delay** (`trailDelay`, hours from "drained" to "reopened" — Creekside and River Legacy ~50 h, Marion Sansom ~2 h; `delay` is the shared value), and a **close line** (`trailClose`, only for trails with ≥3 rain closures whose own line scored better on past storms). `trailRate()` / `trailDelay()` / `trailClose()` in `drying-model.js` are the readers; a trail without its own value uses the shared one. Multiplier and delay trade off against each other (Boulder: fast drying, long delay) — read them as a pair, not as physics.

   **The practice test decides what ships, not the in-sample fit.** `fit-drying-model.js` runs **leave-one-storm-out**: storms come from the regional mean of observed rain (`stormStarts()`, a raining hour after 48 dry ones); each is hidden in turn, everything is refitted on the rest, and the hidden storm is predicted. Storms, not trails, are the independent unit — every trail sees the same storm — and this is the live site's real position. The pull strength `S` and whether to use delays are picked by that test, and the per-trail drying ships only if it beats today's model (`SHRINK` 1, no delay); per-trail close lines ship only if they catch at least as many hidden-storm closures for no more false alarms. The verdict is written into `practiceTest` in the params file. First run (2026-12-09, 10 storms with closures): reopen error **35.1 h vs 38.4 h**, band ±50 h (was ±71), bias −7.9 h (was −15.3); close lines 82 caught / 70 false vs 80 / 74.

   **Trails that never close get a "Likely muddy" note instead of warnings.** `neverCloses` is fitted, not hand-set: a trail whose bucket crossed the close line **while open** in ≥3 storms and that has never once been closed on Trailforks (10 trails as of 2026-12-09: Cameron Park, Tyler SP, Bonham, Bridgeport, Eisenhower, Jeff Laquey, Lacy Point, Maxwell Creek, Red Kane, Woodway). Its steward does not post closures, which does not make it dry — so instead of a close warning (always false there), while its bucket is over the line `predictTrail()` returns `basis: "muddy"` with `muddyUntil` (when it drains to `open`), and the page shows "Likely muddy until ~Fri AM" in caution amber with a ride-with-judgement title (the owner's wording, 2026-12-09). The "while open" matters: trails shut since before the archive also have no open→closed change. Re-derived every refit, so one real closure takes a trail off the list. `allWeather` (Oak Cliff) wins over it: no note there.

   **Fitted, not hand-set: `scripts/fit-drying-model.js` → `public/drying-params.js` (GENERATED — do not edit).** It reads the archive through `loadArchive()` / `deriveEpisodes()` (exported from `build-episodes.js` so both read it identically) and fits two drying variants side by side, as the owner asked (2026-10-13): **ET0** and **average temperature** (degree-hours above 40/50/60°F). The winner is the lower **leave-one-trail-out** error — each trail predicted with parameters fitted without it, the position every trail is in before its own history exists; in-sample error is printed but never used to choose. First fit, 2026-10-13, 37 episodes on 33 trails:

   | variant | LOTO mean abs error | median | 80th pct | other storms (not Oct 1) |
   | --- | --- | --- | --- | --- |
   | **ET0** (chosen) | **28 h** | 23 h | 47 h | **22 h** |
   | temp > 40°F | 34 h | 25 h | 53 h | 34 h |

   ET0 wins because the days after a storm are cloudy and humid, and temperature cannot see that. Fitted values: `cap` 1 in (a 4-inch storm saturates the same bucket a 1-inch one does — the rest runs off), `open` 0.1 in, `close` 0.20 in (the 20th percentile of the bucket at real closures; matches the ~0.19 in that closed Big Cedar on 2026-09-30), rates A 2.5 / B 2.2 / C 1.6 / D 1.4 — sand dries ~1.8× faster than clay. The ±47 h band (80th percentile LOTO error) is what the page quoted until 2026-12-14; it is no longer shown (the owner's call: too much detail for riders, and meaningless on the "Likely muddy" note), though `bandHours` still drives the `overdue` cut-off and stays in `/api/predictions`. **It rests on essentially one storm** — re-run `--write` after each new storm and expect the numbers to move.

   **They have moved; the values above are the first fit, not the live one** — `public/drying-params.js` is always the truth. Refits: 2026-10-31 (Oct 15–16 + Oct 30 storms, 50 episodes, LOTO 49.4 h, `close` raised to 0.388 in to cut Oct 30's false alarms, `cap` 6, `open` 0.01); **2026-11-26** (+ the Nov 14–16 storm, **105 episodes on 39 trails, LOTO 42.1 h, band ±72 h**, `close` back down to **0.206 in** as the Nov 15 closures pulled the 20th percentile down). Graded live the week of 2026-11-19: reopenings were predicted **too early** almost everywhere (median ~49 h at 48 h+ lead, but ~1–3 h inside 24 h), and "Should be dry" typically led the steward's reopening by **1–4 days**. **2026-12-09** (+ the Dec 3 and Dec 5–6 storms, **132 episodes, LOTO 43.8 h, band ±71 h**): rates slowed ~25–35% (A 4.0 / B 5.6 / C 4.0 / D 2.8), `cap` 2.5, `open` 0.03. The fit put `close` at 0.132 in — the Dec 3 closures made ahead of the rain sit near an empty bucket and drag the 20th percentile down — but replaying every trail since Oct 1 on observed weather, 0.132 caught 6 more closures for 39 more false alarms, so it ships at **0.206 via `--close`** (`closeFitted` keeps the fitted value visible). That week's grading: no closure went unwarned, ~49 false-alarm trail-storms (11 on trails never closed on Trailforks), reopenings still 1–2 days early past 24 h lead.

   **The backtest is flattering in one known way:** after the closure it drains the bucket with OBSERVED weather, where the live path has only a forecast. `forecast_snapshots` is what an honest forecast-vintage backtest needs once it holds a few storms.

   **Declining is a feature.** Only a `weather`-category closure (the classifier, item 5) gets a time, and even then only if the bucket was actually wet from 72 h before to 24 h after the closure (`wasWetted()`). Sister Grove shut 2026-09-28, two days before any rain, and stayed shut 277 h; "reopens now" was 270 h wrong and attributing the next storm was worse, so it gets nothing. Likewise a trail whose bucket drained more than the band ago but is still shut gets `basis: "overdue"` and no time — the model no longer explains it (Fossil Creek, a week after drying). Within the band it shows "Due to reopen" — "Should be dry" until 2026-12-12, renamed because the model never observes the ground: it predicts when stewards reopen, and the steward delay cannot be told apart from drying it got wrong. **The schedule shapes every time** (2026-10-15): a scheduled closure carries `reopenAt` = the window's end, shown to the hour ("Reopens Tue 1 AM"), unless the bucket is still over `close` then — or the trail is still shut past it — in which case it becomes a drying estimate timed from the window's end; any reopening that lands inside a window moves to its end (`pastSchedule()`); and a forecast closure inside a window is dropped unless the bucket is still over `close` when the window ends, which is then the warning time. `basis` on each entry says why: `weather` / `forecast` / `open` / `all-weather` / `never-closes` / `muddy` / `scheduled` / `known-non-weather` / `stale` / `unexplained` / `overdue` / `unknown-start` / `no-data`. **An `allWeather: true` trail is never warned of a closure** (`basis: "all-weather"`): Oak Cliff Nature Preserve stays open in the rain by design — its rocky ground rides fine after a storm (the owner's call, 2026-12-09) — so every warning there was a false alarm. A closed all-weather trail is still timed like any other.

   **Live path:** `recordPredictions()` runs from `scheduled()` in its own `waitUntil`, once per clock hour on the first tick at least 8 minutes past it, so the hour that just ended is already in `rain_hourly` (`predictionsDue()`, guarded on the KV value's `updatedAt`; until 2026-12-17 a "55 minutes since the last run" guard crept a tick earlier every hour and ran ~28 times a day). It reads `trail_state`, 30 days of `status_events` (`closureStarts()` — when the CURRENT closure began; a closed-to-closed change or a first sighting with nothing rideable before it is an unknown start, never timed from when we saw it), 10 days of weather + rain, **plus** a second read back to 13 days before any older closure — without it, trails still shut from Oct 1 read as `unexplained` because the rain had slid out of the window. Then a 7-day Open-Meteo forecast (`predictionForecastUrl()` in `public/weather.js`) in which **rain is weighted by its probability** — 0.5 in at 30% enters as 0.15 in. Open trails are warned only when the bucket **rises through** `close` within 48 h; a trail merely still damp is not "about to close".

   **Prediction log: `prediction_log` (migration 0005), reviewed weekly.** KV holds only the newest run, so each run also writes one row per trail whose estimate carries a time (`reopenAt` / `reopenAfter` / `closeAt`, including scheduled reopenings) — what the site actually showed, and when. Joined to `status_events` it grades the live path honestly: reopening error by lead time, closures that got no warning, and false alarms, all against the forecast the model really had (the fit's backtest uses observed weather). Written after the KV put and swallowing its own failure, so a log error never costs the estimates. `logRows()` is pure and covered by `verify-drying-model.mjs`. Nothing on a dry day; a storm is a few hundred writes a day. **The owner's standing process (2026-10-21): review the log once a week, then retune the model** — refit with `fit-drying-model.js --write` after any storm. **`scripts/grade-predictions.js --remote` is that review in one command** (read-only, ~7 s): storms, reopening error by lead time, unwarned closures and false alarms per trail per storm, then whether a refit is due. Its grading rules are written in its header; the code that applies them is `scripts/grading.js`, shared with **`scripts/accuracy-scoreboard.js`**, which grades every storm since the log began (one row per storm, tagged with the model version live at its start, read from the git history of `drying-params.js`) and writes `ACCURACY.md` (GENERATED) — the answer to "is the model getting better?". Re-run it at the end of each weekly review. With no `--since` it grades everything since `fittedAt` in the params file, so **a review run weeks late still covers every storm in between** — nothing is lost by waiting: the Worker archives status, weather and estimates continuously, and the refit always re-reads the whole archive. What a storm is (`stormStarts()` / `stormOf()`) lives in `scripts/storms.js`, shared with the fit's practice test so the two never disagree. First storm graded by hand (Oct 15–16, before the log existed): 1 of 4 close warnings right, 4 closures unwarned, all in the heaviest rain west of Fort Worth.

   **The observed-rows cache (2026-12-17).** The 10 days of weather + rain were ~29k D1 rows a run, re-read every hour to add one. Rows older than **72 h** never change (the weather catch-up reaches 48 h back, the NBM rain fill 46 h), so each run stores them in KV under **`trail_predictions_obs`** (`trail_predictions_staging_obs` on staging) and the next run reads only the hours after the cache's end from D1, ~10k rows. The model gets **exactly the same rows** — replayed hourly over Dec 11–16 on a backup copy, 129 runs with and without the cache gave byte-identical predictions. A missing, unreadable, wrong-version or too-old cache means a full D1 read, the old behaviour; a failed cache write only costs the next run a full read. **The one thing that changes settled rows is a hand-run `backfill-weather.js --apply`: delete that KV key afterwards** (`npx wrangler kv key delete trail_predictions_obs --binding TRAIL_CACHE --remote`), or the cache serves the pre-backfill rows for up to 10 days. `packObservations()` / `unpackObservations()` / `freshReadFrom()` are pure and covered by `verify-drying-model.mjs`. The cache is ~460 KB and parses in ~2 ms.

   **Cost:** ~33k D1 rows read per run (measured 2026-10-13), ~16% of the free tier's 5M/day, until the cache above cut it to ~10k plus the older-closure read; two KV writes an hour (estimates + cache); D1 writes are the prediction log and 58 snapshot rows a day. `rain_hourly` **and `weather_hourly`** are queried with every `trail_key` named, because their only index is the `(trail_key, hour_ts)` primary key — a bare `hour_ts >= ?` scans the whole, ever-growing table (`weather_hourly` had `idx_weather_hour` for this until 2026-12-13; it cost ~1,400 writes a day and was dropped). That is 59 bound parameters; D1's cap is 100.

   **Display** (`predictionInfo()` in `script.js`, the one reader): coarse on purpose — "Estimated to reopen ~Thu afternoon", "May close today evening" — because the model is good to about a day. "Estimated to reopen" (a bare "Reopen" until 2026-12-13) keeps it from reading like the exact "Reopens Tue 1 AM" of a scheduled closure. Parts of the day are whole words, morning (to noon) / afternoon (to 5 PM) / evening, in the list as well as the popup: the list's old "PM" beside "eve" read as two wordings of one time (changed 2026-12-13). An estimate shows only while the live status still agrees with it, since predictions are up to an hour old. `loadPredictions()` follows `loadWeather()`'s contract: parallel, never awaited, silent on failure.

## Backups and restore

**Everything is in [`BACKUPS.md`](BACKUPS.md)** — schedule, each step of the daily run, how a backup is checked, the key, cost, the restore runbooks, and how to recreate every secret. Read it before touching any `scripts/backup-*` file or restoring anything. The short version:

- **Three layers:** D1 Time Travel (7 days, in place); a daily encrypted export at 09:02 UTC to releases in the private repo `TrevorDean/TrailStatus-backups` (14 daily / 8 weekly / 12 monthly); a weekly copy plus an encrypted `private/` to a Google-Drive-synced folder by `scripts/backup-pull.sh`.
- **A bad copy is never kept:** `backup-d1.js` checks every table against the live database and fails the run on a mismatch. healthchecks.io emails if no run reports in for 30 h.
- **The proof is the drill:** `scripts/verify-backup.sh` restores into scratch SQLite and diffs `fit-drying-model.js` and `grade-predictions.js` against live. Yearly, and after changing any backup script.
- **The age private key** (`~/.config/trailstatus/backup.key`, plus password manager and paper) is the only thing that can read a backup. Never print it.
- **A full restore needs Workers Paid for the month** (~650k writes; the free tier's 100k/day is account-wide). **Do not apply migrations before loading a dump** — it carries `d1_migrations`.
- **The D1 READ limit (5M/day, account-wide) blocked the archive on 2026-12-12**, 16:31 UTC to midnight, after a morning of backup testing read ~4.5M on top of the Worker's ~1.1M. Blocked reads stop `recordStatusChanges()` dead (it reads `trail_state` first), leaving a permanent `scrape_runs` hole. **One backup test, drill or refit-and-grade cycle per UTC day**; check `rows_read_24h` in `wrangler d1 info` before anything heavy; iterate on a restored `--db` copy, which reads nothing. Costs per operation are in BACKUPS.md, "The read budget".
- `alert_*` data leaves every backup after 14 days; `public/index.html` promises this, so keep `ALERT_KEEP_DAYS` and that wording in step.

## Cloudflare free-plan limits — read before anything heavy

The account is on **Workers Free**. These limits have taken the site's archive down
twice: D1 **writes** on 2026-09-04 (a backfill, 17 h) and D1 **reads** on 2026-12-12
(a morning of backup testing, 16:31 UTC to midnight). Sources:
[Workers](https://developers.cloudflare.com/workers/platform/limits/),
[D1](https://developers.cloudflare.com/d1/platform/limits/) and
[KV](https://developers.cloudflare.com/kv/platform/limits/) limits, plus the D1 and KV
pricing pages for the daily quotas (checked 2026-12-12; re-check if they look stale).

**Daily quotas are account-wide and reset at 00:00 UTC (6 or 7 PM Central).** Going
over one blocks that operation for **everything on the account** — the Worker's crons
included — until the reset, however small the next request. That is the dangerous
kind: a manual job run from a laptop takes the live archive down hours later.

| Daily quota (Free) | Limit | This project, normal day | What breaks when it runs out |
| --- | --- | --- | --- |
| **D1 rows read** | **5,000,000** | ~1.6M until 2026-12-17 (Worker ~1.1M, daily backup ~0.45M; ~2.2–3.3M on a weekly-review day). After that day's changes — the prediction cache, one run per clock hour, the incremental backup check and the review on a local copy — expected ~0.5M every day, review days included (re-measure with `wrangler d1 insights`) | Every D1 query fails. `recordStatusChanges()` reads `trail_state` first, so status history stops (a permanent `scrape_runs` hole); predictions freeze |
| **D1 rows written** | **100,000** | ~3,500 (an index entry counts as a write; a storm adds a few hundred) | Every D1 write fails: same archive outage |
| **KV writes** | **1,000** | ~364 (statuses 288 from the GitHub scraper, forecast 24, predictions 24, the predictions' observed-rows cache 24) | Status, forecast and prediction updates fail; the site shows stale data |
| KV reads | 100,000 | ~900 + ~4 per page view | `/api/*` fails; the page shows no statuses |
| Worker requests | 100,000 | ~3 per page view (`/api/status`, `/api/weather`, `/api/predictions`); static files are free | Error 1027 on the API routes |

| Per-run / size limit (Free) | Limit | Note |
| --- | --- | --- |
| CPU per invocation, HTTP **and cron** | 10 ms | Network and D1 waiting does not count. Over → Error 1102, that run is killed |
| Subrequests per invocation | 50 | Each `fetch()` (Open-Meteo, MRMS) counts |
| D1 queries per invocation | 50 | A `db.batch()` counts as one |
| D1 bound parameters per query | 100 | `rain_hourly`'s IN list uses 59 |
| D1 database size | **500 MB** | 33 MB on 2026-12-13 (68 MB before migration 0006 dropped the old snapshots and `idx_weather_hour`), growing ~0.3 MB/day |
| D1 Time Travel | 7 days | Paid: 30 |
| Cron triggers per account | 5 | 1 used (staging has `crons = []`) |
| KV writes to one key | 1 per second | |

**Rules for heavy work** (a refit, a grade, a backup test, a restore drill, a backfill,
any ad-hoc `wrangler d1 execute` over a big table):

1. **Check first:** `npx wrangler d1 info ntx-history` → `rows_read_24h` and
   `rows_written_24h`. These are the real quota numbers; the dashboard undercounts
   (it misses REST-API traffic, i.e. everything `wrangler` does).
2. **One heavy job per UTC day.** Costs: refit ~0.4M reads, grade ~0.2M, restore drill
   ~0.6M, daily backup ~0.45M with a full count (Sundays) or ~0.05M incremental
   (BACKUPS.md, "The read budget"). A day that already includes a full-count backup
   has room for about one more.
3. **Run the review, and iterate, on a restored copy, not on D1.** `scripts/local-copy.sh`
   loads the newest daily backup into `~/.cache/trailstatus/ntx-history.sqlite`; pass
   `--db <that file>` to `grade-predictions.js`, `fit-drying-model.js` and
   `accuracy-scoreboard.js`. That costs **zero** D1 reads, so repeated runs are free.
   **No data is lost by the copy stopping at its 09:02 UTC export:** the refit reads the
   whole archive and stamps `fittedAt` with the day its data ends (not the day it ran),
   the next grade starts from `fittedAt`, and the scoreboard re-scores everything since
   the log began — so anything after the copy is graded next time. Use `--remote` only
   when the newest hours matter (a storm still in progress).
4. **Never scan a growing table on a schedule.** Every query that runs from a cron must
   use a primary key or an index; an unindexed `MAX()` or `COUNT(*)` grows by the day
   (`forecast_snapshots` cost 161k reads a day before it was fixed).
5. **Large writes are refused by the script, not by memory**: `backfill-weather.js`
   computes its write cost and stops over ~28 days unless `--force`.

**Workers Paid ($5/month)** lifts every daily quota above (25 billion D1 reads and 50M
writes a month, unlimited KV, no request cap), raises a database to 10 GB, CPU to 30 s
and subrequests to 10,000. It can be switched on the same day to end a block, and is
required for a full restore (BACKUPS.md).

## Email alerts (the only personal data here)

Visitors give an email address, tick trails, and get one message when a chosen trail flips from closed to rideable. `alerts.js` holds the decisions (pure, no D1, no network), `alerts-store.js` the D1 writes, the Resend call and the four HTTP handlers, and `public/index.html` + `public/script.js` the panel behind the header's **🔔 Trail Alerts** button.

**The detection half already existed, and was not rebuilt.** `recordStatusChanges()` computes exactly these transitions every 5 minutes; it used to return only a count. It now returns `events` too, and `scheduled()` chains `sendReopenAlerts()` onto it — **after** the archive batch commits, and inside its own `.catch()`. The archive is the load-bearing half: a transition lost to a mail failure is gone forever, while a mail lost to a D1 failure is retried next tick. Recomputing the diff in the send path would have been a second definition of what a transition is.

**The stakes are asymmetric, and every guard leans one way.** A missed alert costs someone one ride; a wrong one is in a stranger's inbox permanently. So: `prev_status === null` (a trail's first-ever sighting) never sends; `isRealStatus()` in `history.js` already drops `Unknown`/`Unavailable`, which is what stops a transient Trailforks 403 reading as "all 58 trails just opened"; and an unconfirmed address is filtered in the SQL *and* again in `selectRecipients()`.

**Double opt-in is not optional, because anyone can type someone else's address.** A row exists the moment the form is submitted, but `confirmed_at IS NULL` means nothing may ever be sent to it. The anti-bombing guard is `SIGNUP_COOLDOWN_MIN` (15 min) on `last_signup_at`: repeat submissions still update the trail list, so a real person editing their choices is never blocked — what is rate limited is the outbound mail. `MAX_SIGNUPS_PER_DAY` (500) is a circuit breaker on top, because D1's write quota is **account-wide** and a signup flood would take the status archive down with it.

**Unsubscribe must never act on a GET.** Mail clients and corporate link scanners fetch every URL in a message; a GET that deleted would silently unsubscribe people who never clicked. The link in an email points at `/api/alerts/manage`, which renders a button that POSTs. Every alert also carries RFC 8058 `List-Unsubscribe` + `List-Unsubscribe-Post` headers — Gmail and Yahoo require them on bulk mail, and the spec makes them a POST, which is exactly what makes them safe. Unsubscribing **deletes** the rows rather than flagging them: someone who asked to be gone should not have their address kept.

**Sends are claimed before they are sent.** `alert_sends` takes an `INSERT OR IGNORE` row keyed `(email, trail_key, event_at)` — `event_at` is the transition's `observed_at`, not the send time, which is what makes it stable across retries — and only rows whose `meta.changes === 1` are actually mailed. A cron retry, a status that flaps closed/open/closed, and two overlapping invocations all collapse onto one email. `scrape_runs` has permanent holes because its writer had no equivalent; here the failure would be visible to a stranger rather than to a query. The retry sweep is bounded twice: `MAX_SEND_ATTEMPTS` (3) and `SEND_STALE_H` (6), the latter because a trail that opened six hours ago may be shut again and mailing about it is worse than silence.

**Scheduled reopenings are suppressed.** Big Cedar reopens on its steward's calendar twice a week; mailing people about that would teach them these alerts are noise. `scheduledOverlap()` is the test, and the caller reads the closure's start time from `status_events` to use it. When that lookup finds nothing (a closure older than the archive), the answer is "not explained" and the mail **goes out** — unexplained-therefore-send is the right bias.

**Rollout limits and the send delay (2026-12-22, the owner's call).** The launch is a small beta: **3 trails per address** (`MAX_TRAILS_PER_SUBSCRIPTION`, restated as `ALERT_MAX_TRAILS` in `script.js`, whose picker disables the other boxes at 3 and seeds at most 3 favourites) and **50 addresses** (`MAX_SUBSCRIBERS`: confirmed ones plus pending ones whose link has not expired). A new address past 50 gets **409 `full`** and the panel says alerts are full; an address already on the list can still change its trails. That 409 does reveal whether an address is listed, but only while the list is full. Raise both constants in `alerts.js` as the rollout grows. **Mail waits `ALERT_DELAY_MIN` (3) minutes and goes only if the trail is still open**, because stewards sometimes flip a status by mistake and back: `sendReopenAlerts()` no longer mails the events the tick just recorded; it reads the last `ALERT_LOOKBACK_MIN` (60) minutes of `status_events` (by `idx_events_time`, empty on almost every tick) and `dueReopenings()` keeps, per trail, only the newest event, and only if it is a reopening at least 3 minutes old. With a 5-minute cron that is the first tick after the reopening was seen, 5 to 10 minutes later; a flip that Trailforks reverses between two scrapes is never seen at all. An expired pending address that signs up again now gets a fresh link and `created_at` (it used to be re-sent its expired link). Review the wording with `node scripts/preview-alert-emails.js` (add `--staging`). **The 🔔 button shows on staging only** (a hostname check in `script.js`); production keeps `hidden` until launch.

**Secrets and config.** `RESEND_API_KEY` is a Wrangler secret, per environment (`npx wrangler secret put RESEND_API_KEY`, and again with `--env staging`); it is the project's first Worker secret. Without it the alert paths no-op rather than failing, so a deploy that forgets it is quiet rather than broken. `SITE_ORIGIN` and `ALERTS_FROM` are `[vars]` in `wrangler.toml` — the origin is configured, never inferred, because the cron send path has no request to derive one from and a staging run must never mail anyone a link into production. Sending needs a verified domain in Resend plus SPF/DKIM/DMARC records; that is dashboard-and-DNS work and it gates the first real send. **Deliverability is the risk most likely to bite**, and it fails silently — no bounce, no error, just nobody getting alerts.

**Privacy.** The site stores an email address and a list of trail keys, nothing else. That is stated on the panel itself and in the Info modal, along with one-click unsubscribe and deletion by writing to `ntxtrailstatus@gmail.com`. Keep it that way: any new column here is personal data.

### One definition of "closed", finally

`public/status-buckets.js` is now the single source for the open/closed/caution line, exporting `statusBucket()`, `isClosedStatus()` and `isRideableStatus()`. It replaced **four** copies: `statusClassFor()` and the inline filter in `getVisibleTrails()` (both `public/script.js`), `isClosedStatus()` in `scripts/build-episodes.js`, and the fifth the alerts would have added. It lives in `public/` because the browser needs it too, like `trails.js` and `weather.js`.

This is still a **modelling choice, not a fact about the data** — `status_events` stores every status verbatim so the line can be redrawn — but it is now redrawn in one place. `verify/verify-status-buckets.mjs` pins the pre-refactor behaviour by transcribing all three originals and comparing against them for every string the scrapers can emit; that harness is what stops a "cleanup" from quietly changing which trails the Closed filter shows.

`scheduledOverlap()` and `REOPEN_GRACE` moved from `scripts/build-episodes.js` to `closure-classify.js` for the same reason — the Worker cannot import a module that pulls in `node:child_process`. `build-episodes.js` re-exports both (plus `isClosedStatus`) so existing callers, including `verify/verify-weather-history.mjs`, keep working.

**A bug surfaced in that move.** `scheduledOverlap()`'s comment claimed "a closure that starts the evening before a scheduled day is still that day's closure", and `onScheduledDay()` accepted such a start — but the hour-by-hour scan then began at that same evening hour, found a weekday outside the schedule, and returned 0. Big Cedar's real Saturday 11:28pm start of the **Sunday** closure was therefore never flagged as scheduled. The scan now skips the lead-in, bounded by the same one-sided `LEAD_GRACE_H`. **This changes training labels**: evening-start scheduled closures that were previously labelled `scheduled: 0` are now `1`, which is what the definition always said they should be. The two episodes already in the archive are unaffected — both start on a day that is itself scheduled — but re-derive `episodes.csv` before fitting anything.

### Deployment (Worker, not Pages)

The live site is the Cloudflare **Worker** `ntx` (`wrangler.toml`: `main = worker.js`, `public/` as assets, plus an `ntx-staging` env), deployed with `npx wrangler deploy`. (There used to be a `public/.assetsignore` excluding `_worker.js` from the asset upload; both are gone.)

**Always pair a deploy with a commit + push to GitHub.** A production deploy (`npm run deploy`) ships whatever is in the working tree, so the repo must reflect exactly what's live. Whenever you deploy, also `git add`/`commit` the deployed changes and `git push` to the current branch's GitHub remote — do not deploy and leave the commit for later. (This is a workflow rule for Claude, not something the `deploy` npm script does automatically.)

The project started on Cloudflare Pages, but the Pages project no longer exists (verified via API 2026-07-15). The last Pages leftover is gone too: `npm run dev` is now plain `wrangler dev`, so local dev and production both run `worker.js`.

### Legacy

Scraping originally ran as a scheduled Cloudflare Worker (`cron-worker/`), but was moved to GitHub Actions because **Trailforks started blocking requests coming from Cloudflare** — do not move scraping back onto a Worker. The old cron worker was deleted from Cloudflare and removed from the repo on 2026-07-15. `research/` is a saved copy of dorba.org used when reverse-engineering trail sources.

## Trail data: one canonical source

`public/trails.js` is the **single source of truth** for every trail. It exports `TRAILS` and is imported by all three consumers:

- `worker.js` — `import { allSources }` (cold-start scrape only)
- `scripts/update-trail-status.js` — `import { sourcesForBatch }` (the cron scraper)
- `public/script.js` — `import { TRAILS as trails }` (frontend rendering)

**Adding or changing a trail is one entry in `public/trails.js`.** Add the org to `LTA_LINKS` in `public/script.js` too if it is a new one. The `batch: 1 | 2` field decides which staggered cron job scrapes it; `type: "region" | "trail"` selects the parse strategy. `key` is the join key against KV.

Eight optional fields are **hand-maintained and never regenerated** by a sweep, so they are easy to overlook:

| field | when to use it | count |
| --- | --- | --- |
| `difficulty` | Override the computed band when Trailforks' ratings are wrong. `"Beginner" \| "Intermediate" \| "Expert"`. | 12 |
| `statsUrl` | When the trail-listing page isn't `url + "/trails/"` — e.g. a single-trail entry that still has a region listing. `trinity-track` (Willow Park) and `western-heritage-park`. Also a region Trailforks has renamed: the old address still serves the status, but its `/trails/` redirects to the overview page and the sweep parses 0 trails (`frisco-northwest-community-park`, `knob-hills`, `northshore`, found 2026-12-28). | 5 |
| `parkingSource` | `"manual"` — the parking coords are **not reproducible from a scrape**, either because Trailforks' pin is wrong or because it serves no pin at all. A sweep must never overwrite these. | 12 |
| `parking` | An array of lots, for a trailhead with more than one. Replaces `parkingLat`/`parkingLng`; implies `parkingSource: "manual"`. `northshore`. | 1 |
| `parkingPlusCode` | An Open Location Code used as the directions destination when Google misroutes the raw coordinate. `cedar-hill-state-park`; `northshore`'s MADD Shelter carries the per-lot `plusCode` equivalent; `mtm-youth-ranch` and `possum-kingdom-lake` (the owner's plus codes). | 4 |
| `allWeather` | `true` on a trail that does not close for rain by design; the predictor never warns it will close. `oak-cliff-nature-preserve`. | 1 |
| `dryingMult` | Hand-set drying speed, multiplied into `trailRate()` on top of the fitted rate — the owner's local knowledge for a trail the fit cannot learn (no posted closures, so no reopenings). `red-kane-park` at 2 (2026-12-15), which shortens its "Likely muddy" note. Faster drying also crosses the close line less often, so a refit could drop such a trail from `neverCloses`. | 1 |
| `accessNote` | `{ text, title, url }` — a condition on getting in (a pass, a waiver), shown by `accessNoteHtml()` in `script.js` as a small link under the name in the list (inside the name cell, so no new grid cell) and an Access row in the map popup. `mtm-youth-ranch`: adults need a pass (2026-12-28). | 1 |

Counts are current as of the last edit — `npm run check:parking` reports the
`parkingSource` figure, and the others are a one-line filter over `TRAILS`.

`soilSeries` / `drainageClass` / `hydGroup` are a different kind of field: they
are on **all 58** entries, were looked up once by `scripts/extract-soil.js`, and
are never re-swept. They are not hand-maintained, but they are not regenerated
either — `scripts/soil.lock.json` is what keeps them honest.

### `parkingSource: "manual"` — do not overwrite these

`difficulty` and `statsUrl` are safe because the stats sweep regenerates
`trail-stats.js`, not `trails.js`. **Parking is different**: `extract-parking.js`
emits coordinates for *every* trail, and those get spliced into `trails.js`
by hand from the run log. A trailhead corrected by hand will be handed back to
you as the original wrong value on the next sweep, and splicing the whole batch
in will silently revert the fix.

`parkingSource: "manual"` is the marker that prevents that, and it is now
enforced from both ends rather than relying on anyone remembering:

1. **`extract-parking.js` never emits these trailheads.** It partitions on the
   flag before fetching, so a flagged trailhead is not even requested. It appears
   in a `skipped` list carrying a reason and *no coordinates*, so there is
   nothing to paste in by accident.
2. **It also holds back any trailhead whose scrape would blank good data.** A
   page that yields no pin for an entry that already has coordinates lands in
   `blanked`, not `results` — the quiet version of the same hazard, where the
   splice writes an empty list over a correct value rather than a wrong one.
   This catches a pin disappearing upstream *before* anyone thinks to flag it.
   Output is `{ scraped, spliceable, skipped, blanked, results }`; **`results`
   is the only splice-able array, and is safe to paste wholesale.**
3. **`npm run check:parking` fails if a flagged entry drifts.** Values are
   pinned in `scripts/manual-parking.lock.json`. Run it after any splice. It
   catches both the coordinates changing and the `parkingSource` flag going
   missing — the latter being what a wholesale paste actually does.

Changing a hand-corrected value on purpose means
`node scripts/check-manual-parking.js --update`, which rewrites the lock as its
own reviewable diff instead of letting the change ride along inside a sweep.

The check verifies **stability, not correctness** — it knows a value changed, not
whether it is right. Correctness still comes from the real world.

A `parking` array or a `parkingPlusCode` always implies the flag, since
`extract-parking.js` can only ever emit a single bare coordinate per trailhead.

The case that motivated the field: Trailforks' pin for **Marion Sansom** was
8.12 km from the park, stale rather than merely imprecise. Since `markerLatLng()`
prefers parking coords over `lat`/`lng`, that put the *map marker* in the wrong
place too, not just the directions link. It was corrected by hand to
2501 Roberts Cut Off Rd, Fort Worth (commit `fd3df43`).

Trailforks is the only parking source, so **staleness upstream is invisible from
inside the repo** — a wrong pin looks exactly like a right one. Corrections come
from spotting them in the real world; the field exists so a correction sticks.

Note `lat`/`lng` cannot be used to check parking coords. They are not surveyed
trailhead positions — commit `1ff5e21` geocoded them from each trail's `city`
field via Nominatim, and about 17 of 58 are city-center approximations. Four of
the `city` values ("North Dallas Region", "Far North Region", "South Dallas
Region", "East Dallas Region", "Mid-Cities Region") aren't real places, so those
fell back to a metro centroid: `katie-jackson-park-dorba`'s `lat`/`lng` was 0.05 km
from downtown Dallas, 25.7 km from its parking pin — and there the *parking* was
the correct one. It was moved by hand on 2026-10-11 to the middle of the trail
system (33.00738, -96.81722, from the OSM loops), because the 8h forecast, the
Weather.com link and `weather_hourly` all read `lat`/`lng`; its `weather_hourly`
rows before that date are downtown Dallas weather. Soil re-resolved unchanged. 23 of 58 pairs are >2 km apart, so the comparison flags 40% of
the dataset without indicating which side is wrong.

This replaced an earlier arrangement where the list was copy-pasted across four files. `public/_worker.js` no longer exists — local dev and production both run `worker.js` now.

## Frontend features

All in `public/script.js` + `public/index.html`, no framework:

- **Moss theme** — `public/theme-moss.css`, loaded after `styles.css`, overrides it with cream paper (F2EFE6) under a faint drafting grid that covers the whole page, evergreen (1B342B), moss (2C4A3E) and one lime accent (C5F26E), Manrope type and JetBrains Mono labels (owner's call, 2026-12-15; tried on staging on branch `design/moss`). It changes no layout track, so the grid footgun below is untouched. **Each map dot is exactly its list pill's colour** — lime Open, yellow Caution (`--caution`), coral red Closed (EE6B57, dark text), pale grey Unknown — so change a status colour in both rules together. `--warn` amber stays for caution **text** (stale dates, "May close", "Likely muddy"), where yellow would vanish on cream. The fonts come from **Google Fonts**, which sees each visitor's IP; vendoring them into `public/vendor/` like Leaflet would end that. Delete the file and its `<link>` to get the earlier look back. **The header** (2026-12-15): the `h1` is two spans, "North Texas MTB" at about 75% of the size of "Trail Status" on a lime block; under it a live line (`.title-live`, a pulsing lime dot and "42 of 58 trails open", set by `updateOpenCount()` from the open bucket over every trailhead, regardless of filters, and "Status feed unavailable" with a grey dot when nothing real came back); with an inline `.site-ridge` SVG of rolling hills and a dashed lime trail across its foot (stretched with `preserveAspectRatio="none"`; the trail keeps its dashes via `vector-effect`). The staging marker appends a `.staging-tag` element rather than rewriting the text. **The favicon** is the same mountain badge: `public/favicon.svg`, plus `favicon-32.png` rendered from it. **The iPhone home-screen icon** is different (2026-12-31, the owner's pick of five mock-ups): the header's hills, sun and dashed trail, running off the right edge, on lime. Its source is `assets/apple-touch-icon.svg` (not served); `public/apple-touch-icon.png` and an identical `apple-touch-icon-precomposed.png` (older Safari asks for that name) are 180px renders of it, made with Playwright's Chromium. A home-screen bookmark keeps the icon it got when it was added — if no icon loaded then, iOS shows the title's first letter, "N" — so re-adding it is the only refresh. The old bike icon is kept at `assets/favicon-bike.png`, outside the served files.
- **One page, map then list** (no view switcher since 2026-12-15, the owner's call). The map is on top and the list under it; `renderCurrentView(fit)` draws both on every filter change, and `fit = false` (used when weather or predictions arrive) leaves a map the visitor has moved where it is. Below the list, the Trail Organization and Community link sections start **collapsed** (`class="manual-checks collapsed"` in `index.html`) and open on a click of their heading. The map is Leaflet over OpenStreetMap, vendored in `public/vendor/leaflet/` — not a CDN. Markers are `L.divIcon`s coloured by status, built in `renderMap()`; `initialRender()` draws the list at once and the map a frame later, once Leaflet can measure its container.
- **Parking** — markers are placed at the trailhead's parking lot when known. `parkingLots(trail)` is the one accessor: it normalises both data shapes into an array of `{ name, lat, lng }`, so nothing downstream has to branch. `markerLatLng()` pins the lot flagged `primary` (else the first) and falls back to `lat`/`lng`; `parkingDirectionsUrl(lot)` takes a lot (not a trail) and builds the Google Maps link — from `lot.plusCode` when it has one, else the coordinates. Google sometimes snaps a raw coordinate to the nearest road instead of the lot (Northshore's MADD Shelter misrouted that way), so a lot may carry a full Open Location Code that Google resolves exactly. **It must stay percent-encoded**: an unencoded `+` reads as a space in the query string and the destination silently fails to resolve. On a single-lot trailhead the field is `parkingPlusCode` at the trail level; `parkingLots()` folds it into the lot so both shapes behave alike. A plus code changes the directions link only — the marker always uses `lat`/`lng`, so move the coordinates too if the pin itself is wrong. Conversely, `markerLat`/`markerLng` move **only** the marker and win over every lot — used where two entries share a lot and would stack (`katie-jackson-park-skillpark` sits on the Yellow Loop, the north half of the trail system, while its directions still go to the Haverwood Ln lot; `erwin-park` and `erwin-park-skill-park` both carry one — the skills area at its own Trailforks position by the south lot, the main trails at the Erwin Park trail start ~430 m north-east). They separate once zoomed in; at whole-region zoom any two trailheads in one park still merge, which no honest coordinate can fix. All 60 trailheads currently have parking coordinates — 48 whose values a sweep can reproduce, and 12 flagged `parkingSource: "manual"` that it cannot; see the splice guard below for why each is flagged.
- **Trailheads with more than one lot** use `parking: [{ name, lat, lng }, …]` in `trails.js` instead of `parkingLat`/`parkingLng` — never both. One entry currently does: `northshore` has 3. List view renders one numbered button per lot (`🅿️1 🅿️2 🅿️3`, name on the `title`/`aria-label`); the map popup spells the names out. **Array order is the button numbering, so never reorder it to move the marker** — set `primary: true` on the one lot the marker belongs at instead. Northshore needs this: its lots are listed in the order a rider would consider them, but lot 1 is 3.4 km from the trail and only lot 2 is on it (0.06 km), so the marker is pinned to lot 2 while the buttons keep the given order. **The number is deliberate** — lot names vary in length and the last grid track is a fixed 280px shared with the Trailforks link, so a name-labelled button would overflow it. A single-lot trailhead still renders the original `🅿️ Directions` button, unchanged.
- **Rain 8h** — an 8-hour chance-of-rain forecast per trailhead, in the list column and the map popup: a peak percentage plus eight hour bars. `rainOutlook(trail)` is the one accessor (nothing else reads `forecast` directly, the way `parkingLots()` is the only reader of the parking shapes) and it slices the window **at read time**, taking the hours at or after the current one — the cron writes hourly but the page is read continuously, which is why `public/weather.js` fetches 12 hours to display 8. It returns `null` when a trailhead has no data or the cached block has aged out, and every caller renders the same `—` placeholder from that, so the row keeps its cell count. `loadWeather()` runs in parallel with `loadStatuses()` and is never awaited by it: a forecast outage must not delay or break the status render. It re-renders with `renderCurrentView(false)`, which skips the map refit, so weather arriving a moment after status cannot yank a map the visitor has already moved. The bar palette is deliberately **blue, not the status palette** — green/amber/red already mean open/caution/closed here, so a red bar would read as a closure. **The entire Rain 8h field is one anchor, in both views** — in the list column the number, the icon and all eight bars; in the map popup the title, strip, hour labels and call to action — so a click anywhere in it opens `weatherPageUrl()` (Weather.com's hourly page, which resolves a lat/lng straight to the right city). One anchor rather than several: they would all point at the same page, and a screen reader would announce the same link repeatedly on every row. **Everything inside is therefore decoration** — `rainBarsHtml()` is `aria-hidden` and the icon with it — and the anchor alone carries the name, via `rainLinkAttrs()`, which puts a short `aria-label` (read on all 58 rows) and the hour-by-hour numbers in `title`. In the popup the `🌧 Weather` call to action is a **`<span>`, not an `<a>`**: the block around it is the anchor, and nesting anchors is invalid HTML that browsers silently unnest. It keeps the `.map-popup-link` class, which is styled by class rather than element, so it still reads as a link. Coordinates rather than the scraped `city`, which is sometimes a region rather than a town. The icon is what widened the track from 110px to 126px, so the bars kept their width instead of being squeezed. In the map popup the same link sits **under the hour strip** rather than in the links row, and that block renders for every trailhead — carrying just the link when there is no forecast, which is exactly the case whose visitor most wants somewhere else to look. The list placeholder, having no number to hang a link on, stays inert.
- **Reopen / close estimates** — a second line in the Updated cell ("Estimated to reopen ~Thu afternoon", "May close today evening", "Due to reopen", "Likely muddy until ~Fri morning" on a trail whose steward never posts closures) and an Estimate row in the map popup, from `/api/predictions`; see architecture item 7. Kept inside an existing cell because of the grid footgun below.
- **Staging marker** — `script.js` appends "STAGING" to the `h1` and page title when the hostname contains `staging`, so the two environments are distinguishable at a glance.
- **Favorites** — starred trails persist in `localStorage` under `ntxmtb-favorites` and render in a "Favorites" section above the city groups.
- **Collapsible sections** — clicking a section heading collapses it; state lives in `collapsedSections` (favorites uses the sentinel key `__favorites__`).
- **Filters** — region (`[data-filter]`), status (`[data-status-filter]`: All / Open+Caution / Closed), Avg Difficulty (`[data-difficulty]`: All / Beginner / Intermediate / Expert), and a free-text search over trail and city names. `getVisibleTrails()` applies all four, and both views render from it.
- **Persistence** — region, status and difficulty round-trip through `localStorage` under `ntxmtb-filters`, restored by `restoreFilters()` before the first render. **The search text is not saved** (the owner's call, 2026-12-18): every visit starts with an empty box (`autocomplete="off"`, and `restoreFilters()` clears it, since some browsers refill fields on reload), and a `search` saved before then is ignored. Restored values are validated against the controls that still exist, so a renamed region or retired band can't strand someone on an empty list; a corrupt entry falls back to defaults rather than throwing during module init. Saving happens only in the click and input handlers, so a visit with no interaction writes nothing. A `view` saved before 2026-12-15 is ignored.
- **Info, Donate and Alerts modals**, closed by backdrop click or Escape. All three are listed by name in the one shared `keydown` handler at the bottom of `script.js` — a fourth must be added there too. The **Alerts** panel (🔔 in the header) is a modal specifically so it stays off the list-view grid; its 58 checkboxes are built on open, not at load, and seed themselves from `ntxmtb-favorites`. See the Email alerts section above.

### The list-view grid has a footgun

Columns are `Trail Name | Status | Rain 8h | Updated | City | Avg Difficulty | Trail Org | Trail Info and Directions`. The heading row and the data rows are **two separate CSS grids** that only line up if every track resolves identically — so the template must contain **no content-sized (`auto` / `max-content`) track**. The last track once was `auto`, sizing to the word "DIRECTIONS" in the heading but to two buttons in a row; the difference was redistributed across the `fr` tracks and every column drifted. It is a fixed `280px` now.

For the same reason, heading nudges are addressed as explicit `nth-child(n)` positions rather than `:last-child` / `:nth-last-child(2)`, which silently re-target themselves whenever a column is added.

**Adding a column touches five places, and all five must move together:** the two `grid-template-columns` (`.trail-heading` and `.trail-row`), the `.trail-heading span:nth-child(n)` nudges, both copies of the heading `<span>`s in `render()` (the favorites table *and* the city-section table), the cell in `renderRow()`, and the hardcoded count in `verify-stats-toggle.mjs`. The Rain 8h column is the worked example: inserted at position 3, it pushed City from 4 to 5 and the links column from 7 to 8, and its track is a fixed `110px` — eight bars across it leave ~13px each, which is why the strip carries no text labels (any would wrap or force a content-sized track).

## Trail stats (difficulty rating, mileage, climb)

`public/trail-stats.js` exports `TRAIL_STATS`, keyed by trail `key`, with four aggregates per trailhead derived from its sub-trails. **It is generated — do not edit by hand** (see maintenance tooling below).

| field | meaning |
| --- | --- |
| `avgDifficulty` | mean difficulty over *rated* sub-trails: white .5, green 1, blue 2, black 3, dbl black 3.5, pro 3.5 |
| `totalMiles` | summed sub-trail distance, 1dp |
| `totalClimbFt` | summed climb, feet |
| `ftPerMile` | `totalClimbFt / totalMiles`, nearest foot |
| `trailCount` / `ratedCount` | sub-trails found / of those, ones with a difficulty |

### Displayed difficulty: bands, and hand-set overrides

**`avgDifficulty` is never shown.** It stays in the data for re-banding and
debugging, but the UI shows only a band name — "Intermediate", not "Intermediate 1.8".

`difficultyLabel(trail)` resolves it, and this is the important part:

1. if the `trails.js` entry has a **`difficulty`** field, that wins outright;
2. otherwise the band comes from `DIFFICULTY_BANDS` — Beginner ≤1.4, Intermediate ≤2.2, Expert above;
3. otherwise `null` (no stats and no override).

**Trailforks rates a number of these parks wrongly, so 12 of 58 currently carry a
manual `difficulty` override.** Expect the displayed band to disagree with
`avgDifficulty` — that is the system working, not a bug. Overrides live in
`trails.js`, which the sweep never regenerates, so they survive a re-scrape;
`trail-stats.js` is regenerated and must never hold them.

Current spread: **20 Beginner / 31 Intermediate / 9 Expert**.

**The bands and the Avg Difficulty filter's options must stay in step** — a band
with no matching option is unreachable, and an option with no band is permanently
empty. (An earlier four-band scheme had exactly this problem: "Expert" matched
nothing and two "Advanced" parks were unreachable.) The filter reads
`difficultyLabel()` too, so an overridden trailhead filters where it reads.

Unrated sub-trails are excluded from `avgDifficulty` but still count toward distance
and climb. Trailheads whose Trailforks page lists no sub-trails are **omitted from
`TRAIL_STATS` entirely** rather than stored as zeroes — `statsRows()` returns `null`
for them, so any new consumer must handle a missing key. One trailhead is in this
state: `erwin-park-skill-park`, which has an override so it still shows a band, but
has no stats panel.

### Where stats appear

Four places: the **Avg Difficulty column** in list view (band name only), a **hover
tooltip** on the trail name (desktop), a **stats block in the map popup**, and the
**marker hover** (name + miles + climb, no status).

**Both hovers must feel instant.** Two traps, both already worked around:
- The list tooltip is anchored to `.trail-row`, *not* `.trail-name-cell`, because that cell sets `overflow: hidden` and would clip it. It uses `transition: opacity 0s`.
- Map markers use Leaflet's `bindTooltip`, *not* the native `title` attribute — browsers delay `title` tooltips about a second.

**Touch devices have no hover**, so at ≤760px each row grows an **ⓘ button**
(`.stats-btn`) that toggles the same panel in-flow. On desktop the same button
shows small and faded right after the name (since 2026-12-19, the owner's call),
only as a hint that hovering shows stats; focusing it shows the tip through
`:focus-within`, and the name is `flex: 0 1 auto` there so the ⓘ sits beside it.
Three things about it that are easy to break:
- The button is derived from `statsTipHtml()`'s return value, so a trailhead with no stats offers no toggle.
- Open state lives in the `openStats` Set, **not** in the DOM: a favourite toggle calls `render()` and rebuilds every row, which would otherwise wipe it.
- A favourited trail **renders twice** (Favorites block *and* its city section), so the handler updates every `.trail-row[data-key=…]`. This is also why there is no `aria-controls` — the id would be duplicated.

**Alerts are covered by two harnesses.** `verify/verify-alerts.mjs` is a pure-function harness (pattern b, exits non-zero) over `isReopening()`, `isScheduledReopening()`, `validateSubscription()`, `isValidEmail()`, `newToken()` and `selectRecipients()` — most of its assertions check that something is **not** sent, which is the direction that matters. `verify/verify-alerts-ui.mjs` drives the real panel under jsdom and pins the exact JSON body the browser posts, because a frontend that posts a slightly different shape fails silently: the signup 400s and nobody finds out.

**Any new top-level import in `public/script.js` must be added to the `.replace()` specifier-rewrite chain in every jsdom harness**, or all of them break at once. Adding `status-buckets.js` meant touching nine files for this reason.

## Maintenance tooling (GitHub Actions only)

`scripts/extract-parking.js` and `scripts/extract-trail-stats.js` are manual `workflow_dispatch` jobs, not part of the cron. **They only work from a GitHub Actions runner** — Trailforks serves a Cloudflare captcha 403 to everything else, including local `curl` with the scraper's exact headers. Results come back through the run log and an uploaded artifact.

Because GitHub only registers `workflow_dispatch` from the **default branch**, such tooling has to land on `main` before it can be dispatched at all; a feature branch is not enough.

**`extract-parking.js` scrapes only the trailheads without `parkingSource: "manual"`** (48 of 60 today) and reports the rest under `skipped`. Anything that came back pin-less despite having stored coordinates is held in `blanked`. Splice the `results` array only — it is safe to paste wholesale — then run `npm run check:parking`. See "do not overwrite these" above.

**12 of 60 are flagged**, for three different reasons. Three were corrected by hand against a wrong Trailforks pin (`marion-sansom` 8.12 km out, `cedar-hill-state-park` 846 m out, plus `northshore`'s three lots). The other seven are entries Trailforks serves **no pin for at all** — verified in run `32409476860` — so a sweep would blank them: the three skill parks (`erwin-park-skill-park`, `creekside-park-skillpark`, `katie-jackson-park-skillpark`) inherit their parent region's lot and never had their own pin, and `trinity-track`, `western-heritage-park`, `the-pit` and `the-woods-at-dunlop-park` have lost theirs upstream. The last two, `mtm-youth-ranch` and `possum-kingdom-lake` (added 2026-12-28), were set from the owner's plus codes before any sweep ran: Trailforks cannot be read from outside a runner, and the owner picked the lot riders should use (end of Milton Ct; the Lavilla Road trailhead).

`extract-trail-stats.js` modes:

```bash
--dump <key…>   # fetch one or more regions, save raw HTML to dump/ + print a recon summary
--all           # sweep every /region/ trailhead and emit dump/trail-stats.js
--local [key…]  # re-parse already-saved HTML with no network — use this to iterate on the parser
```

Three things about the Trailforks trail table that are easy to get wrong:

1. **Distance must come from the `data-v` attribute (metres), not the rendered text.** The table rounds to whole miles, so "3 miles" is really 2.906 mi; summing displayed values overstated one park by 12%.
2. **Difficulty must be keyed off `data-sort`, not the CSS class.** Black and double black are both `class="dicon_small dblack"` and differ only by `data-sort` 7 vs 8.
3. **The listing paginates at 100 trails** via `?page=N`. Cameron Park has 127 and silently truncated before pagination was followed.
4. **Column order is not fixed.** Most listings have 7 columns, but some (Willow Park) insert a "riding area" column. `parseTrailRows()` resolves columns from the **header row's labels**, and finds the status/difficulty icons by CSS class anywhere in the row. Reading by fixed position produced 0 miles and *negative* climb on the 8-column page.

Note `--local` only ever sees the **first page** of a paginated listing, since only page 1 is written to `dump/`. It under-reports Cameron Park (100 vs the true 127); trust `--all` for counts.

## Verifying frontend changes

There is no test framework, but `verify/` holds 24 harnesses; most boot the real
`public/script.js` with Leaflet and `fetch` stubbed and assert on the DOM it
produces. Run them all with **`npm run verify`**, or one at a time from the repo
root (they resolve `public/…` relative to the cwd, and their generated temp
module relative to `verify/` — so they must be run from the root):

| harness | asserts |
| --- | --- |
| `verify-grid.mjs` | **No jsdom** — parses `styles.css` as text and compares `.trail-heading` against `.trail-row`: identical templates, gap and padding, and no content-sized track |
| `verify-column.mjs` | heading cell count == row cell count, and column order |
| `verify-filter.mjs` | filter counts against expected difficulty bands |
| `verify-filter-persist.mjs` | boots the page twice against one shared `localStorage` to simulate a reload, including a corrupt entry |
| `verify-stats-toggle.mjs` | the mobile ⓘ panel, including that open panels survive the `render()` a star tap forces |
| `verify-default-view.mjs` | the one-page layout: no view switcher, map before list and both drawn, a filter thins both, and the two link sections start collapsed and open on a heading click. **Exits non-zero on failure** |
| `verify-links.mjs` | link hrefs and labels |
| `verify-override.mjs` | a `difficulty` override wins over the computed band, in column, tooltip and filter |
| `verify-dom.mjs` | general DOM shape, incl. that a trailhead with no stats offers no tip. **Exits non-zero** if no list rows render or a spot-checked row or tip is missing |
| `verify-history.mjs` | **No jsdom, no D1** — `diffStatuses()` as a pure function: first sighting, unchanged runs writing nothing, and that an `Unavailable` outage collapses to a single transition spanning it. **Exits non-zero on failure** |
| `verify-weather-history.mjs` | **No jsdom, no D1, no network** — the weather archive's pure functions: request building (including that the unit coupling is still `inch`/`fahrenheit`), row shaping and fan-out to co-located trailheads, that a null stays NULL rather than becoming 0, forecast-vintage JSON, the catch-up arithmetic, and `parseReportedAt()`'s precision contract. **Exits non-zero on failure** |
| `verify-rain-history.mjs` | **No jsdom, no D1, no network** — the rain archive: mm→in, NoData/absent points stay NULL, sample-point precedence, fan-out, the one-raster and top-of-hour checks, which hours `hoursToFill()` hands to NBM (and that it never backfills or reaches past 46 h), `recordRainHour()`'s skip / MRMS / NBM-fill / MRMS-down / NBM-down paths against a fake D1, and that `observedRain()` prefers the archive (including a zero) over HRRR. **Exits non-zero on failure** |
| `verify-drying-model.mjs` | **No jsdom, no D1, no network** — the bucket (fill, cap, floor, group rate, temp variant), that a closure ahead of the rain is not reopened before it arrives, that unexplained and late-rain closures get no time, the steward window, crossing-only close warnings, every declining `basis` in `predictTrail()`, `closureStarts()`, and probability-weighted forecast rain, `predictionsDue()` (once per clock hour), and that the observed-rows cache round-trips rows exactly and falls back to a full read when it cannot be trusted. **Exits non-zero on failure** |
| `verify-predictions-ui.mjs` | the estimate line and popup row: shown only when the live status agrees, inside the Updated cell with no extra grid cell, and nothing at all when `/api/predictions` fails. **Exits non-zero on failure** |
| `verify-forecast-cache.mjs` | **No jsdom, no KV, no network** — the Worker cron's hourly `trail_weather` write: once per clock hour, never on a failed fetch. **Exits non-zero on failure** |
| `verify-backup.mjs` | **No jsdom, no D1, no gh** — which releases `backup-prune.js` keeps (14 daily, first of each week for 8, first of each month for 12, even when a run was missed), that the alert-email file leaves every backup at 14 days, how a dump is judged against live counts, and `fingerprint()` of a SQLite file, and the incremental live count for the two big tables (`incrementalCount()`), including every case that must fall back to a full count. **Exits non-zero on failure** |
| `verify-assets-binding.mjs` | **No jsdom, no network** — `wrangler.toml` binds `ASSETS` in both environments, which `worker.js`'s fallback `env.ASSETS.fetch()` needs: without it every missing file crashed the Worker (error 1101, a 500) rather than a 404, until 2026-12-15. **Exits non-zero on failure** |
| `verify-grading.mjs` | **No jsdom, no D1** — the grading rules in `scripts/grading.js`, shared by `grade-predictions.js` and `accuracy-scoreboard.js`, on a made-up storm: warned in time, a miss, a false alarm, and which lead bucket a reopening estimate lands in. **Exits non-zero on failure** |
| `verify-move-origin.mjs` | **No jsdom** — runs `public/move-origin.js` in `node:vm` with fake browser objects: the old address redirects carrying favourites and filters, the new one writes them back without overwriting its own, refuses malformed values (`script.js` does not guard its favourites parse), and staging and localhost never redirect. **Exits non-zero on failure** |
| `verify-alerts-store.mjs` | **No jsdom, no network** — the alert handlers against a real SQLite built from `migrations/` (`node:sqlite` behind a D1-shaped wrapper): the 50-address cap, that a listed address can still edit, that an expired pending address frees its place and gets a fresh link, and the send delay (nothing before 3 minutes, nothing for a reopening shut again, no double send, the real reopening sent once it sticks). **Exits non-zero on failure** |
| `verify-weather.mjs` | the Rain 8h column and the popup block: peak, 8 bars, one aria-label, and that a missing forecast, a 503, or an aged-out cache all keep the row's cell count. **Exits non-zero on failure** |

**What they cannot do:** `JSDOM` is constructed without `resources: "usable"`, so
`styles.css` is never loaded — no computed styles, no media-query evaluation, no
layout, no `:hover`. Anything visual needs a real browser — the layout tests
below. `verify-grid.mjs` exists precisely because the grid footgun is invisible
to the others.

### Layout tests in real browsers (`ui-tests/`, Playwright)

`npm run test:ui` runs `ui-tests/layout.spec.mjs` in **Chromium and WebKit**
(every iPhone browser is WebKit, Brave included). Added 2026-12-20 after three
layout bugs in a row reached the site, none visible to jsdom. They check two
things:

- **The page never scrolls sideways** at 375–1400 px; a failure names the
  element sticking out.
- **Every popup is fully visible**: the "No recent update" tooltip and the
  all-weather note on every row, the desktop stats tip on every row, and the
  tooltip with every mobile stats panel open. `elementFromPoint` at the popup's
  centre and four corners must land on the popup itself, so a popup clipped by a
  card or drawn under another element fails, as does one off the window's edge.

Proved against the bugs that started them: the Dec 18 stylesheet fails 16 tests,
Dec 19's fails the stats-panel test, and removing the table's `overflow-x: clip`
fails 768 and 900 px. On first run they also found a new one — the tooltip ran
off a 320 px phone — fixed the same day.

`ui-tests/server.mjs` serves `public/` statically (no Worker, no Cloudflare);
`ui-tests/fixtures.mjs` answers `/api/*` with fixed, worst-case data (every
trail stale) under a frozen clock, and blocks map tiles. Four things in there
are load-bearing — each one hid a real bug or made a flaky test:

- **The "tight" variant**: no estimate lines and text at 125%, as a phone's
  larger-text setting does. At desktop text sizes, with an estimate line under
  the date, the old downward tooltip ended 1 px inside the card and the bug from
  the owner's phone was invisible.
- **Scroll the window, never `scrollIntoView()`**: it also scrolls a card with
  `overflow: hidden` from the inside until the clipped popup fits. Focus with
  `preventScroll`.
- **Wait for `document.styleSheets`, not `load` and not `link.sheet`.** While any
  head stylesheet is loading (Google Fonts' is slow), WebKit applies *none*, and
  the unstyled map spills 3,000 px sideways. `load` itself sometimes hung WebKit
  for the whole timeout.
- A selector matching nothing is a failure, so a renamed class cannot turn a
  test into a silent pass.

**CI:** `.github/workflows/ui-tests.yml` runs them on every push touching
`public/`, `ui-tests/` or the config — deploying nothing — with one retry
(a pass on retry is reported as flaky) and the HTML report as an artifact on
failure. **Locally** the browsers need system libraries once:
`sudo env "PATH=$PATH" npx playwright install-deps chromium webkit` (in WSL;
plain `sudo` drops the Homebrew Node from PATH). Until then neither browser starts.

**They gate production deploys** (2026-12-22, the owner's call): `npm run deploy`
runs them first through the `predeploy` script and stops if any fail, adding about
a minute. A staging deploy (`npx wrangler deploy --env staging`) does not run them,
and neither does calling `npx wrangler deploy` directly — use `npm run deploy` for
production.

**When they fail before a deploy, Claude fixes and retries — at least 5 attempts**
(the owner's rule, 2026-12-22). Read the failing test's message (it names the
element and the width), fix the cause in the code, run `npm run test:ui` again,
and repeat. Do not ask between attempts. Each attempt is a real fix: never make a
test pass by weakening it, skipping it, loosening its selector or deleting it, and
never deploy with `npx wrangler deploy` to get round the gate. A test that fails
then passes with no change is flaky: fix the test's waiting, which counts as an
attempt. If it still fails after 5 attempts, stop without deploying and report what
was tried and what is still failing.

Not yet covered: the map popups, and screenshot comparison.

**They print; most do not fail.** Only `verify-filter-persist`,
`verify-stats-toggle`, `verify-weather`, `verify-history`, `verify-forecast-cache`, `verify-weather-history`, `verify-rain-history`, `verify-drying-model`, `verify-predictions-ui`, `verify-backup`, `verify-default-view`, `verify-assets-binding`, `verify-grading`, `verify-alerts-store` and `verify-dom` exit non-zero. The rest print `FAIL` or `MISMATCH REMAINS`
and still exit 0, so `npm run verify` cannot yet gate a commit — someone has to
read the output. Worth fixing if these ever go into CI.

That gap has already bitten twice: `verify-override.mjs` broke when `8bde115` made
the map the default view (no `.trail-row` exists until the list is selected) and
nobody noticed, because it printed a crash into a log nobody was reading. It then
clicked the list toggle first, as `verify-column.mjs` did. `verify-dom.mjs`
had the same blind spot — its row checks printed `ROW NOT FOUND` for months —
until 2026-12-03, when it got the same click and a non-zero exit on missing rows.
Since 2026-12-15 the list is always on the page, so no harness clicks a toggle.

They generate a rewritten copy of `script.js` at runtime (`verify/script-*.mjs`,
`verify/trails-override.js`); both are gitignored.

`dump/` is separate and still gitignored: it holds saved Trailforks HTML for
`extract-trail-stats.js --local`.

Climb has no `data-v` and is read from text; it is occasionally missing upstream (Big Cedar's Pitbull has an empty climb cell) and counts as 0.
