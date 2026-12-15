// Moves visitors from the old address to trailstatus.bike WITHOUT losing their
// favourites and filters (2026-12-14, the owner's call).
//
// localStorage is per-origin, so a plain redirect would land everyone on the
// new address with nothing starred. Instead, on the old address this reads the
// two saved settings, puts them in the URL FRAGMENT of the redirect, and on the
// new address writes them back and strips the fragment. A fragment rather than
// a query string because browsers never send it to the server: it stays out of
// Cloudflare's logs and the Worker never sees it.
//
// A classic script in <head>, not part of the script.js module: it has to run
// before the page draws (no flash of the old site) and before script.js reads
// localStorage. It must never throw; at worst it does nothing.
//
// Only the page moves. /api/* and /api/alerts/* still answer on the old address,
// so a bookmarked API call or an old email link keeps working.
//
// verify/verify-move-origin.mjs runs this file against fake browser objects.
(function () {
  var FROM_HOST = "ntx.trailstatus.workers.dev";
  var TO_ORIGIN = "https://trailstatus.bike";
  var FAVORITES = "ntxmtb-favorites";
  var FILTERS = "ntxmtb-filters";
  var PREFIX = "#carry=";

  // What script.js can safely read back: favourites a JSON array of strings
  // (it does not guard that parse), filters a JSON object (it does).
  function valid(key, raw) {
    try {
      var v = JSON.parse(raw);
      if (key === FAVORITES) {
        if (!Array.isArray(v) || v.length > 200) return false;
        for (var i = 0; i < v.length; i++) if (typeof v[i] !== "string") return false;
        return true;
      }
      return v !== null && typeof v === "object" && !Array.isArray(v);
    } catch (e) {
      return false;
    }
  }

  if (location.hostname === FROM_HOST) {
    var hash = "";
    try {
      var carry = {};
      [FAVORITES, FILTERS].forEach(function (k) {
        var raw = localStorage.getItem(k);
        if (raw != null && valid(k, raw)) carry[k] = raw;
      });
      if (Object.keys(carry).length) hash = PREFIX + encodeURIComponent(JSON.stringify(carry));
    } catch (e) {
      // Storage blocked: move anyway, just without the settings.
    }
    location.replace(TO_ORIGIN + location.pathname + location.search + hash);
    return;
  }

  if (location.hash.indexOf(PREFIX) === 0) {
    try {
      var data = JSON.parse(decodeURIComponent(location.hash.slice(PREFIX.length)));
      [FAVORITES, FILTERS].forEach(function (k) {
        // Never overwrite what this address already has: someone who has used
        // the new address keeps their own choices there. A crafted link can
        // therefore only seed settings for a first-time visitor, never change them.
        if (typeof data[k] === "string" && valid(k, data[k]) && localStorage.getItem(k) == null) {
          localStorage.setItem(k, data[k]);
        }
      });
    } catch (e) {
      // Bad fragment: ignore it.
    }
    try {
      history.replaceState(null, "", location.pathname + location.search);
    } catch (e) {}
  }
})();
