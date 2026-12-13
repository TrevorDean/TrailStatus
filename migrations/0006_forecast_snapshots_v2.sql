-- Two storage fixes, 2026-12-13. Neither costs D1 writes to apply: measured on
-- staging the same day, DROP INDEX and DROP TABLE each reported 0 rows written
-- (an INSERT of 2,000 rows reported 2,000; CREATE INDEX on them 2,001).
--
-- DEPLOY THE CODE BEFORE APPLYING THIS. predictions.js used to read
-- weather_hourly with a bare `hour_ts >= ?`, which only idx_weather_hour made
-- cheap; without it that query scans the whole table every hour, ~6M rows a
-- day, past the free tier's 5M read quota.

-- 1. idx_weather_hour served two queries, and both now go through the
--    (trail_key, hour_ts) primary key instead: predictions.js names every
--    trail, and weather-history.js probes one trail's newest hour. The index
--    cost a write for every row (about 1,400 a day, over a quarter of all
--    writes) and 6.8 MB.
DROP INDEX IF EXISTS idx_weather_hour;

-- 2. forecast_snapshots is replaced, and its 100 old snapshots deleted (the
--    owner's call). They were cut from the weather archive's request
--    (past_days=2, forecast_days=1) at about 9 PM Central, so each held 1-2
--    hours of forecast among 72 and no chance of rain: 25.5 MB that could not
--    replay a single prediction. Copies remain in the backups taken before
--    this date (BACKUPS.md).
--
--    The new snapshot is the predictor's own seven-day forecast, once a day
--    (predictions.js, maybeSnapshotForecast): what it actually saw, so a
--    backtest can be run against the forecast rather than against hindsight.
--    That is the one thing here no later fetch can recover.
--
--    Arrays are JSON, one value per hour, rather than one row per hour: a
--    backtest loads a whole horizon at once and nothing queries inside one.
--    The hours are consecutive, so they are not stored — hour i is
--    horizon_ts + i * 3600, and like weather_hourly's hour_ts each is the END
--    of its hour. Rain is the RAW amount, not weighted by its chance; the
--    predictor's weighting (amount * pop / 100) can be redone from the two
--    arrays, never undone from their product. Temperature is not kept: the
--    model does not use it.
DROP TABLE IF EXISTS forecast_snapshots;

CREATE TABLE forecast_snapshots (
  trail_key    TEXT    NOT NULL,
  snapshot_ts  INTEGER NOT NULL,  -- when the forecast was fetched
  horizon_ts   INTEGER NOT NULL,  -- end of the first hour it covers
  precip_json  TEXT    NOT NULL,  -- rain, inches per hour, raw
  pop_json     TEXT    NOT NULL,  -- chance of rain, % (NBM's, via best_match)
  et0_json     TEXT    NOT NULL,  -- FAO reference ET, inches per hour
  PRIMARY KEY (trail_key, snapshot_ts)
) WITHOUT ROWID;
