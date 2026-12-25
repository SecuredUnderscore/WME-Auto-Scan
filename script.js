// ==UserScript==
// @name         WME Auto Scan
// @namespace    https://github.com/SecuredUnderscore/WME-Auto-Scan
// @version      2026.12.25.01
// @description  Scans a selected area in Waze Map Editor for road closures, user edits, update requests, place update requests, and map suggestions, and sends notifications to Discord or Pushover.
// @author       ThatVictoriaGuy (Discord: Secured_)
// @match        https://www.waze.com/editor*
// @match        https://www.waze.com/*/editor*
// @match        https://beta.waze.com/editor*
// @match        https://beta.waze.com/*/editor*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        unsafeWindow
// @connect      discord.com
// @connect      discordapp.com
// @connect      api.pushover.net
// @connect      nominatim.openstreetmap.org
// @run-at       document-idle
// @license      MIT
// @downloadURL https://update.greasyfork.org/scripts/595728/WME%20Auto%20Scan.user.js
// @updateURL https://update.greasyfork.org/scripts/595728/WME%20Auto%20Scan.meta.js
// ==/UserScript==

/* global unsafeWindow, GM_xmlhttpRequest, GM_setValue, GM_getValue */

(function () {
  "use strict";

  // Under a userscript manager the SDK globals live on the page window, which
  // the GM sandbox exposes as `unsafeWindow`. Fall back to `window` for the
  // no-sandbox (@grant none) case.
  const PAGE = typeof unsafeWindow !== "undefined" && unsafeWindow ? unsafeWindow : window;

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------
  const SCRIPT_ID = "wme-auto-scan";
  const SCRIPT_NAME = "WME Auto Scan";
  const SCRIPT_VERSION = "2026.12.25.01"; // keep in sync with @version above
  const STORAGE_KEY = "wme-auto-scan:settings:v1";

  // --- Map API scanning ----------------------------------------------------
  // Scans read WME's own map-data endpoint (Descartes "Features") directly, one
  // bounding box per request, instead of panning the map. Tile sizes come from
  // live tests (2026-10-01, Victoria BC). Both limits are silent — the server
  // still answers 200 — so every pass stays below its limit:
  //  - past ~0.09° per side the server drops minor road types (streets, parking
  //    lots, private roads) from the reply;
  //  - closures-only replies are complete at 1° but come back empty at 2°.
  const CLOSURE_TILE_DEG = 1;
  const CLOSURE_MIN_TILE_DEG = 0.25; // never split below this, whatever a reply looks like
  const ROAD_TILE_DEG = 0.07; // margin under 0.09° whether the limit is degrees, km or area
  const MAX_PARALLEL = 3; // 6 requests: 1.7 s one at a time, 0.57 s three at a time, no refusals
  const REQUEST_TIMEOUT_MS = 30000; // a request stuck this long is abandoned and retried
  const MAX_RETRIES = 5; // failed attempts at one request before the scan stops
  const RETRY_BASE_MS = 1000; // backoff after a failed request: 1 s, 2 s, 4 s…
  const RATE_PAUSE_MS = 1000; // pause after a 429; doubles while refusals continue
  const RATE_PAUSE_MAX_MS = 30000;
  const RATE_GIVE_UP_MS = 300000; // stop the scan after this long spent waiting out refusals
  const API_BASES = { usa: "/Descartes/app", row: "/row-Descartes/app", il: "/il-Descartes/app" };
  const PROFILE_URL = (u) => `https://www.waze.com/user/editor/${encodeURIComponent(u)}`;

  // Map overlay layers used by the "eye" preview buttons (region outline / the
  // scan's request boxes). Drawn on demand and cleared as soon as the zoom
  // changes or the user toggles a preview off.
  const REGION_PREVIEW_LAYER = "wme-auto-scan-region-preview";
  // Basemap behind the managed-area hover previews: Waze's public Live Map
  // tiles. {s} is a server number (1-4); {z}/{x}/{y} is a standard XYZ tile.
  const AREA_PREVIEW_TILE_URL = "https://livemap-tiles{s}.waze.com/tiles/{z}/{x}/{y}.png";
  const AREA_PREVIEW_SIZE = [260, 190]; // preview width and height, px
  const AREA_PREVIEW_MAX_ZOOM = 17;
  const BBOX_PREVIEW_LAYER = "wme-auto-scan-bbox-preview";
  const MAX_PREVIEW_BOXES = 5000; // cap so a huge region can't stall the map

  // Discord embed colours, one per detector type.
  const COLORS = {
    closure: 0xe74c3c, // red
    edit: 0x3498db, // blue
    report: 0xf1c40f, // yellow
    suggestion: 0x9b59b6, // purple
    placeRequest: 0x1abc9c, // teal
  };

  // WME road-type ids we can't get a localized name for fall back to this map.
  const ROAD_TYPE_FALLBACK = {
    1: "Street", 2: "Primary Street", 3: "Freeway", 4: "Ramp", 5: "Walking Trail",
    6: "Major Highway", 7: "Minor Highway", 8: "Off-road", 9: "Walkway",
    10: "Pedestrian Boardwalk", 15: "Ferry", 16: "Stairway", 17: "Private Road",
    18: "Railroad", 19: "Runway/Taxiway", 20: "Parking Lot Road", 22: "Alley",
  };
  const ALL_ROAD_TYPES = Object.keys(ROAD_TYPE_FALLBACK).map(Number);

  // ---------------------------------------------------------------------------
  // Settings model + persistence (GM storage)
  // ---------------------------------------------------------------------------
  // Shared settings (scan interval, global editor lists, status bar) plus a
  // list of regions. Each region has its own page: name, scan area, scanners,
  // notification channels, per-scanner channel overrides and user filter. Run
  // scans every region, one at a time, all on the shared scan interval.
  const DETECTOR_KEYS = ["closure", "edit", "report", "suggestion", "placeRequest"];
  const CHANNEL_FIELDS = ["discordWebhook", "pushoverToken", "pushoverUser", "pushoverSound"];

  // A region's user filter: which editor list(s) it uses and how. Whitelist:
  // the listed editors' events are ignored. Blacklist: only the listed
  // editors' events are reported. `global` lists live in settings, `region`
  // lists in the region; "Region + Global" combines both.
  const USER_FILTERS = {
    globalWhitelist: { label: "Global Whitelist", mode: "whitelist", region: false, global: true },
    regionGlobalWhitelist: { label: "Region + Global Whitelist", mode: "whitelist", region: true, global: true },
    regionWhitelist: { label: "Region Whitelist", mode: "whitelist", region: true, global: false },
    globalBlacklist: { label: "Global Blacklist", mode: "blacklist", region: false, global: true },
    regionGlobalBlacklist: { label: "Region + Global Blacklist", mode: "blacklist", region: true, global: true },
    regionBlacklist: { label: "Region Blacklist", mode: "blacklist", region: true, global: false },
  };
  const DEFAULT_USER_FILTER = "globalWhitelist";

  function defaultChannels(sound = "") {
    return { discordWebhook: "", pushoverToken: "", pushoverUser: "", pushoverSound: sound };
  }

  function newRegionId() {
    return "g" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  // A region's scanners (the UI calls detectors "Scanners").
  function defaultDetectors() {
    return {
      closure: { enabled: true },
      edit: { enabled: false, cooldownMin: 60, includePlaces: true }, // places multiply scan time
      report: { enabled: false },
      suggestion: { enabled: false, includeSegments: true }, // also alert on new-road suggestions
      placeRequest: { enabled: false },
    };
  }

  function defaultRegion(name = "Region 1") {
    const overrides = {};
    for (const k of DETECTOR_KEYS) overrides[k] = defaultChannels();
    return {
      id: newRegionId(),
      name,
      region: null, // scan area: GeoJSON Polygon coordinates (rings of [lon,lat]) + label
      detectors: defaultDetectors(),
      notify: defaultChannels("pushover"), // the region's main channels
      overrides, // per-scanner channels; blank fields fall back to `notify`
      userFilter: DEFAULT_USER_FILTER, // see USER_FILTERS
      whitelist: [], // this region's own lists (used by the Region… filters)
      blacklist: [],
    };
  }

  function defaultSettings() {
    const first = defaultRegion();
    return {
      version: 2,
      global: {
        scanIntervalMin: 10, // minutes between a region's scans (every region)
        showStatusBar: true, // floating bar over the map while Running
        regionInTitle: true, // prefix alert titles with "[Region name]"
      },
      whitelist: [], // Global Whitelist: editors ignored by regions on a whitelist filter
      blacklist: [], // Global Blacklist: the only editors reported by regions on a blacklist filter
      whitelistSeeded: false, // set once we've added the current user by default
      regions: [first],
      selectedRegion: first.id, // the region the Regions tab shows
      scraper: { presets: [], flow: null }, // Map Scraping: saved presets and the popup's last blocks
    };
  }

  // Bring stored or loaded settings to the current shape. Settings from 0.4.x
  // (one region, its channels in global/detectors) become "Region 1", which
  // keeps the old storage keys so its edit checkpoints carry over.
  function normalizeSettings(raw) {
    const base = defaultSettings();
    if (!raw || typeof raw !== "object") return base;
    let src = raw;
    if (!Array.isArray(raw.regions)) {
      const g = raw.global || {}, d = raw.detectors || {};
      const r = defaultRegion();
      r.legacyStorage = true;
      r.region = raw.region || null;
      delete r.detectors; // take the 0.4.x root `detectors` below, like 0.6.0 files
      for (const f of CHANNEL_FIELDS) {
        if (g[f] != null) r.notify[f] = g[f];
        for (const k of DETECTOR_KEYS) if (d[k] && d[k][f] != null) r.overrides[k][f] = d[k][f];
      }
      src = { ...raw, regions: [r], selectedRegion: r.id };
    }
    const pick = (obj, like) => Object.fromEntries(Object.keys(like).map((k) => [k, obj[k]]));
    const out = pick(deepMerge(base, src), base); // drops 0.4.x keys and a saved file's extras
    out.global = pick(out.global, base.global);
    // Settings up to 0.6.0 kept the scan interval per region: carry over the
    // selected (else first) region's value.
    if (!(src.global && src.global.scanIntervalMin != null) && Array.isArray(src.regions)) {
      const from = src.regions.find((r) => r && r.id === src.selectedRegion) || src.regions.find((r) => r && r.scanIntervalMin != null);
      if (from && from.scanIntervalMin != null) out.global.scanIntervalMin = from.scanIntervalMin;
    }
    out.global.scanIntervalMin = Math.max(1, Number(out.global.scanIntervalMin) || 1);
    // Up to 0.6.0 one set of scanners (root `detectors`) and global.skipPlaces
    // served every region; each region now has its own.
    const sharedDetectors = src.detectors && typeof src.detectors === "object" ? src.detectors : null;
    const sharedSkipPlaces = src.global && typeof src.global.skipPlaces === "boolean" ? src.global.skipPlaces : null;
    const ids = new Set();
    out.regions = src.regions.filter((r) => r && typeof r === "object").map((r, i) => {
      const n = deepMerge(defaultRegion(), r);
      delete n.scanIntervalMin; // moved to global (see above)
      const own = r.detectors && typeof r.detectors === "object" ? r.detectors : null;
      const from = own || sharedDetectors || {};
      const dd = defaultDetectors();
      n.detectors = {};
      for (const k of DETECTOR_KEYS) n.detectors[k] = pick(deepMerge(dd[k], from[k] && typeof from[k] === "object" ? from[k] : {}), dd[k]);
      if (!own && sharedSkipPlaces != null) n.detectors.edit.includePlaces = !sharedSkipPlaces;
      if (!USER_FILTERS[n.userFilter]) n.userFilter = DEFAULT_USER_FILTER;
      for (const k of ["whitelist", "blacklist"]) n[k] = Array.isArray(n[k]) ? n[k].filter((x) => typeof x === "string") : [];
      if (typeof n.id !== "string" || !n.id || ids.has(n.id)) n.id = newRegionId();
      ids.add(n.id);
      if (typeof n.name !== "string" || !n.name.trim()) n.name = `Region ${i + 1}`;
      return n;
    });
    if (!out.regions.length) out.regions = [defaultRegion()];
    if (!out.regions.some((r) => r.id === out.selectedRegion)) out.selectedRegion = out.regions[0].id;
    // Presets and the last flow are checked field by field when the popup opens.
    out.scraper.presets = (Array.isArray(out.scraper.presets) ? out.scraper.presets : [])
      .filter((p) => p && typeof p.id === "string" && typeof p.name === "string" && p.flow && typeof p.flow === "object");
    if (!out.scraper.flow || typeof out.scraper.flow !== "object") out.scraper.flow = null;
    out.version = 2;
    return out;
  }

  function loadSettings() {
    try {
      const raw = GM_getValue(STORAGE_KEY, null);
      if (!raw) return defaultSettings();
      return normalizeSettings(typeof raw === "string" ? JSON.parse(raw) : raw);
    } catch (e) {
      console.error("[WME Auto Scan] failed to load settings, using defaults", e);
      return defaultSettings();
    }
  }

  let saveTimer = null;
  function saveSettings() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        GM_setValue(STORAGE_KEY, JSON.stringify(settings));
      } catch (e) {
        console.error("[WME Auto Scan] failed to save settings", e);
      }
    }, 250);
    // A region added or changed while Running is picked up right away.
    if (scanState.scheduled && !scanState.running) scheduleNextScan();
  }

  // The region the Regions tab shows (and optimize / previews act on).
  function selectedRegion() {
    return settings.regions.find((r) => r.id === settings.selectedRegion) || settings.regions[0];
  }

  // Prefix for a region's persisted scan state; "" keeps 0.4.x keys.
  function regionStoreTag(prof) {
    return prof.legacyStorage ? "" : prof.id + ":";
  }

  function deepMerge(base, override) {
    if (Array.isArray(base)) return Array.isArray(override) ? override.slice() : base;
    if (base && typeof base === "object") {
      const out = { ...base };
      if (override && typeof override === "object") {
        for (const k of Object.keys(override)) {
          out[k] = k in base ? deepMerge(base[k], override[k]) : override[k];
        }
      }
      return out;
    }
    return override === undefined ? base : override;
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  // One macrotask, via MessageChannel: unlike setTimeout it isn't throttled to
  // once a second when the WME tab is in the background.
  function yieldToPage() {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
      channel.port2.postMessage(null);
    });
  }

  // ---------------------------------------------------------------------------
  // Geometry helpers (self-contained; no external turf dependency)
  // ---------------------------------------------------------------------------
  // Ray-casting point-in-polygon. `poly` is a GeoJSON Polygon coordinate array
  // (array of linear rings; ring[0] is the outer boundary). pt is [lon,lat].
  function pointInPolygon(pt, poly) {
    let inside = false;
    const outer = poly[0] || [];
    for (let i = 0, j = outer.length - 1; i < outer.length; j = i++) {
      const xi = outer[i][0], yi = outer[i][1];
      const xj = outer[j][0], yj = outer[j][1];
      const intersect =
        yi > pt[1] !== yj > pt[1] &&
        pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi;
      if (intersect) inside = !inside;
    }
    // subtract holes
    for (let h = 1; h < poly.length; h++) {
      if (pointInPolygon(pt, [poly[h]])) return false;
    }
    return inside;
  }

  function bboxOfRing(ring) {
    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
    for (const [lon, lat] of ring) {
      if (lon < minLon) minLon = lon;
      if (lat < minLat) minLat = lat;
      if (lon > maxLon) maxLon = lon;
      if (lat > maxLat) maxLat = lat;
    }
    return [minLon, minLat, maxLon, maxLat];
  }

  // Do segments p1p2 and p3p4 (each [lon,lat]) intersect? Standard orientation test.
  function segsIntersect(p1, p2, p3, p4) {
    const o = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
    const onSeg = (a, b, c) =>
      Math.min(a[0], b[0]) <= c[0] && c[0] <= Math.max(a[0], b[0]) &&
      Math.min(a[1], b[1]) <= c[1] && c[1] <= Math.max(a[1], b[1]);
    const o1 = o(p1, p2, p3), o2 = o(p1, p2, p4), o3 = o(p3, p4, p1), o4 = o(p3, p4, p2);
    if (o1 !== o2 && o3 !== o4) return true;
    if (o1 === 0 && onSeg(p1, p2, p3)) return true;
    if (o2 === 0 && onSeg(p1, p2, p4)) return true;
    if (o3 === 0 && onSeg(p3, p4, p1)) return true;
    if (o4 === 0 && onSeg(p3, p4, p2)) return true;
    return false;
  }

  function pointInBox(pt, box) {
    return pt[0] >= box[0] && pt[0] <= box[2] && pt[1] >= box[1] && pt[1] <= box[3];
  }

  function lineInPolygon(lineCoords, poly) {
    // A closure "belongs" to the region if any vertex of its segment is inside…
    for (const c of lineCoords) if (pointInPolygon(c, poly)) return true;
    // …or if the segment crosses the region boundary with both ends outside.
    const outer = poly[0] || [];
    for (let k = 0; k < lineCoords.length - 1; k++) {
      const a = lineCoords[k], b = lineCoords[k + 1];
      for (let i = 0, j = outer.length - 1; i < outer.length; j = i++) {
        if (segsIntersect(a, b, outer[j], outer[i])) return true;
      }
    }
    return false;
  }

  // --- Region index ---------------------------------------------------------
  // A scan tests thousands of objects per request against the region outline,
  // and plain ray casting walks every outline edge for every point — enough to
  // freeze the page on a detailed coastline. Bucketing the edges into
  // horizontal bands means a point only meets the few edges in its band; the
  // answers are exactly those of pointInPolygon / lineInPolygon (same ray, same
  // edges crossed), just found without the full walk.
  const INDEX_BANDS = 2048;
  function indexPolygon(poly) {
    const edges = []; // [xj, yj, xi, yi, ring] — the (j, i) vertex pairs pointInPolygon visits
    for (let r = 0; r < poly.length; r++) {
      const ring = poly[r] || [];
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) edges.push([ring[j][0], ring[j][1], ring[i][0], ring[i][1], r]);
    }
    let minY = Infinity, maxY = -Infinity;
    for (const e of edges) {
      minY = Math.min(minY, e[1], e[3]);
      maxY = Math.max(maxY, e[1], e[3]);
    }
    const n = Math.max(1, Math.min(INDEX_BANDS, edges.length));
    const h = (maxY - minY) / n || 1;
    const bandOf = (y) => Math.min(n - 1, Math.max(0, Math.floor((y - minY) / h)));
    const bands = Array.from({ length: n }, () => []);
    edges.forEach((e, k) => {
      for (let b = bandOf(Math.min(e[1], e[3])), last = bandOf(Math.max(e[1], e[3])); b <= last; b++) bands[b].push(k);
    });
    const parity = new Uint8Array(poly.length);
    const stamp = new Int32Array(edges.length);
    let tick = 0;
    const firstPoint = (poly[0] && poly[0][0]) || [NaN, NaN];

    function pointIn(pt) {
      if (!(pt[1] >= minY && pt[1] <= maxY)) return false;
      parity.fill(0);
      for (const k of bands[bandOf(pt[1])]) {
        const e = edges[k];
        const xj = e[0], yj = e[1], xi = e[2], yi = e[3];
        if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) parity[e[4]] ^= 1;
      }
      if (!parity[0]) return false;
      for (let r = 1; r < parity.length; r++) if (parity[r]) return false; // inside a hole
      return true;
    }

    // Any vertex inside, or any segment crossing the outer boundary.
    function lineIn(coords) {
      for (const c of coords) if (pointIn(c)) return true;
      for (let k = 0; k < coords.length - 1; k++) {
        const a = coords[k], b = coords[k + 1];
        const lo = Math.min(a[1], b[1]), hi = Math.max(a[1], b[1]);
        if (hi < minY || lo > maxY) continue;
        tick++;
        for (let band = bandOf(lo), last = bandOf(hi); band <= last; band++) {
          for (const i of bands[band]) {
            if (stamp[i] === tick) continue;
            stamp[i] = tick;
            const e = edges[i];
            if (e[4] === 0 && segsIntersect(a, b, [e[0], e[1]], [e[2], e[3]])) return true;
          }
        }
      }
      return false;
    }

    // Does a [w, s, e, n] box overlap the region? (bboxInPolygon, indexed)
    function boxIn(box) {
      const [w, s, e, nn] = box;
      return lineIn([[w, s], [e, s], [e, nn], [w, nn], [w, s]]) || pointInBox(firstPoint, box);
    }

    return { pointIn, lineIn, boxIn, firstPoint };
  }

  function centroidOfBbox(bbox) {
    return { lon: (bbox[0] + bbox[2]) / 2, lat: (bbox[1] + bbox[3]) / 2 };
  }

  // Bounding box [minLon, minLat, maxLon, maxLat] of any GeoJSON geometry.
  function geometryBbox(geometry) {
    if (!geometry) return null;
    let ring;
    if (geometry.type === "Point") ring = [geometry.coordinates];
    else if (geometry.type === "LineString") ring = geometry.coordinates;
    else if (geometry.type === "Polygon") ring = geometry.coordinates[0] || [];
    else return null;
    if (!ring.length) return null;
    return bboxOfRing(ring);
  }

  // --- Polygon simplification (Douglas–Peucker) ---------------------------
  // Region outlines from OSM can carry thousands of coastline vertices, which
  // makes point-in-polygon culling (O(cells × vertices)) freeze the tab. Tile
  // culling only needs coastline accuracy to within a tile (~1 km), so we thin
  // the rings hard on import: fast culling that still hugs the real shape, so
  // the ocean around an island is dropped instead of scanned.
  function segDistSq(p, v, w) {
    let x = v[0], y = v[1];
    let dx = w[0] - x, dy = w[1] - y;
    if (dx !== 0 || dy !== 0) {
      const t = ((p[0] - x) * dx + (p[1] - y) * dy) / (dx * dx + dy * dy);
      if (t > 1) { x = w[0]; y = w[1]; }
      else if (t > 0) { x += dx * t; y += dy * t; }
    }
    dx = p[0] - x; dy = p[1] - y;
    return dx * dx + dy * dy;
  }

  function simplifyRing(ring, tol) {
    const n = ring.length;
    if (n <= 4) return ring.slice();
    const sqTol = tol * tol;
    const markers = new Uint8Array(n);
    markers[0] = markers[n - 1] = 1;
    const stack = [[0, n - 1]];
    while (stack.length) {
      const [first, last] = stack.pop();
      let maxSq = 0, index = -1;
      for (let i = first + 1; i < last; i++) {
        const sq = segDistSq(ring[i], ring[first], ring[last]);
        if (sq > maxSq) { maxSq = sq; index = i; }
      }
      if (maxSq > sqTol && index !== -1) {
        markers[index] = 1;
        stack.push([first, index], [index, last]);
      }
    }
    const out = [];
    for (let i = 0; i < n; i++) if (markers[i]) out.push(ring[i]);
    return out;
  }

  // Simplify every ring of a Polygon coordinate array, raising the tolerance
  // until the outer ring is under a sane vertex budget (keeps culling snappy).
  function simplifyPolygonCoords(coords, maxPts = 600) {
    if (!coords || !coords.length) return coords;
    let tol = 0.002; // ~200 m
    let rings = coords.map((r) => simplifyRing(r, tol));
    let guard = 0;
    while (rings[0].length > maxPts && guard++ < 10) {
      tol *= 1.7;
      rings = coords.map((r) => simplifyRing(r, tol));
    }
    return rings;
  }

  function padBbox(bbox, frac) {
    const dx = (bbox[2] - bbox[0]) * frac || 0.0005;
    const dy = (bbox[3] - bbox[1]) * frac || 0.0005;
    return [bbox[0] - dx, bbox[1] - dy, bbox[2] + dx, bbox[3] + dy];
  }

  // ---------------------------------------------------------------------------
  // Networking (all cross-origin traffic goes through GM_xmlhttpRequest so it
  // works for both Discord and Pushover, which lacks CORS headers).
  // ---------------------------------------------------------------------------
  function gmRequest({ url, method = "GET", headers = {}, data = null, binary = false }) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        url,
        method,
        headers,
        data,
        binary,
        onload: (res) => {
          if (res.status >= 200 && res.status < 300) resolve(res);
          else reject(new Error(`HTTP ${res.status}: ${res.responseText || res.statusText}`));
        },
        onerror: (res) => reject(new Error(`Network error (status ${res && res.status}): ${(res && res.responseText) || (res && res.statusText) || "blocked or no response"}`)),
        ontimeout: () => reject(new Error("Request timed out")),
      });
    });
  }

  // Convert a JS string to a UTF-8 byte string (one char per byte) so it can be
  // concatenated with raw binary and sent via GM_xmlhttpRequest `binary: true`.
  function utf8Bytes(s) {
    return unescape(encodeURIComponent(String(s)));
  }

  // Build a multipart/form-data body as a raw byte string, sent with
  // GM_xmlhttpRequest `binary: true` — the reliable cross-manager path, since
  // FormData support in GM is inconsistent. fields: { name: stringValue }.
  function buildMultipart(fields) {
    const boundary = "----WMEAutoScan" + Math.random().toString(16).slice(2) + Date.now().toString(16);
    const parts = [];
    for (const [name, value] of Object.entries(fields)) {
      parts.push(utf8Bytes(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    parts.push(utf8Bytes(`--${boundary}--\r\n`));
    return { body: parts.join(""), contentType: `multipart/form-data; boundary=${boundary}` };
  }

  // ---------------------------------------------------------------------------
  // Notification layer
  // ---------------------------------------------------------------------------
  // Resolve the effective channel config for a detector, applying per-detector
  // overrides on top of the global defaults.
  function resolveChannels(detectorKey, prof = scanState.profile || selectedRegion()) {
    const g = prof.notify;
    const d = prof.overrides[detectorKey];
    return {
      discordWebhook: d.discordWebhook || g.discordWebhook,
      pushoverToken: d.pushoverToken || g.pushoverToken,
      pushoverUser: d.pushoverUser || g.pushoverUser,
      pushoverSound: d.pushoverSound || g.pushoverSound,
    };
  }

  function channelConfigured(ch) {
    return Boolean(ch.discordWebhook || (ch.pushoverToken && ch.pushoverUser));
  }

  // "[Region name] title" when Include Region Name In Alerts is on. Alerts go
  // out while a region is being scanned, so that region names them.
  function withRegionTitle(note) {
    if (settings.global.regionInTitle === false) return note;
    const prof = scanState.profile || selectedRegion();
    if (!prof) return note;
    return { ...note, title: `[${regionLabel(prof)}] ${note.title}` };
  }

  // A notification is { title, color, discordDescription, plainText }
  async function sendNotification(detectorKey, note, channels = null) {
    const ch = channels || resolveChannels(detectorKey);
    const results = [];
    note = withRegionTitle(note);
    if (ch.discordWebhook) {
      try {
        await sendDiscord(ch.discordWebhook, note);
        results.push("discord:ok");
      } catch (e) {
        console.error("[WME Auto Scan] Discord send failed", e);
        results.push("discord:err");
      }
    }
    if (ch.pushoverToken && ch.pushoverUser) {
      try {
        await sendPushover(ch, note);
        results.push("pushover:ok");
      } catch (e) {
        console.error("[WME Auto Scan] Pushover send failed", e);
        results.push("pushover:err");
      }
    }
    return results;
  }

  function clamp(str, max) {
    const s = String(str == null ? "" : str);
    return s.length > max ? s.slice(0, max - 1) + "…" : s;
  }

  async function sendDiscord(webhook, note) {
    // Discord embed limits: title <= 256, description <= 4096.
    const embed = {
      title: clamp(note.title, 256),
      description: clamp(note.discordDescription || "​", 4096),
      color: note.color,
    };
    const { body, contentType } = buildMultipart({ payload_json: JSON.stringify({ embeds: [embed] }) });
    await gmRequest({
      url: webhook,
      method: "POST",
      headers: { "Content-Type": contentType },
      data: body,
      binary: true,
    });
  }

  async function sendPushover(ch, note) {
    const fields = {
      token: ch.pushoverToken,
      user: ch.pushoverUser,
      title: note.title,
      message: note.plainText,
      html: "0",
    };
    if (ch.pushoverSound) fields.sound = ch.pushoverSound;
    const { body, contentType } = buildMultipart(fields);
    await gmRequest({
      url: "https://api.pushover.net/1/messages.json",
      method: "POST",
      headers: { "Content-Type": contentType },
      data: body,
      binary: true,
    });
  }

  // ---------------------------------------------------------------------------
  // WME map API client
  // ---------------------------------------------------------------------------
  // Scan data comes from read-only GETs to WME's own same-origin endpoints, sent
  // with the editor's session cookie — the same requests WME makes to draw the
  // map. Nothing is written, and the map itself is never moved, so the editor can
  // keep working while a scan runs.
  let sdk = null;
  let roadTypeNames = {}; // id -> localized name

  // The WME SDK runs in async mode (opt-in now, the only mode from 2027-01-01):
  // every module method returns a Promise. Each call is awaited, which works in
  // the old sync mode too. The few facts that synchronous code (request URLs,
  // link building) needs are cached here and refreshed before every scan.
  const wme = {
    regionCode: null,
    permalink: "https://www.waze.com/editor",
    viewport: { w: 1200, h: 800 },
    imperial: false, // the editor's units setting (speeds in scraped data)
  };
  async function refreshWmeInfo() {
    try { wme.regionCode = await sdk.Settings.getRegionCode(); } catch (e) {}
    try { wme.permalink = (await sdk.Map.getPermalink()) || wme.permalink; } catch (e) {}
    try { wme.imperial = !!(await sdk.Settings.getUserSettings()).isImperial; } catch (e) {}
    try {
      const el = await sdk.Map.getMapViewportElement();
      if (el && el.clientWidth && el.clientHeight) wme.viewport = { w: el.clientWidth, h: el.clientHeight };
    } catch (e) {}
  }

  function apiBase() {
    const base = API_BASES[wme.regionCode];
    if (!base) throw new Error("Unknown WME server region");
    return PAGE.location.origin + base;
  }

  function stoppedError() {
    const e = new Error("Scan stopped.");
    e.stopped = true;
    return e;
  }

  // Failed requests retry with backoff. A 429 (Waze's edge refusing a burst)
  // pauses every request of the scan, doubling while refusals continue, since
  // the limiter typically shuts the door for a while once tripped.
  function createApiClient(isStopped) {
    const controllers = new Set();
    let pauseUntil = 0, refusals = 0;

    async function waitOutPause() {
      for (let left = pauseUntil - Date.now(); left > 0; left = pauseUntil - Date.now()) {
        if (isStopped()) throw stoppedError();
        await sleep(Math.min(left, 500));
      }
    }

    async function get(path, params) {
      const url = new URL(apiBase() + "/" + path);
      for (const [k, v] of Object.entries(params)) {
        if (v != null) url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
      }
      let failures = 0, limitedSince = null;
      for (;;) {
        if (isStopped()) throw stoppedError();
        await waitOutPause();
        const controller = new AbortController();
        controllers.add(controller);
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        let status = 0, body = null, problem = null;
        try {
          const res = await fetch(url.href, { credentials: "same-origin", signal: controller.signal });
          status = res.status;
          if (res.ok) {
            try { body = await res.json(); } catch (e) { problem = "unreadable response"; }
          }
        } catch (e) {
          problem = controller.signal.aborted ? "timeout" : "network error";
        } finally {
          clearTimeout(timer);
          controllers.delete(controller);
        }
        if (isStopped()) throw stoppedError();
        if (body && typeof body === "object") { refusals = 0; return body; }
        if (status === 429) {
          limitedSince = limitedSince || Date.now();
          if (Date.now() - limitedSince > RATE_GIVE_UP_MS) {
            throw new Error("WME is rate limiting this session (429 Too Many Requests). Scan stopped; baseline was not updated.");
          }
          refusals++;
          const pause = Math.min(RATE_PAUSE_MAX_MS, RATE_PAUSE_MS * 2 ** Math.min(refusals - 1, 10));
          if (refusals > 1) console.warn(`[WME Auto Scan] WME refused ${refusals} requests in a row. Pausing ${(pause / 1000).toFixed(1)}s.`);
          pauseUntil = Math.max(pauseUntil, Date.now() + pause);
          continue;
        }
        if (status === 401 || status === 403) {
          throw new Error(`WME refused the map request (HTTP ${status}). Make sure you're logged in. Scan stopped; baseline was not updated.`);
        }
        if (++failures > MAX_RETRIES) {
          throw new Error(`WME kept failing to return map data (${problem || "HTTP " + status}). Scan stopped; baseline was not updated.`);
        }
        await sleep(RETRY_BASE_MS * 2 ** (failures - 1));
      }
    }

    return {
      // One Features request for bbox [minLon, minLat, maxLon, maxLat].
      features(bbox, params) {
        return get("Features", { bbox: bbox.map((v) => +v.toFixed(6)).join(","), language: "en", v: 2, ...params });
      },
      // The conversations (comments) of Update Requests, by id.
      updateRequests(ids) {
        return get("MapProblems/UpdateRequests", { ids });
      },
      abort() { for (const c of controllers) c.abort(); },
    };
  }

  // id -> userName from a reply's users collection (closure reporters, editors).
  function userNames(reply) {
    const names = new Map();
    for (const u of (reply && reply.users && reply.users.objects) || []) {
      if (u && u.id != null && u.userName) {
        names.set(u.id, u.userName);
        noteUsername(u.userName, u.rank);
      }
    }
    return names;
  }

  // --- Tile grid -----------------------------------------------------------
  // A plain lon/lat grid over the region's bbox (the server's size limits were
  // measured in degrees). Cells outside the polygon are dropped; a cell the
  // boundary doesn't pass through and whose center is inside lies wholly in the
  // region, so its objects skip the per-object polygon test.
  function computeGrid(polygon, step) {
    const b = bboxOfRing(polygon[0]);
    const cols = Math.max(1, Math.ceil((b[2] - b[0]) / step - 1e-9));
    const rows = Math.max(1, Math.ceil((b[3] - b[1]) / step - 1e-9));
    return { x0: b[0], y0: b[1], step, cols, rows };
  }

  function gridCellBox(grid, index) {
    const col = index % grid.cols, row = Math.floor(index / grid.cols);
    const x = grid.x0 + col * grid.step, y = grid.y0 + row * grid.step;
    return [x, y, x + grid.step, y + grid.step];
  }

  // Call mark(index) for every grid cell the straight edge a→b ([lon, lat])
  // passes through (a grid walk; both neighbours are marked at exact corners).
  function markEdgeCells(grid, a, b, mark) {
    const ax = (a[0] - grid.x0) / grid.step, ay = (a[1] - grid.y0) / grid.step;
    const bx = (b[0] - grid.x0) / grid.step, by = (b[1] - grid.y0) / grid.step;
    let cx = Math.floor(ax), cy = Math.floor(ay);
    const ex = Math.floor(bx), ey = Math.floor(by);
    const dx = bx - ax, dy = by - ay;
    const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1;
    const tdx = dx !== 0 ? Math.abs(1 / dx) : Infinity;
    const tdy = dy !== 0 ? Math.abs(1 / dy) : Infinity;
    let tx = dx !== 0 ? (dx > 0 ? cx + 1 - ax : ax - cx) * tdx : Infinity;
    let ty = dy !== 0 ? (dy > 0 ? cy + 1 - ay : ay - cy) * tdy : Infinity;
    const cell = (c, r) => { if (c >= 0 && c < grid.cols && r >= 0 && r < grid.rows) mark(r * grid.cols + c); };
    cell(cx, cy);
    for (let n = Math.abs(ex - cx) + Math.abs(ey - cy); n > 0; n--) {
      if (tx < ty) { cx += sx; tx += tdx; }
      else if (ty < tx) { cy += sy; ty += tdy; }
      else { cell(cx + sx, cy); cell(cx, cy + sy); cx += sx; cy += sy; tx += tdx; ty += tdy; n--; }
      cell(cx, cy);
    }
    cell(ex, ey);
  }

  // Request boxes covering the region at `step` degrees: [{ box, inside }].
  const tileCache = new Map(); // "<regionKey>:<step>" -> tiles (regions are fixed once saved)
  function regionTiles(polygon, step) {
    const cacheKey = regionKey({ coordinates: polygon }) + ":" + step;
    if (tileCache.has(cacheKey)) return tileCache.get(cacheKey);
    const grid = computeGrid(polygon, step);
    const total = grid.cols * grid.rows;
    const edge = new Uint8Array(total);
    for (const ring of polygon) {
      for (let k = 0; k < ring.length - 1; k++) markEdgeCells(grid, ring[k], ring[k + 1], (i) => { edge[i] = 1; });
    }
    const tiles = [];
    const index = indexPolygon(polygon);
    for (let i = 0; i < total; i++) {
      const box = gridCellBox(grid, i);
      const inside = index.pointIn([(box[0] + box[2]) / 2, (box[1] + box[3]) / 2]);
      if (inside || edge[i]) tiles.push({ box, inside: inside && !edge[i], index: i });
    }
    tileCache.set(cacheKey, tiles);
    return tiles;
  }

  // The longer side of a box (optimized closures boxes needn't be square).
  function boxSpan(box) {
    return Math.max(box[2] - box[0], box[3] - box[1]);
  }

  function quarterTiles(tile) {
    const [x1, y1, x2, y2] = tile.box;
    const xm = (x1 + x2) / 2, ym = (y1 + y2) / 2;
    return [[x1, y1, xm, ym], [xm, y1, x2, ym], [x1, ym, xm, y2], [xm, ym, x2, y2]]
      .map((box) => ({ box, inside: tile.inside }));
  }

  // --- Legacy layer restore ------------------------------------------------
  // Versions before 0.4 hid WME layers during a scan and restored them after.
  // A tab closed mid-scan by such a version left them hidden; put them back once.
  const LAYER_RESTORE_KEY = "wme-auto-scan:layer-restore:v1";
  async function restoreLegacyLayers() {
    let saved = null;
    try {
      const raw = GM_getValue(LAYER_RESTORE_KEY, null);
      saved = raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) : null;
    } catch (e) { saved = null; }
    if (!saved) return;
    for (const [name, visible] of Object.entries(saved)) {
      try {
        if (await sdk.LayerSwitcher.getWMELayerVisibility({ layerName: name }) !== visible) {
          await sdk.LayerSwitcher.setWMELayerVisibility({ layerName: name, isVisible: visible });
        }
      } catch (e) {}
    }
    try { GM_setValue(LAYER_RESTORE_KEY, null); } catch (e) {}
  }

  // ---------------------------------------------------------------------------
  // Map preview overlays (the "eye" buttons)
  // ---------------------------------------------------------------------------
  // activePreview is "region", "boxes", or null. Previews are transient: any
  // zoom change (or toggling another preview) clears them.
  let previewLayersReady = false;
  let activePreview = null;
  let previewZoomHandler = null;

  async function ensurePreviewLayers() {
    if (previewLayersReady) return;
    try {
      await sdk.Map.addLayer({
        layerName: REGION_PREVIEW_LAYER,
        styleRules: [{ style: { strokeColor: "#0b7fd4", strokeWidth: 3, strokeOpacity: 0.95, fillColor: "#0b7fd4", fillOpacity: 0.08 } }],
      });
      await sdk.Map.addLayer({
        layerName: BBOX_PREVIEW_LAYER,
        styleRules: [{ style: { strokeColor: "#16a34a", strokeWidth: 1.5, strokeOpacity: 0.9, fillColor: "#16a34a", fillOpacity: 0.06 } }],
      });
      previewLayersReady = true;
    } catch (e) {
      console.error("[WME Auto Scan] failed to add preview layers", e);
    }
  }

  async function clearPreview() {
    activePreview = null;
    syncViewSelect();
    disarmPreviewAutoClear();
    if (previewLayersReady) {
      try { await sdk.Map.removeAllFeaturesFromLayer({ layerName: REGION_PREVIEW_LAYER }); } catch (e) {}
      try { await sdk.Map.removeAllFeaturesFromLayer({ layerName: BBOX_PREVIEW_LAYER }); } catch (e) {}
    }
  }

  // Arm a one-shot: the next zoom change wipes the preview. Armed on a delay so
  // our own zoomToExtent (which triggers a zoom change) doesn't clear it instantly.
  function armPreviewAutoClear() {
    disarmPreviewAutoClear();
    setTimeout(() => {
      if (!activePreview) return;
      previewZoomHandler = () => clearPreview();
      try { sdk.Events.on({ eventName: "wme-map-zoom-changed", eventHandler: previewZoomHandler }); } catch (e) {}
    }, 900);
  }

  function disarmPreviewAutoClear() {
    if (!previewZoomHandler) return;
    try { sdk.Events.off({ eventName: "wme-map-zoom-changed", eventHandler: previewZoomHandler }); } catch (e) {}
    previewZoomHandler = null;
  }

  function polygonRingFeature(id, coordinates) {
    return { id, type: "Feature", geometry: { type: "Polygon", coordinates }, properties: {} };
  }

  function boxFeature(id, box) {
    const ring = [[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]], [box[0], box[1]]];
    return polygonRingFeature(id, [ring]);
  }

  // Zoom to the saved region and outline it.
  async function previewRegion() {
    const region = selectedRegion().region;
    if (!region || !region.coordinates) return;
    await ensurePreviewLayers();
    await clearPreview();
    try {
      await sdk.Map.addFeaturesToLayer({ features: [polygonRingFeature("region", region.coordinates)], layerName: REGION_PREVIEW_LAYER });
      await sdk.Map.zoomToExtent({ bbox: bboxOfRing(region.coordinates[0]) });
      activePreview = "region";
      syncViewSelect();
      armPreviewAutoClear();
    } catch (e) {
      console.error("[WME Auto Scan] region preview failed", e);
    }
  }

  // Zoom out and draw the request boxes of the finest pass the enabled
  // detectors need (the pass with the most requests).
  async function previewScanBoxes() {
    const region = selectedRegion().region;
    if (!region || !region.coordinates) return;
    await ensurePreviewLayers();
    await clearPreview();
    try {
      const passes = plannedPasses();
      if (!passes.length) { setStatus("Turn on a scanner to see its scan areas."); return; }
      const finest = passes.reduce((a, b) => (b.tiles.length > a.tiles.length ? b : a));
      let tiles = finest.tiles;
      const capped = tiles.length > MAX_PREVIEW_BOXES;
      if (capped) tiles = tiles.slice(0, MAX_PREVIEW_BOXES);
      await sdk.Map.addFeaturesToLayer({ features: tiles.map((t, i) => boxFeature("box" + i, t.box)), layerName: BBOX_PREVIEW_LAYER });
      await sdk.Map.zoomToExtent({ bbox: bboxOfRing(region.coordinates[0]) });
      activePreview = "boxes";
      syncViewSelect();
      armPreviewAutoClear();
      setStatus(capped
        ? `Showing first ${MAX_PREVIEW_BOXES} of ${finest.tiles.length} ${finest.label} requests. Zoom to clear.`
        : `Showing ${tiles.length} ${finest.label} requests. Zoom to clear.`);
    } catch (e) {
      console.error("[WME Auto Scan] scan-box preview failed", e);
      setStatus("Couldn't preview scan areas: " + e.message);
    }
  }

  // Show what the sidebar's "View on map" dropdown asks for: "" (nothing),
  // "region" (the area's outline) or "boxes" (one scan's request boxes).
  function showPreview(kind) {
    if (kind === "region") previewRegion();
    else if (kind === "boxes") previewScanBoxes();
    else clearPreview();
  }

  // The sidebar is rebuilt on refresh, but previews also clear on zoom, so the
  // View buttons are kept in step here instead of by a full refresh.
  function syncViewSelect() {
    for (const kind of Object.keys(viewButtons)) {
      const b = viewButtons[kind];
      if (b && b.isConnected) b.textContent = activePreview === kind ? "Hide" : "View";
    }
  }

  // ---------------------------------------------------------------------------
  // Link builders
  // ---------------------------------------------------------------------------
  const MIN_FIT_ZOOM = 12, MAX_FIT_ZOOM = 20, DEFAULT_POINT_ZOOM = 17;

  // Zoom level whose viewport contains bbox ([minLon,minLat,maxLon,maxLat]),
  // mirroring sdk.Map.zoomToExtent without moving the editor's map.
  // Degenerate/absent boxes fall back to a close point zoom.
  function zoomForBbox(bbox) {
    if (!bbox) return DEFAULT_POINT_ZOOM;
    const [minLon, minLat, maxLon, maxLat] = bbox;
    const lonSpan = maxLon - minLon, latSpan = maxLat - minLat;
    if (!(lonSpan > 0) && !(latSpan > 0)) return DEFAULT_POINT_ZOOM;
    const view = wme.viewport; // cached by refreshWmeInfo()
    const worldPx = 256, pad = 0.8; // tile size at zoom 0; leave a margin around the feature
    const merc = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI / 180) / 2));
    const zoomLon = lonSpan > 0 ? Math.log2((view.w * pad) * 360 / (worldPx * lonSpan)) : Infinity;
    const latFrac = Math.abs(merc(maxLat) - merc(minLat)) / (2 * Math.PI);
    const zoomLat = latFrac > 0 ? Math.log2((view.h * pad) / (worldPx * latFrac)) : Infinity;
    const z = Math.floor(Math.min(zoomLon, zoomLat));
    return Math.max(MIN_FIT_ZOOM, Math.min(MAX_FIT_ZOOM, z));
  }

  // getPermalink() encodes the editor's *current* view. Rewrite lon/lat (and
  // zoom) so the link lands on and fits the feature instead.
  function permalinkAt(permalink, centroid, zoom) {
    const set = (url, key, value) => (value == null ? url :
      new RegExp(`[?&]${key}=`).test(url)
        ? url.replace(new RegExp(`([?&]${key}=)[^&]*`), `$1${value}`)
        : `${url}${url.includes("?") ? "&" : "?"}${key}=${value}`);
    let url = permalink;
    if (centroid && Number.isFinite(centroid.lat) && Number.isFinite(centroid.lon)) {
      url = set(set(url, "lon", centroid.lon), "lat", centroid.lat);
    }
    if (Number.isFinite(zoom)) url = set(url, "zoomLevel", zoom);
    return url;
  }

  // The editor's selection is never touched: the segments go in the link's
  // own segments= parameter, and `select` ({ type, id }) opens one object by
  // its own URL key (see PERMALINK_KEYS).
  function buildLinks(centroid, segmentIds, bbox, select) {
    const links = {};
    let wme = editPermalinkBase();
    if (segmentIds && segmentIds.length) {
      wme += (wme.includes("?") ? "&" : "?") + "segments=" + segmentIds.join(",");
    }
    if (select && select.id != null) {
      wme += `${wme.includes("?") ? "&" : "?"}${PERMALINK_KEYS[select.type] || select.type}=${encodeURIComponent(String(select.id))}`;
    }
    links.wme = permalinkAt(wme, centroid, zoomForBbox(bbox));
    const { lat, lon } = centroid;
    links.livemap = `https://www.waze.com/live-map/directions?to=ll.${lat}%2C${lon}`;
    links.wazeApp = `https://waze.com/ul?ll=${lat}%2C${lon}&navigate=yes`;
    links.gmaps = `https://www.google.com/maps?q=${lat},${lon}`;
    return links;
  }

  function linksMarkdown(links) {
    return `[WME](${links.wme}) • [Livemap](${links.livemap}) • [Waze App](${links.wazeApp}) • [Google Maps](${links.gmaps})`;
  }

  function linksPlain(links) {
    return `WME: ${links.wme}\nLivemap: ${links.livemap}\nWaze App: ${links.wazeApp}\nGoogle Maps: ${links.gmaps}`;
  }

  // ---------------------------------------------------------------------------
  // User filter (whitelists / blacklists)
  // ---------------------------------------------------------------------------
  const seenUsernames = new Set(); // passively collected this session
  const userRanks = new Map(); // lowercased username -> WME rank, from every reply's users

  function noteUsername(name, rank) {
    if (!name) return;
    seenUsernames.add(name);
    if (Number.isInteger(rank) && rank >= 0) userRanks.set(name.toLowerCase(), rank);
  }

  // WME shows rank + 1 as the editor level; rank 6 is staff.
  const STAFF_RANK = 6;
  function editorLevel(name) {
    const rank = name ? userRanks.get(name.toLowerCase()) : undefined;
    if (rank == null) return null;
    return rank >= STAFF_RANK ? "Staff" : `L${rank + 1}`;
  }

  // "name (L3)", linked to the profile in Markdown; the level is left out when
  // the user's rank hasn't come back in any reply.
  function userLabel(name, md) {
    if (!name) return "unknown";
    const level = editorLevel(name);
    const base = md ? `[${name}](${PROFILE_URL(name)})` : name;
    return level ? `${base} (${level})` : base;
  }

  // The scanners of the region being scanned (else the selected region).
  function scanDetectors(prof = scanState.profile || selectedRegion()) {
    return prof.detectors;
  }

  function userFilterOf(prof) {
    return USER_FILTERS[prof && prof.userFilter] || USER_FILTERS[DEFAULT_USER_FILTER];
  }

  // The editor names a region's filter checks against (global and/or region
  // list of the filter's mode).
  function userFilterNames(prof) {
    const f = userFilterOf(prof);
    return [...(f.global ? settings[f.mode] || [] : []), ...(f.region && prof ? prof[f.mode] || [] : [])];
  }

  // Should this editor's event be dropped under the region's user filter?
  // Whitelist: dropped when listed. Blacklist: dropped unless listed — an
  // unknown editor (no name came back) is dropped too, since only listed
  // editors are reported. Defaults to the region being scanned.
  function userSuppressed(name, prof = scanState.profile || selectedRegion()) {
    const f = userFilterOf(prof);
    const listed = !!name && userFilterNames(prof).some((w) => w.toLowerCase() === name.toLowerCase());
    return f.mode === "whitelist" ? listed : !listed;
  }

  // ---------------------------------------------------------------------------
  // Closure detector
  // ---------------------------------------------------------------------------
  function roadTypeName(id) {
    return roadTypeNames[id] || ROAD_TYPE_FALLBACK[id] || `road type ${id}`;
  }

  // Human labels for WME update-request types, sources, and severities.
  const UPDATE_REQUEST_TYPE_NAMES = {
    BLOCKED_ROAD: "Blocked road",
    INCORRECT_ADDRESS: "Incorrect address",
    INCORRECT_GENERAL_ERROR: "General error",
    INCORRECT_JUNCTION: "Incorrect junction",
    INCORRECT_MISSING_ROUNDABOUT: "Missing roundabout",
    INCORRECT_ROUTE: "Incorrect route",
    INCORRECT_TURN: "Incorrect turn",
    MISSING_BRIDGE_OVERPASS: "Missing bridge/overpass",
    MISSING_EXIT: "Missing exit",
    MISSING_ROAD: "Missing road",
    TURN_NOT_ALLOWED: "Turn not allowed",
    WRONG_DRIVING_DIRECTIONS: "Wrong driving directions",
  };
  function updateRequestTypeName(type) {
    return UPDATE_REQUEST_TYPE_NAMES[type] || type || "Update request";
  }

  const UPDATE_REQUEST_SOURCE_NAMES = {
    MOBILE_CLIENT: "Waze app",
    MOBILE_WEB: "Mobile web",
    WEB: "Web",
    REPORTING_AGENT: "Reporting agent",
  };
  function updateRequestSourceName(src) {
    return UPDATE_REQUEST_SOURCE_NAMES[src] || src || null;
  }

  function severityLabel(sev) {
    return sev ? sev.charAt(0).toUpperCase() + sev.slice(1) : "Unknown";
  }

  // WME timestamps come as numbers; normalize ms → seconds for Discord <t:…>.
  function toDiscordUnix(n) {
    if (n == null) return null;
    return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  }

  // Human labels for WME edit-suggestion sources and suggested actions.
  const EDIT_SUGGESTION_SOURCE_NAMES = {
    CLIENT: "Client", GEO: "Geo", OTHER: "Other", WME: "WME", SYSTEM: "System",
  };
  function editSuggestionSourceName(src) {
    return EDIT_SUGGESTION_SOURCE_NAMES[src] || src || null;
  }
  function actionTypeName(a) {
    return a ? a.charAt(0).toUpperCase() + a.slice(1).toLowerCase() : a;
  }

  // GeoJSON BBox may be 2D [w,s,e,n] or 3D [w,s,minEle,e,n,maxEle]; normalize to
  // a 2D [minLon,minLat,maxLon,maxLat] box (the format pointInBox expects).
  function normBbox(b) {
    return b && b.length >= 6 ? [b[0], b[1], b[3], b[4]] : b;
  }
  function bboxCenter(box) {
    return [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
  }
  // Does a bbox overlap the scan polygon? True if the box's ring touches/enters
  // the region, or the region sits entirely inside the box.
  function bboxInPolygon(box, poly) {
    const [w, s, e, n] = box;
    const ring = [[w, s], [e, s], [e, n], [w, n], [w, s]];
    if (lineInPolygon(ring, poly)) return true;
    const outer = poly[0] || [];
    for (const pt of outer) if (pointInBox(pt, box)) return true;
    return false;
  }

  // Closure dates arrive as local wall time, "YYYY-MM-DD HH:mm". The ISO form
  // with a "T" is parsed as local time in every browser; the space form isn't
  // guaranteed to parse at all.
  function toUnixSeconds(dateStr) {
    if (!dateStr) return null;
    const s = String(dateStr);
    const t = Date.parse(/^\d{4}-\d\d-\d\d \d/.test(s) ? s.replace(" ", "T") : s);
    return Number.isNaN(t) ? null : Math.floor(t / 1000);
  }

  function isLiveClosure(closure) {
    if (closure.status === "ACTIVE") return true;
    const start = toUnixSeconds(closure.startDate);
    return start != null && start * 1000 <= Date.now();
  }

  const ENDED_STATUSES = new Set([
    "FINISHED",
    "FINISHED_EARLY_DUE_TO_DELETION",
    "FINISHED_EARLY_DUE_TO_OVERLAPPING_CLOSURES",
    "FAILED",
  ]);

  // A closure is "ended" (and should not be reported) if its status marks it
  // finished/failed, or its end time is already in the past.
  function isEndedClosure(closure) {
    if (ENDED_STATUSES.has(closure.status)) return true;
    const end = toUnixSeconds(closure.endDate);
    return end != null && end * 1000 < Date.now();
  }

  // --- Scan memory (session-scoped) ---------------------------------------
  // The first scan of a region records a silent baseline; later scans alert only
  // on detections whose id wasn't seen before. Kept in memory so it lasts for
  // the browser-tab session and resets on reload — a reload re-baselines
  // silently instead of re-alerting every closure that already exists.
  const sessionSeen = new Map(); // "<regionKey>:<detector>" -> { baseline, ids:Set }
  function seenFor(prof, detectorKey) {
    const k = prof.id + ":" + regionKey(prof.region) + ":" + detectorKey;
    let s = sessionSeen.get(k);
    if (!s) { s = { baseline: false, ids: new Set(), lastScanAt: 0 }; sessionSeen.set(k, s); }
    return s;
  }

  // Freshness window. An item first seen this scan but created long before the
  // previous scan started was in that scan's results already, or should have
  // been: the server drops items for a scan now and then and returns them the
  // next — seen as 1000+ three-year-old suggestions vanishing for one scan and
  // flooding back as "new" the next. So an item is alerted only when it was
  // created within factor × (this scan's duration + the region's interval), or
  // within factor × the time since this detector's previous scan of the region
  // when that is longer, so a paused run still reports what happened while it
  // was paused. Older items are marked seen silently.
  const FRESHNESS_FACTOR = 2;
  function freshnessCutoff(store) {
    const factor = FRESHNESS_FACTOR;
    const now = Date.now();
    const scanMs = now - scanState.startTime;
    const sinceLast = store.lastScanAt ? now - store.lastScanAt : 0;
    return now - factor * Math.max(scanMs + scanIntervalMs(), sinceLast);
  }

  // WME timestamps: epoch ms or seconds, or a date string.
  function toEpochMs(v) {
    if (v == null || v === "") return null;
    if (typeof v === "number") return v > 1e12 ? v : v * 1000;
    const s = toUnixSeconds(v);
    return s == null ? null : s * 1000;
  }

  // Unknown creation times are never stale.
  function isStale(time, cutoff) {
    const ms = toEpochMs(time);
    return ms != null && ms < cutoff;
  }

  // Raw Features closure -> the fields the closure detector reads.
  function normalizeClosure(raw, users) {
    return {
      id: String(raw.id),
      segmentId: raw.segID,
      isForward: !!raw.forward,
      startDate: raw.startDate,
      endDate: raw.endDate,
      status: raw.closureStatus,
      eventId: raw.eventId || null,
      geometry: raw.geometry,
      modificationData: { createdBy: users.get(raw.createdBy) || null, createdOn: raw.createdOn ?? null },
    };
  }

  // Build a per-scan closure detector state.
  function makeClosureDetector() {
    const closuresById = new Map(); // dedupe across tiles

    return {
      key: "closure",
      collect(reply, tile, users) {
        for (const raw of (reply.roadClosures && reply.roadClosures.objects) || []) {
          if (!raw || raw.id == null || closuresById.has(String(raw.id))) continue;
          const c = normalizeClosure(raw, users);
          if (isEndedClosure(c)) continue; // skip closures that have already ended
          const coords = c.geometry && c.geometry.coordinates;
          if (!coords || !coords.length) continue;
          if (!tile.inside && !scanState.region.lineIn(coords)) continue;
          noteUsername(c.modificationData.createdBy);
          closuresById.set(c.id, c);
        }
      },
      async finalize(api) {
        const items = [...closuresById.values()];
        const store = seenFor(scanState.profile, "closure");

        // Which closures are newly seen this scan (and recent enough to be
        // new, see freshnessCutoff)? Then mark everything seen.
        const cutoff = freshnessCutoff(store);
        store.lastScanAt = Date.now();
        const fresh = items.filter((c) => !store.ids.has(c.id) && !isStale(c.modificationData.createdOn, cutoff));
        for (const c of items) store.ids.add(c.id);

        if (!store.baseline) {
          // First scan of this region: record a silent baseline, no alerts.
          store.baseline = true;
          return 0;
        }
        if (!fresh.length) return 0;

        // Group only the newly-appeared closures that touch or share an event.
        const groups = groupClosures(fresh);
        let sent = 0;
        for (const group of groups) {
          const context = await closureContext(api, group);
          const note = buildClosureNotification(group, context);
          if (!note) continue; // every reporter filtered out
          const results = await sendNotification("closure", note);
          if (results.some((r) => r.endsWith(":ok"))) sent++;
        }
        return sent;
      },
    };
  }

  // Union-find: closures on the same segment or the same closure event, or
  // whose geometries share an endpoint (within ~2 m), form one group.
  const ENDPOINT_TOLERANCE_DEG = 2e-5;
  function groupClosures(closures) {
    const parent = new Map();
    const find = (x) => {
      while (parent.get(x) !== x) {
        parent.set(x, parent.get(parent.get(x)));
        x = parent.get(x);
      }
      return x;
    };
    const add = (x) => { if (!parent.has(x)) parent.set(x, x); };
    const union = (a, b) => { add(a); add(b); parent.set(find(a), find(b)); };

    const cellSize = ENDPOINT_TOLERANCE_DEG * 5;
    const cells = new Map(); // "cx:cy" -> [{ pt, key }]
    const cellOf = (pt) => [Math.floor(pt[0] / cellSize), Math.floor(pt[1] / cellSize)];
    for (const c of closures) {
      const key = "c" + c.id;
      add(key);
      if (c.segmentId != null) union(key, "s" + c.segmentId);
      if (c.eventId) union(key, "e" + c.eventId);
      const coords = c.geometry.coordinates;
      for (const pt of [coords[0], coords[coords.length - 1]]) {
        const [cx, cy] = cellOf(pt);
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (const other of cells.get(`${cx + dx}:${cy + dy}`) || []) {
              if (Math.abs(other.pt[0] - pt[0]) <= ENDPOINT_TOLERANCE_DEG && Math.abs(other.pt[1] - pt[1]) <= ENDPOINT_TOLERANCE_DEG) union(key, other.key);
            }
          }
        }
        const k = `${cx}:${cy}`;
        if (!cells.has(k)) cells.set(k, []);
        cells.get(k).push({ pt, key });
      }
    }
    const buckets = new Map();
    for (const c of closures) {
      const root = find("c" + c.id);
      if (!buckets.has(root)) buckets.set(root, []);
      buckets.get(root).push(c);
    }
    return [...buckets.values()];
  }

  // Closures-only replies carry no segments or street names, so look up just
  // the segments a new group sits on (one small request, rarely more) for the
  // notification's road names and types. A failed lookup only costs the names.
  async function closureContext(api, group) {
    const segments = new Map(), streets = new Map();
    try {
      const coords = group.flatMap((c) => c.geometry.coordinates);
      const box = padBbox(bboxOfRing(coords), 0.05);
      const nx = Math.max(1, Math.ceil((box[2] - box[0]) / ROAD_TILE_DEG));
      const ny = Math.max(1, Math.ceil((box[3] - box[1]) / ROAD_TILE_DEG));
      if (nx * ny > 16) return { segments, streets }; // a sprawling event: names aren't worth 16+ requests
      const w = (box[2] - box[0]) / nx, h = (box[3] - box[1]) / ny;
      for (let i = 0; i < nx; i++) {
        for (let j = 0; j < ny; j++) {
          const reply = await api.features([box[0] + i * w, box[1] + j * h, box[0] + (i + 1) * w, box[1] + (j + 1) * h], { roadTypes: ALL_ROAD_TYPES });
          for (const s of (reply.segments && reply.segments.objects) || []) segments.set(s.id, s);
          for (const st of (reply.streets && reply.streets.objects) || []) if (st.name) streets.set(st.id, st.name);
        }
      }
    } catch (e) {
      if (e.stopped) throw e;
      console.warn("[WME Auto Scan] couldn't look up closure road names", e);
    }
    return { segments, streets };
  }

  function buildClosureNotification(group, context) {
    // Suppress the whole group only if the user filter drops every reporter.
    const visible = group.filter((c) => !userSuppressed(c.modificationData.createdBy));
    if (!visible.length) return null;

    // Collapse closures onto their segment: a two-way closure produces one
    // record per direction on the same segment, so we group by segment id and
    // present a single line per segment (direction merged).
    const bySeg = new Map(); // segId -> closures
    for (const c of visible) {
      if (!bySeg.has(c.segmentId)) bySeg.set(c.segmentId, []);
      bySeg.get(c.segmentId).push(c);
    }

    const lines = [];
    const plainLines = [];
    let allCoords = [];
    const segIds = [];

    for (const [segmentId, closures] of bySeg) {
      if (segmentId != null) segIds.push(segmentId);
      const seg = context.segments.get(segmentId);
      const coords = (seg && seg.geometry && seg.geometry.coordinates) || closures.flatMap((c) => c.geometry.coordinates);
      allCoords = allCoords.concat(coords);
      const rt = seg ? roadTypeName(seg.roadType) : "road";
      const name = (seg && context.streets.get(seg.primaryStreetID)) || "Unnamed road";
      const dir = directionLabel(closures);
      const reporters = uniqueReporters(closures);
      const reporterMd = reporters.map((r) => userLabel(r, true)).join(", ");
      const reporterPlain = reporters.map((r) => userLabel(r, false)).join(", ");
      // Merge identical timings (forward/reverse usually share one).
      const timings = [...new Set(closures.map(closureTimingMarkdown))];
      const timingsPlain = [...new Set(closures.map(closureTimingPlain))];
      lines.push(`• **${name}** — ${rt} (${dir}) — added by ${reporterMd}\n  ${timings.join("\n  ")}`);
      plainLines.push(`- ${name} — ${rt} (${dir}) — added by ${reporterPlain}\n  ${timingsPlain.join("\n  ")}`);
    }

    const bbox = padBbox(bboxOfRing(allCoords), 0.15);
    const centroid = centroidOfBbox(bbox);
    const links = buildLinks(centroid, segIds, bbox);

    const title = bySeg.size === 1
      ? "Road closure"
      : `Road closures (${bySeg.size} connected segments)`;

    return {
      title,
      color: COLORS.closure,
      discordDescription: `${lines.join("\n")}\n\n${linksMarkdown(links)}`,
      plainText: `${plainLines.join("\n")}\n\n${linksPlain(links)}`,
    };
  }

  // Merge the direction(s) of a segment's closures into one label.
  function directionLabel(closures) {
    const fwd = closures.some((c) => c.isForward);
    const rev = closures.some((c) => !c.isForward);
    if (fwd && rev) return "both directions";
    if (fwd) return "A→B";
    return "B→A";
  }

  function uniqueReporters(closures) {
    const names = [...new Set(closures.map((c) => c.modificationData && c.modificationData.createdBy).filter(Boolean))];
    return names.length ? names : [null];
  }

  function closureTimingMarkdown(c) {
    const start = toUnixSeconds(c.startDate);
    const end = toUnixSeconds(c.endDate);
    if (isLiveClosure(c)) {
      return end ? `Active until <t:${end}:F> (<t:${end}:R>)` : `Active — no end time`;
    }
    if (start && end) return `Scheduled from <t:${start}:F> (<t:${start}:R>) to <t:${end}:F>`;
    if (start) return `Scheduled from <t:${start}:F> (<t:${start}:R>)`;
    return `Time not available`;
  }

  function closureTimingPlain(c) {
    const fmt = (s) => (s ? new Date(s * 1000).toLocaleString() : "?");
    const start = toUnixSeconds(c.startDate);
    const end = toUnixSeconds(c.endDate);
    if (isLiveClosure(c)) return end ? `Active until ${fmt(end)}` : "Active — no end time";
    if (start && end) return `Scheduled from ${fmt(start)} to ${fmt(end)}`;
    if (start) return `Scheduled from ${fmt(start)}`;
    return "Time not available";
  }

  // ---------------------------------------------------------------------------
  // Issue Tracker search (Update Requests, Map Suggestions, Place Update Requests)
  // ---------------------------------------------------------------------------
  // The Issue Tracker's bbox search goes over gRPC-web (binary protobuf), so it
  // runs through WME's own client — the call WME makes for its Issue Tracker
  // layer — with the script's own filters: every open Update Request, open
  // Map Suggestion and place with Place Update Requests, whatever the editor's
  // Issue Tracker filter panel is set to.
  // Results are WME model objects; the normalizers below read them the same way
  // the SDK does, so the detectors see SDK-shaped data.
  const ISSUE_TILE_DEG = 1; // 2° boxes returned 400+ results per group with no sign of a cap
  const ISSUE_SPLIT_AT = 500; // a group this full may be capped (Features caps at 500): split
  const ISSUE_MIN_TILE_DEG = 0.0625;

  function issueClient() {
    const W = PAGE.W;
    const client = W && W.issueTrackerController && W.issueTrackerController.descartesClient;
    if (!client || typeof client.searchIssuesByBbox !== "function" || !W.map) {
      throw new Error("WME's Issue Tracker search isn't available in this WME version. Scan stopped; baseline was not updated.");
    }
    return client;
  }

  // WME's own default place filter: every category, lock rank, residential
  // or not, and update type. Places come back with their requests attached.
  // No `page`: the map search rejects it (WME strips it for map searches too).
  const ISSUE_PLACE_FILTER = { categories: null, lockRanks: [0, 1, 2, 3, 4, 5], residential: null, types: null };

  // The search filters a scan sends for its detectors: open items only.
  function issueFilters(keys) {
    const filters = {};
    if (keys.includes("report")) filters.mapUpdateRequestsFilter = { isOpen: true, commentCountRanges: [] };
    if (keys.includes("suggestion")) filters.mapSuggestionsFilter = { status: ["OPEN"] };
    if (keys.includes("placeRequest")) filters.venueUpdateRequestsFilter = ISSUE_PLACE_FILTER;
    return filters;
  }

  // One search of a box; `filters` holds a filter per kind of issue wanted.
  async function searchIssues(box, filters, isStopped) {
    const client = issueClient();
    const params = { bbox: box.map((v) => +v.toFixed(6)), ...filters };
    let failures = 0;
    for (;;) {
      if (isStopped()) throw stoppedError();
      try {
        // Page-owned copies, so WME's code never handles userscript-sandbox objects.
        const pageParams = PAGE.JSON.parse(JSON.stringify(params));
        const uuid = `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
        const result = await client.searchIssuesByBbox(pageParams, PAGE.W.map, uuid);
        if (isStopped()) throw stoppedError();
        return result || {};
      } catch (e) {
        if (e && e.stopped) throw e;
        if (++failures > MAX_RETRIES) {
          throw new Error(`WME's Issue Tracker search kept failing (${(e && e.message) || e}). Scan stopped; baseline was not updated.`);
        }
        await sleep(RETRY_BASE_MS * 2 ** (failures - 1));
      }
    }
  }

  // Did any group of a reply reach the cap? Places are capped by their
  // requests, not their number: a capped reply held 478 places with 502 requests.
  function issueReplyFull(reply) {
    const list = (k) => (reply[k] && reply[k].objects) || [];
    if (["mapUpdateRequests", "mapProblems", "editSuggestions", "segmentSuggestions"].some((k) => list(k).length >= ISSUE_SPLIT_AT)) return true;
    let requests = 0;
    for (const m of list("venues")) requests += (modelCall(m, "getUpdateRequests", modelAttr(m, "venueUpdateRequests")) || []).length;
    return requests >= ISSUE_SPLIT_AT;
  }

  function issuePass(keys, polygon, filters = issueFilters(keys), isStopped = () => !scanState.running, minDeg = ISSUE_MIN_TILE_DEG) {
    // Boxes stop at the region's own bounds: a whole 1° box around a small
    // region brings back (and splits on) a city's worth of issues outside it.
    const bounds = bboxOfRing(polygon[0]);
    const tiles = regionTiles(polygon, ISSUE_TILE_DEG).map((t) => ({
      ...t, box: [Math.max(t.box[0], bounds[0]), Math.max(t.box[1], bounds[1]), Math.min(t.box[2], bounds[2]), Math.min(t.box[3], bounds[3])],
    }));
    return {
      label: "issues", keys, tiles,
      fetch: (api, tile) => searchIssues(tile.box, filters, isStopped),
      // A group that hit a possible cap is re-searched as quarters (items are
      // deduped by id, so overlap with the parent reply is harmless).
      split: (reply, tile) => {
        if (!issueReplyFull(reply)) return null;
        if (boxSpan(tile.box) <= minDeg) {
          console.warn("[WME Auto Scan] An Issue Tracker search returned 500+ results in a small area; some may be missing.");
          return null;
        }
        return quarterTiles(tile);
      },
    };
  }

  // Getter-or-attribute access on a WME model object.
  function modelAttr(m, key) {
    if (!m) return undefined;
    if (typeof m.getAttribute === "function") return m.getAttribute(key);
    return m.attributes ? m.attributes[key] : m[key];
  }
  function modelCall(m, method, fallback) {
    return m && typeof m[method] === "function" ? m[method]() : fallback;
  }

  // WME's numeric Update Request types (mirrors the SDK's table).
  const UPDATE_REQUEST_TYPES = {
    6: "INCORRECT_TURN", 7: "INCORRECT_ADDRESS", 8: "INCORRECT_ROUTE", 9: "INCORRECT_MISSING_ROUNDABOUT",
    10: "INCORRECT_GENERAL_ERROR", 11: "TURN_NOT_ALLOWED", 12: "INCORRECT_JUNCTION", 13: "MISSING_BRIDGE_OVERPASS",
    14: "WRONG_DRIVING_DIRECTIONS", 15: "MISSING_EXIT", 16: "MISSING_ROAD", 19: "BLOCKED_ROAD",
  };

  function normalizeUpdateRequest(m) {
    const type = modelAttr(m, "type");
    return {
      id: modelCall(m, "getID", modelAttr(m, "id")),
      isOpen: modelCall(m, "getOpenState", modelAttr(m, "open")),
      resolvedOn: modelCall(m, "getResolvedOn", modelAttr(m, "resolvedOn")) ?? null,
      geometry: modelAttr(m, "geoJSONGeometry") || modelCall(m, "getLocation", null),
      description: modelCall(m, "getDescription", modelAttr(m, "description")) || null,
      reportedOn: modelCall(m, "getDriveDate", modelAttr(m, "driveDate")),
      severity: modelCall(m, "getSeverity", null),
      source: modelCall(m, "getSource", modelAttr(m, "source")),
      updateRequestType: UPDATE_REQUEST_TYPES[type] || null,
      typeText: modelAttr(m, "typeText") || null,
    };
  }

  function normalizeEditSuggestion(m) {
    const suggestions = modelCall(m, "getSuggestions", modelAttr(m, "suggestions")) || [];
    return {
      id: String(modelCall(m, "getID", modelAttr(m, "id"))),
      bbox: modelCall(m, "getBbox", modelAttr(m, "bbox")),
      source: modelAttr(m, "source"),
      status: modelCall(m, "getStatus", modelAttr(m, "status")),
      modificationData: {
        createdOn: modelCall(m, "getCreatedOn", modelAttr(m, "createdOn")) ?? null,
        createdBy: modelCall(m, "getCreatedBy", modelAttr(m, "createdBy")) ?? null, // user id
      },
      suggestions: [...suggestions].map((x) => ({
        edits: [...(modelCall(x, "getEntityEdits", x && x.edits) || [])].map((e) => ({ actionType: e.actionType, objectType: e.objectType })),
      })),
    };
  }

  // Usernames (and ranks) from an Issue Tracker reply's users, by user id.
  function collectIssueUsers(reply, names) {
    for (const u of (reply.users && reply.users.objects) || []) {
      const id = modelCall(u, "getID", modelAttr(u, "id"));
      const name = modelAttr(u, "userName");
      if (id != null && name) { names.set(String(id), name); noteUsername(name, modelAttr(u, "rank")); }
    }
  }

  // A user id's name: from the replies' users, else from the users WME has
  // loaded (a suggestion's author isn't always in the search reply).
  function issueUserName(names, id) {
    if (id == null) return null;
    const known = names.get(String(id));
    if (known) return known;
    try {
      const u = PAGE.W.model.users.getObjectById(id);
      const name = u && modelAttr(u, "userName");
      if (name) { names.set(String(id), name); noteUsername(name, modelAttr(u, "rank")); return name; }
    } catch (e) {}
    return null;
  }

  function normalizeSegmentSuggestion(m) {
    return {
      id: String(modelCall(m, "getID", modelAttr(m, "id"))),
      status: modelAttr(m, "status"),
      source: modelAttr(m, "source"),
      geometry: modelAttr(m, "geoJSONGeometry"),
      streetName: modelAttr(m, "streetName") || null,
      cityName: modelAttr(m, "cityName") || null,
      roadType: modelAttr(m, "roadType"),
      createdOn: modelAttr(m, "createdOn") ?? null,
    };
  }

  // ---------------------------------------------------------------------------
  // Update request detector ("Update Requests")
  // ---------------------------------------------------------------------------
  // Open user-reported update requests — the map problem reports drivers file
  // from the app. URs carry no editor username, so the user filter doesn't apply.
  function makeReportDetector() {
    const requestsById = new Map(); // dedupe across tiles
    return {
      key: "report",
      collect(reply, tile) {
        for (const m of (reply.mapUpdateRequests && reply.mapUpdateRequests.objects) || []) {
          const r = normalizeUpdateRequest(m);
          if (r.id == null || requestsById.has(r.id)) continue; // cross-tile dedupe
          if (!r.isOpen || r.resolvedOn != null) continue; // only open/unresolved
          const pt = r.geometry && r.geometry.coordinates;
          if (!pt) continue;
          if (!tile.inside && !scanState.region.pointIn(pt)) continue; // region filter
          requestsById.set(r.id, r);
        }
      },
      async finalize() {
        const items = [...requestsById.values()];
        const store = seenFor(scanState.profile, "report");
        // Which requests are new? Not freshnessCutoff: a UR's only timestamp is
        // driveDate — when the driver drove, often hours before the report was
        // filed and showed up — so nearly every new UR looked stale. UR ids are
        // assigned in creation order, so a new UR has a higher id than any this
        // region has seen; an old one the server dropped for a scan and sent
        // back doesn't. Then mark everything seen.
        const prevMaxId = store.maxId || 0;
        store.lastScanAt = Date.now();
        const fresh = items.filter((r) => !store.ids.has(String(r.id)) && Number(r.id) > prevMaxId);
        for (const r of items) {
          store.ids.add(String(r.id));
          if (Number(r.id) > (store.maxId || 0)) store.maxId = Number(r.id);
        }
        if (!store.baseline) { store.baseline = true; return 0; } // silent first scan
        if (!fresh.length) return 0;
        let sent = 0;
        for (const r of fresh) {
          const note = buildUpdateRequestNotification(r);
          const results = await sendNotification("report", note);
          if (results.some((x) => x.endsWith(":ok"))) sent++;
        }
        return sent;
      },
    };
  }

  function buildUpdateRequestNotification(r) {
    const [lon, lat] = r.geometry.coordinates;
    const links = buildLinks({ lat, lon }, [], null, { type: "report", id: r.id });
    const type = r.updateRequestType ? updateRequestTypeName(r.updateRequestType) : (r.typeText || "Update request");
    const sev = severityLabel(r.severity);
    const src = updateRequestSourceName(r.source);
    const reported = toDiscordUnix(r.reportedOn);

    const md = [`**Type:** ${type}`, `**Severity:** ${sev}`];
    const plain = [`Type: ${type}`, `Severity: ${sev}`];
    if (src) { md.push(`**Source:** ${src}`); plain.push(`Source: ${src}`); }
    if (reported) {
      md.push(`**Reported:** <t:${reported}:F> (<t:${reported}:R>)`);
      plain.push(`Reported: ${new Date(reported * 1000).toLocaleString()}`);
    }
    if (r.description) {
      md.push(`**Comment:** ${r.description}`);
      plain.push(`Comment: ${r.description}`);
    }

    return {
      title: `Update request: ${type}`,
      color: COLORS.report,
      discordDescription: `${md.join("\n")}\n\n${linksMarkdown(links)}`,
      plainText: `Update request: ${type}\n${plain.join("\n")}\n\n${linksPlain(links)}`,
    };
  }

  // ---------------------------------------------------------------------------
  // Map suggestion detector ("Map Suggestions")
  // ---------------------------------------------------------------------------
  // Open map suggestions awaiting review: edit suggestions (suggested changes to
  // existing objects, region-tested by their bbox) and, unless turned off,
  // segment suggestions (proposed new roads, region-tested by their line).
  // Edit suggestions carry their author's user id, so the user filter applies
  // to them; new-road suggestions carry only a source and always pass.
  const SUGGESTION_OPEN_STATUSES = new Set(["OPEN", "OPEN_AND_CLOSED"]);
  function makeSuggestionDetector() {
    const suggestionsById = new Map(); // "edit:<id>" / "segment:<id>" -> item
    const names = new Map(); // user id -> username, from the replies' users
    const withSegments = scanDetectors().suggestion.includeSegments !== false;
    return {
      key: "suggestion",
      collect(reply, tile) {
        collectIssueUsers(reply, names);
        for (const m of (reply.editSuggestions && reply.editSuggestions.objects) || []) {
          const s = normalizeEditSuggestion(m);
          const key = "edit:" + s.id;
          if (suggestionsById.has(key)) continue;               // cross-tile dedupe
          if (!SUGGESTION_OPEN_STATUSES.has(s.status)) continue; // only open ones
          const box = normBbox(s.bbox);
          if (!box || box.length < 4) continue;
          if (!tile.inside && !scanState.region.boxIn(box)) continue; // region filter
          suggestionsById.set(key, { kind: "edit", item: s });
        }
        if (!withSegments) return;
        for (const m of (reply.segmentSuggestions && reply.segmentSuggestions.objects) || []) {
          const s = normalizeSegmentSuggestion(m);
          const key = "segment:" + s.id;
          if (suggestionsById.has(key)) continue;
          if (!SUGGESTION_OPEN_STATUSES.has(s.status)) continue;
          const coords = s.geometry && s.geometry.coordinates;
          if (!coords || !coords.length) continue;
          if (!tile.inside && !scanState.region.lineIn(coords)) continue;
          suggestionsById.set(key, { kind: "segment", item: s });
        }
      },
      async finalize() {
        const store = seenFor(scanState.profile, "suggestion");
        // Newly seen, recent enough to be new (see freshnessCutoff) and, for
        // edit suggestions, passing the user filter; then mark everything seen.
        const cutoff = freshnessCutoff(store);
        store.lastScanAt = Date.now();
        const createdOn = ({ kind, item }) => (kind === "edit" ? item.modificationData.createdOn : item.createdOn);
        const author = ({ kind, item }) => (kind === "edit" ? issueUserName(names, item.modificationData.createdBy) : null);
        const fresh = [...suggestionsById.entries()]
          .filter(([key, entry]) => !store.ids.has(key) && !isStale(createdOn(entry), cutoff) && (entry.kind !== "edit" || !userSuppressed(author(entry))));
        for (const key of suggestionsById.keys()) store.ids.add(key);
        if (!store.baseline) { store.baseline = true; return 0; } // silent first scan
        let sent = 0;
        for (const [, entry] of fresh) {
          const { kind, item } = entry;
          const note = kind === "edit" ? buildSuggestionNotification(item, author(entry)) : buildSegmentSuggestionNotification(item);
          const results = await sendNotification("suggestion", note);
          if (results.some((x) => x.endsWith(":ok"))) sent++;
        }
        return sent;
      },
    };
  }

  function buildSuggestionNotification(s, by) {
    const [lon, lat] = bboxCenter(normBbox(s.bbox));
    const links = buildLinks({ lat, lon }, [], normBbox(s.bbox), { type: "editSuggestion", id: s.id });
    const src = editSuggestionSourceName(s.source);
    const created = toDiscordUnix(s.modificationData && s.modificationData.createdOn);

    // Summarize the suggested changes (e.g. "Add segment", "Update venue").
    const edits = (s.suggestions || []).flatMap((x) => x.edits || []);
    const changes = [...new Set(edits.map((e) => `${actionTypeName(e.actionType)} ${e.objectType}`.trim()))];
    const changeText = changes.length ? changes.join(", ") : "Suggested edit";

    const md = [`**Changes:** ${changeText}`];
    const plain = [`Changes: ${changeText}`];
    if (by) { md.push(`**Suggested by:** ${userLabel(by, true)}`); plain.push(`Suggested by: ${userLabel(by, false)}`); }
    if (src) { md.push(`**Source:** ${src}`); plain.push(`Source: ${src}`); }
    if (created) {
      md.push(`**Created:** <t:${created}:F> (<t:${created}:R>)`);
      plain.push(`Created: ${new Date(created * 1000).toLocaleString()}`);
    }

    return {
      title: `Map suggestion: ${changeText}`.slice(0, 256),
      color: COLORS.suggestion,
      discordDescription: `${md.join("\n")}\n\n${linksMarkdown(links)}`,
      plainText: `Map suggestion\n${plain.join("\n")}\n\n${linksPlain(links)}`,
    };
  }

  function buildSegmentSuggestionNotification(s) {
    const box = bboxOfRing(s.geometry.coordinates);
    const centroid = centroidOfBbox(box);
    const links = buildLinks(centroid, [], padBbox(box, 0.15), { type: "segmentSuggestion", id: s.id });
    const src = editSuggestionSourceName(s.source);
    const created = toDiscordUnix(s.createdOn);
    const road = [s.streetName || "Unnamed road", s.roadType != null ? roadTypeName(s.roadType) : null].filter(Boolean).join(" — ");
    const where = s.cityName ? ` in ${s.cityName}` : "";

    const md = [`**New road:** ${road}${where}`];
    const plain = [`New road: ${road}${where}`];
    if (src) { md.push(`**Source:** ${src}`); plain.push(`Source: ${src}`); }
    if (created) {
      md.push(`**Created:** <t:${created}:F> (<t:${created}:R>)`);
      plain.push(`Created: ${new Date(created * 1000).toLocaleString()}`);
    }

    return {
      title: "Map suggestion: New road",
      color: COLORS.suggestion,
      discordDescription: `${md.join("\n")}\n\n${linksMarkdown(links)}`,
      plainText: `Map suggestion\n${plain.join("\n")}\n\n${linksPlain(links)}`,
    };
  }

  // ---------------------------------------------------------------------------
  // Place update request detector ("Place Update Requests")
  // ---------------------------------------------------------------------------
  // Pending requests on places (points or areas): new places, changed details,
  // photos and flags, mostly sent from the Waze app. The search returns each
  // place with its requests attached; a request is pending while `approved` is
  // null. One alert per place lists its new requests. Authors are user ids,
  // resolved through the reply's users so the user filter can apply.
  const PLACE_UPDATE_TYPE_NAMES = {
    ADD_VENUE: "New place", UPDATE_VENUE: "Place update", DELETE_VENUE: "Delete place",
    ADD_IMAGE: "New photo", UPDATE_IMAGE: "Photo update", DELETE_IMAGE: "Delete photo", flag: "Flag",
  };
  const PLACE_REQUEST_LIST_LIMIT = 5; // requests listed per alert

  // get()-or-attribute access: place update requests are WME models read by get().
  function modelGet(m, key) {
    if (!m) return undefined;
    return typeof m.get === "function" ? m.get(key) : modelAttr(m, key);
  }

  function normalizePlaceRequest(r) {
    const updateType = modelGet(r, "updateType") || null;
    return {
      id: modelGet(r, "id"),
      isOpen: modelGet(r, "approved") == null,
      createdBy: modelGet(r, "createdBy") ?? null,
      dateAdded: modelGet(r, "dateAdded") ?? null,
      updateType,
      flagType: updateType === "flag" ? modelGet(r, "type") || null : null,
      comment: modelGet(r, "comment") || null,
      fields: [...(modelGet(r, "changedFields") || [])].map((f) => modelGet(f, "fieldName")).filter(Boolean),
    };
  }

  function normalizePlace(m) {
    const requests = modelCall(m, "getUpdateRequests", modelAttr(m, "venueUpdateRequests")) || [];
    return {
      id: String(modelCall(m, "getID", modelAttr(m, "id"))),
      name: modelCall(m, "getName", modelAttr(m, "name")) || null,
      residential: !!modelCall(m, "isResidential", modelAttr(m, "residential")),
      geometry: modelAttr(m, "geoJSONGeometry"),
      requests: [...requests].map(normalizePlaceRequest),
    };
  }

  function placeRequestLabel(r) {
    const type = PLACE_UPDATE_TYPE_NAMES[r.updateType] || r.updateType || "Update request";
    if (r.flagType) return `${type} (${r.flagType})`;
    if (r.fields.length) return `${type}: ${r.fields.join(", ")}`;
    return type;
  }

  function makePlaceRequestDetector() {
    const placesById = new Map(); // dedupe across tiles
    const names = new Map(); // user id -> username, from the replies' users
    return {
      key: "placeRequest",
      collect(reply, tile) {
        collectIssueUsers(reply, names);
        for (const m of (reply.venues && reply.venues.objects) || []) {
          const place = normalizePlace(m);
          if (placesById.has(place.id)) continue;                     // cross-tile dedupe
          place.requests = place.requests.filter((r) => r.id != null && r.isOpen);
          if (!place.requests.length || !geometryBbox(place.geometry)) continue;
          if (!tile.inside && !editGeometryInRegion(place.geometry, scanState.region)) continue; // region filter
          placesById.set(place.id, place);
        }
      },
      async finalize() {
        const store = seenFor(scanState.profile, "placeRequest");
        // Newly seen requests (recent enough to be new, see freshnessCutoff),
        // grouped by place; then mark everything seen.
        const cutoff = freshnessCutoff(store);
        store.lastScanAt = Date.now();
        const fresh = [];
        for (const place of placesById.values()) {
          const requests = place.requests.filter((r) => !store.ids.has(String(r.id)) && !isStale(r.dateAdded, cutoff));
          for (const r of place.requests) store.ids.add(String(r.id));
          const shown = requests.filter((r) => !userSuppressed(issueUserName(names, r.createdBy)));
          if (shown.length) fresh.push({ place, requests: shown });
        }
        if (!store.baseline) { store.baseline = true; return 0; } // silent first scan
        let sent = 0;
        for (const { place, requests } of fresh) {
          const note = buildPlaceRequestNotification(place, requests, names);
          const results = await sendNotification("placeRequest", note);
          if (results.some((x) => x.endsWith(":ok"))) sent++;
        }
        return sent;
      },
    };
  }

  function buildPlaceRequestNotification(place, requests, names) {
    const box = geometryBbox(place.geometry);
    const centroid = centroidOfBbox(box);
    const fit = place.geometry.type === "Point" ? null : padBbox(box, 0.15);
    const link = objectPermalink(editPermalinkBase(), "venue", place.id, fit || box);
    const links = { ...buildLinks(centroid, [], fit), wme: link };
    const name = place.name || (place.residential ? "Residential place" : "Unnamed place");

    const shown = requests.slice(0, PLACE_REQUEST_LIST_LIMIT);
    const more = requests.length - shown.length;
    const md = [], plain = [];
    for (const r of shown) {
      const by = issueUserName(names, r.createdBy);
      const added = toDiscordUnix(r.dateAdded);
      md.push(`- ${placeRequestLabel(r)}${by ? ` by ${userLabel(by, true)}` : ""}${added ? ` <t:${added}:R>` : ""}`);
      plain.push(`- ${placeRequestLabel(r)}${by ? ` by ${userLabel(by, false)}` : ""}${added ? ` (${new Date(added * 1000).toLocaleString()})` : ""}`);
      if (r.comment) { md.push(`  > ${r.comment}`); plain.push(`  "${r.comment}"`); }
    }
    if (more > 0) { md.push(`+${more} more`); plain.push(`+${more} more`); }

    const count = `${requests.length} new request${requests.length === 1 ? "" : "s"}`;
    return {
      title: `Place update request: ${name}`.slice(0, 256),
      color: COLORS.placeRequest,
      discordDescription: `**${count}**\n${md.join("\n")}\n\n${linksMarkdown(links)}`,
      plainText: `Place update request: ${name}\n${count}\n${plain.join("\n")}\n\n${linksPlain(links)}`,
    };
  }

  // ---------------------------------------------------------------------------
  // User edits: metadata discovery + paginated, read-only ElementHistory.
  // Keep this undocumented endpoint isolated: unexpected data fails closed.
  // ---------------------------------------------------------------------------
  const EDIT_STORAGE_PREFIX = "wme-auto-scan:edits:v1:";
  // An object's data-model updatedOn can sit ahead of its newest ElementHistory
  // own-transaction: related-object edits (moving a node, turn/connection edits,
  // house numbers) bump updatedOn without producing a segment/venue transaction,
  // and timestamps can differ by sub-second rounding. That's a normal steady
  // state, not lag, so the "caught up" check must not retry it forever. We only
  // keep retrying while the edit is still fresh enough to be genuine replication
  // lag; past that window we accept the newest own-transaction as the caught-up
  // point so the retry queue can't wedge. (Any own-transaction within range is
  // still reported regardless — accepting here only forgoes waiting for one that
  // has not appeared in the endpoint yet.)
  const EDIT_CAUGHT_UP_GRACE_MS = 20000;
  const EDIT_SAVE_EVERY_MS = 5000; // checkpoint save throttle while reading histories
  let editStatus = "Not scanned yet.";

  function editTime(value) {
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n) || n <= 0) throw new Error("Missing edit timestamp");
    return n < 1e12 ? n * 1000 : n;
  }

  function editEndpoint() {
    return new URL(apiBase() + "/ElementHistory");
  }

  async function fetchEditHistory(endpoint, item, cursor) {
    const url = new URL(endpoint);
    url.searchParams.set("objectType", item.type);
    url.searchParams.set("objectID", item.id);
    if (cursor != null) url.searchParams.set("till", cursor);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url.href, { credentials: "same-origin", signal: controller.signal });
      if (!response.ok) throw new Error(`History HTTP ${response.status}`);
      const page = await response.json();
      if (!Array.isArray(page.transactions?.objects)) throw new Error("Unrecognized history response");
      return page;
    } finally { clearTimeout(timer); }
  }

  // `region` is an indexPolygon() index of the scan area.
  function editGeometryInRegion(geometry, region) {
    if (!geometry) return false;
    if (geometry.type === "Point") return region.pointIn(geometry.coordinates);
    if (geometry.type === "LineString") return region.lineIn(geometry.coordinates);
    if (geometry.type === "Polygon") {
      if (geometry.coordinates.some((ring) => region.lineIn(ring))) return true;
      // Neither touches the other's boundary: the region can only overlap by
      // lying wholly inside the place, so testing one region vertex is enough.
      const box = geometryBbox(geometry);
      return !!box && pointInBox(region.firstPoint, box) && pointInPolygon(region.firstPoint, geometry.coordinates);
    }
    return false;
  }

  function setEditStatus(message) {
    editStatus = message;
    const node = tabPane && tabPane.querySelector(".was-edit-status");
    if (node) node.textContent = message;
  }

  // A checkpoint retains IDs at its timestamp so equally dated transactions
  // can be fetched again without dropping or double-counting them.
  async function readNewEditEvents(endpoint, item, checkpoint, budget, persistProgress = () => {}) {
    const progress = item.progress;
    let cursor = progress?.cursor ?? null;
    const cursors = new Set(progress?.cursors || []);
    const users = new Map(progress?.users || []);
    const transactions = new Map(progress?.transactions || []);
    let newest = progress?.newest || 0;
    let complete = false;
    for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
      if (!scanState.running) throw new Error("History paused");
      if (budget.remaining-- <= 0) throw new Error("History request budget reached; continuing next scan");
      await sleep(1000);
      if (!scanState.running) throw new Error("History paused");
      const page = await fetchEditHistory(endpoint, item, cursor);
      for (const user of page.users?.objects || []) {
        if (typeof user.userName === "string") { users.set(String(user.id), user.userName); noteUsername(user.userName, user.rank); }
      }
      let older = false;
      for (const tx of page.transactions.objects) {
        const date = editTime(tx.date);
        newest = Math.max(newest, date);
        if (date < checkpoint.time) { older = true; continue; }
        if (date > item.time) continue; // leave concurrent edits for the next observation
        if (tx.transactionID == null || !Array.isArray(tx.objects)) throw new Error("Unrecognized history transaction");
        const id = String(tx.transactionID);
        if (date === checkpoint.time && (checkpoint.baseline || checkpoint.ids.includes(id))) continue;
        // Related objects (nodes, turns, etc.) are not separate segment/place edits.
        const object = tx.objects.find((o) => o.objectType === item.type && String(o.objectID) === item.id);
        if (!object) continue;
        const action = object.actionType || tx.actionType;
        if (!["ADD", "UPDATE", "DELETE"].includes(action)) throw new Error("Unknown history action");
        if (tx.userID == null) throw new Error("History actor missing");
        transactions.set(id, { id, date, userID: String(tx.userID), type: item.type, objectId: item.id, bbox: item.bbox });
      }
      const next = page.transactions.nextTransaction;
      if (older || next == null) { complete = true; break; }
      if (cursors.has(String(next))) throw new Error("History pagination repeated a cursor");
      cursors.add(String(next));
      cursor = next;
      item.progress = { cursor, cursors: [...cursors], users: [...users], transactions: [...transactions], newest };
      persistProgress();
    }
    if (!complete) throw new Error("Long history paused after 20 pages; continuing next scan");
    delete item.progress;
    // Compare at whole-second granularity so sub-second rounding never wedges.
    // Only retry while the edit is fresh enough to plausibly still be replicating;
    // an older gap means updatedOn was bumped without an own-transaction — accept it.
    if (Math.floor(newest / 1000) < Math.floor(item.time / 1000) &&
        Date.now() - item.time < EDIT_CAUGHT_UP_GRACE_MS)
      throw new Error("History has not caught up with map metadata; retry pending");
    const events = [...transactions.values()].map((event) => {
      const name = users.get(event.userID);
      if (!name) throw new Error("History username missing; retry pending");
      return { ...event, name, delivered: [] };
    });
    return {
      events,
      checkpoint: { time: item.time, ids: [...new Set([
        ...(checkpoint.time === item.time ? checkpoint.ids : []),
        ...events.filter((e) => e.date === item.time).map((e) => e.id),
      ])] },
    };
  }

  // Base WME permalink: the editor's current view and nothing else. WME's
  // permalink also carries whatever the editor has selected or open
  // (segments=, venues=, mapUpdateRequest=, majorTrafficEvents=, mapProblem=,
  // mapComments=, …), and any of those would open that object instead of the
  // alert's, so only the view parameters are kept.
  const PERMALINK_VIEW_PARAMS = ["env", "s", "lon", "lat", "zoomLevel"];
  function editPermalinkBase() {
    const permalink = wme.permalink; // cached by refreshWmeInfo()
    try {
      const url = new URL(permalink, "https://www.waze.com");
      const kept = PERMALINK_VIEW_PARAMS.filter((k) => url.searchParams.has(k)).map((k) => `${k}=${encodeURIComponent(url.searchParams.get(k))}`);
      return `${url.origin}${url.pathname}${kept.length ? "?" + kept.join("&") : ""}`;
    } catch (e) {
      return String(permalink).split("?")[0];
    }
  }

  // The URL key WME reads on load to open each kind of object: segments and
  // venues take comma lists, the issue keys one id.
  const PERMALINK_KEYS = {
    segment: "segments", venue: "venues",
    report: "mapUpdateRequest", editSuggestion: "editSuggestions", segmentSuggestion: "segmentSuggestions",
  };

  function objectPermalink(base, type, id, bbox) {
    const param = PERMALINK_KEYS[type] || type;
    // Land on and fit the object, and select it via the id param, rather than
    // inheriting the last scanned tile's view.
    const at = permalinkAt(base, bbox && centroidOfBbox(bbox), zoomForBbox(bbox));
    return `${at}${at.includes("?") ? "&" : "?"}${param}=${encodeURIComponent(String(id))}`;
  }

  const EDIT_PERMALINK_LIMIT = 3;

  function buildEditNotification(name, events) {
    const base = editPermalinkBase();
    const bboxById = new Map();
    for (const e of events) if (e.bbox && !bboxById.has(e.objectId)) bboxById.set(e.objectId, e.bbox);
    const lines = [];
    const plainLines = [];
    for (const [type, label] of [["segment", "Segment"], ["venue", "Place"]]) {
      const items = events.filter((e) => e.type === type);
      if (!items.length) continue;
      const ids = [...new Set(items.map((e) => e.objectId))];
      const noun = label.toLowerCase();
      const summary = `${items.length} ${label} edit${items.length === 1 ? "" : "s"} across ${ids.length} unique ${noun}${ids.length === 1 ? "" : "s"}`;
      const shown = ids.slice(0, EDIT_PERMALINK_LIMIT);
      const more = ids.length > shown.length ? ` +${ids.length - shown.length} more` : "";
      const linksMd = shown.map((id) => `[${id}](${objectPermalink(base, type, id, bboxById.get(id))})`).join(" ");
      const linksPlain = shown.map((id) => `${id}: ${objectPermalink(base, type, id, bboxById.get(id))}`).join("\n    ");
      lines.push(`- ${summary} — ${linksMd}${more}`);
      plainLines.push(`- ${summary}${more}\n    ${linksPlain}`);
    }
    const dates = events.map((e) => e.date);
    const period = `${new Date(dates.reduce((a, b) => Math.min(a, b), Infinity)).toLocaleString()} – ${new Date(dates.reduce((a, b) => Math.max(a, b), 0)).toLocaleString()}`;
    const level = editorLevel(name);
    return {
      title: `User edits: ${name}${level ? ` (${level})` : ""}`,
      color: COLORS.edit,
      discordDescription: `${period}\n${lines.join("\n")}\n\n[User Profile](${PROFILE_URL(name)})`,
      plainText: `${period}\n${plainLines.join("\n")}\n\nUser Profile: ${PROFILE_URL(name)}`,
    };
  }

  async function deliverEditEvents(store, persist) {
    const ch = resolveChannels("edit");
    const channels = [];
    if (ch.discordWebhook) channels.push("discord");
    if (ch.pushoverToken && ch.pushoverUser) channels.push("pushover");
    if (!channels.length) return 0;
    let sent = 0;
    const cooldown = Math.max(0, Number(scanDetectors().edit.cooldownMin) || 0) * 60000;
    for (const userID of Object.keys(store.pending)) {
      if (!scanState.running) break;
      const events = store.pending[userID];
      if (!events.length) continue;
      if (userSuppressed(events[0].name)) { delete store.pending[userID]; persist(); continue; }
      const last = store.lastSent[userID];
      // Partially delivered events retry immediately, even during cooldown.
      if (last && Date.now() - last < cooldown && !events.some((e) => e.delivered.length)) continue;
      for (const channel of channels) {
        const unsent = events.filter((e) => !e.delivered.includes(channel));
        if (!unsent.length) continue;
        const config = channel === "discord" ? { discordWebhook: ch.discordWebhook } : { ...ch, discordWebhook: "" };
        const results = await sendNotification("edit", buildEditNotification(events[0].name, unsent), config);
        if (results.includes(channel + ":ok")) {
          unsent.forEach((e) => e.delivered.push(channel));
          persist(); // do not resend a successful channel when the other fails
        }
      }
      store.pending[userID] = events.filter((e) => !channels.every((c) => e.delivered.includes(c)));
      if (store.pending[userID].length < events.length) { store.lastSent[userID] = Date.now(); sent++; }
      if (!store.pending[userID].length) delete store.pending[userID];
      persist();
    }
    return sent;
  }

  function makeEditDetector() {
    const endpoint = editEndpoint();
    const prof = scanState.profile;
    const region = JSON.parse(JSON.stringify(prof.region));
    // Full coordinates prevent region-hash collisions from sharing checkpoints;
    // the region tag keeps a duplicated region's checkpoints apart.
    const key = EDIT_STORAGE_PREFIX + regionStoreTag(prof) + endpoint.origin + endpoint.pathname + ":" + regionKey(region);
    const coordinates = JSON.stringify(region.coordinates);
    const raw = GM_getValue(key, null);
    const store = raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) : {
      coordinates, baselineAt: null, checkpoints: {}, retry: {}, pending: {}, lastSent: {},
    };
    if (store.coordinates !== coordinates || !store.checkpoints || !store.retry || !store.pending || !store.lastSent) {
      throw new Error("User edits storage is incompatible; checkpoint was not reset");
    }
    const persist = () => {
      try { GM_setValue(key, JSON.stringify(store)); }
      catch (e) {
        const error = new Error("Could not persist User edits; scan stopped: " + e.message);
        error.editStorageFailure = true;
        throw error;
      }
    };
    const collected = new Map();
    let missingMetadata = 0;
    return {
      key: "edit",
      collect(reply, tile) {
        const lists = [["segment", (reply.segments && reply.segments.objects) || []]];
        if (scanDetectors().edit.includePlaces !== false) lists.push(["venue", (reply.venues && reply.venues.objects) || []]);
        for (const [type, objects] of lists) {
          for (const object of objects) {
            const id = String(object.id);
            if (!id || id.startsWith("-")) continue;
            if (!(object.updatedOn || object.createdOn)) { missingMetadata++; continue; }
            const item = { type, id, time: editTime(object.updatedOn || object.createdOn) };
            const objectKey = type + ":" + id;
            // Objects crossing a tile edge come back in each tile. Do the
            // potentially expensive polygon intersection only for new versions.
            if (collected.has(objectKey) && collected.get(objectKey).time >= item.time) continue;
            if (!tile.inside && !editGeometryInRegion(object.geometry, scanState.region)) continue;
            item.bbox = geometryBbox(object.geometry); // for permalinks that land on and fit the object
            if (!collected.has(objectKey) || collected.get(objectKey).time < item.time) collected.set(objectKey, item);
          }
        }
      },
      async finalize() {
        if (store.baselineAt == null) {
          for (const [id, item] of collected) store.checkpoints[id] = { time: item.time, ids: [], baseline: true };
          store.baselineAt = scanState.startTime;
          persist();
          setEditStatus(`Baseline saved: ${collected.size} objects. Future changes will be reported.${missingMetadata ? " Some objects lack metadata." : ""}`);
          return 0;
        }
        // Persist discovered work before fetching so failed/unloaded objects retry.
        for (const [id, item] of collected) {
          const checkpoint = store.checkpoints[id];
          if ((!checkpoint || item.time > checkpoint.time) && (!store.retry[id] || item.time > store.retry[id].time)) store.retry[id] = item;
        }
        persist();
        const budget = { remaining: 25 };
        let failures = 0, processed = 0, lastError = "";
        // The store holds a checkpoint per object in the region, so writing it is
        // slow; checkpoints are saved at most every few seconds and once after
        // the loop. A crash in between only re-reads those histories next scan
        // (pending events are deduped), and delivery still saves immediately.
        let savedAt = Date.now();
        const persistSoon = () => { if (Date.now() - savedAt >= EDIT_SAVE_EVERY_MS) { persist(); savedAt = Date.now(); } };
        const total = Object.keys(store.retry).length;
        for (const [id, item] of Object.entries(store.retry)) {
          if (!scanState.running || budget.remaining <= 0) break;
          setEditStatus(`Reading history: ${++processed}/${total} objects…`);
          try {
            const checkpoint = store.checkpoints[id] || { time: store.baselineAt, ids: [], baseline: true };
            // An old object discovered later is silently baselined.
            const result = item.time <= checkpoint.time ? { events: [], checkpoint } :
              await readNewEditEvents(endpoint, item, checkpoint, budget);
            for (const event of result.events) {
              noteUsername(event.name);
              if (userSuppressed(event.name)) continue;
              const events = store.pending[event.userID] || (store.pending[event.userID] = []);
              if (!events.some((e) => e.id === event.id && e.type === event.type && e.objectId === event.objectId)) events.push(event);
            }
            store.checkpoints[id] = result.checkpoint;
            delete store.retry[id];
            persistSoon();
          } catch (e) {
            if (e.editStorageFailure) throw e;
            failures++; lastError = e.message;
            console.warn(`[WME Auto Scan] ${id}: ${e.message}`);
            // Move a failing object to the end so it cannot starve the queue.
            delete store.retry[id]; store.retry[id] = item;
            persistSoon();
            if (/HTTP (401|403|429)|Unrecognized history/.test(e.message)) break;
          }
        }
        persist();
        const sent = await deliverEditEvents(store, persist);
        const waiting = Object.values(store.pending).reduce((n, events) => n + events.length, 0);
        setEditStatus(`${sent} user summaries sent; ${waiting} edits awaiting cooldown/delivery; ${Object.keys(store.retry).length} histories pending.${failures ? " " + lastError : ""}${missingMetadata ? " Some objects lack metadata." : ""}`);
        return sent;
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Scan engine
  // ---------------------------------------------------------------------------
  const scanState = {
    running: false,
    scheduled: false, // interval loop active
    profile: null, // the region being scanned (settings.regions entry)
    nextAt: {}, // region id -> ms timestamp it's due again while Running
    nextRegionName: "", // the region the countdown is waiting for
    polygon: null, // GeoJSON Polygon coordinates
    intervalTimer: null,
    api: null, // the running scan's API client (aborted on Stop)
    tilesDone: 0,
    tilesTotal: 0,
    tilesPending: 0, // tiles of passes not started yet (whole-scan progress)
    startTime: 0, // ms timestamp the current scan began
    nextScanAt: 0, // ms timestamp the next scheduled scan will start
    cooldownMs: 0, // length of the current wait between scans
    passLabel: "", // which scan pass is running
    phase: "", // "scanning" | "sending" while a scan runs
    passName: "", // readable name of the running pass, for the map status bar
    passDoneAt: 0, // tilesDone / tilesTotal when the running pass started
    passTotalAt: 0,
  };

  function activeDetectors(prof) {
    const d = scanDetectors(prof);
    const out = [];
    if (d.closure.enabled) out.push(makeClosureDetector());
    if (d.report.enabled) out.push(makeReportDetector());
    if (d.suggestion.enabled) out.push(makeSuggestionDetector());
    if (d.placeRequest.enabled) out.push(makePlaceRequestDetector());
    if (d.edit.enabled) out.push(makeEditDetector());
    return out;
  }

  // --- Scan passes ---------------------------------------------------------
  // Each pass requests only what its detectors read, in boxes sized to that
  // data's server limit:
  //   closures — closures-only replies (~16× smaller than with roads), 1° boxes
  //   edits    — every road type (+ places), boxes under the street cut-off
  //   issues   — Update Requests, Map Suggestions + Place Update Requests from
  //              the Issue Tracker search
  function plannedPasses(keys = null, prof = selectedRegion()) {
    const d = prof.detectors;
    const on = keys || Object.keys(d).filter((k) => d[k].enabled);
    const polygon = prof.region && prof.region.coordinates;
    if (!polygon) return [];
    const mask = loadMask(prof.region);
    const optimized = !!(mask && mask.complete);
    const passes = [];
    if (on.includes("closure")) {
      passes.push({
        label: "closures", keys: ["closure"], tiles: closureTiles(polygon, mask), optimized,
        // An over-large box comes back with every list empty and no userAreas
        // key, which every real reply carries (even over open ocean).
        fetch: (api, tile) => api.features(tile.box, { roadClosures: true }),
        refused: (reply, tile) => !("userAreas" in reply) && boxSpan(tile.box) > CLOSURE_MIN_TILE_DEG,
      });
    }
    if (on.includes("edit")) {
      const places = d.edit.includePlaces === false ? {} : { venueLevel: 4, venueFilter: "1,1,1,1" };
      passes.push({
        label: "edits", keys: ["edit"], tiles: editTiles(polygon, mask), optimized,
        fetch: (api, tile) => api.features(tile.box, { roadTypes: ALL_ROAD_TYPES, ...places }),
      });
    }
    const issueKeys = on.filter((k) => k === "report" || k === "suggestion" || k === "placeRequest");
    if (issueKeys.length) passes.push(issuePass(issueKeys, polygon));
    return passes;
  }

  // Fetch every tile of a pass, MAX_PARALLEL at a time, handing each reply to
  // the pass's detectors. A tile the pass refuses (or splits) is replaced by its
  // quarters. Any request that can't be completed fails the whole scan, so a
  // partial scan never turns later discoveries into new alerts.
  async function runPass(pass, detectors, api, state = scanState) {
    const queue = pass.tiles.map((t) => ({ ...t }));
    state.tilesTotal += queue.length;
    let failure = null, inFlight = 0;
    const worker = async () => {
      while (!failure && state.running) {
        if (!queue.length) {
          if (!inFlight) return;
          await sleep(50);
          continue;
        }
        const tile = queue.shift();
        inFlight++;
        try {
          const reply = await pass.fetch(api, tile);
          let children = null;
          if (pass.refused && pass.refused(reply, tile)) {
            children = quarterTiles(tile);
          } else {
            const users = userNames(reply);
            for (const det of detectors) det.collect(reply, tile, users);
            if (pass.split) children = pass.split(reply, tile);
          }
          // Let the page handle input and redraw between replies.
          await yieldToPage();
          if (children && children.length) {
            queue.unshift(...children);
            state.tilesTotal += children.length;
          }
          state.tilesDone++;
        } catch (e) {
          failure = failure || e;
        } finally {
          inFlight--;
        }
      }
    };
    await Promise.all(Array.from({ length: MAX_PARALLEL }, worker));
    if (failure) throw failure;
    return state.running;
  }

  // --- Optimization (Road closures + User edits) ----------------------------
  // User edits are scanned in small boxes (ROAD_TILE_DEG), so a large region
  // means thousands of requests — most of them over water or wilderness. An
  // optimize run requests every box once and records which hold any segment
  // (places are ignored). The one mask serves two passes:
  //   edits    — only the boxes with roads
  //   closures — each 1° box shrinks to its road boxes plus a one-box margin
  //              (ROAD_TILE_DEG), and is skipped when it has none
  // A road created in a skipped area, or an edit to a place with no road
  // nearby, is missed until the next optimize, so a mask older than
  // MASK_STALE_DAYS asks to be refreshed. Issue Tracker items always scan the
  // whole region: a "missing road" report sits exactly where no road is.
  const MASK_STORAGE_PREFIX = "wme-auto-scan:mask:v3:"; // v1/v2 belonged to the map-panning engine
  const MASK_STALE_DAYS = 30;
  const OPTIMIZE_SAVE_EVERY = 50; // persist optimize progress every N boxes (resumable)
  const OPTIMIZE_HELP = "Optimization applies to Road closures and User edits. It checks the region once in small boxes and remembers which contain road segments, so those scans skip areas without roads (water, wilderness): User edits request only the boxes with roads, Road closures search only around roads (about 7 km of margin). Places don't count: an edit to a place far from any road won't be seen. Update Requests, Map Suggestions and Place Update Requests always scan the whole region. New roads built in a skipped area aren't seen until you optimize again.";
  const optimizeState = { running: false, api: null, tilesDone: 0, tilesTotal: 0, startTime: 0, productive: 0 };

  // A mask is only usable for the region and box size it was built for.
  function loadMask(region) {
    if (!region || !region.coordinates) return null;
    try {
      const raw = GM_getValue(MASK_STORAGE_PREFIX + regionKey(region), null);
      if (!raw) return null;
      const mask = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!mask || mask.version !== 3 || mask.step !== ROAD_TILE_DEG || !Array.isArray(mask.productive)) return null;
      if (mask.total !== regionTiles(region.coordinates, ROAD_TILE_DEG).length) return null;
      return mask;
    } catch (e) { return null; }
  }

  function saveMask(region, mask) {
    try { GM_setValue(MASK_STORAGE_PREFIX + regionKey(region), JSON.stringify(mask)); }
    catch (e) { console.error("[WME Auto Scan] failed to save optimization", e); }
  }

  function clearMask(region) {
    try { GM_setValue(MASK_STORAGE_PREFIX + regionKey(region), null); } catch (e) {}
  }

  function maskIsStale(mask) {
    return !!(mask && mask.builtAt && Date.now() - Date.parse(mask.builtAt) > MASK_STALE_DAYS * 86400000);
  }

  // The User edits boxes a scan requests: all of them, or just the productive
  // ones once the region is optimized.
  function editTiles(polygon, mask) {
    const tiles = regionTiles(polygon, ROAD_TILE_DEG);
    if (!mask || !mask.complete) return tiles;
    const keep = new Set(mask.productive);
    return tiles.filter((t) => keep.has(t.index));
  }

  // The 1° closures boxes a scan requests. Once the region is optimized each
  // box is cut down to the extent of the road boxes inside it, grown by one
  // road box of margin; a box with no road nearby is dropped. Both grids start
  // at the region's bbox corner, so cells map by arithmetic.
  function closureTiles(polygon, mask) {
    const step = CLOSURE_TILE_DEG;
    const tiles = regionTiles(polygon, step);
    if (!mask || !mask.complete) return tiles;
    const fine = computeGrid(polygon, ROAD_TILE_DEG), coarse = computeGrid(polygon, step);
    const m = ROAD_TILE_DEG;
    const extent = new Map(); // coarse cell index -> trimmed box
    const cellOf = (v, origin, n) => Math.min(n - 1, Math.max(0, Math.floor((v - origin) / step)));
    for (const i of mask.productive) {
      const b = gridCellBox(fine, i);
      const g = [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
      const c1 = cellOf(g[0], coarse.x0, coarse.cols), c2 = cellOf(g[2], coarse.x0, coarse.cols);
      const r1 = cellOf(g[1], coarse.y0, coarse.rows), r2 = cellOf(g[3], coarse.y0, coarse.rows);
      for (let r = r1; r <= r2; r++) {
        for (let c = c1; c <= c2; c++) {
          const idx = r * coarse.cols + c;
          const t = gridCellBox(coarse, idx);
          const x1 = Math.max(g[0], t[0]), y1 = Math.max(g[1], t[1]), x2 = Math.min(g[2], t[2]), y2 = Math.min(g[3], t[3]);
          if (x2 - x1 <= 1e-9 || y2 - y1 <= 1e-9) continue;
          const e = extent.get(idx);
          if (!e) extent.set(idx, [x1, y1, x2, y2]);
          else { e[0] = Math.min(e[0], x1); e[1] = Math.min(e[1], y1); e[2] = Math.max(e[2], x2); e[3] = Math.max(e[3], y2); }
        }
      }
    }
    return tiles.filter((t) => extent.has(t.index)).map((t) => ({ ...t, box: extent.get(t.index) }));
  }

  async function runOptimize() {
    if (optimizeState.running || scanState.running || scanState.scheduled || scrapeState.active) return;
    const region = selectedRegion().region;
    if (!region || !region.coordinates) { setStatus("Choose a scan area before optimizing."); return; }
    const tiles = regionTiles(region.coordinates, ROAD_TILE_DEG);

    // Resume an unfinished run on this region; anything else starts over.
    let mask = loadMask(region);
    if (!mask || mask.complete) {
      mask = { version: 3, step: ROAD_TILE_DEG, total: tiles.length, productive: [], nextIndex: 0, complete: false, builtAt: null };
    }
    const found = new Set(mask.productive);
    const start = Math.min(mask.nextIndex || 0, tiles.length);
    const todo = tiles.slice(start).map((t, pos) => ({ ...t, pos }));
    const done = new Uint8Array(todo.length);
    let low = 0, sinceSave = 0;
    const persist = () => {
      mask.nextIndex = start + low;
      mask.productive = [...found];
      saveMask(region, mask);
    };

    Object.assign(optimizeState, { running: true, tilesDone: start, tilesTotal: start, resumedAt: start, startTime: Date.now(), productive: found.size });
    const api = createApiClient(() => !optimizeState.running);
    optimizeState.api = api;
    refreshUI();
    try {
      await refreshWmeInfo();
      // Segments only: an area counts when it has any road segment.
      const pass = {
        label: "optimize", tiles: todo,
        fetch: (a, tile) => a.features(tile.box, { roadTypes: ALL_ROAD_TYPES }),
      };
      const recorder = {
        collect(reply, tile) {
          if (((reply.segments && reply.segments.objects) || []).length) found.add(tile.index);
          optimizeState.productive = found.size;
          done[tile.pos] = 1;
          while (low < done.length && done[low]) low++;
          if (++sinceSave >= OPTIMIZE_SAVE_EVERY) { sinceSave = 0; persist(); }
        },
      };
      const finished = await runPass(pass, [recorder], api, optimizeState);
      persist();
      if (finished && low === done.length) {
        mask.complete = true;
        mask.builtAt = new Date().toISOString();
        saveMask(region, mask);
        setStatus(`Optimization complete: ${found.size} of ${tiles.length} areas have roads. Road closures and User edits scans will skip the rest.`);
      } else {
        setStatus(`Optimization paused at ${start + low}/${tiles.length}. You can resume it later.`);
      }
    } catch (e) {
      persist();
      if (!e.stopped) {
        console.error("[WME Auto Scan] optimize failed", e);
        setStatus("Optimization failed: " + e.message + " Progress was saved; you can resume it.");
      } else {
        setStatus(`Optimization paused at ${start + low}/${tiles.length}. You can resume it later.`);
      }
    } finally {
      api.abort();
      optimizeState.api = null;
      optimizeState.running = false;
      refreshUI();
    }
  }

  function stopOptimize() {
    optimizeState.running = false;
    if (optimizeState.api) optimizeState.api.abort();
  }

  function regionKey(region) {
    const s = JSON.stringify((region && region.coordinates) || []);
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return "r" + (h >>> 0).toString(36) + "_" + s.length;
  }

  // --- Run-duration timing (one GM key per region) -------------------------
  // Persists how long the last scan of a region took, so we can show
  // "(Last scan …)" and estimate the remaining time of an in-progress run.
  const TIMING_STORAGE_PREFIX = "wme-auto-scan:timing:v1:";
  function loadTiming(region) {
    try {
      const raw = GM_getValue(TIMING_STORAGE_PREFIX + regionKey(region), null);
      if (!raw) return null;
      return typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch (e) { return null; }
  }
  function saveTiming(region, patch) {
    try {
      const cur = loadTiming(region) || {};
      GM_setValue(TIMING_STORAGE_PREFIX + regionKey(region), JSON.stringify({ ...cur, ...patch }));
    } catch (e) { console.error("[WME Auto Scan] failed to save timing", e); }
  }

  // Format a millisecond duration as a compact "1h02m03s" / "4m03s" / "45s".
  function fmtDuration(ms) {
    if (ms == null || !isFinite(ms) || ms < 0) ms = 0;
    const total = Math.round(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const p2 = (n) => String(n).padStart(2, "0");
    if (h > 0) return `${h}h${p2(m)}m${p2(s)}s`;
    if (m > 0) return `${m}m${p2(s)}s`;
    return `${s}s`;
  }

  // Remaining time for the current run: extrapolate from requests done so far,
  // falling back to the previous run's duration before any have finished.
  function estimateRemaining(elapsedMs, done, total) {
    if (done > 0 && total > 0) return Math.max(0, (elapsedMs / done) * total - elapsedMs);
    const prof = scanState.profile;
    const t = prof && prof.region ? loadTiming(prof.region) : null;
    if (t && t.lastScanMs > 0) return Math.max(0, t.lastScanMs - elapsedMs);
    return null;
  }

  async function runScan(prof = selectedRegion()) {
    if (scanState.running) return;
    if (optimizeState.running) { setStatus("Optimization is running; this scan was skipped."); return; }
    if (scrapeState.active) { setStatus("A map scrape is running; this scan was skipped."); return; }
    if (!prof || !prof.region || !prof.region.coordinates) {
      setStatus("Choose a scan area first.");
      return;
    }
    scanState.running = true;
    scanState.profile = prof;
    scanState.phase = "scanning";
    scanState.polygon = prof.region.coordinates;
    scanState.region = indexPolygon(scanState.polygon);
    scanState.startTime = Date.now();
    scanState.tilesDone = 0;
    scanState.tilesTotal = 0;
    scanState.tilesPending = 0;

    let detectors;
    try { detectors = activeDetectors(prof); }
    catch (e) {
      scanState.running = false;
      scanState.profile = null;
      scanState.phase = "";
      setStatus("Could not start scan: " + e.message);
      return;
    }
    if (!detectors.length) {
      scanState.running = false;
      scanState.profile = null;
      scanState.phase = "";
      setStatus("Turn on at least one scanner.");
      return;
    }

    const api = createApiClient(() => !scanState.running);
    scanState.api = api;
    try {
      await refreshWmeInfo();
      // Count every pass's tiles up front so progress covers the whole scan.
      const passes = plannedPasses(detectors.map((d) => d.key), prof);
      scanState.tilesPending = passes.reduce((n, p) => n + p.tiles.length, 0);
      for (const pass of passes) {
        scanState.passLabel = pass.label;
        scanState.passName = passDisplayName(pass);
        scanState.passDoneAt = scanState.tilesDone;
        scanState.passTotalAt = scanState.tilesTotal;
        scanState.tilesPending -= pass.tiles.length;
        const passDetectors = detectors.filter((d) => pass.keys.includes(d.key));
        if (!await runPass(pass, passDetectors, api)) return;
      }
      if (!scanState.running) return;
      scanState.passLabel = "";
      scanState.phase = "sending";
      renderStatus();
      await refreshWmeInfo(); // links are built from the editor's current permalink

      // Finalize: build and send this run's notifications.
      for (const det of detectors) {
        try { await det.finalize(api); } catch (e) {
          if (e.stopped) return;
          console.error("[WME Auto Scan] finalize error", e);
          if (det.key === "edit") setEditStatus("User edits incomplete: " + e.message);
        }
      }

      // Record this run's duration (used for "Last scan …" and remaining-time
      // estimates) only when the whole region was scanned.
      saveTiming(prof.region, { lastScanMs: Date.now() - scanState.startTime, lastScanAt: Date.now() });
    } catch (e) {
      if (!e.stopped) {
        console.error("[WME Auto Scan] scan failed", e);
        setStatus(`Scan of ${prof.name} failed: ` + e.message);
      }
    } finally {
      api.abort();
      scanState.api = null;
      scanState.passLabel = "";
      scanState.phase = "";
      scanState.running = false;
      scanState.profile = null;
      refreshUI();
    }
  }

  // Why a region can't be scanned (short, for lists), or null when it's ready.
  function regionProblem(prof) {
    if (!prof.region || !prof.region.coordinates) return "no scan area";
    const enabled = DETECTOR_KEYS.filter((k) => prof.detectors[k].enabled);
    if (!enabled.length) return "no scanners on";
    if (!enabled.some((k) => channelConfigured(resolveChannels(k, prof)))) return "no notification channel";
    return null;
  }

  function scanIntervalMs() {
    return Math.max(1, Number(settings.global.scanIntervalMin) || 1) * 60 * 1000;
  }

  // Interval scheduling: Run scans every ready region, one at a time, on the
  // shared interval; a region is due again one interval after its last scan
  // finished, so a slow scan never overlaps the next. Regions added, changed or
  // deleted while running are picked up on the next round.
  function startScanning() {
    const problem = startBlockReason();
    if (problem) { setStatus(problem); return; }
    scanState.scheduled = true;
    scanState.nextAt = {};
    loopScan();
    refreshUI();
  }

  async function loopScan() {
    if (!scanState.scheduled || scanState.running) return;
    clearTimeout(scanState.intervalTimer);
    scanState.nextScanAt = 0;
    for (;;) {
      if (!scanState.scheduled) return;
      if (scrapeState.active) {
        // A map scrape has the map API; due regions keep their turn and are
        // scanned once it ends.
        scanState.intervalTimer = setTimeout(loopScan, 15000);
        return;
      }
      const now = Date.now();
      const due = settings.regions
        .filter((r) => !regionProblem(r) && (scanState.nextAt[r.id] || 0) <= now)
        .sort((a, b) => (scanState.nextAt[a.id] || 0) - (scanState.nextAt[b.id] || 0));
      if (!due.length) break;
      const prof = due[0];
      await runScan(prof);
      scanState.nextAt[prof.id] = Date.now() + scanIntervalMs();
    }
    if (scanState.scheduled) scheduleNextScan();
  }

  // Wait for the region due soonest (re-planned whenever settings change).
  function scheduleNextScan() {
    clearTimeout(scanState.intervalTimer);
    const ready = settings.regions.filter((r) => !regionProblem(r));
    if (!ready.length) {
      // Nothing scannable right now (e.g. its area was cleared); check again soon.
      scanState.nextScanAt = 0;
      scanState.nextRegionName = "";
      scanState.intervalTimer = setTimeout(loopScan, 60000);
      renderStatus();
      return;
    }
    let next = null;
    for (const r of ready) {
      const at = scanState.nextAt[r.id] || Date.now();
      if (!next || at < next.at) next = { r, at };
    }
    scanState.nextScanAt = next.at;
    scanState.nextRegionName = next.r.name;
    scanState.cooldownMs = scanIntervalMs();
    scanState.intervalTimer = setTimeout(loopScan, Math.max(0, next.at - Date.now()));
    renderStatus(); // the ticker now counts down to nextScanAt
  }

  function stopScanning() {
    scanState.scheduled = false;
    scanState.running = false;
    scanState.nextScanAt = 0;
    scanState.nextAt = {};
    clearTimeout(scanState.intervalTimer);
    if (scanState.api) scanState.api.abort();
    setStatus("Stopped.");
    refreshUI();
  }

  function startBlockReason() {
    if (optimizeState.running) return "Wait for optimization to finish (or stop it) before scanning.";
    if (settings.regions.some((r) => !regionProblem(r))) return null;
    if (settings.regions.length === 1) {
      const problem = regionProblem(settings.regions[0]);
      if (problem === "no scan area") return "Choose a scan area first.";
      if (problem === "no scanners on") return "Turn on at least one scanner.";
      return "Add a Discord webhook or both Pushover keys, either for the region or under Advanced for a scanner.";
    }
    return "No region is ready to scan: " + settings.regions.map((r) => `${r.name} (${regionProblem(r)})`).join(", ") + ".";
  }

  // ---------------------------------------------------------------------------
  // Region selection
  // ---------------------------------------------------------------------------
  // Single entry point for setting the scan region: thins the outline so culling
  // stays fast, then stores it. Scan state (baselines, timing, edit
  // checkpoints) is keyed to the simplified coordinates, so a new region simply
  // starts fresh.
  function setRegion(label, coordinates) {
    const before = (coordinates && coordinates[0] && coordinates[0].length) || 0;
    const simplified = simplifyPolygonCoords(coordinates);
    const after = (simplified && simplified[0] && simplified[0].length) || 0;
    selectedRegion().region = { label, coordinates: simplified, sourcePoints: before, points: after };
    saveSettings();
    refreshUI();
  }

  // Draw a polygon on the map and stage it as the pending region (applied on Save).
  async function drawRegionDraft() {
    try {
      const poly = await sdk.Map.drawPolygon();
      if (poly && poly.coordinates) {
        regionDraft = { label: "Drawn area", coordinates: poly.coordinates };
        refreshUI();
      }
    } catch (e) {
      setStatus("Drawing cancelled.");
    }
  }

  // Map a managed area's id to its Waze-assigned place name (e.g. "British
  // Columbia"). The named list lives on the user session (id + name, no
  // geometry); the geometry lives on the data-model areas (id + geometry, but
  // only the manager's username). Join them by id to label areas by place.
  async function managedAreaNames() {
    const byId = new Map();
    try {
      const info = await sdk.State.getUserInfo();
      for (const m of (info && info.managedAreas) || []) {
        if (m && m.id != null && m.name) byId.set(String(m.id), m.name);
      }
    } catch (e) {}
    return byId;
  }

  async function managedAreaPresets() {
    const presets = [];
    const names = await managedAreaNames();
    try {
      const areas = await sdk.DataModel.ManagedAreas.getAll();
      areas.forEach((a) => {
        if (a.geometry && a.geometry.coordinates) {
          const name = names.get(String(a.id));
          presets.push({ label: name || a.userName || `Area ${a.id}`, coordinates: a.geometry.coordinates });
        }
      });
    } catch (e) {}
    try {
      const info = await sdk.State.getUserInfo();
      if (info && info.editableAreas) {
        info.editableAreas.forEach((a, i) => {
          if (a.geometry && a.geometry.coordinates) {
            const kind = a.type === "managed" ? "Managed area" : "Recently driven";
            presets.push({ label: `${kind} ${i + 1}`, coordinates: a.geometry.coordinates });
          }
        });
      }
    } catch (e) {}
    return presets;
  }

  // Collect the editor usernames attached to whatever is loaded in the current
  // view — used to auto-fill the editor lists. Most data-model objects carry a
  // resolved createdBy/updatedBy, so we sweep the common ones.
  async function scrapeAreaUsernames() {
    const names = new Set();
    const add = (n) => { if (n) names.add(n); };
    const sweep = async (getter) => {
      try {
        for (const o of (await getter()) || []) {
          const m = o && o.modificationData;
          if (m) { add(m.createdBy); add(m.updatedBy); }
        }
      } catch (e) {}
    };
    await sweep(() => sdk.DataModel.Segments.getAll());
    await sweep(() => sdk.DataModel.Venues.getAll());
    await sweep(() => sdk.DataModel.MapComments.getAll());
    await sweep(() => sdk.DataModel.RoadClosures.getAll());
    try {
      for (const u of (await sdk.DataModel.MapUpdateRequests.getAll()) || []) {
        add(u && u.userName);
        if (u && u.modificationData) { add(u.modificationData.createdBy); add(u.modificationData.updatedBy); }
      }
    } catch (e) {}
    for (const n of seenUsernames) add(n);
    return [...names];
  }

  async function searchNominatim(query) {
    const url =
      "https://nominatim.openstreetmap.org/search?format=jsonv2&polygon_geojson=1&limit=8&q=" +
      encodeURIComponent(query);
    const res = await gmRequest({
      url,
      headers: { "Accept-Language": "en", "User-Agent": `${SCRIPT_NAME}/${SCRIPT_VERSION}` },
    });
    const data = JSON.parse(res.responseText);
    return data
      .filter((d) => d.geojson && (d.geojson.type === "Polygon" || d.geojson.type === "MultiPolygon"))
      .map((d) => ({
        label: d.display_name,
        coordinates: geojsonToPolygonCoords(d.geojson),
      }));
  }

  // Normalize Polygon / MultiPolygon into a single Polygon coordinate array
  // (largest ring wins for MultiPolygon).
  function geojsonToPolygonCoords(geo) {
    if (geo.type === "Polygon") return geo.coordinates;
    let best = null, bestArea = -1;
    for (const poly of geo.coordinates) {
      const bb = bboxOfRing(poly[0]);
      const area = (bb[2] - bb[0]) * (bb[3] - bb[1]);
      if (area > bestArea) { bestArea = area; best = poly; }
    }
    return best;
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------
  let tabPane = null;

  // ==UI KIT 1== Copied from WME-Script-Studio/templates/ui-kit.js. Edit it there, not here.
  // `prefix` starts every class name, so scripts running side by side cannot restyle each other.
  function createUiKit(prefix) {
    const c = (name) => `${prefix}-${name}`;

    const CSS = `
      .${c("ui")} {
        --text: var(--content_default, #202124); --muted: var(--content_p2, #55595e);
        --border: var(--hairline, #d5d7db); --surface: var(--background_default, #ffffff);
        --subtle: var(--background_variant, #f2f4f7); --hover: var(--surface_variant, #e8eaed);
        --accent: var(--primary_variant, #0075e3); --go: var(--safe_variant, #118742);
        --danger: var(--alarming_variant, #e42828); --on: var(--on_primary, #ffffff);
        font-size: 12px; line-height: 1.4; color: var(--text);
      }
      .${c("tabpane")} { padding: 6px 4px 40px; }
      .${c("ui")} h2 { font-family: inherit; letter-spacing: normal; font-size: 15px; font-weight: 700; line-height: 1.4; margin: 0 0 8px; padding: 0 !important; color: var(--text); }
      .${c("ui")} h2 span { font-size: 13px; font-weight: 400; margin-left: 6px; color: var(--muted); }
      .${c("ui")} h3 { font-family: inherit; font-size: 11px; font-weight: 700; line-height: 1.4; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 0 0 8px; padding: 0 !important; }

      .${c("tabs")} { display: flex; gap: 4px; margin-bottom: 10px; border-bottom: 1px solid var(--border); }
      .${c("tab")} { flex: 1; font: inherit; font-weight: 600; text-align: center; cursor: pointer; padding: 7px 4px; margin: 0 0 -1px;
        color: var(--muted); background: none; border: 1px solid transparent; border-radius: 6px 6px 0 0; }
      .${c("tab")}:hover { color: var(--text); }
      .${c("tab")}[aria-selected="true"] { color: var(--text); background: var(--surface); border-color: var(--border); border-bottom-color: var(--surface); }

      .${c("status")} { padding: 6px 8px; margin-bottom: 10px; border: 1px solid var(--border); border-radius: 5px; background: var(--subtle); overflow-wrap: anywhere; }
      .${c("status")}.${c("error")} { color: var(--danger); }
      .${c("section")} { padding: 10px; margin-bottom: 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); }
      .${c("help")} { font-size: 11px; color: var(--muted); }

      .${c("ui")} .${c("field")} { display: flex; flex-direction: column; margin: 0 0 8px; font: inherit; color: inherit; }
      .${c("field")} > span:first-child { font-weight: 600; margin-bottom: 3px; }
      .${c("field")} > input, .${c("field")} > select, .${c("field")} > textarea { width: 100%; height: auto; box-sizing: border-box; margin: 0; padding: 5px 7px;
        font: inherit; color: var(--text); background: var(--surface); border: 1px solid var(--border); border-radius: 4px; box-shadow: none; }
      .${c("field")} > input:focus, .${c("field")} > select:focus, .${c("field")} > textarea:focus { outline: none; border-color: var(--accent); }
      .${c("field")} > .${c("help")} { margin-top: 3px; }
      .${c("ui")} .${c("check")} { display: flex; align-items: center; gap: 7px; margin: 0; padding: 5px 4px; font: inherit; color: inherit; cursor: pointer; }
      .${c("check")} > input { width: auto; margin: 0; }

      .${c("buttons")} { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .${c("button")} { margin: 0; padding: 6px 12px; font: inherit; font-weight: 600; cursor: pointer;
        color: var(--on); background: var(--accent); border: 1px solid transparent; border-radius: 5px; }
      .${c("button")}.${c("go")} { background: var(--go); }
      .${c("button")}.${c("danger")} { background: var(--danger); }
      .${c("button")}.${c("secondary")} { color: var(--text); background: var(--hover); border-color: var(--border); }
      .${c("button")}:disabled { opacity: .45; cursor: not-allowed; }
      .${c("button")}:focus-visible, .${c("tab")}:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

      .${c("popup")} { padding: 10px; background: var(--surface); border: 1px solid var(--border); border-radius: 6px; box-shadow: 0 4px 16px rgba(0, 0, 0, .25); }
    `;

    // el("div", { class, text, onclick, any attribute }, [nodes or strings])
    function el(tag, props = {}, children = []) {
      const node = document.createElement(tag);
      for (const [key, value] of Object.entries(props)) {
        if (value == null || value === false) continue;
        if (key === "text") node.textContent = value;
        else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value === true ? "" : value);
      }
      node.append(...[].concat(children).filter((child) => child != null && child !== false));
      return node;
    }

    return {
      c,
      el,

      // Call once at startup. `extra` is the script's own CSS.
      addStyles(extra = "") {
        const id = c("styles");
        document.getElementById(id)?.remove();
        document.head.append(el("style", { id, text: CSS + extra }));
      },

      // Outer wrapper for everything in the sidebar tab.
      tabPane: (children) => el("div", { class: `${c("ui")} ${c("tabpane")}` }, children),

      header: (name, version) => el("h2", {}, [name, el("span", { text: `v${version}` })]),

      // items: [[id, label], ...]. onSelect gets the id of the tab that was clicked.
      tabs(items, activeId, onSelect) {
        const buttons = items.map(([id, label]) =>
          el("button", {
            type: "button", role: "tab", class: c("tab"), "aria-selected": String(id === activeId), text: label,
            onclick: (e) => {
              for (const b of buttons) b.setAttribute("aria-selected", String(b === e.currentTarget));
              onSelect(id);
            },
          })
        );
        return el("div", { class: c("tabs"), role: "tablist" }, buttons);
      },

      status(text = "", isError = false) {
        const node = el("div", { class: c("status"), role: "status" });
        const set = (newText, error = false) => {
          node.textContent = newText;
          node.classList.toggle(c("error"), error);
        };
        set(text, isError);
        return { node, set };
      },

      section: (title, children) => el("div", { class: c("section") }, [title && el("h3", { text: title }), ...[].concat(children)]),

      help: (text) => el("div", { class: c("help"), text }),

      // control: an input, select or textarea.
      field: (label, control, help) =>
        el("label", { class: c("field") }, [el("span", { text: label }), control, help && el("span", { class: c("help"), text: help })]),

      check: (label, checked, onChange) =>
        el("label", { class: c("check") }, [
          el("input", { type: "checkbox", checked, onchange: (e) => onChange(e.target.checked) }),
          el("span", { text: label }),
        ]),

      // kind: "primary", "secondary", "go" or "danger".
      button: (text, kind, onClick, props = {}) =>
        el("button", { type: "button", ...props, class: `${c("button")} ${c(kind)}`, text, onclick: onClick }),

      buttons: (children) => el("div", { class: c("buttons") }, children),

      // Look only. The script places it on screen and handles dragging.
      popup: (children) => el("div", { class: `${c("ui")} ${c("popup")}` }, children),
    };
  }
  // ==/UI KIT==

  const kit = createUiKit("was");

  const STYLE = `
    .was-row { display: flex; flex-direction: column; margin-bottom: 8px; }
    .was-row label { font-weight: 600; margin: 0 0 3px; color: var(--text); }
    .was-tabpane input[type=text], .was-tabpane input[type=password], .was-tabpane input[type=number], .was-tabpane select, .was-tabpane textarea {
      width: 100%; box-sizing: border-box; padding: 5px 7px; border-radius: 4px;
      border: 1px solid var(--border); background: var(--surface); color: var(--text); }
    .was-tabpane input:focus, .was-tabpane select:focus { outline: none; border-color: var(--accent); }
    .was-tabpane input::placeholder { color: #9aa4ad; }

    .was-pill { font-weight: 600; }
    .was-pill.on { color: var(--go); }
    .was-pill.off { color: #b45309; }

    /* Label / value summary (Scan area). */
    .was-kv { display: grid; grid-template-columns: max-content 1fr; gap: 8px 12px; align-items: start; margin-bottom: 10px; }
    .was-kv .k { font-weight: 600; color: var(--muted); white-space: nowrap; }
    .was-kv .v { min-width: 0; color: var(--text); overflow-wrap: anywhere; }
    .was-kv .v.big { font-size: 14px; font-weight: 700; }
    .was-kv .k { align-self: start; padding-top: 2px; }
    .was-size-list { display: flex; flex-direction: column; gap: 3px; }
    .was-size-item { display: flex; align-items: center; gap: 8px; }
    .was-size-item .name { display: inline-block; min-width: 110px; padding: 2px 8px; border: 1px solid var(--border);
      border-radius: 4px; background: var(--subtle); color: var(--text); text-align: center; }
    .was-size-item .count { font-weight: 700; color: var(--text); }
    .was-view-rows { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--border); }
    .was-view-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .was-view-row .was-button { padding: 3px 10px; }

    .was-chip { display: inline-flex; align-items: center; gap: 4px; background: var(--hover);
      border: 1px solid var(--border); border-radius: 12px; padding: 2px 8px; margin: 2px; font-size: 11px; color: var(--text); }
    .was-chip button { background: none; border: none; color: var(--danger); cursor: pointer; font-weight: 700; padding: 0; }

    .was-check.disabled { opacity: .5; cursor: default; }
    .was-tabpane .was-check input { width: auto; }

    /* Webhook field that doubles as a disclosure: click the framed margin (or the
       chevron) to expand the per-detector overrides; the inner input stays editable. */
    .was-hook { position: relative; border: 1px solid var(--border); border-radius: 6px;
      background: var(--surface); padding: 6px 26px 6px 7px; cursor: pointer; }
    .was-hook.open { border-color: var(--accent); }
    .was-hook > input { border: none !important; background: transparent !important; padding: 2px 0 !important; cursor: text; }
    .was-hook > .was-hook-title { padding: 2px 0; color: var(--text); user-select: none; }
    .was-region-item { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 5px 6px; border-radius: 5px; }
    .was-region-item + .was-region-item { margin-top: 2px; }
    .was-region-item.selected { background: var(--hover); }
    .was-region-name { flex: 1; min-width: 0; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
    .was-region-item.selected .was-region-name { font-weight: 700; }
    .was-region-item .was-button { padding: 3px 8px; }
    .was-region-confirm { flex-basis: 100%; display: flex; justify-content: flex-end; }
    .was-hook .chev { position: absolute; right: 6px; top: 6px; display: flex; align-items: center; justify-content: center;
      width: 18px; height: 18px; border-radius: 4px; background: var(--accent); color: #fff; font-size: 11px; line-height: 1;
      pointer-events: none; transition: transform .15s; }
    .was-hook.open .chev { transform: rotate(180deg); }
    .was-hook-panel { display: none; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--border); cursor: default; }
    .was-hook.open .was-hook-panel { display: block; }
    .was-override { border: 1px solid var(--border); border-radius: 5px; padding: 8px; margin-bottom: 6px; background: var(--subtle); }
    .was-override .name { font-weight: 600; margin-bottom: 6px; color: var(--text); }

    .was-search-results { max-height: 140px; overflow: auto; margin-top: 6px; }
    .was-search-results div { padding: 5px 7px; border-radius: 4px; cursor: pointer; }
    .was-search-results div:hover { background: var(--hover); }

    /* Managed-area list; hovering an entry pops a map preview beside the sidebar. */
    .was-area-list { max-height: 160px; overflow: auto; border: 1px solid var(--border); border-radius: 4px; background: var(--surface); }
    .was-area-list div { padding: 5px 7px; cursor: pointer; }
    .was-area-list div:hover, .was-area-list div:focus { background: var(--hover); outline: none; }
    .was-area-list div.selected { font-weight: 700; color: var(--accent); }
    .was-area-list div.empty { cursor: default; }
    .was-area-tip { position: fixed; z-index: 100000; pointer-events: none; padding: 6px;
      background: var(--surface); border: 1px solid var(--border); border-radius: 6px; box-shadow: 0 4px 16px rgba(0,0,0,.25); }
    .was-area-tip .name { font-weight: 600; margin-bottom: 4px; }
    .was-minimap { position: relative; overflow: hidden; border-radius: 4px; background: #dde6ec; }
    .was-minimap img { position: absolute; width: 256px; height: 256px; }
    .was-minimap svg { position: absolute; left: 0; top: 0; }

    /* Floating status bar over the map while Running. */
    .was-bar { position: absolute; top: 31px; left: 50%; transform: translateX(-50%); width: 50%; z-index: 2000;
      display: flex; align-items: center; gap: 12px; box-sizing: border-box; padding: 6px 8px 6px 14px;
      background: #14532d; border: 1px solid #0b3a1e; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,.35);
      color: #f0fdf4; font-size: 12px; line-height: 1.35; cursor: default; }
    .was-bar-main { flex: 1; min-width: 0; }
    .was-bar-title { font-weight: 700; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .was-bar-title span { font-weight: 600; color: #bbf7d0; }
    .was-bar-line { display: flex; align-items: center; gap: 10px; margin-top: 2px; }
    .was-bar-time { font-variant-numeric: tabular-nums; min-width: 64px; color: #dcfce7; white-space: nowrap; }
    .was-bar-track { position: relative; flex: 1; height: 8px; border-radius: 4px; overflow: hidden;
      background: rgba(255,255,255,.15); border: 1px solid rgba(255,255,255,.25); }
    .was-bar-fill { position: absolute; top: 0; bottom: 0; background: #4ade80; transition: width 1s linear; }
    .was-bar-stop { flex: none; align-self: center; cursor: pointer; border: 1px solid #991b1b; background: #dc2626;
      color: #fff; border-radius: 6px; padding: 7px 14px; font-weight: 700; font-size: 12px; }
    .was-bar-stop:hover { background: #b91c1c; }
  `;

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "html") node.innerHTML = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of [].concat(children)) if (c) node.appendChild(c);
    return node;
  }

  // Pushover's fixed set of built-in notification tones.
  const PUSHOVER_SOUNDS = [
    "pushover", "bike", "bugle", "cashregister", "classical", "cosmic",
    "falling", "gamelan", "incoming", "intermission", "magic", "mechanical",
    "pianobar", "siren", "spacealarm", "tugboat", "alien", "climb",
    "persistent", "echo", "updown", "vibrate", "none",
  ];

  let activeTab = "run"; // which sidebar tab is showing
  let scrollTarget = null; // element id to scroll to after the next refreshUI()
  let regionMethod = ""; // Choose-New-Region mode: "", "managed", "search", "draw"
  let regionDraft = null; // { label, coordinates } staged region, committed on Save
  let regionChooserOpen = false; // "Change area" dropdown; collapsed until opened
  let optimizeOpen = false; // "Optimization" dropdown; collapsed until opened
  let viewButtons = {}; // the "View" buttons by preview kind, kept in step with activePreview
  let wktText = ""; // WKT pasted for the "WKT Format" method (kept across re-renders)
  let wktError = ""; // why the pasted WKT couldn't be used

  // Transient one-off messages (errors, cancellations, completion notices) take
  // over the status bar briefly; otherwise the bar shows the live timer.
  let statusOverride = null;
  let statusOverrideUntil = 0;
  let statusTicker = null;

  function setStatus(msg) {
    statusOverride = msg;
    statusOverrideUntil = Date.now() + 8000;
    renderStatus();
  }

  // --- Map status bar --------------------------------------------------------
  // Shown over the map from Run until Stop (unless turned off in settings):
  // the current phase, a timer, and a progress bar that fills while scanning
  // and drains (left to right) through the wait before the next scan.
  let mapViewportEl = null; // set in bootstrap
  let statusBar = null; // { root, title, phase, time, fill }

  // Short names for the status bar; the Issue Tracker pass lists its detectors.
  const PASS_DETECTOR_NAMES = {
    closure: "Road Closures", edit: "User Edits", report: "URs", placeRequest: "PURs", suggestion: "Map Suggestions",
  };
  function passDisplayName(pass) {
    return pass.keys.map((k) => PASS_DETECTOR_NAMES[k] || k).join(", ");
  }

  // "Region 2 · " while scanning, once there's more than one region.
  function scanRegionPrefix() {
    return settings.regions.length > 1 && scanState.profile ? `${scanState.profile.name} · ` : "";
  }

  function statusBarState() {
    const now = Date.now();
    if (scrapeState.running) {
      const total = scrapeState.tilesTotal + scrapeState.tilesPending;
      const pct = scrapeState.phase === "writing" ? 100 : total > 0 ? Math.min(100, (scrapeState.tilesDone / total) * 100) : 0;
      return { title: "Map Scrape Running", phase: scrapeProgressLabel(), time: fmtDuration(now - scrapeState.startTime), pct, fromRight: false };
    }
    if (scanState.running) {
      const elapsed = fmtDuration(now - (scanState.startTime || now));
      if (scanState.phase === "sending") return { phase: "Sending notifications", time: elapsed, pct: 100, fromRight: false };
      const total = scanState.tilesTotal + scanState.tilesPending;
      const pct = total > 0 ? Math.min(100, (scanState.tilesDone / total) * 100) : 0;
      // This pass's requests, e.g. "Scanning User Edits (4/8)".
      const passTotal = scanState.tilesTotal - scanState.passTotalAt;
      const phase = scanState.passName && passTotal > 0
        ? `${scanRegionPrefix()}Scanning ${scanState.passName} (${scanState.tilesDone - scanState.passDoneAt}/${passTotal})`
        : `${scanRegionPrefix()}Scanning`;
      return { phase, time: elapsed, pct, fromRight: false };
    }
    const left = Math.max(0, scanState.nextScanAt - now);
    const pct = scanState.nextScanAt && scanState.cooldownMs ? Math.min(100, (left / scanState.cooldownMs) * 100) : 0;
    const next = settings.regions.length > 1 && scanState.nextRegionName ? ` · next: ${scanState.nextRegionName}` : "";
    return { phase: "Cooldown" + next, time: fmtDuration(left), pct, fromRight: true };
  }

  function buildStatusBar() {
    const phase = el("span");
    const title = document.createTextNode("");
    const time = el("div", { class: "was-bar-time" });
    const fill = el("div", { class: "was-bar-fill" });
    const root = el("div", { class: "was-bar" }, [
      el("div", { class: "was-bar-main" }, [
        el("div", { class: "was-bar-title" }, [title, phase]),
        el("div", { class: "was-bar-line" }, [time, el("div", { class: "was-bar-track" }, [fill])]),
      ]),
      // Stops what the bar is showing: a running scrape first, else scanning.
      el("button", { class: "was-bar-stop", text: "Stop", title: "Stop", onclick: () => (scrapeState.running ? stopScrape() : stopScanning()) }),
    ]);
    // Keep clicks and drags on the bar from reaching the map underneath.
    for (const type of ["pointerdown", "mousedown", "click", "dblclick", "wheel"]) {
      root.addEventListener(type, (e) => e.stopPropagation());
    }
    return { root, title, phase, time, fill };
  }

  function renderStatusBar() {
    const show = (scanState.scheduled || scrapeState.running) && settings.global.showStatusBar !== false && mapViewportEl;
    if (!show) {
      if (statusBar) { statusBar.root.remove(); statusBar = null; }
      return;
    }
    if (!statusBar) {
      statusBar = buildStatusBar();
      // The bar is placed relative to the map viewport.
      if (getComputedStyle(mapViewportEl).position === "static") mapViewportEl.style.position = "relative";
      mapViewportEl.appendChild(statusBar.root);
    }
    const s = statusBarState();
    statusBar.title.nodeValue = (s.title || "Auto Scan Running") + " · ";
    statusBar.phase.textContent = s.phase;
    statusBar.time.textContent = s.time;
    // Scanning fills from the left; the cooldown empties from the left.
    statusBar.fill.style.left = s.fromRight ? "auto" : "0";
    statusBar.fill.style.right = s.fromRight ? "0" : "auto";
    statusBar.fill.style.width = s.pct.toFixed(2) + "%";
  }

  function renderStatus() {
    renderStatusBar();
    const s = tabPane && tabPane.querySelector(".was-status");
    if (!s) return;
    if (statusOverride && Date.now() < statusOverrideUntil) {
      s.textContent = statusOverride;
    } else {
      statusOverride = null;
      s.textContent = statusText();
    }
  }

  // Update the status bar once a second so elapsed / remaining / countdown tick.
  function startStatusTicker() {
    if (statusTicker) return;
    statusTicker = setInterval(renderStatus, 1000);
  }

  function statusText() {
    if (scrapeState.running) {
      const elapsed = Date.now() - scrapeState.startTime;
      const done = scrapeState.tilesDone, total = scrapeState.tilesTotal + scrapeState.tilesPending;
      const rem = done > 0 && total > done && !scrapeState.phase ? ` (${fmtDuration((elapsed / done) * (total - done))} left)` : "";
      return `Scraping ${scrapeProgressLabel()}… ${fmtDuration(elapsed)}${rem} · ${scrapeState.found.toLocaleString()} found`;
    }
    if (optimizeState.running) {
      const elapsed = Date.now() - (optimizeState.startTime || Date.now());
      const done = optimizeState.tilesDone, total = optimizeState.tilesTotal;
      const fresh = done - (optimizeState.resumedAt || 0);
      const rem = fresh > 0 && total > done ? ` (${fmtDuration((elapsed / fresh) * (total - done))} left)` : "";
      return `Optimizing ${done}/${total}… ${fmtDuration(elapsed)}${rem} · ${optimizeState.productive} with roads`;
    }
    if (scanState.running) {
      const elapsed = Date.now() - (scanState.startTime || Date.now());
      if (scanState.phase === "sending") return `Sending notifications… ${fmtDuration(elapsed)}`;
      if (!scanState.passLabel) return `Starting scan… ${fmtDuration(elapsed)}`;
      const remaining = estimateRemaining(elapsed, scanState.tilesDone, scanState.tilesTotal);
      const rem = remaining != null ? ` (${fmtDuration(remaining)} left)` : "";
      return `Scanning ${scanRegionPrefix()}${scanState.passLabel} ${scanState.tilesDone}/${scanState.tilesTotal}… ${fmtDuration(elapsed)}${rem}`;
    }
    if (scanState.scheduled && scanState.nextScanAt) {
      const who = settings.regions.length > 1 && scanState.nextRegionName ? ` (${scanState.nextRegionName})` : "";
      return `Next scan${who} in: ${fmtDuration(scanState.nextScanAt - Date.now())}`;
    }
    if (scanState.scheduled) return "No region is ready to scan; waiting.";
    return "Ready.";
  }

  function refreshUI() {
    if (!tabPane) return;
    hideAreaTip();
    tabPane.innerHTML = "";
    const wrap = kit.tabPane([
      kit.header(SCRIPT_NAME, SCRIPT_VERSION),
      kit.tabs([["run", "Run"], ["regions", "Regions"], ["settings", "Settings"], ["utilities", "Utilities"]], activeTab, (id) => {
        activeTab = id;
        refreshUI();
      }),
    ]);

    const status = el("div", { class: "was-status" });
    wrap.appendChild(status);

    if (activeTab === "run") {
      wrap.appendChild(buildRunControls());
    } else if (activeTab === "regions") {
      // The selected region's own page.
      wrap.appendChild(buildRegionsSection());
      wrap.appendChild(buildRegionSection());
      wrap.appendChild(buildScannersSection());
      wrap.appendChild(buildRegionSettingsSection());
      wrap.appendChild(buildFilteringSection());
    } else if (activeTab === "utilities") {
      wrap.appendChild(buildUtilitiesSection());
    } else {
      // What every region shares.
      wrap.appendChild(buildGlobalSection());
      wrap.appendChild(buildUserListSection("Global Whitelist", settings, "whitelist", "Editors ignored by every region whose user filter uses the Global Whitelist.", "was-global-whitelist"));
      wrap.appendChild(buildUserListSection("Global Blacklist", settings, "blacklist", "The only editors reported by regions whose user filter uses the Global Blacklist.", "was-global-blacklist"));
      wrap.appendChild(buildBackupSection());
    }

    tabPane.appendChild(wrap);
    if (scrollTarget) {
      const target = wrap.querySelector("#" + scrollTarget);
      scrollTarget = null;
      if (target) target.scrollIntoView({ block: "start", behavior: "smooth" });
    }
    renderStatus();
  }

  function buildRunControls() {
    const sec = el("div", { class: "was-section" });

    const runBtn = el("button", {
      class: "was-button was-go",
      text: scanState.scheduled ? "Running" : "Run",
      onclick: startScanning,
    });
    if (scanState.scheduled || scanState.running || optimizeState.running) runBtn.disabled = true;

    const stopBtn = el("button", { class: "was-button was-danger", text: "Stop", onclick: stopScanning });
    if (!scanState.scheduled && !scanState.running) stopBtn.disabled = true;

    sec.appendChild(el("div", { class: "was-buttons" }, [runBtn, stopBtn]));
    const block = startBlockReason();
    if (block) sec.appendChild(el("div", { class: "was-help", text: block, style: "margin-top:8px" }));
    return sec;
  }

  // Regions tab: which scanners the selected region runs, and their options.
  function buildScannersSection() {
    const prof = selectedRegion();
    const sec = el("div", { class: "was-section" });
    sec.appendChild(el("h3", { text: "Scanners" }));
    for (const key of Object.keys(DETECTOR_META)) {
      const meta = DETECTOR_META[key];
      const d = prof.detectors[key];
      const row = el("label", { class: "was-check" + (meta.phase1 ? "" : " disabled") });
      const cb = el("input", { type: "checkbox" });
      cb.checked = d.enabled;
      if (!meta.phase1) cb.disabled = true;
      cb.addEventListener("change", () => { d.enabled = cb.checked; refreshUI(); saveSettings(); });
      row.appendChild(cb);
      row.appendChild(el("span", { text: meta.name + (meta.phase1 ? "" : " (soon)") }));
      sec.appendChild(row);

      if (key === "edit" && d.enabled) {
        // Loading places can multiply scan time; only User edits reads them.
        const places = el("input", { type: "checkbox" });
        places.checked = d.includePlaces !== false;
        places.addEventListener("change", () => { d.includePlaces = places.checked; saveSettings(); });
        sec.appendChild(el("label", { class: "was-check", style: "margin-left:24px", title: "Untick for faster scans; edits to places won't be reported." }, [places, el("span", { text: "Include places" })]));

        const cooldown = el("input", { type: "number", min: "0", max: "1440", step: "1", value: String(d.cooldownMin) });
        cooldown.addEventListener("change", () => {
          d.cooldownMin = Math.min(1440, Math.max(0, Number(cooldown.value) || 0));
          cooldown.value = String(d.cooldownMin);
          saveSettings();
        });
        sec.appendChild(el("label", { class: "was-row" }, [el("span", { text: "Per-user cooldown (minutes; 0 = every scan)" }), cooldown]));
      }

      // New-road (segment) suggestions can arrive in bulk imports, so they can be
      // left out of Map Suggestions alerts.
      if (key === "suggestion" && d.enabled) {
        const segs = el("input", { type: "checkbox" });
        segs.checked = d.includeSegments !== false;
        segs.addEventListener("change", () => { d.includeSegments = segs.checked; saveSettings(); });
        sec.appendChild(el("label", { class: "was-check", style: "margin-left:24px" }, [segs, el("span", { text: "Include new-road suggestions" })]));
      }
    }
    return sec;
  }

  // --- Regions: pick, add, duplicate, delete and rename ----------------------
  // A dropdown in the same framed style as Notifications: each region is a row
  // (click the name to edit that region) with Duplicate and Delete; Delete
  // shows a Confirm button below it. Add sits at the bottom.
  let regionsOpen = false; // the regions dropdown (closed by default)
  let regionDeleteArmed = null; // id of the region whose Confirm is showing

  const regionLabel = (r) => (r.name || "").trim() || "Unnamed region";

  function buildRegionsSection() {
    const sec = el("div", { class: "was-section" });
    sec.appendChild(el("h3", { text: "Regions" }));
    const sel = selectedRegion();

    const box = el("div", { class: "was-hook" + (regionsOpen ? " open" : ""), style: "margin-bottom:8px" });
    const title = el("div", { class: "was-hook-title", text: regionLabel(sel) });
    box.appendChild(title);
    box.appendChild(el("span", { class: "chev", text: "▾" }));
    const panel = el("div", { class: "was-hook-panel" });
    panel.addEventListener("click", (e) => e.stopPropagation());
    for (const r of settings.regions) {
      const item = el("div", { class: "was-region-item" + (r.id === sel.id ? " selected" : "") });
      item.appendChild(el("div", {
        class: "was-region-name",
        text: regionLabel(r),
        title: r.region ? `Scan area: ${r.region.label}` : "No scan area yet",
        onclick: () => selectRegion(r.id),
      }));
      item.appendChild(el("button", { class: "was-button was-secondary", text: "Duplicate", title: "Copy this region and all its settings", onclick: () => duplicateRegion(r) }));
      const del = el("button", {
        class: "was-button was-danger",
        text: "Delete",
        title: "Delete this region (asks you to confirm)",
        onclick: () => { regionDeleteArmed = regionDeleteArmed === r.id ? null : r.id; refreshUI(); },
      });
      if (settings.regions.length === 1) { del.disabled = true; del.title = "The last region can't be deleted."; }
      item.appendChild(del);
      if (regionDeleteArmed === r.id) {
        item.appendChild(el("div", { class: "was-region-confirm" }, [
          el("button", { class: "was-button was-danger", text: "Confirm", title: `Delete ${regionLabel(r)} and its settings`, onclick: () => deleteRegion(r.id) }),
        ]));
      }
      panel.appendChild(item);
    }
    panel.appendChild(el("div", { class: "was-buttons", style: "margin-top:8px" }, [
      el("button", { class: "was-button was-go", text: "Add", title: "Add a new region with default settings", onclick: addRegion }),
    ]));
    box.appendChild(panel);
    box.addEventListener("click", () => {
      regionsOpen = !regionsOpen;
      box.classList.toggle("open", regionsOpen);
    });
    sec.appendChild(box);

    sec.appendChild(textRow("Region name", sel.name, (v) => {
      sel.name = v;
      title.textContent = regionLabel(sel);
      saveSettings();
    }));
    return sec;
  }

  // Leave whatever the previous region's page had staged.
  function resetRegionPage() {
    regionsOpen = false;
    regionDeleteArmed = null;
    regionDraft = null;
    regionMethod = "";
    regionChooserOpen = false;
    optimizeOpen = false;
    wktText = "";
    wktError = "";
    clearPreview();
  }

  function selectRegion(id) {
    resetRegionPage();
    settings.selectedRegion = id;
    saveSettings();
    refreshUI();
  }

  function addRegion() {
    const taken = new Set(settings.regions.map((r) => regionLabel(r)));
    let n = settings.regions.length + 1;
    while (taken.has(`Region ${n}`)) n++;
    const r = defaultRegion(`Region ${n}`);
    settings.regions.push(r);
    selectRegion(r.id);
  }

  // "Region 1" -> "Region 1 (1)" -> "Region 1 (2)": the next free number.
  function duplicateRegion(src) {
    const copy = JSON.parse(JSON.stringify(src));
    copy.id = newRegionId();
    delete copy.legacyStorage; // its own baselines and edit checkpoints
    const base = regionLabel(src).replace(/\s*\(\d+\)$/, "");
    const taken = new Set(settings.regions.map((r) => regionLabel(r)));
    let n = 1;
    while (taken.has(`${base} (${n})`)) n++;
    copy.name = `${base} (${n})`;
    settings.regions.splice(settings.regions.indexOf(src) + 1, 0, copy);
    selectRegion(copy.id);
  }

  function deleteRegion(id) {
    const i = settings.regions.findIndex((r) => r.id === id);
    if (i < 0 || settings.regions.length <= 1) return;
    settings.regions.splice(i, 1);
    delete scanState.nextAt[id];
    if (settings.selectedRegion === id) settings.selectedRegion = settings.regions[Math.max(0, i - 1)].id;
    resetRegionPage();
    saveSettings();
    refreshUI();
  }

  function buildRegionSection() {
    const sec = el("div", { class: "was-section" });
    sec.appendChild(el("h3", { text: "Scan area" }));
    const region = selectedRegion().region;
    const hasRegion = !!(region && region.coordinates);
    if (!hasRegion) regionChooserOpen = true; // nothing else to do yet

    // --- Summary: what this region scans, at a glance.
    const kv = el("div", { class: "was-kv" });
    const row = (key, value, title) => {
      kv.appendChild(el("div", { class: "k", text: key }));
      const cell = el("div", { class: "v" });
      if (typeof value === "string") cell.textContent = value; else cell.appendChild(value);
      if (title) cell.title = title;
      kv.appendChild(cell);
      return cell;
    };
    row("Area", hasRegion ? region.label : "None yet. Pick one below.", hasRegion ? "The area this region scans" : "").classList.add("big");
    if (hasRegion) row("Scan size", buildScanSizeList(), "How many requests one scan makes, per scan type. Fewer is faster.");
    sec.appendChild(kv);

    sec.appendChild(buildChangeAreaBox());
    if (hasRegion) {
      sec.appendChild(buildOptimizeBox());
      sec.appendChild(buildViewRows());
    }
    return sec;
  }

  // Requests one scan makes, per scan type, whether or not that scanner is on.
  // Sits in the value column of the summary grid.
  function buildScanSizeList() {
    const names = { closures: "Road Closures", edits: "User Edits", issues: "Map Issues" };
    const list = el("div", { class: "was-size-list" });
    try {
      for (const p of plannedPasses(["closure", "edit", "report", "suggestion", "placeRequest"])) {
        list.appendChild(el("div", { class: "was-size-item" }, [
          el("span", { class: "name", text: names[p.label] || p.label }),
          el("span", { class: "count", text: String(p.tiles.length) }),
        ]));
      }
    } catch (e) { list.appendChild(el("div", { class: "was-help", text: "Couldn't plan the scan: " + e.message })); }
    return list;
  }

  // Two "View" rows at the foot of the section: the area's outline, and the
  // boxes one scan requests. The button reads Hide while its preview is up.
  function buildViewRows() {
    viewButtons = {};
    const wrap = el("div", { class: "was-view-rows" });
    for (const [kind, label, help] of [
      ["region", "Area Outline", "Draw this area's outline on the map. Zooming clears it."],
      ["boxes", "Scanned Regions", "Draw the boxes one scan requests on the map. Zooming clears it."],
    ]) {
      const btn = el("button", { class: "was-button was-secondary", text: activePreview === kind ? "Hide" : "View", title: help, onclick: () => showPreview(activePreview === kind ? "" : kind) });
      viewButtons[kind] = btn;
      wrap.appendChild(el("div", { class: "was-view-row" }, [el("span", { text: label }), btn]));
    }
    return wrap;
  }

  // --- Change area: the same framed dropdown as Notifications (closed by
  // default) holding the pick methods, the staged pick and Save. The sidebar
  // is rebuilt on every refresh, so its open state lives in regionChooserOpen.
  function buildChangeAreaBox() {
    const box = el("div", { class: "was-hook" + (regionChooserOpen ? " open" : ""), style: "margin-bottom:8px" });
    box.appendChild(el("div", { class: "was-hook-title", text: "Change area" }));
    box.appendChild(el("span", { class: "chev", text: "▾" }));
    const body = el("div", { class: "was-hook-panel" });
    body.addEventListener("click", (e) => e.stopPropagation()); // picking never toggles
    box.appendChild(body);
    box.addEventListener("click", () => {
      regionChooserOpen = !regionChooserOpen;
      box.classList.toggle("open", regionChooserOpen);
    });

    const chooser = el("select");
    for (const [value, text] of [["", "How do you want to pick it?"], ["managed", "Managed area"], ["search", "Search for a place"], ["draw", "Draw on map"], ["wkt", "WKT Format"]]) {
      chooser.appendChild(el("option", { value, text }));
    }
    chooser.value = regionMethod;
    chooser.addEventListener("change", () => { regionMethod = chooser.value; regionDraft = null; refreshUI(); });
    body.appendChild(el("div", { class: "was-row" }, [chooser]));

    if (regionMethod === "managed") body.appendChild(buildManagedAreaPicker());
    else if (regionMethod === "search") body.appendChild(buildPlaceSearch());
    else if (regionMethod === "wkt") body.appendChild(buildWktInput());
    else if (regionMethod === "draw") {
      const drawBtn = el("button", { class: "was-button was-secondary", title: "Draw a custom scan area directly on the map", text: regionDraft ? "Redraw area" : "Draw area on map", onclick: drawRegionDraft });
      body.appendChild(el("div", { class: "was-buttons", style: "margin-bottom:6px" }, [drawBtn]));
    }

    // Staged pick + Save (sits right below the pick methods).
    if (regionDraft) {
      body.appendChild(el("div", { class: "was-help", text: `Selected: ${regionDraft.label}`, style: "margin:2px 0 6px" }));
    }
    const saveBtn = el("button", {
      class: "was-button was-go",
      title: "Save the selected area as this region's scan area",
      text: "Save",
      onclick: () => {
        if (!regionDraft) return;
        const d = regionDraft;
        regionDraft = null;
        regionMethod = "";
        regionChooserOpen = false;
        wktText = "";
        wktError = "";
        clearPreview();
        setRegion(d.label, d.coordinates); // calls refreshUI
      },
    });
    if (!regionDraft) saveBtn.disabled = true;
    body.appendChild(el("div", { class: "was-buttons" }, [saveBtn]));
    return box;
  }

  // Presets come from async SDK calls, so the list fills in after render; the
  // last result is kept so the re-render after a pick shows it immediately.
  // Native <option>s can't be hovered in every browser, so the areas are a
  // plain list: hovering (or focusing) an entry shows a map preview of it.
  let managedPresetsCache = null;
  function buildManagedAreaPicker() {
    const wrap = el("div", { class: "was-row" });
    wrap.appendChild(el("div", { class: "was-help", text: "Hover an area to preview it on a map.", style: "margin-bottom:4px" }));
    const list = el("div", { class: "was-area-list", role: "listbox" });
    wrap.appendChild(list);
    list.addEventListener("scroll", hideAreaTip);
    const fill = (presets) => {
      list.innerHTML = "";
      if (!presets.length) {
        list.appendChild(el("div", { class: "was-help empty", text: "No managed areas found on your account." }));
        return;
      }
      presets.forEach((p) => {
        const key = areaPreviewKey(p);
        const selected = !!(regionDraft && regionDraft.presetKey === key);
        const row = el("div", { class: selected ? "selected" : "", text: p.label, tabindex: "0", role: "option", "aria-selected": String(selected) });
        row.addEventListener("mouseenter", () => showAreaTip(row, p));
        row.addEventListener("mouseleave", hideAreaTip);
        row.addEventListener("focus", () => showAreaTip(row, p));
        row.addEventListener("blur", hideAreaTip);
        row.addEventListener("click", () => {
          regionDraft = { label: p.label, coordinates: p.coordinates, presetKey: key };
          refreshUI();
        });
        row.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); row.click(); }
        });
        list.appendChild(row);
      });
      // Build every preview now (off-screen) so the tiles are already cached
      // by the time an entry is hovered.
      setTimeout(() => presets.forEach((p) => areaPreviewFor(p)), 0);
    };
    if (managedPresetsCache) fill(managedPresetsCache);
    else list.appendChild(el("div", { class: "was-help empty", text: "Loading managed areas…" }));
    managedAreaPresets().then((presets) => { managedPresetsCache = presets; fill(presets); });
    return wrap;
  }

  // ---------------------------------------------------------------------------
  // Managed-area hover previews: a small static map (Live Map tiles) with the
  // area outlined on top, built once per area and reused across re-renders.
  // ---------------------------------------------------------------------------
  const areaPreviewCache = new Map(); // preview key -> .was-minimap element
  let areaTip = null; // the one tooltip element, while shown

  // Polygon coordinates are rings; a MultiPolygon is polygons of rings.
  function polygonRings(coordinates) {
    if (!coordinates || !coordinates.length) return [];
    return typeof coordinates[0][0][0] === "number" ? coordinates : coordinates.flat();
  }

  function areaPreviewKey(preset) {
    const pts = polygonRings(preset.coordinates).flat();
    return preset.label + "|" + pts.length + "|" + bboxOfRing(pts).map((v) => v.toFixed(5)).join(",");
  }

  // Web Mercator pixel position at zoom z (256px tiles), like XYZ tile servers use.
  function mercatorPx(lon, lat, z) {
    const n = 256 * Math.pow(2, z);
    const s = Math.sin((Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180);
    return [((lon + 180) / 360) * n, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n];
  }

  function buildAreaMiniMap(coordinates) {
    const [W, H] = AREA_PREVIEW_SIZE;
    const rings = polygonRings(coordinates);
    const box = bboxOfRing(rings.flat()); // [minLon, minLat, maxLon, maxLat]
    // Largest zoom at which the whole area fits with a small margin.
    let z = 1;
    for (let cand = AREA_PREVIEW_MAX_ZOOM; cand >= 1; cand--) {
      const [x0, y0] = mercatorPx(box[0], box[3], cand);
      const [x1, y1] = mercatorPx(box[2], box[1], cand);
      if (x1 - x0 <= W - 24 && y1 - y0 <= H - 24) { z = cand; break; }
    }
    const [x0, y0] = mercatorPx(box[0], box[3], z);
    const [x1, y1] = mercatorPx(box[2], box[1], z);
    const ox = Math.round((x0 + x1) / 2 - W / 2);
    const oy = Math.round((y0 + y1) / 2 - H / 2);
    const n = Math.pow(2, z);

    const map = el("div", { class: "was-minimap", style: `width:${W}px;height:${H}px` });
    for (let tx = Math.floor(ox / 256); tx * 256 < ox + W; tx++) {
      for (let ty = Math.floor(oy / 256); ty * 256 < oy + H; ty++) {
        if (ty < 0 || ty >= n) continue;
        const wx = ((tx % n) + n) % n; // wrap around the antimeridian
        const src = AREA_PREVIEW_TILE_URL
          .replace("{s}", String(1 + (Math.abs(wx + ty) % 4)))
          .replace("{z}", String(z)).replace("{x}", String(wx)).replace("{y}", String(ty));
        const img = el("img", { src, alt: "", style: `left:${tx * 256 - ox}px;top:${ty * 256 - oy}px` });
        img.addEventListener("error", () => img.remove()); // missing tile: plain background shows through
        map.appendChild(img);
      }
    }

    const d = rings.map((ring) => ring.map(([lon, lat], i) => {
      const [x, y] = mercatorPx(lon, lat, z);
      return (i ? "L" : "M") + (x - ox).toFixed(1) + " " + (y - oy).toFixed(1);
    }).join("") + "Z").join("");
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("width", String(W));
    svg.setAttribute("height", String(H));
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "#0b7fd4");
    path.setAttribute("fill-opacity", "0.15");
    path.setAttribute("fill-rule", "evenodd");
    path.setAttribute("stroke", "#0b7fd4");
    path.setAttribute("stroke-width", "2");
    path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);
    map.appendChild(svg);
    return map;
  }

  function areaPreviewFor(preset) {
    const key = areaPreviewKey(preset);
    let map = areaPreviewCache.get(key);
    if (!map) {
      try { map = buildAreaMiniMap(preset.coordinates); } catch (e) { return null; }
      areaPreviewCache.set(key, map);
    }
    return map;
  }

  // Show the preview beside the hovered row: to its right, or to the left if
  // there's no room, and kept inside the viewport.
  function showAreaTip(row, preset) {
    hideAreaTip();
    const map = areaPreviewFor(preset);
    if (!map) return;
    areaTip = el("div", { class: "was-ui was-area-tip" }, [el("div", { class: "name", text: preset.label }), map]);
    document.body.appendChild(areaTip);
    const r = row.getBoundingClientRect();
    const t = areaTip.getBoundingClientRect();
    let left = r.right + 10;
    if (left + t.width > window.innerWidth - 8) left = Math.max(8, r.left - t.width - 10);
    const top = Math.max(8, Math.min(r.top, window.innerHeight - t.height - 8));
    areaTip.style.left = left + "px";
    areaTip.style.top = top + "px";
  }

  function hideAreaTip() {
    if (!areaTip) return;
    areaTip.remove();
    areaTip = null;
  }

  // "WKT Format": paste a POLYGON (e.g. drawn on map.wazedev.com) and stage it.
  const WKT_TOOL_URL = "https://map.wazedev.com/";
  function buildWktInput() {
    const wrap = el("div");
    const openBtn = el("button", { class: "was-button was-secondary", title: "Open map.wazedev.com to draw an area and copy it as WKT", text: "Open map.wazedev.com", onclick: () => window.open(WKT_TOOL_URL, "_blank", "noopener") });
    wrap.appendChild(el("div", { class: "was-buttons", style: "margin-bottom:6px" }, [openBtn]));
    const area = el("textarea", { rows: "4", placeholder: "POLYGON((lon lat, lon lat, …))", style: "font-family:monospace; font-size:11px; resize:vertical" });
    area.value = wktText;
    area.addEventListener("input", () => { wktText = area.value; });
    wrap.appendChild(el("div", { class: "was-row", style: "margin-bottom:6px" }, [area]));
    const useBtn = el("button", {
      class: "was-button was-secondary",
      title: "Read the pasted WKT and select it as the new region",
      text: "Use WKT",
      onclick: () => {
        try {
          const coordinates = parseWktPolygon(wktText);
          regionDraft = { label: `WKT area (${coordinates[0].length - 1} points)`, coordinates };
          wktError = "";
        } catch (e) {
          regionDraft = null;
          wktError = e.message;
        }
        refreshUI();
      },
    });
    wrap.appendChild(el("div", { class: "was-buttons", style: "margin-bottom:6px" }, [useBtn]));
    if (wktError) wrap.appendChild(el("div", { class: "was-help", text: wktError, style: "margin:0 0 6px; color:var(--danger)" }));
    return wrap;
  }

  // WKT POLYGON (or single-part MULTIPOLYGON) -> Polygon coordinates: closed
  // [lon, lat] rings, outer ring first. Throws a readable error otherwise.
  function parseWktPolygon(text) {
    const t = String(text || "").trim().replace(/^SRID=\d+;\s*/i, "");
    const m = /^(MULTI)?POLYGON\s*(?:ZM|Z|M)?\s*\(([\s\S]*)\)$/i.exec(t);
    if (!m) throw new Error("Paste a WKT polygon, like POLYGON((lon lat, lon lat, …)).");
    if (m[1] && /\)\s*\)\s*,\s*\(\s*\(/.test(m[2])) throw new Error("This MULTIPOLYGON has several parts; paste a single polygon.");
    const rings = [];
    const ringRe = /\(([^()]*)\)/g;
    let r;
    while ((r = ringRe.exec(m[2]))) {
      const ring = r[1].split(",").map((pt) => {
        const n = pt.trim().split(/\s+/).map(Number);
        if (n.length < 2 || !Number.isFinite(n[0]) || !Number.isFinite(n[1])) throw new Error(`Couldn't read the point "${pt.trim()}".`);
        if (Math.abs(n[0]) > 180 || Math.abs(n[1]) > 90) throw new Error(`"${pt.trim()}" isn't longitude latitude in degrees.`);
        return [n[0], n[1]];
      });
      const a = ring[0], b = ring[ring.length - 1];
      if (a[0] !== b[0] || a[1] !== b[1]) ring.push([a[0], a[1]]);
      if (ring.length < 4) throw new Error("A polygon needs at least 3 points.");
      rings.push(ring);
    }
    if (!rings.length) throw new Error("No coordinates found in the WKT.");
    return rings;
  }

  function buildPlaceSearch() {
    const wrap = el("div");
    const searchInput = el("input", { type: "text", placeholder: "Search for a place…" });
    const searchBtn = el("button", { class: "was-button was-secondary", title: "Search for a place to use as your scan region", text: "Search" });
    const results = el("div", { class: "was-search-results" });
    const doSearch = async () => {
      const q = searchInput.value.trim();
      if (!q) return;
      results.innerHTML = "";
      results.appendChild(el("div", { class: "was-help", text: "Searching…" }));
      try {
        const found = await searchNominatim(q);
        results.innerHTML = "";
        if (!found.length) { results.appendChild(el("div", { class: "was-help", text: "No matching areas found." })); return; }
        for (const f of found) {
          results.appendChild(el("div", { text: f.label, onclick: () => { regionDraft = { label: f.label, coordinates: f.coordinates }; refreshUI(); } }));
        }
      } catch (e) {
        results.innerHTML = "";
        results.appendChild(el("div", { class: "was-help", text: "Search failed: " + e.message }));
      }
    };
    searchBtn.addEventListener("click", doSearch);
    searchInput.addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(); });
    wrap.appendChild(el("div", { class: "was-row", style: "flex-direction:row; gap:6px" }, [searchInput, searchBtn]));
    wrap.appendChild(results);
    return wrap;
  }

  // --- Optimization: a framed dropdown whose title carries the status
  // (Optimized / Not optimized / Paused / Running / Outdated); the panel holds
  // the detail, the Optimize and Clear buttons and what optimizing does.
  function buildOptimizeBox() {
    const region = selectedRegion().region;
    const mask = loadMask(region);
    const optimized = !!(mask && mask.complete);
    const resuming = !!(mask && !mask.complete);
    const stale = optimized && maskIsStale(mask);
    const total = regionTiles(region.coordinates, ROAD_TILE_DEG).length;
    const busy = scanState.running || scanState.scheduled || scrapeState.active;

    const box = el("div", { class: "was-hook" + (optimizeOpen ? " open" : ""), style: "margin-bottom:8px" });
    const title = el("div", { class: "was-hook-title", text: "Optimization: " });
    let status, cls;
    if (optimizeState.running) { status = `Running ${optimizeState.tilesDone}/${optimizeState.tilesTotal}`; cls = "on"; }
    else if (stale) { status = "Outdated"; cls = "off"; }
    else if (optimized) { status = "Optimized"; cls = "on"; }
    else if (resuming) { status = `Paused ${mask.nextIndex}/${total}`; cls = "off"; }
    else { status = "Not optimized"; cls = "off"; }
    title.appendChild(el("span", { class: "was-pill " + cls, text: status }));
    box.appendChild(title);
    box.appendChild(el("span", { class: "chev", text: "▾" }));
    const panel = el("div", { class: "was-hook-panel" });
    panel.addEventListener("click", (e) => e.stopPropagation());
    box.appendChild(panel);
    box.addEventListener("click", () => {
      optimizeOpen = !optimizeOpen;
      box.classList.toggle("open", optimizeOpen);
    });

    panel.appendChild(el("div", { class: "was-help", text: "Optimization makes the scanner skip areas that don't contain Segments or Places.", style: "margin-bottom:8px" }));

    const btns = el("div", { class: "was-buttons" });
    if (optimizeState.running) {
      btns.appendChild(el("button", { class: "was-button was-danger", text: "Stop", title: "Pause optimization. Progress is saved and can be resumed.", onclick: stopOptimize }));
    } else {
      const optBtn = el("button", {
        class: "was-button " + (optimized && !stale ? "was-secondary" : "was-go"),
        text: optimized ? "Optimize again" : resuming ? "Resume" : "Optimize",
        title: OPTIMIZE_HELP,
        onclick: () => {
          if (optimized && !confirm("This area is already optimized. Optimize it again?")) return;
          runOptimize();
        },
      });
      if (busy) { optBtn.disabled = true; optBtn.title = (scrapeState.active ? "Wait for the map scrape to finish to optimize. " : "Stop scanning to optimize. ") + OPTIMIZE_HELP; }
      btns.appendChild(optBtn);
      if (mask) {
        const clearBtn = el("button", { class: "was-button was-secondary", text: "Clear", title: "Forget this area's optimization. Road closures and User edits go back to scanning the whole area.", onclick: () => { clearMask(region); refreshUI(); } });
        if (busy) clearBtn.disabled = true;
        btns.appendChild(clearBtn);
      }
    }
    panel.appendChild(btns);
    return box;
  }

  function textRow(labelText, value, onInput, type = "text") {
    const row = el("div", { class: "was-row" });
    row.appendChild(el("label", { text: labelText }));
    const input = el("input", { type, value: value == null ? "" : String(value) });
    input.addEventListener("input", () => onInput(input.value));
    row.appendChild(input);
    return row;
  }

  function selectRow(labelText, value, options, onChange) {
    const row = el("div", { class: "was-row" });
    row.appendChild(el("label", { text: labelText }));
    const select = el("select");
    for (const opt of options) {
      const { value: v, label } = opt && typeof opt === "object" ? opt : { value: opt, label: opt };
      const o = el("option", { value: v, text: label });
      if (v === value) o.selected = true;
      select.appendChild(o);
    }
    select.addEventListener("change", () => onChange(select.value));
    row.appendChild(select);
    return row;
  }

  // Settings tab: what every region shares.
  function buildGlobalSection() {
    const sec = el("div", { class: "was-section" });
    sec.appendChild(el("h3", { text: "General settings" }));
    const g = settings.global;

    const bar = el("input", { type: "checkbox" });
    bar.checked = g.showStatusBar !== false;
    bar.addEventListener("change", () => { g.showStatusBar = bar.checked; saveSettings(); renderStatusBar(); });
    sec.appendChild(el("label", { class: "was-check", title: "While Running, show the scan phase, a timer, progress and a Stop button at the top of the map." }, [bar, el("span", { text: "Show status bar on map" })]));

    const regionName = el("input", { type: "checkbox" });
    regionName.checked = g.regionInTitle !== false;
    regionName.addEventListener("change", () => { g.regionInTitle = regionName.checked; saveSettings(); });
    sec.appendChild(el("label", { class: "was-check", title: "Start every alert's title with the region's name in brackets, e.g. \"[Downtown] Road closure\"." }, [regionName, el("span", { text: "Include Region Name In Alerts" })]));

    const intervalRow = textRow("Scan interval (minutes)", g.scanIntervalMin, (v) => { g.scanIntervalMin = Math.max(1, Math.floor(Number(v)) || 1); saveSettings(); }, "number");
    intervalRow.title = "Minutes between scans of a region (minimum 1). Every region is scanned on this interval, one at a time.";
    const intervalInput = intervalRow.querySelector("input");
    intervalInput.min = "1";
    intervalInput.step = "1";
    // Snap the field back to the stored (clamped) value when the user leaves it.
    intervalInput.addEventListener("change", () => { intervalInput.value = String(g.scanIntervalMin); });
    sec.appendChild(intervalRow);
    return sec;
  }

  // Regions tab: the selected region's notification channels.
  function buildRegionSettingsSection() {
    const sec = el("div", { class: "was-section" });
    sec.appendChild(el("h3", { text: "Region settings" }));
    const prof = selectedRegion();
    const n = prof.notify;

    // Notifications: the region's channels, then an Advanced dropdown with
    // per-scanner overrides for hooks, Pushover keys and sounds.
    sec.appendChild(el("label", { text: "Notifications" }));
    sec.appendChild(textRow("Discord webhook URL", n.discordWebhook, (v) => { n.discordWebhook = v.trim(); saveSettings(); }));
    sec.appendChild(textRow("Pushover app token", n.pushoverToken, (v) => { n.pushoverToken = v.trim(); saveSettings(); }));
    sec.appendChild(textRow("Pushover user / group key", n.pushoverUser, (v) => { n.pushoverUser = v.trim(); saveSettings(); }));
    sec.appendChild(selectRow("Pushover sound", n.pushoverSound || "pushover", PUSHOVER_SOUNDS, (v) => { n.pushoverSound = v; saveSettings(); }));
    sec.appendChild(buildAdvancedDisclosure());
    return sec;
  }

  // "Advanced" dropdown: per-scanner notification overrides. Clicking the
  // framed title toggles the panel; clicks inside the panel never toggle it.
  let advancedOpen = false;
  function buildAdvancedDisclosure() {
    const prof = selectedRegion();
    const box = el("div", { class: "was-hook" + (advancedOpen ? " open" : ""), style: "margin-top:8px" });
    box.appendChild(el("div", { class: "was-hook-title", text: "Advanced" }));
    box.appendChild(el("span", { class: "chev", text: "▾" }));

    const panel = el("div", { class: "was-hook-panel" });
    panel.addEventListener("click", (e) => e.stopPropagation());
    panel.appendChild(el("div", { class: "was-help", text: "Per-scanner notification channels. Leave a field blank to use the region's setting.", style: "margin-bottom:6px" }));
    for (const key of Object.keys(DETECTOR_META)) {
      const d = prof.overrides[key];
      const block = el("div", { class: "was-override" });
      block.appendChild(el("div", { class: "name", text: DETECTOR_META[key].name }));
      block.appendChild(textRow("Discord webhook", d.discordWebhook, (v) => { d.discordWebhook = v.trim(); saveSettings(); }));
      block.appendChild(textRow("Pushover app token", d.pushoverToken, (v) => { d.pushoverToken = v.trim(); saveSettings(); }));
      block.appendChild(textRow("Pushover user / group key", d.pushoverUser, (v) => { d.pushoverUser = v.trim(); saveSettings(); }));
      block.appendChild(selectRow("Pushover sound", d.pushoverSound || "", ["", ...PUSHOVER_SOUNDS], (v) => { d.pushoverSound = v; saveSettings(); }));
      panel.appendChild(block);
    }
    box.appendChild(panel);

    box.addEventListener("click", () => { advancedOpen = !advancedOpen; box.classList.toggle("open", advancedOpen); });
    return box;
  }

  // Regions tab: the selected region's user filter (see USER_FILTERS), with
  // the region's own list below it when the filter uses one, and a shortcut to
  // the matching global list on the Settings tab.
  function buildFilteringSection() {
    const prof = selectedRegion();
    const f = userFilterOf(prof);
    const frag = document.createDocumentFragment();

    const sec = el("div", { class: "was-section" });
    sec.appendChild(el("h3", { text: "Filtering" }));
    const options = Object.entries(USER_FILTERS).map(([value, x]) => ({ value, label: x.label }));
    const row = selectRow("User filter", prof.userFilter, options, (v) => { prof.userFilter = v; saveSettings(); refreshUI(); });
    row.title = "Whitelist: events by the listed editors are ignored. Blacklist: only the listed editors' events are reported. Region lists belong to this region; Region + Global checks both lists. Update Requests and new-road suggestions carry no editor and always pass.";
    sec.appendChild(row);
    sec.appendChild(el("div", { class: "was-help", text: f.mode === "whitelist"
      ? "Events by the listed editors are ignored in this region."
      : "Only the listed editors' events are reported in this region." }));

    const globalTitle = f.mode === "whitelist" ? "Global Whitelist" : "Global Blacklist";
    const globalBtn = el("button", {
      class: "was-button was-secondary",
      text: `Edit ${globalTitle}`,
      title: `Open the ${globalTitle} on the Settings tab`,
      onclick: () => { activeTab = "settings"; scrollTarget = f.mode === "whitelist" ? "was-global-whitelist" : "was-global-blacklist"; refreshUI(); },
    });
    if (f.region) {
      frag.appendChild(sec);
      const title = f.mode === "whitelist" ? "Region Whitelist" : "Region Blacklist";
      const hint = f.mode === "whitelist"
        ? `Editors ignored in ${regionLabel(prof)}${f.global ? ", in addition to the Global Whitelist" : ""}.`
        : `The only editors reported in ${regionLabel(prof)}${f.global ? ", together with the Global Blacklist" : ""}.`;
      frag.appendChild(buildUserListSection(title, prof, f.mode, hint, null, [globalBtn]));
    } else {
      sec.appendChild(el("div", { class: "was-buttons", style: "margin-top:8px" }, [globalBtn]));
      frag.appendChild(sec);
    }
    return frag;
  }

  // An editor list (owner[key]): chips with remove buttons, an add box that
  // lists the editors visible in the current map view when clicked into, and
  // optional extra buttons at the end.
  let userListSeq = 0;
  function buildUserListSection(title, owner, key, hint, id, extras) {
    const sec = el("div", { class: "was-section" });
    if (id) sec.id = id;
    sec.appendChild(el("h3", { text: title }));
    if (hint) sec.appendChild(el("div", { class: "was-help", style: "margin-bottom:6px", text: hint }));
    const list = () => owner[key] || (owner[key] = []);
    const has = (v) => list().some((n) => n.toLowerCase() === v.toLowerCase());

    const chips = el("div");
    const renderChips = () => {
      chips.innerHTML = "";
      for (const name of list()) {
        const chip = el("span", { class: "was-chip", text: name });
        chip.appendChild(el("button", { title: `Remove from the ${title}`, text: "×", onclick: () => { owner[key] = list().filter((n) => n !== name); saveSettings(); renderChips(); } }));
        chips.appendChild(chip);
      }
    };

    const listId = `was-user-datalist-${++userListSeq}`;
    const datalist = el("datalist", { id: listId });
    const fillDatalist = (names) => {
      datalist.innerHTML = "";
      for (const u of names) datalist.appendChild(el("option", { value: u }));
    };
    fillDatalist(seenUsernames);

    const input = el("input", { type: "text", placeholder: "Add a username…", list: listId, title: "Click into the box to list the editors in the current map view" });
    const addBtn = el("button", { class: "was-button was-secondary", text: "Add" });
    const found = el("div", { class: "was-search-results" });
    const add = (name) => {
      const v = (name != null ? name : input.value).trim();
      if (v && !has(v)) {
        list().push(v);
        saveSettings();
        renderChips();
      }
      if (name == null) input.value = "";
    };
    addBtn.addEventListener("click", () => add());
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") add(); });

    // Clicking into the box lists the editors visible in the current map view.
    let scanning = false;
    input.addEventListener("focus", async () => {
      if (scanning) return;
      scanning = true;
      try {
        const names = (await scrapeAreaUsernames()).sort((a, b) => a.localeCompare(b));
        fillDatalist(names);
        found.innerHTML = "";
        const fresh = names.filter((n) => !has(n));
        if (!fresh.length) { found.appendChild(el("div", { class: "was-help", text: "No new editors in the current view." })); return; }
        found.appendChild(el("div", { class: "was-help", text: `${fresh.length} editor${fresh.length === 1 ? "" : "s"} in view — click to add.` }));
        for (const n of fresh) {
          const item = el("div", { text: n });
          item.addEventListener("click", () => { add(n); item.remove(); });
          found.appendChild(item);
        }
      } finally {
        scanning = false;
      }
    });

    sec.appendChild(el("div", { class: "was-row", style: "flex-direction:row; gap:6px" }, [input, addBtn]));
    sec.appendChild(datalist);
    renderChips();
    sec.appendChild(chips);
    sec.appendChild(found);
    if (extras && extras.length) sec.appendChild(el("div", { class: "was-buttons", style: "margin-top:8px" }, extras));
    return sec;
  }

  // --- Save / load every setting as a JSON file ---------------------------------
  function buildBackupSection() {
    const sec = el("div", { class: "was-section" });
    sec.appendChild(el("h3", { text: "Save / load settings" }));

    const file = el("input", { type: "file", accept: ".json,application/json", style: "display:none" });
    file.addEventListener("change", async () => {
      const f = file.files && file.files[0];
      file.value = ""; // picking the same file again still fires
      if (!f) return;
      try { applyLoadedSettings(JSON.parse(await f.text())); }
      catch (e) { setStatus("Couldn't load settings: " + e.message); }
    });
    const saveBtn = el("button", { class: "was-button was-secondary", text: "Save", title: "Download all settings as a JSON file", onclick: downloadSettings });
    const loadBtn = el("button", {
      class: "was-button was-secondary",
      text: "Load",
      title: "Replace all settings with a saved JSON file",
      onclick: () => {
        if (!confirm("Loading a settings file overwrites ALL current settings: every region, the scanner choices and every whitelist and blacklist. This can't be undone.\n\nContinue and choose a file?")) return;
        file.click();
      },
    });
    sec.appendChild(el("div", { class: "was-buttons" }, [saveBtn, loadBtn, file]));
    return sec;
  }

  function downloadSettings() {
    const data = JSON.stringify({ ...settings, savedBy: `${SCRIPT_NAME} ${SCRIPT_VERSION}`, savedAt: new Date().toISOString() }, null, 2);
    const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
    const a = el("a", { href: url, download: `wme-auto-scan-settings-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // Replace every setting with a loaded file (this version's or 0.4.x's shape).
  function applyLoadedSettings(raw) {
    if (!raw || typeof raw !== "object" || !(Array.isArray(raw.regions) || raw.detectors || raw.global)) {
      throw new Error("that isn't a WME Auto Scan settings file.");
    }
    if (scanState.scheduled || scanState.running) stopScanning();
    if (optimizeState.running) stopOptimize();
    settings = normalizeSettings(raw);
    resetRegionPage();
    saveSettings();
    refreshUI();
    setStatus(`Loaded settings: ${settings.regions.length} region${settings.regions.length === 1 ? "" : "s"}.`);
  }

  const DETECTOR_META = {
    closure: { name: "Road closures", phase1: true },
    edit: { name: "User edits", phase1: true },
    report: { name: "Update Requests", phase1: true },
    suggestion: { name: "Map Suggestions", phase1: true },
    placeRequest: { name: "Place Update Requests", phase1: true },
  };

  // ---------------------------------------------------------------------------
  // Utilities: Map Scraping
  // ---------------------------------------------------------------------------
  // A scrape reads one datatype from the map API over one or more regions (or
  // re-reads the file of an earlier scrape), keeps the objects that pass the
  // filter blocks and downloads them as an Excel or CSV file. The popup edits a "flow":
  //   { input: { kind: "regions" | "csv" | null, regions: [region id] },
  //     datatype, filters: [node], output: { file: "xlsx" | "csv", splitRegions }, detail, speedUnit }
  // A filter node is a condition { field, op, value } or a group
  // { group: "any" | "none", children: [node] }; the top level is "all of".
  // Datatypes (MS_TYPES, further down) declare their fields; everything here is
  // driven by those declarations.
  const MS_DAY = 86400000;
  const MS_LIST_SEP = " | "; // joins multi-value cells (categories, alternate names)
  const MS_COLORS = { input: "#3b82f6", output: "#0f9d58", group: "#c77700" };
  const scrapeState = {
    running: false, // false again as soon as Stop is pressed
    active: false, // true until the run has wound down (a stopped run may still be finishing a request)
    api: null, startTime: 0,
    tilesDone: 0, tilesTotal: 0, tilesPending: 0, // same counters runPass keeps for a scan
    label: "", regionName: "", found: 0, phase: "",
    last: null, // { text, at }: how the latest run ended
  };

  // --- Filter operators, by field type --------------------------------------
  const MS_OPS = {
    text: [["has", "includes"], ["nhas", "does not include"], ["is", "is"], ["isnt", "is not"], ["starts", "starts with"], ["ends", "ends with"], ["re", "matches regex"], ["empty", "is empty"], ["nempty", "is not empty"]],
    number: [["eq", "="], ["ne", "≠"], ["gt", ">"], ["ge", "≥"], ["lt", "<"], ["le", "≤"], ["between", "between"], ["empty", "is empty"], ["nempty", "is not empty"]],
    enum: [["any", "is"], ["none", "is not"]],
    set: [["any", "includes any of"], ["all", "includes all of"], ["none", "includes none of"], ["empty", "is empty"], ["nempty", "is not empty"]],
    bool: [["yes", "Yes"], ["no", "No"]],
    date: [["last", "in the last"], ["older", "older than"], ["after", "after"], ["before", "before"], ["between", "between"], ["empty", "is empty"], ["nempty", "is not empty"]],
  };
  MS_OPS.texts = MS_OPS.text; // a list of texts (alternate names): any entry may match
  const MS_NO_VALUE = new Set(["empty", "nempty"]);

  function msNorm(s) {
    return String(s == null ? "" : s).trim().toLowerCase();
  }
  function msNum(x) {
    return x === "" || x == null ? NaN : Number(x);
  }
  function msRegex(text) {
    try { return new RegExp(String(text), "i"); } catch (e) { return null; }
  }
  // The label of the first "matches regex" block whose pattern can't be read.
  function msBadRegex(nodes, fields) {
    for (const n of nodes) {
      if (n.group) { const inner = msBadRegex(n.children, fields); if (inner) return inner; continue; }
      const def = fields.get(n.field);
      if (def && n.op === "re" && (def.type === "text" || def.type === "texts") && msNorm(n.value) !== "" && !msRegex(n.value)) return def.label;
    }
    return null;
  }
  // Local midnight of a "YYYY-MM-DD" day, or of the day `plus` days after it.
  function msDayStart(text, plus = 0) {
    const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(String(text || ""));
    return m ? new Date(+m[1], +m[2] - 1, +m[3] + plus).getTime() : NaN;
  }

  // A field's choices as [[code, label]]; lists that come from WME (road
  // types, categories) are functions, resolved once.
  const msOptionCache = new Map();
  function msOptions(def) {
    if (typeof def.options !== "function") return def.options || [];
    if (!msOptionCache.has(def)) {
      let list = [];
      try { list = def.options() || []; } catch (e) { console.warn("[WME Auto Scan] couldn't list " + def.label, e); }
      msOptionCache.set(def, list);
    }
    return msOptionCache.get(def);
  }
  // A field's CSV column name: its label, plus the unit where one applies.
  function msHeader(def) {
    const unit = typeof def.unit === "function" ? def.unit() : def.unit;
    return unit ? `${def.label} (${unit})` : def.label;
  }
  function msLabelOf(def, code) {
    const hit = msOptions(def).find((o) => String(o[0]) === String(code));
    return hit ? hit[1] : String(code);
  }

  // Is this block filled in enough to filter on? Blank blocks are ignored, so
  // a fresh "Name includes ___" block changes nothing until it has a value.
  function msActive(node, fields) {
    if (node.group) return node.children.some((c) => msActive(c, fields));
    const def = fields.get(node.field);
    if (!def) return false;
    if (def.active) return def.active(node);
    const v = node.value;
    switch (def.type) {
      case "text": case "texts": return MS_NO_VALUE.has(node.op) || (msNorm(v) !== "" && (node.op !== "re" || msRegex(v) !== null));
      case "number":
        if (MS_NO_VALUE.has(node.op)) return true;
        if (node.op === "between") return Array.isArray(v) && (Number.isFinite(msNum(v[0])) || Number.isFinite(msNum(v[1])));
        return Number.isFinite(msNum(v));
      case "enum": return Array.isArray(v) && v.length > 0;
      case "set": return MS_NO_VALUE.has(node.op) || (Array.isArray(v) && v.length > 0);
      case "bool": case "choice": return true;
      case "date":
        if (MS_NO_VALUE.has(node.op)) return true;
        if (node.op === "last" || node.op === "older") return msNum(v) >= 0;
        if (node.op === "between") return Array.isArray(v) && (!Number.isNaN(msDayStart(v[0])) || !Number.isNaN(msDayStart(v[1])));
        return !Number.isNaN(msDayStart(v));
      default: return false;
    }
  }

  // One condition as a test of the field's value. Texts compare without case.
  function msCondition(def, node) {
    if (def.compile) return def.compile(node);
    const op = node.op, value = node.value;
    switch (def.type) {
      case "text": case "texts": {
        const needle = msNorm(value);
        const re = op === "re" ? msRegex(value) : null;
        if (op === "re" && !re) return null;
        const hit = {
          has: (s) => s.includes(needle), nhas: (s) => s.includes(needle),
          is: (s) => s === needle, isnt: (s) => s === needle,
          starts: (s) => s.startsWith(needle), ends: (s) => s.endsWith(needle),
          re: (s, original) => re.test(original),
        }[op];
        const negative = op === "nhas" || op === "isnt";
        return (v) => {
          const list = (Array.isArray(v) ? v : [v]).map((x) => (x == null ? "" : String(x))).filter((x) => x.trim() !== "");
          if (op === "empty") return !list.length;
          if (op === "nempty") return list.length > 0;
          const found = list.some((s) => hit(msNorm(s), s));
          return negative ? !found : found;
        };
      }
      case "number": {
        const a = msNum(Array.isArray(value) ? value[0] : value), b = msNum(Array.isArray(value) ? value[1] : NaN);
        const test = (v) => {
          const n = v == null || v === "" ? NaN : Number(v);
          if (op === "empty") return Number.isNaN(n);
          if (op === "nempty") return !Number.isNaN(n);
          if (Number.isNaN(n)) return op === "ne";
          switch (op) {
            case "eq": return n === a;
            case "ne": return n !== a;
            case "gt": return n > a;
            case "ge": return n >= a;
            case "lt": return n < a;
            case "le": return n <= a;
            default: return (Number.isNaN(a) || n >= a) && (Number.isNaN(b) || n <= b); // between
          }
        };
        return def.ways ? msWaysTest(test, node) : test;
      }
      case "enum": {
        const wanted = new Set(value.map(String));
        return (v) => (v != null && wanted.has(String(v))) === (op !== "none");
      }
      case "set": {
        const wanted = [...new Set((value || []).map(String))];
        return (v) => {
          const have = new Set((Array.isArray(v) ? v : v == null ? [] : [v]).map(String));
          if (op === "empty") return !have.size;
          if (op === "nempty") return have.size > 0;
          if (op === "all") return wanted.every((w) => have.has(w));
          return wanted.some((w) => have.has(w)) === (op !== "none");
        };
      }
      case "bool": return (v) => !!v === (op !== "no");
      case "choice": return def.test ? (v) => def.test(v, value) : (v) => String(v) === String(value);
      case "date": {
        const now = Date.now();
        const from = msDayStart(Array.isArray(value) ? value[0] : value), end = msDayStart(Array.isArray(value) ? value[1] : NaN, 1);
        const days = msNum(value) * MS_DAY;
        return (v) => {
          const t = v == null || v === "" ? NaN : Number(v);
          if (op === "empty") return Number.isNaN(t);
          if (op === "nempty") return !Number.isNaN(t);
          if (Number.isNaN(t)) return false;
          switch (op) {
            case "last": return t >= now - days;
            case "older": return t < now - days;
            case "after": return t >= from;
            case "before": return t < from;
            default: return (Number.isNaN(from) || t >= from) && (Number.isNaN(end) || t < end); // between, whole days
          }
        };
      }
      default: return null;
    }
  }

  // A value a segment has per direction (a `ways` field: Speed limit, Lane
  // width) is one block with a direction: Both, A → B or B → A. "Both" asks
  // every direction traffic can use; in a comparison, a direction with no
  // value is left out as long as the other has one.
  const MS_WAYS = [["both", "Both"], ["fwd", "A → B"], ["rev", "B → A"]];
  function msWaysTest(test, node) {
    const way = node.way === "fwd" || node.way === "rev" ? node.way : "both";
    return (v) => {
      if (!v) return false;
      if (way !== "both") return test(v[way]);
      let values = (v.direction === 1 ? ["fwd"] : v.direction === 2 ? ["rev"] : ["fwd", "rev"]).map((k) => v[k]);
      if (!MS_NO_VALUE.has(node.op)) {
        const set = values.filter((x) => x != null && x !== "");
        if (set.length) values = set;
      }
      return values.every(test);
    };
  }
  function msWaysField(key, label, group, fwdKey, revKey, more) {
    const pick = more && more.blankZero ? (x) => x || null : (x) => x; // 0 lanes is "no value"
    return {
      key, label, group, type: "number", filterOnly: true, ways: true, needs: [fwdKey, revKey],
      from: (get) => ({ fwd: pick(get(fwdKey)), rev: pick(get(revKey)), direction: get("direction") }),
      ...more,
    };
  }

  // Filter blocks -> one test(get), where get(key) reads a field's value.
  // Returns null when no block is filled in (everything passes).
  function msCompileNode(node, fields, missing) {
    if (node.group) {
      const kids = node.children.map((c) => msCompileNode(c, fields, missing)).filter(Boolean);
      if (!kids.length) return null;
      if (node.group === "none") return (get) => !kids.some((k) => k(get));
      return (get) => kids.some((k) => k(get));
    }
    const def = fields.get(node.field);
    if (!def || !msActive(node, fields)) return null;
    if (missing && missing.has(def.key)) return () => false; // the CSV has no such column
    const test = msCondition(def, node);
    if (!test) return null;
    return (get) => test(get(def.key));
  }
  function msCompile(nodes, fields, missing) {
    const tests = nodes.map((n) => msCompileNode(n, fields, missing)).filter(Boolean);
    return tests.length ? (get) => tests.every((t) => t(get)) : () => true;
  }

  // Every field key the filled-in blocks read.
  function msUsedFields(nodes, fields, out = new Set()) {
    for (const n of nodes) {
      if (n.group) msUsedFields(n.children, fields, out);
      else if (msActive(n, fields)) out.add(n.field);
    }
    return out;
  }

  // --- Flow model ---------------------------------------------------------------
  let msSeq = 0;
  function msNewNode(def) {
    const node = { id: "n" + Date.now().toString(36) + (msSeq++).toString(36), field: def.key };
    if (def.fresh) return Object.assign(node, def.fresh());
    if (def.ways) node.way = "both";
    switch (def.type) {
      case "number": return Object.assign(node, { op: "eq", value: "" });
      case "enum": case "set": return Object.assign(node, { op: "any", value: [] });
      case "bool": return Object.assign(node, { op: "yes" });
      case "choice": return Object.assign(node, { op: "is", value: msOptions(def)[0][0] });
      case "date": return Object.assign(node, { op: "last", value: "7" });
      default: return Object.assign(node, { op: "has", value: "" });
    }
  }

  // A stored value in the shape its field and operator take (a hand-edited or
  // older settings file may hold anything).
  function msFixValue(def, node, fresh) {
    const v = node.value;
    if (def.valid) return def.valid(v) ? v : fresh.value;
    const pair = () => (Array.isArray(v) && v.length === 2 ? v.map((x) => (x == null ? "" : String(x))) : ["", ""]);
    const single = () => (typeof v === "string" || typeof v === "number" ? v : "");
    switch (def.type) {
      case "enum": case "set": return Array.isArray(v) ? v : [];
      case "choice": return msOptions(def).some((o) => String(o[0]) === String(v)) ? v : fresh.value;
      case "bool": return undefined;
      case "number": case "date": return node.op === "between" ? pair() : single();
      default: return single();
    }
  }

  function msDefaultFlow() {
    // speedUnit: "mph" | "km/h", or null to follow the editor's own setting.
    return { input: { kind: null, regions: [] }, datatype: null, filters: [], output: { file: "xlsx", splitRegions: false }, detail: "basic", speedUnit: null };
  }

  // The fields a flow's filters can use.
  function msFieldMap(type) {
    return type.byKey;
  }

  function msCleanNodes(nodes, fields, depth = 0) {
    const out = [];
    for (let n of Array.isArray(nodes) ? nodes : []) {
      if (!n || typeof n !== "object") continue;
      const id = typeof n.id === "string" ? n.id : "n" + (msSeq++).toString(36);
      if (n.group) {
        if (depth < 2) out.push({ id, group: n.group === "none" ? "none" : "any", children: msCleanNodes(n.children, fields, depth + 1) });
        continue;
      }
      let def = fields.get(n.field);
      // A block stored on one direction's own field, from before the two became one block.
      if (def && def.movedTo) { n = { ...n, field: def.movedTo[0], way: def.movedTo[1] }; def = fields.get(n.field); }
      if (!def || def.outputOnly) continue;
      const fresh = msNewNode(def);
      const ops = def.ops || MS_OPS[def.type];
      const op = n.op != null && (!ops || ops.some((o) => o[0] === n.op)) ? n.op : fresh.op;
      const node = { ...fresh, ...n, id, op };
      node.value = msFixValue(def, node, fresh);
      if (def.ways) node.way = MS_WAYS.some((w) => w[0] === n.way) ? n.way : "both";
      out.push(node);
    }
    return out;
  }

  // Bring a stored flow or preset to the current shape (unknown datatypes,
  // fields and deleted regions drop out).
  function msNormalizeFlow(raw) {
    const flow = msDefaultFlow();
    if (!raw || typeof raw !== "object") return flow;
    raw = JSON.parse(JSON.stringify(raw)); // editing the blocks must not edit the stored preset
    const input = raw.input || {};
    const known = new Set(settings.regions.filter((r) => r.region && r.region.coordinates).map((r) => r.id));
    flow.input.regions = [...new Set((Array.isArray(input.regions) ? input.regions : []).filter((id) => known.has(id)))];
    flow.input.kind = input.kind === "csv" ? "csv" : input.kind === "regions" && flow.input.regions.length ? "regions" : null;
    if (MS_TYPES[raw.datatype]) {
      flow.datatype = raw.datatype;
      flow.filters = msCleanNodes(raw.filters, msFieldMap(MS_TYPES[raw.datatype]));
    }
    flow.output.splitRegions = !!(raw.output && raw.output.splitRegions);
    flow.output.file = raw.output && raw.output.file === "csv" ? "csv" : "xlsx";
    flow.detail = raw.detail === "detailed" ? "detailed" : "basic";
    flow.speedUnit = raw.speedUnit === "mph" || raw.speedUnit === "km/h" ? raw.speedUnit : null;
    return flow;
  }

  // The presets that ship with the script: simple starting points.
  const MS_BUILTIN_PRESETS = [
    { id: "builtin:closures", name: "Closures", builtin: true, flow: { datatype: "closure" } },
    { id: "builtin:mapNotes", name: "Map Notes", builtin: true, flow: { datatype: "mapNote" } },
  ];
  function msPresets() {
    return [...MS_BUILTIN_PRESETS, ...settings.scraper.presets];
  }

  // A datatype's first filter block: its simplest filter, ready to fill in.
  function msStarterFilters(typeKey) {
    const type = MS_TYPES[typeKey];
    const def = type && type.fields.find((f) => f.key === type.starter);
    return def ? [msNewNode(def)] : [];
  }

  // --- CSV and zip ----------------------------------------------------------------
  function msCsvCell(v) {
    let s = v == null ? "" : String(v);
    // A text starting with = + - @ runs as a formula in a spreadsheet; a
    // leading apostrophe makes it plain text. Numbers are left alone.
    if (/^[=+\-@\t]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  // CSV text as an array of chunks (a Blob takes them as they are), so a huge
  // scrape never has to exist as one string. The BOM makes Excel read UTF-8.
  function msCsvParts(header, rows) {
    const parts = ["﻿" + header.map(msCsvCell).join(",") + "\r\n"];
    for (let i = 0; i < rows.length; i += 2000) {
      parts.push(rows.slice(i, i + 2000).map((r) => r.map(msCsvCell).join(",") + "\r\n").join(""));
    }
    return parts;
  }

  function msParseCsv(text) {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const rows = [];
    let row = [], cell = "", quoted = false;
    const endCell = () => {
      row.push(/^'[=+\-@\t]/.test(cell) ? cell.slice(1) : cell); // undo msCsvCell's formula guard
      cell = "";
    };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch !== '"') cell += ch;
        else if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else if (ch === '"' && cell === "") quoted = true;
      else if (ch === ",") endCell();
      else if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && text[i + 1] === "\n") i++;
        endCell();
        rows.push(row);
        row = [];
      } else cell += ch;
    }
    if (cell !== "" || row.length) { endCell(); rows.push(row); }
    return rows.filter((r) => r.length > 1 || r[0] !== "");
  }

  const MS_CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();
  // `crc` carries the checksum on from an earlier piece of the same data.
  function msCrc32(bytes, crc = 0) {
    let c = (crc ^ 0xffffffff) >>> 0;
    for (let i = 0; i < bytes.length; i++) c = MS_CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  async function msBlobCrc(blob) {
    let crc = 0;
    const reader = blob.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return crc;
      crc = msCrc32(value, crc);
    }
  }
  // Deflated bytes of a blob, or null where the browser can't (the file is then stored as it is).
  async function msDeflate(blob) {
    if (typeof CompressionStream !== "function") return null;
    try { return await new Response(blob.stream().pipeThrough(new CompressionStream("deflate-raw"))).blob(); } catch (e) { return null; }
  }

  // A zip, [{ name, data: Blob }] -> Blob, without pulling in a zip library:
  // the container of an Excel file and of several CSVs.
  async function msZip(files, type = "application/zip") {
    const enc = new TextEncoder(), local = [], central = [];
    const now = new Date();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name), size = f.data.size, crc = await msBlobCrc(f.data);
      const packed = await msDeflate(f.data);
      const deflated = !!packed && packed.size < size;
      const body = deflated ? packed : f.data;
      const head = new DataView(new ArrayBuffer(30));
      head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true);
      head.setUint16(6, 0x0800, true); // file names are UTF-8
      head.setUint16(8, deflated ? 8 : 0, true);
      head.setUint16(10, time, true); head.setUint16(12, date, true);
      head.setUint32(14, crc, true); head.setUint32(18, body.size, true); head.setUint32(22, size, true);
      head.setUint16(26, name.length, true);
      local.push(head.buffer, name, body);
      const entry = new DataView(new ArrayBuffer(46));
      entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true); entry.setUint16(6, 20, true);
      entry.setUint16(8, 0x0800, true); entry.setUint16(10, deflated ? 8 : 0, true);
      entry.setUint16(12, time, true); entry.setUint16(14, date, true);
      entry.setUint32(16, crc, true); entry.setUint32(20, body.size, true); entry.setUint32(24, size, true);
      entry.setUint16(28, name.length, true); entry.setUint32(42, offset, true);
      central.push(entry.buffer, name);
      offset += 30 + name.length + body.size;
    }
    const centralSize = central.reduce((n, p) => n + p.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
    return new Blob([...local, ...central, end.buffer], { type });
  }

  // The files of a zip by name, each read (and inflated) when asked for.
  function msUnzip(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), dec = new TextDecoder();
    let end = bytes.length - 22;
    while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
    if (end < 0) throw new Error("it isn't a readable Excel file.");
    const files = new Map();
    let at = view.getUint32(end + 16, true);
    for (let left = view.getUint16(end + 10, true); left > 0 && view.getUint32(at, true) === 0x02014b50; left--) {
      const method = view.getUint16(at + 10, true), size = view.getUint32(at + 20, true), start = view.getUint32(at + 42, true);
      const nameLength = view.getUint16(at + 28, true);
      files.set(dec.decode(bytes.subarray(at + 46, at + 46 + nameLength)), async () => {
        const from = start + 30 + view.getUint16(start + 26, true) + view.getUint16(start + 28, true);
        const data = bytes.subarray(from, from + size);
        if (method !== 8) return dec.decode(data);
        return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
      });
      at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    }
    return files;
  }

  // --- Excel -------------------------------------------------------------------
  // A workbook is a zip of XML: one worksheet per table, with a coloured,
  // frozen header row and filter buttons, columns sized to their contents,
  // numbers and dates as real numbers and dates, and the permalink as a link.
  const MS_XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const MS_XLSX_ROWS = 1048575; // rows a sheet holds under its header
  const MS_XLSX_CELL = 32767; // characters a cell holds
  const MS_XLSX_LINK = 255; // characters a HYPERLINK formula's address may have
  const MS_LINK_TEXT = "Open";
  function msXml(text) {
    return String(text).replace(/[^\x09\x0A\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function msColumnLetters(index) {
    let out = "";
    for (let i = index + 1; i > 0; i = Math.floor((i - 1) / 26)) out = String.fromCharCode(65 + ((i - 1) % 26)) + out;
    return out;
  }
  // Excel counts days from 1900 in the sheet's own (local) time.
  const msExcelDate = (ms) => (ms - new Date(ms).getTimezoneOffset() * 60000) / MS_DAY + 25569;
  function msExcelDateText(serial) {
    const d = new Date(Math.round((serial - 25569) * 86400) * 1000), p = (x) => String(x).padStart(2, "0");
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  }
  function msSheetName(name, taken) {
    const base = String(name).replace(/[\[\]:*?\/\\]/g, " ").replace(/\s+/g, " ").replace(/^[' ]+|[' ]+$/g, "").slice(0, 31).trim() || "Sheet";
    let out = base;
    for (let i = 2; taken.has(out.toLowerCase()); i++) out = base.slice(0, 31 - String(i).length - 1) + " " + i;
    taken.add(out.toLowerCase());
    return out;
  }

  // Rows [from, to) of a table as one worksheet, in chunks of XML.
  function msSheetXml(table, from, to) {
    const { header, kinds, rows } = table;
    const letters = header.map((h, i) => msColumnLetters(i));
    const widths = header.map((h) => String(h).length + 3); // room for the filter button
    const text = (ref, v, style) => `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${msXml(String(v).slice(0, MS_XLSX_CELL))}</t></is></c>`;
    const body = [];
    let chunk = "";
    for (let r = from; r < to; r++) {
      const row = rows[r], at = r - from + 2;
      chunk += `<row r="${at}">`;
      for (let c = 0; c < header.length; c++) {
        const v = row[c];
        if (v === "" || v == null) continue;
        const ref = letters[c] + at, kind = kinds[c];
        let length;
        if (kind === "date" && typeof v === "number") { chunk += `<c r="${ref}" s="2"><v>${msExcelDate(v)}</v></c>`; length = 19; }
        else if (kind === "number" && typeof v === "number") { chunk += `<c r="${ref}"><v>${v}</v></c>`; length = String(v).length; }
        else if (kind === "link" && String(v).length <= MS_XLSX_LINK) {
          chunk += `<c r="${ref}" s="3" t="str"><f>HYPERLINK("${msXml(String(v).replace(/"/g, '""'))}","${MS_LINK_TEXT}")</f><v>${MS_LINK_TEXT}</v></c>`;
          length = MS_LINK_TEXT.length;
        } else { chunk += text(ref, v, ""); length = String(v).length; }
        if (length > widths[c]) widths[c] = length;
      }
      chunk += "</row>";
      if (chunk.length > 1 << 20) { body.push(chunk); chunk = ""; }
    }
    body.push(chunk);
    const range = `A1:${letters[header.length - 1]}${to - from + 1}`;
    const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.min(60, w + 2)}" customWidth="1"/>`).join("");
    return [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
        + `<cols>${cols}</cols><sheetData><row r="1" ht="22" customHeight="1">${header.map((h, i) => text(letters[i] + 1, h, ' s="1"')).join("")}</row>`,
      ...body,
      `</sheetData><autoFilter ref="${range}"/><ignoredErrors><ignoredError sqref="${range}" numberStoredAsText="1"/></ignoredErrors></worksheet>`,
    ];
  }

  // [{ name, table }] -> the workbook, one sheet each (more where a table
  // outgrows a sheet). `color` fills the header rows.
  async function msXlsx(sheets, color) {
    const taken = new Set(), parts = [];
    for (const sheet of sheets) {
      const count = Math.max(1, Math.ceil(sheet.table.rows.length / MS_XLSX_ROWS));
      for (let i = 0; i < count; i++) {
        parts.push({
          name: msSheetName(count > 1 ? `${sheet.name} ${i + 1}` : sheet.name, taken),
          xml: msSheetXml(sheet.table, i * MS_XLSX_ROWS, Math.min(sheet.table.rows.length, (i + 1) * MS_XLSX_ROWS)),
        });
      }
    }
    const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const pack = "http://schemas.openxmlformats.org/package/2006";
    const sheetType = "application/vnd.openxmlformats-officedocument.spreadsheetml";
    const fill = "FF" + String(color || "#546e7a").replace("#", "").toUpperCase();
    const files = [
      ["[Content_Types].xml", `${head}<Types xmlns="${pack}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
        + `<Override PartName="/xl/workbook.xml" ContentType="${sheetType}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${sheetType}.styles+xml"/>`
        + parts.map((p, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${sheetType}.worksheet+xml"/>`).join("") + "</Types>"],
      ["_rels/.rels", `${head}<Relationships xmlns="${pack}/relationships"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
      ["xl/workbook.xml", `${head}<workbook xmlns="${main}" xmlns:r="${office}"><sheets>`
        + parts.map((p, i) => `<sheet name="${msXml(p.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") + "</sheets></workbook>"],
      ["xl/_rels/workbook.xml.rels", `${head}<Relationships xmlns="${pack}/relationships">`
        + parts.map((p, i) => `<Relationship Id="rId${i + 1}" Type="${office}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")
        + `<Relationship Id="rId${parts.length + 1}" Type="${office}/styles" Target="styles.xml"/></Relationships>`],
      // Cell styles: 0 plain, 1 header, 2 date and time, 3 link.
      ["xl/styles.xml", `${head}<styleSheet xmlns="${main}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd\\ hh:mm:ss"/></numFmts>`
        + '<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>'
        + '<font><u/><sz val="11"/><color rgb="FF0563C1"/><name val="Calibri"/></font></fonts>'
        + `<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="${fill}"/><bgColor indexed="64"/></patternFill></fill></fills>`
        + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
        + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        + '<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
        + '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf>'
        + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
        + '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
        + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'],
      ...parts.map((p, i) => [`xl/worksheets/sheet${i + 1}.xml`, p.xml]),
    ];
    return msZip(files.map(([name, xml]) => ({ name, data: new Blob(Array.isArray(xml) ? xml : [xml]) })), MS_XLSX_TYPE);
  }

  // An Excel file of an earlier scrape (also after Excel has saved it again)
  // back to { headers, rows } of text, as msParseCsv gives for a CSV. Sheets
  // are read one after another; a column is found by its header, since the
  // sheets of one file needn't share all of them.
  async function msParseXlsx(bytes) {
    const files = msUnzip(bytes);
    const read = async (name) => (files.has(name) ? new DOMParser().parseFromString(await files.get(name)(), "application/xml") : null);
    const all = (node, tag) => [...node.getElementsByTagName(tag)];
    const sharedDoc = await read("xl/sharedStrings.xml");
    const shared = sharedDoc ? all(sharedDoc, "si").map((si) => all(si, "t").filter((t) => t.parentNode.nodeName !== "rPh").map((t) => t.textContent).join("")) : [];
    // Which cell styles show their number as a date.
    const dateStyles = new Set(), styles = await read("xl/styles.xml"), xfs = styles && styles.getElementsByTagName("cellXfs")[0];
    if (xfs) {
      const custom = new Map(all(styles, "numFmt").map((f) => [f.getAttribute("numFmtId"), f.getAttribute("formatCode") || ""]));
      [...xfs.children].forEach((xf, i) => {
        const id = Number(xf.getAttribute("numFmtId")), code = custom.get(String(id));
        if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (code && /[ymdhs]/i.test(code.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, "")))) dateStyles.add(String(i));
      });
    }
    const cellText = (c) => {
      const kind = c.getAttribute("t"), f = c.getElementsByTagName("f")[0], v = c.getElementsByTagName("v")[0];
      const link = f && /^=?HYPERLINK\("((?:[^"]|"")*)"/i.exec(f.textContent);
      if (link) return link[1].replace(/""/g, '"');
      if (kind === "inlineStr") return all(c, "t").map((t) => t.textContent).join("");
      const raw = v ? v.textContent : "";
      if (kind === "s") return shared[Number(raw)] || "";
      if ((!kind || kind === "n") && raw !== "" && dateStyles.has(c.getAttribute("s") || "0")) return msExcelDateText(Number(raw));
      return raw;
    };
    const column = (ref) => { let n = 0; for (const ch of ref) { if (ch < "A" || ch > "Z") break; n = n * 26 + ch.charCodeAt(0) - 64; } return n - 1; };
    const names = [...files.keys()].filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).sort((a, b) => parseInt(a.slice(19), 10) - parseInt(b.slice(19), 10));
    const headers = [], rows = [];
    for (const name of names) {
      const doc = await read(name);
      let place = null; // this sheet's column -> column of `headers`
      for (const row of all(doc, "row")) {
        const cells = [];
        let next = 0;
        for (const c of all(row, "c")) {
          const ref = c.getAttribute("r"), at = ref ? column(ref) : next;
          next = at + 1;
          cells[at] = cellText(c);
        }
        if (!place) {
          place = [];
          for (let i = 0; i < cells.length; i++) {
            const title = cells[i] == null ? "" : cells[i];
            let at = headers.findIndex((h) => msNorm(h) === msNorm(title));
            if (at < 0) at = headers.push(title) - 1;
            place[i] = at;
          }
          continue;
        }
        const out = [];
        for (let i = 0; i < cells.length; i++) if (cells[i] != null && place[i] != null) out[place[i]] = cells[i];
        rows.push(out);
      }
    }
    for (const row of rows) for (let i = 0; i < headers.length; i++) if (row[i] == null) row[i] = "";
    return { headers, rows };
  }

  function msDownload(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = el("a", { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function msFileName(text) {
    return String(text).replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "") || "scrape";
  }

  // --- Values <-> CSV cells ----------------------------------------------------
  function msFmtDate(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return "";
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function msFmt(def, v) {
    if (v == null) return "";
    if (def.format) return def.format(v);
    switch (def.type) {
      case "bool": return v ? "Yes" : "No";
      case "enum": case "choice": return msLabelOf(def, v);
      case "set": return (Array.isArray(v) ? v : [v]).map((x) => msLabelOf(def, x)).join(MS_LIST_SEP);
      case "texts": return (Array.isArray(v) ? v : [v]).filter((x) => x != null && x !== "").join(MS_LIST_SEP);
      case "date": return msFmtDate(v);
      case "number": return Number.isFinite(v) && def.digits != null ? String(+v.toFixed(def.digits)) : String(v);
      default: return String(v);
    }
  }

  // A field's value as its table cell: numbers and dates (epoch ms) stay
  // numbers, so Excel gets real ones; the rest is the text msFmt gives.
  const msColumnKind = (def) => (def.format ? "text" : def.type === "date" ? "date" : def.type === "number" ? "number" : "text");
  function msCell(def, v) {
    if (v == null) return "";
    const kind = msColumnKind(def);
    if (kind === "text") return msFmt(def, v);
    if (!Number.isFinite(Number(v))) return "";
    return kind === "number" && def.digits != null ? +Number(v).toFixed(def.digits) : Number(v);
  }

  // A file cell back to the value a filter tests (the reverse of msFmt).
  function msParseCell(def, text) {
    const s = text == null ? "" : String(text);
    if (def.parse) return def.parse(s);
    if (s === "") return def.type === "set" || def.type === "texts" ? [] : null;
    const code = (label) => {
      const hit = msOptions(def).find((o) => o[1] === label) || msOptions(def).find((o) => msNorm(o[1]) === msNorm(label));
      return hit ? hit[0] : label;
    };
    switch (def.type) {
      case "bool": return /^(yes|true|1)$/i.test(s.trim());
      case "enum": case "choice": return code(s);
      case "set": return s.split(MS_LIST_SEP).map(code);
      case "texts": return s.split(MS_LIST_SEP);
      case "date": { const t = Date.parse(s.replace(" ", "T")); return Number.isNaN(t) ? null : t; }
      case "number": { const n = Number(s); return Number.isNaN(n) ? null : n; }
      default: return s;
    }
  }

  function msWkt(geometry) {
    if (!geometry || !geometry.coordinates) return "";
    const pt = (c) => `${c[0]} ${c[1]}`;
    const ring = (r) => "(" + r.map(pt).join(", ") + ")";
    if (geometry.type === "Point") return `POINT (${pt(geometry.coordinates)})`;
    if (geometry.type === "LineString") return `LINESTRING ${ring(geometry.coordinates)}`;
    if (geometry.type === "Polygon") return `POLYGON (${geometry.coordinates.map(ring).join(", ")})`;
    if (geometry.type === "MultiLineString") return `MULTILINESTRING (${geometry.coordinates.map(ring).join(", ")})`;
    if (geometry.type === "MultiPolygon") return `MULTIPOLYGON (${geometry.coordinates.map((p) => "(" + p.map(ring).join(", ") + ")").join(", ")})`;
    return "";
  }

  // Bounding box of any geometry a datatype can have (geometryBbox + the Multi types).
  function msBbox(geometry) {
    if (geometry && geometry.type === "MultiLineString") {
      const pts = geometry.coordinates.flat();
      return pts.length ? bboxOfRing(pts) : null;
    }
    if (geometry && geometry.type === "MultiPolygon") {
      const pts = geometry.coordinates.flatMap((p) => p[0] || []);
      return pts.length ? bboxOfRing(pts) : null;
    }
    return geometryBbox(geometry);
  }

  function msInRegion(geometry, region) {
    if (geometry && geometry.type === "MultiLineString") return geometry.coordinates.some((line) => region.lineIn(line));
    if (geometry && geometry.type === "MultiPolygon") {
      return geometry.coordinates.some((p) => editGeometryInRegion({ type: "Polygon", coordinates: p }, region));
    }
    return editGeometryInRegion(geometry, region);
  }

  // --- Scrape engine ------------------------------------------------------------
  // What a run needs, worked out once from the flow.
  function msMakeJob(flow) {
    msSpeedChoice = flow.speedUnit;
    const type = MS_TYPES[flow.datatype];
    const fields = msFieldMap(type);
    const used = msUsedFields(flow.filters, fields);
    const detailed = flow.detail === "detailed";
    // Fields marked `extra` cost further requests: read for Detailed output,
    // or when a filter block needs them (always, where they are cheap: `enrichAlways`).
    const extraInFilter = type.fields.some((f) => f.extra && used.has(f.key));
    const extra = !!type.enrich && (detailed || extraInFilter || !!type.enrichAlways);
    return {
      flow, type, fields, used, detailed, extra, extraInFilter,
      test: msCompile(flow.filters, fields),
      columns: type.fields.filter((f) => !f.filterOnly && (detailed || f.basic) && (!f.extra || extra)),
    };
  }

  // A reader over one raw object: get(key) works out a field's value on first
  // use, so objects that fail the filter never pay for their other fields.
  // A field with `from` is worked out from other fields instead of the object.
  function msReader(type, raw, cx) {
    const cache = new Map();
    const get = (key) => {
      if (cache.has(key)) return cache.get(key);
      const def = type.byKey.get(key);
      let v = null;
      try { v = !def ? null : def.from ? def.from(get) : def.get(raw, cx); } catch (e) { v = null; }
      if (v === undefined) v = null;
      cache.set(key, v);
      return v;
    };
    return get;
  }

  // Every raw attribute as text, for Detailed output ("raw:<name>" columns).
  function msRawColumns(raw) {
    const out = {};
    for (const [k, v] of Object.entries(raw || {})) {
      if (k === "geometry" || k[0] === "_" || v == null || typeof v === "function") continue;
      const s = typeof v === "object" ? JSON.stringify(v) : String(v);
      if (s !== "" && s !== "[]" && s !== "{}") out[k] = s;
    }
    return out;
  }

  function msRecord(job, raw, cx, get) {
    const type = job.type;
    const geometry = type.geometry(raw, cx);
    const box = msBbox(geometry);
    const center = box ? centroidOfBbox(box) : null;
    const rec = {
      id: String(type.id(raw)),
      uid: String(type.uid ? type.uid(raw) : type.id(raw)),
      cells: job.columns.map((def) => msCell(def, get(def.key))),
      lat: center ? +center.lat.toFixed(6) : "",
      lon: center ? +center.lon.toFixed(6) : "",
      link: type.link ? type.link(raw, box, cx) : "",
      regions: [],
    };
    if (job.detailed) {
      rec.wkt = msWkt(geometry);
      rec.raw = msRawColumns(type.rawOf ? type.rawOf(raw) : raw);
    }
    return rec;
  }

  // Scrape one region: every pass of the datatype, each object deduped across
  // tiles, tested against the region outline and then the filter blocks.
  // Returns the matching records, or null when stopped.
  async function msScrapeRegion(job, prof, passes, api) {
    const type = job.type;
    const region = indexPolygon(prof.region.coordinates);
    const seen = new Set(), records = [], held = [];
    let pass = null;
    const collector = {
      collect(reply, tile, users) {
        const cx = { users, region, tile, reply, job, pass, ...(pass.context ? pass.context(reply, users) : null) };
        for (const raw of pass.items(reply, cx)) {
          if (!raw) continue;
          if (type.id(raw) == null) continue;
          // `uid` tells apart kinds whose ids may coincide (the two kinds of Map Suggestion).
          const key = String(type.uid ? type.uid(raw) : type.id(raw));
          if (seen.has(key)) continue;
          seen.add(key);
          // Tested even in a tile wholly inside the region: replies reach a
          // little past their box, and a hazard or junction box comes with
          // its segment wherever it sits.
          if (!msInRegion(type.geometry(raw, cx), region)) continue;
          if (job.extra) {
            // Held for the extra requests. Unless a filter block reads an extra
            // field, the filter runs now, so only matches are looked up.
            if (!job.extraInFilter && !job.test(msReader(type, raw, cx))) continue;
            held.push({ raw, cx: type.keep ? type.keep(cx) : cx });
            continue;
          }
          const get = msReader(type, raw, cx);
          if (!job.test(get)) continue;
          records.push(msRecord(job, raw, cx, get));
          scrapeState.found = scrapeState.foundBefore + records.length;
        }
      },
    };
    for (pass of passes) {
      scrapeState.label = pass.label;
      scrapeState.tilesPending -= pass.tiles.length;
      if (!await runPass(pass, [collector], api, scrapeState)) return null;
    }
    if (job.extra) {
      scrapeState.phase = "details";
      const extras = await type.enrich(held, api, job, region);
      if (!scrapeState.running) return null;
      for (const item of held) {
        const cx = { ...item.cx, extras };
        const get = msReader(type, item.raw, cx);
        if (!job.extraInFilter || job.test(get)) records.push(msRecord(job, item.raw, cx, get));
      }
      scrapeState.phase = "";
      scrapeState.found = scrapeState.foundBefore + records.length;
    }
    return records;
  }

  // The requests a flow's scrape makes, per region: [{ prof, passes }].
  function msPlan(flow) {
    const type = MS_TYPES[flow.datatype];
    if (!type || flow.input.kind !== "regions") return [];
    const job = msMakeJob(flow);
    return flow.input.regions
      .map((id) => settings.regions.find((r) => r.id === id))
      .filter((r) => r && r.region && r.region.coordinates)
      .map((prof) => ({ prof, passes: type.passes(prof, job) }));
  }

  // Where a field's column is in a CSV's headers (-1 when it has none). A
  // header may name another unit than the editor is on now ("(km/h)").
  function msCsvColumn(headers, def) {
    const want = msNorm(msHeader(def)), label = msNorm(def.label);
    let at = headers.findIndex((h) => msNorm(h) === want);
    if (at < 0 && def.unit) at = headers.findIndex((h) => msNorm(h).startsWith(label + " ("));
    return at;
  }

  // Does a CSV lack the column(s) a field reads?
  function msCsvMissing(headers, type, def) {
    if (def.needs) return def.needs.some((key) => msCsvColumn(headers, type.byKey.get(key)) < 0);
    return msCsvColumn(headers, def) < 0;
  }

  // Rows of a previous scrape's CSV that pass the filter blocks.
  function msFilterCsv(job, csv) {
    const type = job.type;
    const fieldAt = new Map(type.fields.filter((def) => !def.from).map((def) => [def.key, msCsvColumn(csv.headers, def)]));
    const test = msCompile(job.flow.filters, job.fields, new Set(type.fields.filter((def) => msCsvMissing(csv.headers, type, def)).map((def) => def.key)));
    // A speed column written in the other unit is read in this flow's unit.
    const toUnit = new Map();
    for (const def of type.fields) {
      const unit = def.speed && fieldAt.get(def.key) >= 0 ? /\((mph|km\/h)\)\s*$/i.exec(csv.headers[fieldAt.get(def.key)]) : null;
      if (unit && unit[1].toLowerCase() !== msSpeedUnit()) toUnit.set(def.key, msSpeedUnit() === "mph" ? (x) => Math.round(x / 1.609344) : (x) => Math.round(x * 1.609344));
    }
    const out = [];
    for (const cells of csv.rows) {
      const cache = new Map();
      const get = (key) => {
        if (cache.has(key)) return cache.get(key);
        const def = job.fields.get(key);
        let v = null;
        if (def && def.from) v = def.from(get);
        else if (def && fieldAt.get(key) >= 0) {
          v = msParseCell(def, cells[fieldAt.get(key)]);
          if (typeof v === "number" && toUnit.has(key)) v = toUnit.get(key)(v);
        }
        cache.set(key, v);
        return v;
      };
      if (test(get)) out.push(cells);
    }
    return out;
  }

  // Records -> a table: { header, kinds, rows }, where `kinds` says per column
  // what its cells are ("text", "number", "date" as epoch ms, "link").
  // `regionColumn` adds which region(s) each row came from (several regions
  // in one table).
  function msTable(job, records, regionColumn) {
    // The permalink sits up front, where it's at hand on every row.
    const header = ["Datatype", "ID", "Permalink", ...job.columns.map(msHeader), "Latitude", "Longitude"];
    const kinds = ["text", "text", "link", ...job.columns.map(msColumnKind), "number", "number"];
    if (regionColumn) { header.push("Region"); kinds.push("text"); }
    let rawKeys = [];
    if (job.detailed) {
      header.push("Geometry (WKT)");
      const keys = new Set();
      for (const r of records) for (const k of Object.keys(r.raw || {})) keys.add(k);
      rawKeys = [...keys].sort();
      for (const k of rawKeys) header.push("raw:" + k);
      while (kinds.length < header.length) kinds.push("text");
    }
    const rows = records.map((r) => {
      const row = [job.type.label, r.id, r.link, ...r.cells, r.lat, r.lon];
      if (regionColumn) row.push(r.regions.join(MS_LIST_SEP));
      if (job.detailed) {
        row.push(r.wkt);
        for (const k of rawKeys) row.push(r.raw[k] == null ? "" : r.raw[k]);
      }
      return row;
    });
    return { header, kinds, rows };
  }

  // The rows kept from an earlier scrape's file as a table: each column typed
  // again by the field it belongs to, so the output is formatted like a scrape's.
  function msFileTable(job, csv, rows) {
    const fieldAt = new Map();
    for (const def of job.type.fields) if (!def.from) fieldAt.set(msCsvColumn(csv.headers, def), def);
    const kinds = csv.headers.map((h, i) => {
      const name = msNorm(h);
      if (name === "permalink") return "link";
      if (["latitude", "longitude", "lat", "lon"].includes(name)) return "number";
      return fieldAt.has(i) ? msColumnKind(fieldAt.get(i)) : "text";
    });
    const typed = (kind, text) => {
      if (text === "" || kind === "text" || kind === "link") return text;
      const value = kind === "date" ? Date.parse(String(text).replace(" ", "T")) : Number(text);
      return Number.isFinite(value) ? value : text;
    };
    return { header: csv.headers, kinds, rows: rows.map((r) => r.map((cell, i) => typed(kinds[i], cell))) };
  }

  // A table as a CSV file: dates as local date and time.
  function msCsvBlob(table) {
    const dates = table.kinds.map((k, i) => (k === "date" ? i : -1)).filter((i) => i >= 0);
    const rows = !dates.length ? table.rows : table.rows.map((r) => {
      const out = r.slice();
      for (const i of dates) if (typeof out[i] === "number") out[i] = msFmtDate(out[i]);
      return out;
    });
    return new Blob(msCsvParts(table.header, rows), { type: "text/csv;charset=utf-8" });
  }

  function msStamp() {
    const d = new Date(), p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }

  // Run a flow to the end: scrape (or filter the earlier file), build the file
  // and download it. `csv` is the parsed file when the input is a file.
  async function runScrape(flow, csv) {
    if (scrapeState.active) return;
    if (scanState.running) { setStatus("A scan is running; start the scrape when it finishes."); return; }
    if (optimizeState.running) { setStatus("Optimization is running; start the scrape when it finishes."); return; }
    const type = MS_TYPES[flow.datatype];
    if (!type) return;
    // How the run ended: shown in the status line now and kept on the
    // Utilities tab, since the status line moves on after a few seconds.
    const finish = (text) => { scrapeState.last = { text, at: Date.now() }; setStatus(text); };
    Object.assign(scrapeState, {
      running: true, active: true, startTime: Date.now(), tilesDone: 0, tilesTotal: 0, tilesPending: 0,
      label: "", regionName: "", found: 0, foundBefore: 0, phase: "",
    });
    const api = createApiClient(() => !scrapeState.running);
    scrapeState.api = api;
    statusOverride = null; // an earlier message would hide this run's progress
    refreshUI();
    try {
      const job = msMakeJob(flow);
      const base = `wme-scrape-${msFileName(type.plural.toLowerCase())}`;
      // Tables -> the file in the flow's format, downloaded: an Excel
      // workbook with a sheet per table, or a CSV (a zip of them for several).
      // False when the run was stopped meanwhile.
      const save = async (sheets, tag = "") => {
        let blob, ext = flow.output.file === "csv" ? "csv" : "xlsx";
        if (ext === "xlsx") blob = await msXlsx(sheets, type.color);
        else if (sheets.length === 1) blob = msCsvBlob(sheets[0].table);
        else {
          const files = [], taken = new Set();
          for (const sheet of sheets) {
            let name = msFileName(sheet.name), i = 1;
            while (taken.has(name.toLowerCase())) name = `${msFileName(sheet.name)}-${++i}`;
            taken.add(name.toLowerCase());
            files.push({ name: `${name}.csv`, data: msCsvBlob(sheet.table) });
          }
          blob = await msZip(files);
          ext = "zip";
        }
        if (!scrapeState.running) return false;
        msDownload(blob, `${base}${tag}-${msStamp()}.${ext}`);
        return true;
      };
      if (flow.input.kind === "csv") {
        const rows = msFilterCsv(job, csv);
        if (!rows.length) { finish(`Scrape complete: no ${type.plural} in ${csv.name} matched.`); return; }
        if (!await save([{ name: type.plural, table: msFileTable(job, csv, rows) }], "-filtered")) { finish("Scrape stopped. Nothing was downloaded."); return; }
        finish(`Scrape complete: ${rows.length} of ${csv.rows.length} ${type.plural} matched. File downloaded.`);
        return;
      }

      await refreshWmeInfo();
      const plan = msPlan(flow);
      if (!plan.length) { finish("Scrape not started: no region with a scan area is selected."); return; }
      scrapeState.tilesPending = plan.reduce((n, p) => n + p.passes.reduce((m, pass) => m + pass.tiles.length, 0), 0);
      const results = []; // [{ name, records }]
      for (const { prof, passes } of plan) {
        scrapeState.regionName = plan.length > 1 ? regionLabel(prof) : "";
        scrapeState.foundBefore = scrapeState.found;
        const records = await msScrapeRegion(job, prof, passes, api);
        if (!records) { finish("Scrape stopped. Nothing was downloaded."); return; }
        results.push({ name: regionLabel(prof), records });
      }
      scrapeState.phase = "writing";
      renderStatus();
      await yieldToPage();

      let total = results.reduce((n, r) => n + r.records.length, 0);
      if (!total) { finish(`Scrape complete: no ${type.plural} matched. Nothing to download.`); return; }
      let sheets;
      if (results.length > 1 && flow.output.splitRegions) {
        sheets = results.map((r) => ({ name: r.name, table: msTable(job, r.records, false) }));
      } else {
        // One file: an object inside several (overlapping) regions is listed once.
        const byId = new Map();
        for (const r of results) {
          for (const rec of r.records) {
            const first = byId.get(rec.uid);
            if (first) first.regions.push(r.name);
            else { rec.regions = [r.name]; byId.set(rec.uid, rec); }
          }
        }
        total = byId.size;
        sheets = [{ name: type.plural, table: msTable(job, [...byId.values()], results.length > 1) }];
      }
      if (!await save(sheets)) { finish("Scrape stopped. Nothing was downloaded."); return; }
      finish(`Scrape complete: ${total} ${total === 1 ? type.label : type.plural} in ${fmtDuration(Date.now() - scrapeState.startTime)}. File downloaded.`);
    } catch (e) {
      if (e && e.stopped) finish("Scrape stopped. Nothing was downloaded.");
      else {
        console.error("[WME Auto Scan] scrape failed", e);
        // The API client words its errors for scans.
        finish("Scrape failed: " + String((e && e.message) || e).replace(/ ?Scan stopped; baseline was not updated\./, ""));
      }
    } finally {
      api.abort();
      scrapeState.api = null;
      scrapeState.running = false;
      scrapeState.active = false;
      scrapeState.phase = "";
      refreshUI();
    }
  }

  function stopScrape() {
    scrapeState.running = false;
    if (scrapeState.api) scrapeState.api.abort();
  }

  // "Segments (12/340)", for the status line and the map status bar.
  function scrapeProgressLabel() {
    const type = MS_TYPES[msRunning.datatype];
    const what = (scrapeState.regionName ? scrapeState.regionName + " · " : "") + (type ? type.plural : "map data");
    if (scrapeState.phase === "writing") return `${what}: writing file`;
    if (scrapeState.phase === "details") return `${what}: reading details`;
    return `${what} (${scrapeState.tilesDone}/${scrapeState.tilesTotal + scrapeState.tilesPending})`;
  }
  const msRunning = { datatype: null }; // what the running scrape reads (for its labels)

  // --- Popup --------------------------------------------------------------------
  // Covers most of the page: presets and detail on the left, then the four
  // columns of blocks, with Go at the bottom right. Columns are re-rendered
  // whenever the flow's structure changes; typing inside a block only saves.
  const msUI = { root: null, flow: null, csv: null, cols: null, side: null, note: null, go: null, pop: null, popAnchor: null, swallowClick: false, renaming: null };

  function openMapScraper() {
    if (msUI.root || scrapeState.active) return;
    msUI.flow = msNormalizeFlow(settings.scraper.flow);
    msUI.csv = null;
    // Files aren't kept between visits: a flow saved on a CSV starts without one.
    if (msUI.flow.input.kind === "csv") msUI.flow.input.kind = null;
    msUI.renaming = null;
    msUI.cols = {};
    const col = (id, title) => {
      msUI.cols[id] = el("div", { class: "was-ms-col-body" });
      return el("div", { class: "was-ms-col" }, [el("h3", { text: title }), msUI.cols[id]]);
    };
    msUI.side = el("div", { class: "was-ms-side" });
    msUI.note = el("div", { class: "was-ms-note" });
    msUI.go = el("button", { class: "was-ms-go", text: "Go", onclick: msGo });
    const modal = el("div", { class: "was-ms-modal", role: "dialog", "aria-label": "Map Scraping", tabindex: "-1" }, [
      el("div", { class: "was-ms-head" }, [
        el("h2", { text: "Map Scraping" }),
        el("button", { class: "was-ms-close", text: "×", title: "Close (your blocks are kept)", onclick: closeMapScraper }),
      ]),
      el("div", { class: "was-ms-body" }, [
        msUI.side,
        el("div", { class: "was-ms-flow" }, [col("input", "Input"), col("datatype", "Datatype"), col("filter", "Filter"), col("output", "Output")]),
      ]),
      el("div", { class: "was-ms-foot" }, [msUI.note, msUI.go]),
    ]);
    msUI.root = el("div", { class: "was-ms-overlay" }, [modal]);
    // Close an open dropdown on any click outside it; a click on the overlay
    // itself closes the popup.
    msUI.root.addEventListener("mousedown", (e) => {
      msUI.swallowClick = false;
      if (msUI.pop && !msUI.pop.contains(e.target)) {
        // A click on the dropdown's own button closes it instead of reopening it.
        msUI.swallowClick = !!(msUI.popAnchor && msUI.popAnchor.contains(e.target));
        msClosePop();
      } else if (e.target === msUI.root) closeMapScraper();
    }, true);
    // Keep typing away from WME's keyboard shortcuts.
    for (const type of ["keydown", "keyup", "keypress"]) {
      msUI.root.addEventListener(type, (e) => {
        e.stopPropagation();
        if (type === "keydown" && e.key === "Escape") { if (msUI.pop) msClosePop(); else closeMapScraper(); }
      });
    }
    document.body.appendChild(msUI.root);
    msRender();
    modal.focus();
  }

  function closeMapScraper() {
    if (!msUI.root) return;
    msClosePop();
    msUI.root.remove();
    msUI.root = null;
    msUI.csv = null;
  }

  function msSave() {
    settings.scraper.flow = JSON.parse(JSON.stringify(msUI.flow));
    saveSettings();
  }
  function msUpdate() { msSave(); msRender(); } // the blocks themselves changed
  function msTouch() { msSave(); msRenderFoot(); } // a value inside a block changed

  function msClosePop() {
    if (!msUI.pop) return;
    msUI.pop.remove();
    msUI.pop = null;
    msUI.popAnchor = null;
  }

  // A dropdown panel under (or above) its button.
  function msPop(anchor, content) {
    if (msUI.swallowClick) { msUI.swallowClick = false; return null; }
    msClosePop();
    const pop = el("div", { class: "was-ms-pop" }, [content]);
    msUI.root.appendChild(pop);
    const a = anchor.getBoundingClientRect(), p = pop.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(a.left, window.innerWidth - p.width - 8)) + "px";
    pop.style.top = (a.bottom + 4 + p.height > window.innerHeight - 8 ? Math.max(8, a.top - p.height - 4) : a.bottom + 4) + "px";
    msUI.pop = pop;
    msUI.popAnchor = anchor;
    return pop;
  }

  function msRender() {
    if (!msUI.root) return;
    msClosePop();
    msSpeedChoice = msUI.flow.speedUnit;
    msRenderSide();
    msRenderInput();
    msRenderDatatype();
    msRenderFilter();
    msRenderOutput();
    msRenderFoot();
  }

  // --- Block building bits ------------------------------------------------------
  function msBlock(color, children, extraClass) {
    const closable = children.some((c) => c.classList && c.classList.contains("was-ms-x"));
    return el("div", { class: "was-ms-block" + (closable ? " was-ms-closable" : "") + (extraClass ? " " + extraClass : ""), style: `--c:${color}` }, children);
  }
  function msWord(text) {
    return el("span", { class: "was-ms-word", text });
  }
  function msRemove(title, onclick) {
    return el("button", { class: "was-ms-x", text: "×", title, onclick });
  }
  function msSelect(options, value, onChange) {
    const select = el("select");
    for (const [v, label, disabled] of options) {
      const o = el("option", { value: String(v), text: label });
      if (disabled) o.disabled = true;
      select.appendChild(o);
    }
    select.value = String(value);
    select.addEventListener("change", () => onChange(select.value));
    return select;
  }
  function msInput(type, value, onInput, props = {}) {
    const input = el("input", { type, ...props });
    input.value = value == null ? "" : String(value);
    input.addEventListener("input", () => onInput(input.value));
    return input;
  }
  // A big option button (the unpicked state of the Input and Datatype columns).
  function msChoice(label, color, onclick, hint) {
    const b = el("button", { class: "was-ms-block was-ms-choice", style: `--c:${color}`, onclick }, [msWord(label)]);
    if (hint) b.title = hint;
    return b;
  }
  function msAddButton(label, onclick) {
    return el("button", { class: "was-ms-add", text: "+ " + label, onclick });
  }
  function msHint(text) {
    return el("div", { class: "was-ms-hint", text });
  }

  // A pill that opens a checklist: pick any number of a field's options.
  function msMultiPill(def, node) {
    const options = msOptions(def);
    const picked = () => (Array.isArray(node.value) ? node.value.map(String) : []);
    const summary = () => {
      const p = picked();
      if (!p.length) return "Any";
      if (p.length <= 2) return p.map((c) => msLabelOf(def, c)).join(", ");
      return `${p.length} selected`;
    };
    const pill = el("button", { class: "was-ms-pill", text: summary() });
    pill.addEventListener("click", () => {
      const list = el("div", { class: "was-ms-checks" });
      const rows = [];
      for (const [code, label] of options) {
        const cb = el("input", { type: "checkbox" });
        cb.checked = picked().includes(String(code));
        cb.addEventListener("change", () => {
          const now = new Set(picked());
          if (cb.checked) now.add(String(code)); else now.delete(String(code));
          node.value = options.map((o) => o[0]).filter((c) => now.has(String(c)));
          pill.textContent = summary();
          msTouch();
        });
        const row = el("label", { class: "was-ms-check" }, [cb, el("span", { text: label })]);
        rows.push({ row, cb, text: msNorm(label) });
        list.appendChild(row);
      }
      const panel = el("div", { class: "was-ms-menu" });
      if (options.length > 8) {
        const search = el("input", { type: "text", placeholder: "Search…" });
        search.addEventListener("input", () => {
          const q = msNorm(search.value);
          for (const r of rows) r.row.style.display = r.text.includes(q) ? "" : "none";
        });
        panel.appendChild(search);
        setTimeout(() => search.focus(), 0);
      }
      const setAll = (on) => {
        for (const r of rows) if (r.row.style.display !== "none") r.cb.checked = on; // only what the search shows
        node.value = options.filter((o, i) => rows[i].cb.checked).map((o) => o[0]);
        pill.textContent = summary();
        msTouch();
      };
      panel.appendChild(el("div", { class: "was-ms-menu-tools" }, [
        el("button", { text: "All", onclick: () => setAll(true) }),
        el("button", { text: "None", onclick: () => setAll(false) }),
      ]));
      panel.appendChild(list);
      msPop(pill, panel);
    });
    return pill;
  }

  // --- Left panel: presets, output detail and speed unit -----------------------
  function msRenderSide() {
    const flow = msUI.flow, kids = [];
    kids.push(el("h3", { text: "Presets" }));
    const list = el("div", { class: "was-ms-presets" });
    for (const p of msPresets()) {
      const row = el("div", { class: "was-ms-preset" });
      if (msUI.renaming === p.id) {
        const input = el("input", { type: "text", maxlength: "40" });
        input.value = p.name;
        const done = (keep) => {
          if (msUI.renaming !== p.id) return;
          msUI.renaming = null;
          if (keep && input.value.trim()) { p.name = input.value.trim(); saveSettings(); }
          msRenderSide();
        };
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") done(true); else if (e.key === "Escape") { e.stopPropagation(); done(false); } });
        input.addEventListener("blur", () => done(true));
        row.appendChild(input);
        setTimeout(() => { input.focus(); input.select(); }, 0);
      } else {
        row.appendChild(el("button", { class: "was-ms-preset-name", text: p.name, title: "Load this preset", onclick: () => msLoadPreset(p) }));
        if (!p.builtin) {
          row.appendChild(el("button", { class: "was-ms-icon", text: "✎", title: "Rename", onclick: () => { msUI.renaming = p.id; msRenderSide(); } }));
          row.appendChild(el("button", { class: "was-ms-icon", text: "×", title: "Delete this preset", onclick: () => {
            settings.scraper.presets = settings.scraper.presets.filter((x) => x.id !== p.id);
            saveSettings();
            msRenderSide();
          } }));
        }
      }
      list.appendChild(row);
    }
    kids.push(list);
    const save = msAddButton("Save current as preset", msSavePreset);
    if (!flow.datatype) { save.disabled = true; save.title = "Pick a datatype first."; }
    kids.push(save);

    kids.push(el("h3", { text: "Output Detail" }));
    const detail = el("div", { class: "was-ms-detail" });
    for (const [value, name, help] of [["basic", "Basic", "Key attributes"], ["detailed", "Detailed", "Everything. May take longer."]]) {
      const radio = el("input", { type: "radio", name: "was-ms-detail" });
      radio.checked = flow.detail === value;
      radio.addEventListener("change", () => { flow.detail = value; msUpdate(); });
      detail.appendChild(el("label", { class: "was-ms-radio" + (flow.detail === value ? " on" : "") }, [radio, el("span", {}, [el("b", { text: name }), el("small", { text: help })])]));
    }
    kids.push(detail);

    // Speeds in the filter blocks and the CSV; follows the editor until picked.
    kids.push(el("h3", { text: "Speed Unit" }));
    const units = el("div", { class: "was-ms-units" });
    for (const unit of ["km/h", "mph"]) {
      units.appendChild(el("button", { class: "was-ms-unit" + (msSpeedUnit() === unit ? " on" : ""), text: unit, onclick: () => { flow.speedUnit = unit; msUpdate(); } }));
    }
    kids.push(units);
    msUI.side.replaceChildren(...kids);
  }

  function msSavePreset() {
    const flow = msUI.flow;
    if (!flow.datatype) return;
    const base = MS_TYPES[flow.datatype].plural;
    const taken = new Set(msPresets().map((p) => p.name));
    let name = base, n = 1;
    while (taken.has(name)) name = `${base} (${++n})`;
    const preset = { id: "p" + Date.now().toString(36) + (msSeq++).toString(36), name, flow: JSON.parse(JSON.stringify(flow)) };
    // A CSV can't be stored; the preset keeps the rest.
    if (preset.flow.input.kind === "csv") preset.flow.input = { kind: null, regions: [] };
    settings.scraper.presets.push(preset);
    saveSettings();
    msUI.renaming = preset.id; // straight into naming it
    msRenderSide();
  }

  // A preset replaces the blocks. Its regions are used when they still exist;
  // otherwise (and for the built-in presets) the current input stays.
  function msLoadPreset(preset) {
    const loaded = msNormalizeFlow(preset.flow);
    const current = msUI.flow;
    if (current.input.kind === "csv") {
      // The CSV decides the datatype; a preset for another one doesn't apply.
      if (loaded.datatype !== current.datatype) { msUI.note.textContent = `That preset is for another datatype than ${msUI.csv ? msUI.csv.name : "the file"}.`; return; }
      loaded.input = current.input;
    } else if (!loaded.input.kind) loaded.input = current.input;
    if (loaded.datatype && !loaded.filters.length && !(preset.flow.filters || []).length) loaded.filters = msStarterFilters(loaded.datatype);
    msUI.flow = loaded;
    msUpdate();
  }

  // --- Input column -------------------------------------------------------------
  function msUsableRegions() {
    return settings.regions.filter((r) => r.region && r.region.coordinates);
  }

  function msRenderInput() {
    const flow = msUI.flow, input = flow.input, kids = [];
    const usable = msUsableRegions();
    if (!input.kind) {
      const scan = msChoice("Scan a region", MS_COLORS.input, () => {
        const sel = selectedRegion();
        input.kind = "regions";
        input.regions = [(usable.find((r) => r.id === sel.id) || usable[0]).id];
        msUpdate();
      });
      if (!usable.length) { scan.disabled = true; scan.title = "No region has a scan area yet. Add one on the Regions tab."; }
      kids.push(scan);
      kids.push(msChoice("Filter a previous scrape", MS_COLORS.input, msPickCsv, "Filter the Excel or CSV file of an earlier scrape"));
      if (!usable.length) kids.push(msHint("No region has a scan area yet. Add one on the Regions tab."));
    } else if (input.kind === "regions") {
      input.regions.forEach((id, i) => {
        const options = usable.filter((r) => r.id === id || !input.regions.includes(r.id)).map((r) => [r.id, regionLabel(r)]);
        const select = msSelect(options, id, (v) => { input.regions[i] = v; msUpdate(); });
        kids.push(msBlock(MS_COLORS.input, [msWord("Scan region"), select, msRemove("Remove this region", () => {
          input.regions.splice(i, 1);
          if (!input.regions.length) input.kind = null;
          msUpdate();
        })]));
      });
      if (input.regions.length < usable.length) {
        kids.push(msAddButton("Add region", () => {
          input.regions.push(usable.find((r) => !input.regions.includes(r.id)).id);
          msUpdate();
        }));
      }
    } else {
      const csv = msUI.csv;
      kids.push(msBlock(MS_COLORS.input, [
        msWord("Filter file"),
        el("span", { class: "was-ms-value", text: csv ? csv.name : "no file", title: csv ? csv.name : "" }),
        msRemove("Remove this file", () => { msUI.csv = null; input.kind = null; msUpdate(); }),
      ]));
      if (csv) kids.push(msHint(`${csv.rows.length.toLocaleString()} rows`));
    }
    msUI.cols.input.replaceChildren(...kids);
  }

  // Choose the Excel or CSV file of an earlier scrape. Its Datatype column decides (and
  // locks) the datatype; filters then test its columns.
  function msPickCsv() {
    const file = el("input", { type: "file", accept: ".xlsx,.csv,text/csv," + MS_XLSX_TYPE, style: "display:none" });
    file.addEventListener("change", async () => {
      const f = file.files && file.files[0];
      file.remove();
      if (!f || !msUI.root) return;
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        let headers, rows;
        if (bytes[0] === 0x50 && bytes[1] === 0x4b) ({ headers, rows } = await msParseXlsx(bytes)); // "PK": a zip, so Excel
        else { rows = msParseCsv(new TextDecoder().decode(bytes)); headers = rows.shift() || []; }
        const at = headers.findIndex((h) => msNorm(h) === "datatype");
        const label = at >= 0 && rows.length ? msNorm(rows[0][at]) : "";
        const typeKey = Object.keys(MS_TYPES).find((k) => msNorm(MS_TYPES[k].label) === label);
        if (!typeKey) throw new Error(rows.length ? "it isn't a Map Scraping file (no Datatype column)." : "it has no rows.");
        const flow = msUI.flow;
        msUI.csv = { name: f.name, headers, rows };
        flow.input = { kind: "csv", regions: [] };
        if (flow.datatype !== typeKey) { flow.datatype = typeKey; flow.filters = msStarterFilters(typeKey); }
        msUpdate();
      } catch (e) {
        msUI.note.textContent = `Couldn't use ${f.name}: ${e.message}`;
      }
    });
    msUI.root.appendChild(file);
    file.click();
  }

  // --- Datatype column ----------------------------------------------------------
  // Picking, changing or removing the datatype wipes the filter column: the
  // filters belong to the datatype.
  function msSetDatatype(key) {
    msUI.flow.datatype = key;
    msUI.flow.filters = key ? msStarterFilters(key) : [];
    msUpdate();
  }

  function msRenderDatatype() {
    const flow = msUI.flow, kids = [];
    const type = MS_TYPES[flow.datatype];
    if (!type) {
      for (const [key, t] of Object.entries(MS_TYPES)) kids.push(msChoice(t.label, t.color, () => msSetDatatype(key), t.hint));
    } else {
      const parts = [msWord("Scrape"), el("span", { class: "was-ms-value", text: type.plural })];
      if (flow.input.kind !== "csv") parts.push(msRemove("Change datatype (clears the filters)", () => msSetDatatype(null)));
      kids.push(msBlock(type.color, parts));
      if (flow.input.kind === "csv") kids.push(msHint("Set by the file."));
      else if (type.note) kids.push(msHint(type.note));
    }
    msUI.cols.datatype.replaceChildren(...kids);
  }

  // --- Filter column ------------------------------------------------------------
  // The fields the add menu offers: all of the datatype's, or for a CSV only
  // the ones it has a column for.
  function msAvailable(type) {
    const csv = msUI.flow.input.kind === "csv" ? msUI.csv : null;
    return type.fields.map((def) => ({ def, missing: !!csv && msCsvMissing(csv.headers, type, def) }));
  }

  function msRenderFilter() {
    const flow = msUI.flow, type = MS_TYPES[flow.datatype];
    if (!type) { msUI.cols.filter.replaceChildren(msHint("Pick a datatype to add filters.")); return; }
    msUI.cols.filter.replaceChildren(...msNodeList(flow.filters, type, 0));
  }

  function msNodeList(list, type, depth) {
    const kids = list.map((node) => (node.group ? msGroupBlock(node, list, type, depth) : msFilterBlock(node, list, type)));
    const add = msAddButton("Add filter", () => msOpenAddMenu(add, list, type, depth));
    kids.push(add);
    return kids;
  }

  // "Any of these" / "None of these": a block holding blocks.
  function msGroupBlock(node, list, type, depth) {
    const head = el("div", { class: "was-ms-group-head" }, [
      msSelect([["any", "Any of these"], ["none", "None of these"]], node.group, (v) => { node.group = v; msTouch(); }),
      msRemove("Remove this group", () => { list.splice(list.indexOf(node), 1); msUpdate(); }),
    ]);
    return el("div", { class: "was-ms-group", style: `--c:${MS_COLORS.group}` }, [head, el("div", { class: "was-ms-group-body" }, msNodeList(node.children, type, depth + 1))]);
  }

  // What a block's empty box asks for: the field's own `hint`, else its kind of value.
  function msPlaceholder(def, node) {
    if (node.op === "re") return "Regex";
    return def.hint || (def.type === "number" ? "Number" : "Text");
  }

  function msFilterBlock(node, list, type) {
    const def = type.byKey.get(node.field);
    const parts = [msWord(def.label)];
    const csv = msUI.flow.input.kind === "csv" ? msUI.csv : null;
    const reblock = () => msUpdate();
    if (def.ways) parts.push(msSelect(MS_WAYS, node.way || "both", (v) => { node.way = v; msTouch(); }));

    if (def.editor) def.editor(node, parts, msTouch, reblock);
    else if (def.type === "bool") parts.push(msSelect(MS_OPS.bool, node.op, (v) => { node.op = v; msTouch(); }));
    else if (def.type === "choice") parts.push(msSelect(msOptions(def), node.value, (v) => { node.value = v; msTouch(); }));
    else {
      const ops = def.ops || MS_OPS[def.type];
      parts.push(msSelect(ops, node.op, (v) => {
        const was = node.op;
        node.op = v;
        // Switching to or from a two-value or no-value operator changes the inputs.
        const shape = (op) => (MS_NO_VALUE.has(op) ? 0 : op === "between" ? 2 : op === "last" || op === "older" ? 3 : 1);
        if (shape(was) === shape(v) && (was === "re") !== (v === "re")) reblock(); // the box's hint changes
        else if (shape(was) !== shape(v)) { node.value = shape(v) === 2 ? ["", ""] : shape(v) === 3 ? "7" : def.type === "enum" || def.type === "set" ? node.value : ""; reblock(); }
        else msTouch();
      }));
      if (!MS_NO_VALUE.has(node.op)) {
        if (def.type === "enum" || def.type === "set") parts.push(msMultiPill(def, node));
        else if (def.type === "number") {
          if (node.op === "between") {
            const v = Array.isArray(node.value) ? node.value : (node.value = ["", ""]);
            parts.push(msInput("number", v[0], (x) => { v[0] = x; msTouch(); }, { class: "was-ms-num", placeholder: "From" }), msWord("and"), msInput("number", v[1], (x) => { v[1] = x; msTouch(); }, { class: "was-ms-num", placeholder: "To" }));
          } else parts.push(msInput("number", node.value, (x) => { node.value = x; msTouch(); }, { class: "was-ms-num", placeholder: msPlaceholder(def, node) }));
          if (def.unit) parts.push(msWord(typeof def.unit === "function" ? def.unit() : def.unit));
        } else if (def.type === "date") {
          if (node.op === "last" || node.op === "older") {
            parts.push(msInput("number", node.value, (x) => { node.value = x; msTouch(); }, { class: "was-ms-num", min: "0", placeholder: "Days" }), msWord("days"));
          } else if (node.op === "between") {
            const v = Array.isArray(node.value) ? node.value : (node.value = ["", ""]);
            parts.push(msInput("date", v[0], (x) => { v[0] = x; msTouch(); }), msWord("and"), msInput("date", v[1], (x) => { v[1] = x; msTouch(); }));
          } else parts.push(msInput("date", node.value, (x) => { node.value = x; msTouch(); }));
        } else {
          parts.push(msInput("text", node.value, (x) => { node.value = x; msTouch(); }, { placeholder: msPlaceholder(def, node), class: "was-ms-text" }));
        }
      }
    }
    parts.push(msRemove("Remove this filter", () => { list.splice(list.indexOf(node), 1); msUpdate(); }));
    const block = msBlock(type.color, parts, def.wide ? "was-ms-wide" : "");
    if (csv && msCsvMissing(csv.headers, type, def)) {
      block.classList.add("was-ms-off");
      block.title = `${csv.name} has no "${def.label}" column, so this filter matches nothing.`;
    }
    return block;
  }

  // The "+ Add filter" menu: every field of the datatype, grouped, searchable.
  function msOpenAddMenu(anchor, list, type, depth) {
    const panel = el("div", { class: "was-ms-menu" });
    const search = el("input", { type: "text", placeholder: "Search filters…" });
    panel.appendChild(search);
    const body = el("div", { class: "was-ms-menu-list" });
    panel.appendChild(body);
    const items = [];
    const add = (node) => { list.push(node); msUpdate(); };
    const groups = new Map(); // group name -> its entries, groups in first-seen order
    const entry = (label, groupName, onclick, disabledWhy) => {
      if (!groups.has(groupName)) groups.set(groupName, []);
      groups.get(groupName).push({ label, onclick, disabledWhy });
    };
    const present = new Set(list.filter((n) => !n.group).map((n) => n.field));
    for (const { def, missing } of msAvailable(type)) {
      if (def.outputOnly) continue;
      const why = missing ? "Not in this file." : def.once && present.has(def.key) ? "Already added." : "";
      entry(def.label, def.group || "Attributes", () => add(msNewNode(def)), why);
    }
    if (depth < 1) {
      entry("Any of these (group)", "Groups", () => add({ id: "g" + Date.now().toString(36) + (msSeq++).toString(36), group: "any", children: [] }));
      entry("None of these (group)", "Groups", () => add({ id: "g" + Date.now().toString(36) + (msSeq++).toString(36), group: "none", children: [] }));
    }
    for (const [groupName, entries] of groups) {
      const head = el("div", { class: "was-ms-menu-group", text: groupName });
      body.appendChild(head);
      items.push({ node: head, head: true, group: groupName });
      for (const { label, onclick, disabledWhy } of entries) {
        const b = el("button", { class: "was-ms-menu-item", text: label, onclick });
        if (disabledWhy) { b.disabled = true; b.title = disabledWhy; }
        body.appendChild(b);
        items.push({ node: b, text: msNorm(label + " " + groupName), group: groupName });
      }
    }
    search.addEventListener("input", () => {
      const q = msNorm(search.value);
      const shown = new Set();
      for (const it of items) if (!it.head) { const on = it.text.includes(q); it.node.style.display = on ? "" : "none"; if (on) shown.add(it.group); }
      for (const it of items) if (it.head) it.node.style.display = shown.has(it.group) ? "" : "none";
    });
    search.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const first = items.find((it) => !it.head && it.node.style.display !== "none" && !it.node.disabled);
      if (first) first.node.click();
    });
    if (msPop(anchor, panel)) setTimeout(() => search.focus(), 0);
  }

  // --- Output column ------------------------------------------------------------
  function msRenderOutput() {
    const flow = msUI.flow, kids = [];
    const parts = [msWord("Save as"), msSelect([["xlsx", "Excel"], ["csv", "CSV"]], flow.output.file, (v) => { flow.output.file = v; msUpdate(); })];
    if (flow.input.kind === "regions" && flow.input.regions.length > 1) {
      const cb = el("input", { type: "checkbox" });
      cb.checked = !!flow.output.splitRegions;
      cb.addEventListener("change", () => { flow.output.splitRegions = cb.checked; msTouch(); });
      const csv = flow.output.file === "csv";
      parts.push(el("label", { class: "was-ms-line", title: csv ? "One CSV per region, downloaded together as a .zip" : "One sheet per region in the Excel file" }, [cb, el("span", { text: csv ? "One file per region (.zip)" : "One sheet per region" })]));
    }
    kids.push(msBlock(MS_COLORS.output, parts));
    msUI.cols.output.replaceChildren(...kids);
  }

  // --- Footer: what Go will do, or why it can't yet -------------------------------
  function msProblem(flow) {
    if (!flow.input.kind) return "Choose an input.";
    if (flow.input.kind === "csv" && !msUI.csv) return "Choose a file.";
    if (!flow.datatype) return "Choose a datatype.";
    const badRegex = msBadRegex(flow.filters, msFieldMap(MS_TYPES[flow.datatype]));
    if (badRegex) return `The regex in the ${badRegex} filter isn't valid.`;
    if (scanState.running) return "A scan is running; wait for it to finish.";
    if (optimizeState.running) return "Optimization is running; wait for it to finish.";
    return null;
  }

  function msRenderFoot() {
    const flow = msUI.flow;
    const problem = msProblem(flow);
    msUI.go.disabled = !!problem;
    if (problem) { msUI.note.textContent = problem; return; }
    const type = MS_TYPES[flow.datatype];
    if (flow.input.kind === "csv") { msUI.note.textContent = `${type.plural} from ${msUI.csv.name}`; return; }
    const regions = flow.input.regions.length;
    msUI.note.textContent = `${type.plural} · ${regions} region${regions === 1 ? "" : "s"}`;
  }

  // Go: close the popup and run; progress shows in the script tab's status
  // line and the bar over the map.
  function msGo() {
    const flow = JSON.parse(JSON.stringify(msUI.flow));
    if (msProblem(flow)) return;
    const csv = msUI.csv;
    msSave();
    closeMapScraper();
    msRunning.datatype = flow.datatype;
    runScrape(flow, csv);
  }

  // Sidebar: the Utilities tab.
  function buildUtilitiesSection() {
    const sec = el("div", { class: "was-section" });
    sec.appendChild(el("h3", { text: "Utilities" }));
    const open = el("button", { class: "was-button was-primary", text: "Map Scraping", title: "Export map data to an Excel or CSV file", onclick: openMapScraper });
    const btns = [open];
    if (scrapeState.active) {
      open.disabled = true;
      const stop = el("button", { class: "was-button was-danger", text: scrapeState.running ? "Stop" : "Stopping…", title: "Stop the running scrape. Nothing is downloaded.", onclick: () => { stopScrape(); refreshUI(); } });
      if (!scrapeState.running) stop.disabled = true;
      btns.push(stop);
    }
    sec.appendChild(el("div", { class: "was-buttons" }, btns));
    if (scrapeState.last && !scrapeState.active) {
      const at = new Date(scrapeState.last.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      sec.appendChild(el("div", { class: "was-help", style: "margin-top:8px; padding-top:8px; border-top:1px solid var(--border)", text: `${at} · ${scrapeState.last.text}` }));
    }
    return sec;
  }

  // --- Datatypes ------------------------------------------------------------------
  // Each datatype declares where its objects come from (`passes`, in the same
  // shape runPass takes, plus `items` to pick its objects out of a reply) and
  // its fields. A field is { key, label, type, get(raw, cx) }: `label` is the
  // name WME's own panels use, `basic` puts it in Basic output, `group` files
  // it in the Add filter menu. Request sizes come from live tests (2026-11-27,
  // Victoria and Vancouver BC):
  //  - roads carry their hazards, junction boxes, nodes and turns with them,
  //    whatever else is asked for, and only for the road types requested;
  //  - places are complete up to 0.09° per side, like minor roads, and thinned
  //    past it (0.14° returned 367 of 6298);
  //  - map notes are complete at 1° (792 in one reply) and refused at 2°;
  //  - a closures reply also lists turn closures and the events they belong to;
  //  - issues come from the Issue Tracker search the scans use (searchIssues),
  //    which caps each kind at about 500 per reply, so a full reply is split.
  const MS_TYPES = {};
  let msSpeedChoice = null; // the Speed unit of the open popup or the running scrape (null: the editor's)
  const MS_NOTE_TILE_DEG = 1;
  const MS_CLOSURE_ROAD_DEG = 0.02; // boxes for looking up the roads under closures

  // A WME label table (I18n) as options, sorted by label.
  function msI18n(path) {
    try {
      const I = PAGE.I18n;
      let v = I.translations[typeof I.currentLocale === "function" ? I.currentLocale() : I.locale];
      for (const part of path.split(".")) v = v[part];
      return v == null ? null : v;
    } catch (e) { return null; }
  }
  function msI18nOptions(path) {
    const table = msI18n(path);
    if (!table || typeof table !== "object") return [];
    return Object.entries(table).filter(([, label]) => typeof label === "string").sort((a, b) => a[1].localeCompare(b[1]));
  }

  // Address lists of one reply, by id, and a street id's names through them.
  function msPlaces(reply) {
    const byId = (list) => new Map(((list && list.objects) || []).map((o) => [o.id, o]));
    return { streets: byId(reply.streets), cities: byId(reply.cities), states: byId(reply.states), countries: byId(reply.countries), addresses: new Map() };
  }
  function msAddress(cx, streetID) {
    if (cx.addresses.has(streetID)) return cx.addresses.get(streetID);
    const street = cx.streets.get(streetID);
    const out = { street: street && !street.isEmpty ? street.name || "" : "", ...msCityNames(cx, street ? street.cityID : null) };
    cx.addresses.set(streetID, out);
    return out;
  }
  function msCityNames(cx, cityID) {
    const city = cx.cities.get(cityID);
    const state = city && cx.states.get(city.stateID), country = city && cx.countries.get(city.countryID);
    return { city: city && !city.isEmpty ? city.name || "" : "", state: (state && state.name) || "", country: (country && country.name) || "" };
  }

  // WME shows a lock rank as rank + 1; staff locks read as 6.
  function msLock(rank) {
    return Math.min(6, (Number(rank) || 0) + 1);
  }
  // editPermalinkBase() for the current permalink, worked out once: a scrape
  // builds a link per row.
  let msLinkBaseMemo = ["", ""];
  function msLinkBase() {
    if (msLinkBaseMemo[0] !== wme.permalink) msLinkBaseMemo = [wme.permalink, editPermalinkBase()];
    return msLinkBaseMemo[1];
  }
  function msLink(key, id, box) {
    return objectPermalink(msLinkBase(), key, id, box && (box[0] === box[2] ? box : padBbox(box, 0.15)));
  }

  // Fields every datatype shares: who made and last changed the object.
  function msAuditFields(basic = ["updatedBy", "updatedOn"]) {
    const user = (k) => (raw, cx) => cx.users.get(raw[k]) || (raw[k] == null ? "" : String(raw[k]));
    const date = (k) => (raw) => toEpochMs(raw[k]);
    return [
      { key: "createdBy", label: "Created By", hint: "Username", type: "text", get: user("createdBy") },
      { key: "createdOn", label: "Created On", type: "date", get: date("createdOn") },
      { key: "updatedBy", label: "Updated By", hint: "Username", type: "text", get: user("updatedBy") },
      { key: "updatedOn", label: "Updated On", type: "date", get: date("updatedOn") },
    ].map((f) => ({ ...f, group: "Editing", basic: basic.includes(f.key) }));
  }

  function msDefineType(key, type) {
    type.key = key;
    type.byKey = new Map(type.fields.map((f) => [f.key, f]));
    MS_TYPES[key] = type;
  }

  // The road boxes of a region (only those with roads once it's optimized),
  // read with every road type: segments, hazards and junction boxes.
  function msRoadPass(prof, label, items) {
    return {
      label, tiles: editTiles(prof.region.coordinates, loadMask(prof.region)),
      fetch: (api, tile) => api.features(tile.box, { roadTypes: ALL_ROAD_TYPES }),
      items, context: msPlaces,
    };
  }

  // --- Lanes ----------------------------------------------------------------------
  // Lane guidance lives on the turns out of a segment end: each turn covers
  // lanes fromLaneIndex..toLaneIndex (0 is the leftmost) and points at an
  // angle, negative to the left. A segment's lanes are, per direction, the
  // arrows of every turn covering each lane.
  const MS_ARROWS = [
    [-180, "↶", "U-turn left"], [-135, "↙", "Sharp left"], [-90, "←", "Turn left"], [-45, "↖", "Slight left"], [0, "↑", "Straight"],
    [45, "↗", "Slight right"], [90, "→", "Turn right"], [135, "↘", "Sharp right"], [180, "↷", "U-turn right"],
  ];
  const MS_ARROW_GLYPH = new Map(MS_ARROWS.map((a) => [a[0], a[1]]));
  const MS_ARROW_ANGLE = new Map(MS_ARROWS.map((a) => [a[1], a[0]]));
  const MS_LANE_NONE = "·"; // a lane no turn uses
  const MS_MAX_LANES = 10;

  function msLanes(seg, connections) {
    const side = (dir, count) => {
      if (!count) return null;
      const lanes = Array.from({ length: count }, () => []);
      for (const turn of Object.values((connections && connections[seg.id + dir]) || {})) {
        const l = turn && typeof turn === "object" ? turn.lanes : null;
        if (!l) continue;
        const angle = l.angleOverride != null ? l.angleOverride : l.laneArrowAngle;
        for (let i = Math.max(0, l.fromLaneIndex); i <= l.toLaneIndex && i < count; i++) if (!lanes[i].includes(angle)) lanes[i].push(angle);
      }
      for (const l of lanes) l.sort((a, b) => a - b);
      return lanes;
    };
    const fwd = side("f", seg.fwdLaneCount), rev = side("r", seg.revLaneCount);
    return fwd || rev ? { fwd, rev } : null;
  }

  // "A→B: ← ↑ ↑→; B→A: ↑ ↑" and back.
  function msLanesText(v) {
    const side = (lanes) => lanes.map((l) => l.map((a) => MS_ARROW_GLYPH.get(a) || "?").join("") || MS_LANE_NONE).join(" ");
    return [v.fwd && "A→B: " + side(v.fwd), v.rev && "B→A: " + side(v.rev)].filter(Boolean).join("; ");
  }
  function msLanesParse(text) {
    const out = { fwd: null, rev: null };
    for (const part of String(text).split(";")) {
      const m = /^\s*(A→B|B→A):\s*(.*)$/.exec(part);
      if (!m) continue;
      out[m[1] === "A→B" ? "fwd" : "rev"] = m[2].trim().split(/\s+/).map((lane) => [...lane].map((g) => MS_ARROW_ANGLE.get(g)).filter((a) => a != null));
    }
    return out.fwd || out.rev ? out : null;
  }

  // A lane as the editor's own lane sign. The sign is WME's: its stylesheet
  // styles `.lane-arrow` (blue plate, white `.arrow-line` / `.arrow-tip`, the
  // `.uturn` and `.small-uturn` pictures), so nothing of it is redrawn or
  // copied here. WME has no pictures for the other arrows; it draws each as a
  // line from the foot of the sign through these points, as done here.
  const MS_SIGN_FOOT = [13, 30];
  const MS_SIGN_LINES = { // angle -> [bend, end, end when the lane also goes straight]
    "-135": [[13, 19], [5, 26]], "-90": [[13, 19], [5, 19]], "-45": [[13, 20], [5, 11], [6, 13]], 0: [null, [13, 11]],
    45: [[13, 20], [21, 11], [20, 13]], 90: [[13, 19], [21, 19]], 135: [[13, 19], [21, 26]],
  };
  let msSignSeq = 0;
  function msLaneSign(angles, extraClass) {
    const svgEl = (tag, attrs) => {
      const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      return node;
    };
    const uturn = angles.find((a) => Math.abs(a) === 180);
    const small = uturn != null && angles.length > 1;
    const sign = el("div", { class: "lane-arrow" + (small ? " has-small-uturn" : "") + (uturn > 0 ? " right-uturn" : "") + (extraClass ? " " + extraClass : "") });
    if (uturn != null && !small) { sign.appendChild(el("i", { class: "uturn" })); return sign; }
    if (angles.length) {
      const tip = "was-ms-tip-" + (msSignSeq++);
      const svg = svgEl("svg", { width: 26, height: 38 });
      // Arrows that all lean one way sit a little to the other side of the sign.
      const lean = angles.some((a) => a !== 0) ? (angles.every((a) => a >= 0) ? -3 : angles.every((a) => a <= 0) ? 3 : 0) : 0;
      if (lean) svg.style.transform = `translateX(${lean}px)`;
      const marker = svgEl("marker", { id: tip, markerWidth: 2, markerHeight: 2, refX: 1, refY: 1, viewBox: "0 0 2 2", orient: "auto" });
      marker.appendChild(svgEl("polygon", { points: "0,0 0,2 2,1", class: "arrow-tip", "stroke-linejoin": "round" }));
      const defs = svgEl("defs", {});
      defs.appendChild(marker);
      svg.appendChild(defs);
      for (const angle of angles) {
        const line = MS_SIGN_LINES[angle];
        if (!line) continue;
        const end = line[2] && angles.includes(0) ? line[2] : line[1];
        const points = [MS_SIGN_FOOT, line[0], end].filter(Boolean).map((p) => p.join(",")).join(" ");
        svg.appendChild(svgEl("polyline", { points, class: "arrow-line", fill: "none", "stroke-width": 3, "stroke-linecap": "round", "stroke-linejoin": "round", "marker-end": `url(#${tip})` }));
      }
      sign.appendChild(svg);
    }
    if (small) sign.appendChild(el("i", { class: "small-uturn" }));
    return sign;
  }

  const MS_LANES_FIELD = {
    key: "lanes", label: "Lane Guidance", type: "lanes", group: "Lanes", wide: true,
    get: (raw, cx) => msLanes(raw, cx.reply.connections),
    format: msLanesText, parse: msLanesParse,
    fresh: () => ({ op: "is", value: { dir: "any", mode: "exact", lanes: [[], []] } }),
    valid: (v) => !!v && typeof v === "object" && Array.isArray(v.lanes) && v.lanes.length > 0 && v.lanes.length <= MS_MAX_LANES && v.lanes.every(Array.isArray),
    active: (node) => !!(node.value && Array.isArray(node.value.lanes) && node.value.lanes.length),
    // Matches a direction with exactly this many lanes whose arrows fit: an
    // empty lane accepts anything; "exactly" wants the same arrows, "at
    // least" allows more.
    compile(node) {
      const { dir, mode } = node.value;
      const want = node.value.lanes.map((l) => l.map(Number));
      const fits = (lanes) => !!lanes && lanes.length === want.length &&
        want.every((w, i) => !w.length || (w.every((a) => lanes[i].includes(a)) && (mode === "has" || lanes[i].length === w.length)));
      return (v) => !!v && ((dir !== "rev" && fits(v.fwd)) || (dir !== "fwd" && fits(v.rev)));
    },
    // The visual editor: direction, a lane count stepper and one cell per
    // lane; clicking a cell picks its arrows.
    editor(node, parts, touch, reblock) {
      const value = node.value;
      parts.push(msSelect([["any", "Either way"], ["fwd", "A → B"], ["rev", "B → A"]], value.dir, (v) => { value.dir = v; touch(); }));
      const step = (by) => () => {
        const n = Math.max(1, Math.min(MS_MAX_LANES, value.lanes.length + by));
        while (value.lanes.length < n) value.lanes.push([]);
        value.lanes.length = n;
        reblock();
      };
      parts.push(el("span", { class: "was-ms-stepper" }, [
        el("button", { text: "−", title: "One lane fewer", onclick: step(-1) }),
        el("span", { text: String(value.lanes.length) }),
        el("button", { text: "+", title: "One more lane", onclick: step(1) }),
      ]));
      const road = el("span", { class: "was-ms-lanes" });
      value.lanes.forEach((lane, i) => {
        // A lane with no arrows picked accepts any: a grey sign saying so.
        const show = () => {
          if (!lane.length) return el("div", { class: "lane-arrow grey-arrow was-ms-lane-any", text: "any" });
          return msLaneSign(MS_ARROWS.map((a) => a[0]).filter((a) => lane.includes(a)));
        };
        const cell = el("button", { class: "was-ms-lane", title: `Lane ${i + 1} from the left: click to pick its arrows` }, [show()]);
        cell.addEventListener("click", () => {
          const panel = el("div", { class: "was-ms-menu was-ms-arrows" });
          for (const [angle, , name] of MS_ARROWS) {
            const sign = msLaneSign([angle], lane.includes(angle) ? "" : "grey-arrow");
            const b = el("button", { class: "was-ms-arrow", title: name }, [sign]);
            b.addEventListener("click", () => {
              const at = lane.indexOf(angle);
              if (at >= 0) lane.splice(at, 1); else lane.push(angle);
              sign.classList.toggle("grey-arrow", at >= 0);
              cell.replaceChildren(show());
              touch();
            });
            panel.appendChild(b);
          }
          msPop(cell, panel);
        });
        road.appendChild(cell);
      });
      parts.push(road);
      parts.push(msSelect([["exact", "exactly"], ["has", "at least"]], value.mode, (v) => { value.mode = v; touch(); }));
    },
  };

  // --- Segment --------------------------------------------------------------------
  const MS_DIRECTIONS = [[3, "Two way"], [1, "A → B"], [2, "B → A"], [0, "Unknown"]];
  const MS_ROUTING_ORDER = [1, 2, 7, 6, 3]; // Street → Primary → Minor → Major → Freeway
  const msSpeedUnit = () => msSpeedChoice || (wme.imperial ? "mph" : "km/h");
  const msSpeed = (kmh) => (kmh == null ? null : msSpeedUnit() === "mph" ? Math.round(kmh / 1.609344) : kmh);
  const msSegAddress = (part) => (raw, cx) => msAddress(cx, raw.primaryStreetID)[part];
  const msFlag = (attr, bit) => (raw) => !!(raw[attr] & bit);
  const msSegLink = (ids, box) => permalinkAt(`${msLinkBase()}${msLinkBase().includes("?") ? "&" : "?"}segments=${ids.join(",")}`, box && centroidOfBbox(box), zoomForBbox(box && padBbox(box, 0.15)));

  msDefineType("segment", {
    label: "Segment", plural: "Segments", color: "#546e7a", starter: "roadType",
    id: (raw) => raw.id,
    geometry: (raw) => raw.geometry,
    link: (raw, box) => msSegLink([raw.id], box),
    passes: (prof) => [msRoadPass(prof, "segments", (reply) => (reply.segments && reply.segments.objects) || [])],
    fields: [
      { key: "roadType", label: "Road Type", type: "enum", group: "General", basic: true, options: () => ALL_ROAD_TYPES.map((id) => [id, roadTypeName(id)]), get: (raw) => raw.roadType },
      { key: "street", label: "Street Name", hint: "Street name", type: "text", group: "Address", basic: true, get: msSegAddress("street") },
      { key: "city", label: "City Name", hint: "City name", type: "text", group: "Address", basic: true, get: msSegAddress("city") },
      { key: "state", label: "State", hint: "State name", type: "text", group: "Address", basic: true, get: msSegAddress("state") },
      { key: "country", label: "Country", hint: "Country name", type: "text", group: "Address", get: msSegAddress("country") },
      { key: "altNames", label: "Alternate Street Names", hint: "Street name", type: "texts", group: "Address",
        get: (raw, cx) => (raw.streetIDs || []).map((id) => { const a = msAddress(cx, id); return [a.street, a.city].filter(Boolean).join(", "); }).filter(Boolean) },
      { key: "direction", label: "Direction", type: "enum", group: "General", basic: true, options: MS_DIRECTIONS, get: (raw) => (raw.fwdDirection ? 1 : 0) + (raw.revDirection ? 2 : 0) },
      // Per-direction values: one filter block with a direction, two CSV columns.
      msWaysField("speed", "Speed Limit", "General", "speedFwd", "speedRev", { unit: msSpeedUnit, hint: "Speed" }),
      { key: "speedFwd", label: "Speed Limit A → B", type: "number", outputOnly: true, movedTo: ["speed", "fwd"], speed: true, basic: true, unit: msSpeedUnit, get: (raw) => msSpeed(raw.fwdMaxSpeed) },
      { key: "speedRev", label: "Speed Limit B → A", type: "number", outputOnly: true, movedTo: ["speed", "rev"], speed: true, basic: true, unit: msSpeedUnit, get: (raw) => msSpeed(raw.revMaxSpeed) },
      { key: "lock", label: "Lock Level", hint: "1–6", type: "number", group: "General", basic: true, get: (raw) => msLock(raw.lockRank) },
      { key: "level", label: "Elevation", hint: "Level", type: "number", group: "General", basic: true, get: (raw) => raw.level },
      { key: "length", label: "Length", hint: "Length", type: "number", group: "General", basic: true, unit: "m", get: (raw) => raw.length },
      { key: "routing", label: "Routing Road Type", type: "enum", group: "General", options: [["current", "Unchanged"], ["prev", "One type lower"], ["next", "One type higher"]],
        get: (raw) => {
          const a = MS_ROUTING_ORDER.indexOf(raw.roadType), b = MS_ROUTING_ORDER.indexOf(raw.routingRoadType);
          return raw.routingRoadType == null || a < 0 || b < 0 || a === b ? "current" : b < a ? "prev" : "next";
        } },
      { key: "toll", label: "Toll Road", type: "bool", group: "Attributes", get: (raw) => !!(raw.fwdToll || raw.revToll) },
      { key: "unpaved", label: "Unpaved", type: "bool", group: "Attributes", get: msFlag("flags", 16) },
      { key: "tunnel", label: "Tunnel", type: "bool", group: "Attributes", get: msFlag("flags", 1) },
      { key: "headlights", label: "Headlights Required", type: "bool", group: "Attributes", get: msFlag("flags", 32) },
      { key: "beacons", label: "Has Beacons", type: "bool", group: "Attributes", get: msFlag("flags", 64) },
      { key: "nearbyHOV", label: "Adjacent to HOV/Bus Lane", type: "bool", group: "Attributes", get: msFlag("flags", 128) },
      { key: "speedCamera", label: "Average Speed Camera", type: "bool", group: "Attributes", get: (raw) => !!((raw.fwdFlags | raw.revFlags) & 1) },
      { key: "roundabout", label: "Roundabout", type: "bool", group: "Attributes", get: (raw) => raw.junctionID != null },
      { key: "restrictions", label: "Number of Restrictions", hint: "Count", type: "number", group: "Attributes", get: (raw) => (raw.restrictions || []).length },
      { key: "closures", label: "Has Road Closures", type: "bool", group: "Attributes", get: (raw) => !!raw.hasClosures },
      { key: "houseNumbers", label: "Has House Numbers", type: "bool", group: "Attributes", get: (raw) => !!raw.hasHNs },
      msWaysField("laneCount", "Number of Lanes", "Lanes", "lanesFwd", "lanesRev", { blankZero: true, hint: "Count" }),
      { key: "lanesFwd", label: "Number of Lanes A → B", type: "number", outputOnly: true, movedTo: ["laneCount", "fwd"], get: (raw) => raw.fwdLaneCount || 0 },
      { key: "lanesRev", label: "Number of Lanes B → A", type: "number", outputOnly: true, movedTo: ["laneCount", "rev"], get: (raw) => raw.revLaneCount || 0 },
      MS_LANES_FIELD,
      msWaysField("laneWidth", "Lane Width", "Lanes", "laneWidthFwd", "laneWidthRev", { unit: "m", hint: "Width" }),
      { key: "laneWidthFwd", label: "Lane Width A → B", type: "number", outputOnly: true, movedTo: ["laneWidth", "fwd"], unit: "m", get: (raw) => (raw.fromLanesInfo && raw.fromLanesInfo.laneWidth != null ? raw.fromLanesInfo.laneWidth / 100 : null) },
      { key: "laneWidthRev", label: "Lane Width B → A", type: "number", outputOnly: true, movedTo: ["laneWidth", "rev"], unit: "m", get: (raw) => (raw.toLanesInfo && raw.toLanesInfo.laneWidth != null ? raw.toLanesInfo.laneWidth / 100 : null) },
      ...msAuditFields(),
    ],
  });

  // --- Closure --------------------------------------------------------------------
  // Road (segment) closures and turn closures, one row per closed direction or
  // turn. Their own replies name no roads; Street, City and Road type take a
  // second round of small road requests around the closures.
  const MS_CLOSURE_STATUSES = [
    ["ACTIVE", "Active"], ["NOT_STARTED", "Not started"], ["FINISHED", "Ended"], ["FINISHED_EARLY_DUE_TO_DELETION", "Ended early"],
    ["FINISHED_EARLY_DUE_TO_OVERLAPPING_CLOSURES", "Inactive duplicate"], ["SUSPENDED", "Suspended"], ["UNVERIFIED", "Unverified"], ["FAILED", "Failed"], ["UNKNOWN", "Unknown"],
  ];
  const msIsTurnClosure = (raw) => raw.closureType === "TURN";
  const msClosureSegment = (raw) => (msIsTurnClosure(raw) ? raw.fromSegID : raw.segID);
  const msClosureRoad = (part) => (raw, cx) => {
    const road = cx.extras && (cx.extras.get(msClosureSegment(raw)) || (msIsTurnClosure(raw) ? cx.extras.get(raw.toSegID) : null));
    return road ? road[part] : null;
  };
  const msFirstPoint = (geometry) => {
    let c = geometry && geometry.coordinates;
    while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
    return Array.isArray(c) && c.length >= 2 ? c : null;
  };

  msDefineType("closure", {
    label: "Closure", plural: "Closures", color: "#d64545", starter: "kind",
    note: "Detailed adds Street Name, City Name and Road Type.",
    id: (raw) => raw.id,
    geometry: (raw) => raw.geometry,
    link: (raw, box) => msSegLink(msIsTurnClosure(raw) ? [raw.fromSegID, raw.toSegID] : [raw.segID], box),
    // Only the lists a held closure's fields read are kept, not the whole reply.
    keep: (cx) => ({ users: cx.users, events: cx.events }),
    passes(prof, job) {
      const polygon = prof.region.coordinates, mask = loadMask(prof.region);
      // A top-level "Type: Segment" or "Type: Turn" block skips the other list.
      const kindNode = job.flow.filters.find((n) => n.field === "kind");
      const kind = kindNode ? kindNode.value : "both";
      return [{
        label: "closures", tiles: closureTiles(polygon, mask),
        fetch: (api, tile) => api.features(tile.box, { roadClosures: true }),
        // An over-large box comes back with every list empty and no userAreas key.
        refused: (reply, tile) => !("userAreas" in reply) && boxSpan(tile.box) > CLOSURE_MIN_TILE_DEG,
        items: (reply) => [
          ...(kind === "turn" ? [] : (reply.roadClosures && reply.roadClosures.objects) || []),
          ...(kind === "segment" ? [] : (reply.turnClosures && reply.turnClosures.objects) || []),
        ],
        context: (reply) => ({
          events: new Map(((reply.majorTrafficEvents && reply.majorTrafficEvents.objects) || []).map((e) => {
            const names = e.names || [];
            const name = names.find((n) => n.locale === "en") || names[0];
            return [e.id, (name && name.value) || ""];
          })),
        }),
      }];
    },
    // The roads under the held closures: segment id -> { roadType, street, city, state }.
    async enrich(held, api) {
      const step = MS_CLOSURE_ROAD_DEG, boxes = new Map();
      for (const { raw } of held) {
        const pt = msFirstPoint(raw.geometry);
        if (!pt) continue;
        const col = Math.floor(pt[0] / step), row = Math.floor(pt[1] / step);
        boxes.set(col + ":" + row, [col * step, row * step, (col + 1) * step, (row + 1) * step]);
      }
      const roads = new Map();
      const pass = {
        label: "closure roads", tiles: [...boxes.values()].map((box) => ({ box, inside: true })),
        fetch: (a, tile) => a.features(tile.box, { roadTypes: ALL_ROAD_TYPES }),
      };
      const recorder = {
        collect(reply) {
          const places = msPlaces(reply);
          for (const s of (reply.segments && reply.segments.objects) || []) roads.set(s.id, { roadType: s.roadType, ...msAddress(places, s.primaryStreetID) });
        },
      };
      await runPass(pass, [recorder], api, scrapeState);
      return roads;
    },
    fields: [
      { key: "kind", label: "Closure Type", type: "choice", group: "General", basic: true, once: true,
        options: [["both", "Segment & Turn"], ["segment", "Segment"], ["turn", "Turn"]],
        get: (raw) => (msIsTurnClosure(raw) ? "turn" : "segment"), test: (v, want) => want === "both" || v === want },
      { key: "status", label: "Closure Status", type: "enum", group: "General", basic: true, options: MS_CLOSURE_STATUSES, get: (raw) => raw.closureStatus || "UNKNOWN" },
      { key: "reason", label: "Description", hint: "Description text", type: "text", group: "General", basic: true, get: (raw) => raw.reason || "" },
      { key: "direction", label: "Closed Direction", type: "enum", group: "General", basic: true, options: [[1, "A → B"], [2, "B → A"]], get: (raw) => (msIsTurnClosure(raw) ? null : raw.forward ? 1 : 2) },
      { key: "startDate", label: "Start Time", type: "date", group: "General", basic: true, get: (raw) => toEpochMs(raw.startDate) },
      { key: "endDate", label: "End Time", type: "date", group: "General", basic: true, get: (raw) => toEpochMs(raw.endDate) },
      { key: "event", label: "Event Name", hint: "Event name", type: "text", group: "General", basic: true, get: (raw, cx) => (raw.eventId && cx.events.get(raw.eventId)) || "" },
      { key: "permanent", label: "Turn Off Traffic Detection", type: "bool", group: "General", get: (raw) => !!raw.permanent },
      { key: "provider", label: "Provider Name", hint: "Provider name", type: "text", group: "General", basic: true, get: (raw) => raw.provider || "" },
      { key: "segment", label: "Segment ID", hint: "ID", type: "number", group: "General", basic: true, get: (raw) => msClosureSegment(raw) || null },
      { key: "toSegment", label: "Turn To Segment ID", hint: "ID", type: "number", group: "General", get: (raw) => (msIsTurnClosure(raw) ? raw.toSegID : null) },
      { key: "street", label: "Street Name", hint: "Street name", type: "text", group: "Road", extra: true, basic: true, get: msClosureRoad("street") },
      { key: "city", label: "City Name", hint: "City name", type: "text", group: "Road", extra: true, basic: true, get: msClosureRoad("city") },
      { key: "state", label: "State", hint: "State name", type: "text", group: "Road", extra: true, basic: true, get: msClosureRoad("state") },
      { key: "roadType", label: "Road Type", type: "enum", group: "Road", extra: true, basic: true, options: () => ALL_ROAD_TYPES.map((id) => [id, roadTypeName(id)]), get: msClosureRoad("roadType") },
      ...msAuditFields(["createdBy", "createdOn"]),
    ],
  });

  // --- Place ----------------------------------------------------------------------
  const msPlaceAddress = (part) => (raw, cx) => msAddress(cx, raw.streetID)[part];
  const MS_DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  function msOpeningHours(hours) {
    return (hours || []).map((h) => {
      const days = (h.days || []).map((d) => MS_DAY_NAMES[d] || d).join(",");
      const allDay = h.fromHour === "00:00" && h.toHour === "00:00";
      return `${days} ${allDay ? "All day" : `${h.fromHour}-${h.toHour}`}`;
    }).join("; ");
  }

  msDefineType("place", {
    label: "Place", plural: "Places", color: "#8e44ad", starter: "name",
    id: (raw) => raw.id,
    geometry: (raw) => raw.geometry,
    link: (raw, box) => msLink("venue", raw.id, box),
    passes: (prof) => [{
      label: "places", tiles: regionTiles(prof.region.coordinates, ROAD_TILE_DEG),
      // Full detail; the four flags are regular places, residential, parking lots, natural features.
      fetch: (api, tile) => api.features(tile.box, { venueLevel: 4, venueFilter: "1,1,1,1" }),
      items: (reply) => (reply.venues && reply.venues.objects) || [],
      context: msPlaces,
    }],
    fields: [
      { key: "name", label: "Place Name", hint: "Place name", type: "text", group: "General", basic: true, get: (raw) => raw.name || "" },
      { key: "aliases", label: "Alternate Names", hint: "Place name", type: "texts", group: "General", get: (raw) => raw.aliases || [] },
      { key: "categories", label: "Categories", type: "set", group: "General", basic: true, options: () => msI18nOptions("venues.categories"), get: (raw) => raw.categories || [] },
      { key: "kind", label: "Geometry Type", type: "enum", group: "General", basic: true, options: [["point", "Point"], ["area", "Area"]], get: (raw) => (raw.geometry && raw.geometry.type === "Point" ? "point" : "area") },
      { key: "residential", label: "Residential", type: "bool", group: "General", get: (raw) => !!raw.residential },
      { key: "lock", label: "Lock Level", hint: "1–6", type: "number", group: "General", basic: true, get: (raw) => msLock(raw.lockRank) },
      { key: "houseNumber", label: "House Number", hint: "House number", type: "text", group: "Address", basic: true, get: (raw) => raw.houseNumber || "" },
      { key: "street", label: "Street Name", hint: "Street name", type: "text", group: "Address", basic: true, get: msPlaceAddress("street") },
      { key: "city", label: "City Name", hint: "City name", type: "text", group: "Address", basic: true, get: msPlaceAddress("city") },
      { key: "state", label: "State", hint: "State name", type: "text", group: "Address", basic: true, get: msPlaceAddress("state") },
      { key: "country", label: "Country", hint: "Country name", type: "text", group: "Address", get: msPlaceAddress("country") },
      { key: "brand", label: "Brand", hint: "Brand name", type: "text", group: "Details", get: (raw) => raw.brand || "" },
      { key: "description", label: "Description", hint: "Description text", type: "text", group: "Details", get: (raw) => raw.description || "" },
      { key: "phone", label: "Phone Number", hint: "Phone number", type: "text", group: "Details", basic: true, get: (raw) => raw.phone || "" },
      { key: "url", label: "Website", hint: "Web address", type: "text", group: "Details", basic: true, get: (raw) => raw.url || "" },
      { key: "services", label: "Services", type: "set", group: "Details", options: () => msI18nOptions("venues.services"), get: (raw) => raw.services || [] },
      { key: "openingHours", label: "Opening Hours", hint: "Day or time", type: "text", group: "Details", get: (raw) => msOpeningHours(raw.openingHours) },
      { key: "externalProviders", label: "External Provider IDs", hint: "Provider ID", type: "texts", group: "Details", get: (raw) => raw.externalProviderIDs || [] },
      { key: "entryPoints", label: "Number of Entry Points", hint: "Count", type: "number", group: "Details", get: (raw) => (raw.entryExitPoints || []).length },
      { key: "photos", label: "Number of Photos", hint: "Count", type: "number", group: "Details", get: (raw) => (raw.images || []).length },
      { key: "updateRequests", label: "Number of Place Update Requests", hint: "Count", type: "number", group: "Details", get: (raw) => (raw.venueUpdateRequests || []).length },
      { key: "approved", label: "Approved", type: "bool", group: "Details", get: (raw) => raw.approved !== false },
      { key: "adLocked", label: "Ad-Locked", type: "bool", group: "Details", get: (raw) => !!raw.adLocked },
      ...msAuditFields(),
    ],
  });

  // --- Hazard ---------------------------------------------------------------------
  // WME's own label table for hazard types is out of step with the ids for
  // some newer types, so the names are kept here.
  const MS_HAZARD_TYPES = [
    [1, "Speed bump"], [2, "Severe speed bump"], [3, "Tollbooth"], [4, "Sharp curve"], [5, "Complex intersection"], [7, "Multiple lanes merging"],
    [9, "School zone"], [10, "Camera"], [11, "Railroad crossing"], [12, "Traffic light"], [13, "Sign"], [14, "Lane end (abrupt)"],
    [15, "Raised crosswalk"], [16, "Pedestrian crossing"], [17, "Shoulder end (abrupt)"], [18, "Narrow bridge"], [19, "Flood-prone point"],
    [20, "Flood-prone road"], [21, "Slippery road"], [22, "Metal expansion joint"], [23, "Road drain"], [24, "Manhole cover"],
    [25, "Dark road"], [26, "Steep road"], [27, "Strong winds"], [28, "Icy road"],
  ];
  const MS_HAZARD_SUBTYPES = [
    ["SPEED", "Speed camera"], ["RED_LIGHT", "Red light camera"], ["DUMMY", "Dummy camera"], ["BUS_LANE", "Bus lane camera"], ["CARPOOL_LANE", "Carpool lane camera"],
    ["HOV_LANE", "HOV lane camera"], ["DISTANCE", "Safe distance camera"], ["MOBILE_PHONE", "Mobile phone camera"], ["NOISE", "Noise camera"],
    ["SEATBELT", "Seat belt camera"], ["STOP", "Stop sign camera"], ["STOP_SIGN", "Stop sign"], ["YIELD_SIGN", "Yield sign"], ["TRAFFIC_LIGHT", "Traffic light"],
    ["FLOOD_PRONE_GENERAL", "General point"], ["FLOOD_PRONE_UNDERPASS", "Underpass"], ["FLOOD_PRONE_RIVER_CROSSING", "River crossing"],
  ];
  // The road a hazard sits on comes in the same reply (hazards are sent with their segments).
  const msHazardAddress = (part) => (raw, cx) => {
    if (!cx.segmentsById) cx.segmentsById = new Map(((cx.reply.segments && cx.reply.segments.objects) || []).map((s) => [s.id, s]));
    const seg = cx.segmentsById.get(raw.segmentId);
    return seg ? msAddress(cx, seg.primaryStreetID)[part] : "";
  };

  msDefineType("hazard", {
    label: "Hazard", plural: "Hazards", color: "#e8590c", starter: "type",
    id: (raw) => raw.id,
    geometry: (raw) => raw.geometry,
    link: (raw, box) => msLink("permanentHazards", raw.id, box),
    // The context is shared by a reply's hazards, so the segment lookup is built once.
    passes: (prof) => [msRoadPass(prof, "hazards", (reply) => (reply.permanentHazards && reply.permanentHazards.objects) || [])],
    fields: [
      { key: "type", label: "Hazard Type", type: "enum", group: "General", basic: true, options: MS_HAZARD_TYPES, get: (raw) => raw.type },
      { key: "subTypes", label: "Hazard Subtypes", type: "set", group: "General", basic: true, options: MS_HAZARD_SUBTYPES, get: (raw) => raw.subTypes || [] },
      { key: "direction", label: "Driving Direction", type: "enum", group: "General", basic: true, options: [["FWD", "A → B"], ["REV", "B → A"], ["BOTH", "Both"]], get: (raw) => raw.direction || null },
      { key: "name", label: "Name of School", hint: "School name", type: "text", group: "General", get: (raw) => raw.name || "" },
      { key: "speedLimit", label: "School Zone Speed Limit", hint: "Speed", type: "number", group: "General", speed: true, unit: msSpeedUnit, get: (raw) => msSpeed(raw.speedLimit) },
      { key: "scheduled", label: "Has Schedule", type: "bool", group: "General", get: (raw) => raw.scheduleId != null },
      { key: "segment", label: "Segment ID", hint: "ID", type: "number", group: "Road", basic: true, get: (raw) => raw.segmentId || null },
      { key: "street", label: "Street Name", hint: "Street name", type: "text", group: "Road", basic: true, get: msHazardAddress("street") },
      { key: "city", label: "City Name", hint: "City name", type: "text", group: "Road", basic: true, get: msHazardAddress("city") },
      { key: "state", label: "State", hint: "State name", type: "text", group: "Road", get: msHazardAddress("state") },
      ...msAuditFields(),
    ],
  });

  // --- Map note -------------------------------------------------------------------
  // WME's panels call map comments "Map notes"; the data still says mapComments.
  msDefineType("mapNote", {
    label: "Map Note", plural: "Map Notes", color: "#0891b2", starter: "subject",
    id: (raw) => raw.id,
    geometry: (raw) => raw.geometry,
    link: (raw, box) => msLink("mapComments", raw.id, box),
    passes: (prof) => [{
      label: "map notes", tiles: regionTiles(prof.region.coordinates, MS_NOTE_TILE_DEG),
      fetch: (api, tile) => api.features(tile.box, { mapComments: true }),
      refused: (reply, tile) => !("userAreas" in reply) && boxSpan(tile.box) > CLOSURE_MIN_TILE_DEG,
      items: (reply) => (reply.mapComments && reply.mapComments.objects) || [],
    }],
    fields: [
      { key: "subject", label: "Title", hint: "Title text", type: "text", group: "General", basic: true, get: (raw) => raw.subject || "" },
      { key: "body", label: "Note Text", hint: "Note text", type: "text", group: "General", basic: true, get: (raw) => raw.body || "" },
      { key: "endDate", label: "Expiration Date", type: "date", group: "General", basic: true, get: (raw) => toEpochMs(raw.endDate) },
      { key: "lock", label: "Lock Level", hint: "1–6", type: "number", group: "General", basic: true, get: (raw) => msLock(raw.lockRank) },
      { key: "kind", label: "Geometry Type", type: "enum", group: "General", basic: true, options: [["point", "Point"], ["area", "Area"]], get: (raw) => (raw.geometry && raw.geometry.type === "Point" ? "point" : "area") },
      { key: "commentCount", label: "Number of Comments", hint: "Count", type: "number", group: "General", basic: true, get: (raw) => (raw.conversation || []).length },
      { key: "comments", label: "Comment Text", hint: "Comment text", type: "texts", group: "General", get: (raw) => (raw.conversation || []).map((c) => (c && c.text) || "").filter(Boolean) },
      ...msAuditFields(["createdBy", "createdOn", "updatedBy", "updatedOn"]),
    ],
  });

  // --- Junction box -----------------------------------------------------------------
  msDefineType("junctionBox", {
    label: "Junction Box", plural: "Junction Boxes", color: "#2f9e44", starter: "name",
    id: (raw) => raw.id,
    geometry: (raw) => raw.geometry,
    link: (raw, box) => msLink("bigJunctions", raw.id, box),
    passes: (prof) => [msRoadPass(prof, "junction boxes", (reply) => (reply.bigJunctions && reply.bigJunctions.objects) || [])],
    fields: [
      { key: "name", label: "Junction Box Name", hint: "Junction box name", type: "text", group: "General", basic: true, get: (raw) => raw.name || "" },
      { key: "city", label: "City Name", hint: "City name", type: "text", group: "General", basic: true, get: (raw, cx) => msCityNames(cx, raw.cityID).city },
      { key: "state", label: "State", hint: "State name", type: "text", group: "General", basic: true, get: (raw, cx) => msCityNames(cx, raw.cityID).state },
      { key: "lock", label: "Lock Level", hint: "1–6", type: "number", group: "General", basic: true, get: (raw) => msLock(raw.rank) },
      { key: "segments", label: "Number of Included Segments", hint: "Count", type: "number", group: "General", basic: true, get: (raw) => (raw.segIDs || []).length },
      { key: "segmentIds", label: "Included Segment IDs", hint: "Segment ID", type: "texts", group: "General", get: (raw) => (raw.segIDs || []).map(String) },
      ...msAuditFields(),
    ],
  });

  // --- Issue ----------------------------------------------------------------------
  // The Issue Tracker's items, through the same search of WME's the scans use:
  // Update Requests, Map Problems, Map Suggestions (edits to objects and new
  // roads) and Place Update Requests (one row per request on a place). Replies
  // hold WME model objects, read by attribute. Each item is wrapped as
  // { kind, id, m (its model), geometry } plus what its kind needs.
  const MS_ISSUE_KINDS = [["ur", "Update Request"], ["mp", "Map Problem"], ["sug", "Map Suggestion"], ["pur", "Place Update Request"]];
  const MS_ISSUE_STATUSES = [["open", "Open"], ["closed", "Closed"]];
  const MS_ISSUE_CLOSED_SUGGESTIONS = ["ACCEPTED", "REJECTED", "REJECTION_ACCEPTED", "REJECTION_REJECTED"];
  const MS_ISSUE_MIN_TILE_DEG = ISSUE_MIN_TILE_DEG / 8; // closed Map Problems pile up by the hundred per km in cities
  const MS_COMMENT_BATCH = 100; // Update Requests per comments request (272 in one came back whole; about 2 KB each)

  // What the top-level Type and Status blocks leave to search for, so a
  // "Status is Open" scrape never asks for the closed items.
  function msIssueWanted(filters) {
    const left = (field, all) => {
      let keep = all.map((o) => o[0]);
      for (const n of filters) {
        if (n.group || n.field !== field || !Array.isArray(n.value) || !n.value.length) continue;
        const named = new Set(n.value.map(String));
        keep = keep.filter((k) => named.has(k) === (n.op !== "none"));
      }
      return new Set(keep);
    };
    const kinds = left("kind", MS_ISSUE_KINDS);
    // "Update Request Type is …" can only match Update Requests, and so on.
    for (const n of filters) {
      const only = !n.group && n.op === "any" && Array.isArray(n.value) && n.value.length ? MS_ISSUE_TYPE_FIELDS[n.field] : null;
      if (only) for (const k of [...kinds]) if (k !== only) kinds.delete(k);
    }
    return { kinds, statuses: left("status", MS_ISSUE_STATUSES) };
  }

  function msIssueFilters(want) {
    const open = want.statuses.has("open"), closed = want.statuses.has("closed");
    const filters = {};
    if (!open && !closed) return filters;
    const isOpen = open && closed ? null : open;
    if (want.kinds.has("ur")) filters.mapUpdateRequestsFilter = { isOpen, commentCountRanges: [] };
    if (want.kinds.has("mp")) filters.mapProblemsFilter = isOpen == null ? {} : { isOpen };
    if (want.kinds.has("sug")) filters.mapSuggestionsFilter = { status: isOpen == null ? [] : open ? ["OPEN"] : MS_ISSUE_CLOSED_SUGGESTIONS };
    if (want.kinds.has("pur") && open) filters.venueUpdateRequestsFilter = ISSUE_PLACE_FILTER; // a request on a place is always pending
    return filters;
  }

  function msIssueItems(reply, want) {
    const out = [], list = (k) => (reply[k] && reply[k].objects) || [];
    if (want.kinds.has("ur")) {
      for (const m of list("mapUpdateRequests")) out.push({ kind: "ur", m, id: modelCall(m, "getID", modelAttr(m, "id")), geometry: modelAttr(m, "geoJSONGeometry") });
    }
    if (want.kinds.has("mp")) {
      for (const m of list("mapProblems")) out.push({ kind: "mp", m, id: modelCall(m, "getID", modelAttr(m, "id")), geometry: modelAttr(m, "geoJSONGeometry") });
    }
    if (want.kinds.has("sug")) {
      for (const m of list("editSuggestions")) {
        const edit = normalizeEditSuggestion(m), b = normBbox(edit.bbox);
        // An edit suggestion has no shape of its own: its box stands in.
        const geometry = b && b.length >= 4 ? { type: "Polygon", coordinates: [[[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]]] } : null;
        out.push({ kind: "sug", m, edit, id: edit.id, geometry });
      }
      for (const m of list("segmentSuggestions")) out.push({ kind: "sug", road: true, m, id: String(modelCall(m, "getID", modelAttr(m, "id"))), geometry: modelAttr(m, "geoJSONGeometry") });
    }
    if (want.kinds.has("pur")) {
      for (const venue of list("venues")) {
        const geometry = modelAttr(venue, "geoJSONGeometry");
        for (const m of modelCall(venue, "getUpdateRequests", modelAttr(venue, "venueUpdateRequests")) || []) {
          const id = modelGet(m, "id");
          if (id != null) out.push({ kind: "pur", m, venue, request: normalizePlaceRequest(m), id, geometry });
        }
      }
    }
    return out;
  }

  // A reply's users, streets and cities by id (they are models too).
  function msIssueContext(reply) {
    const names = new Map();
    collectIssueUsers(reply, names);
    const byId = (list) => new Map(((list && list.objects) || []).map((o) => [modelCall(o, "getID", modelAttr(o, "id")), o]));
    return { names, issueStreets: byId(reply.streets), issueCities: byId(reply.cities) };
  }

  const msIssueGet = (raw, key) => (raw.kind === "pur" ? modelGet(raw.m, key) : modelAttr(raw.m, key));
  const msIssueStatus = (raw) => (raw.kind === "sug" ? raw.edit ? raw.edit.status : modelAttr(raw.m, "status") : null);
  function msIssueOpen(raw) {
    if (raw.kind === "pur") return raw.request.isOpen;
    if (raw.kind === "sug") return SUGGESTION_OPEN_STATUSES.has(msIssueStatus(raw));
    return !!modelCall(raw.m, "getOpenState", modelAttr(raw.m, "open"));
  }
  // The types within each kind of issue, [[code, label]], named as WME names
  // them: Update Requests and Map Problems from the tables behind their
  // panels, Place Update Requests from the Issue Tracker's REQUEST TYPE list.
  const MS_UR_TYPES = [
    [6, "Wrong turn"], [7, "Wrong address"], [8, "Wrong route"], [9, "Missing roundabout"], [10, "General error"], [11, "Turn not allowed"],
    [12, "Wrong junction"], [13, "Missing bridge overpass"], [14, "Improper / Poor navigation instructions"], [15, "Missing exit"], [16, "Missing road"],
    [18, "Missing place"], [19, "Closed road"], [21, "Missing street name"], [22, "Wrong prefix or suffix"], [23, "Missing or invalid speed limit"],
  ];
  const MS_PUR_TYPES = [ // [updateType, WME's label key, label]
    ["ADD_VENUE", "NEW_PLACE", "New Place"], ["UPDATE_VENUE", "DETAILS_UPDATE", "Detail update"], ["DELETE_VENUE", "DELETE_PLACE", "Delete Place"],
    ["ADD_IMAGE", "NEW_PHOTO", "New photo"], ["UPDATE_IMAGE", "", "Photo update"], ["DELETE_IMAGE", "DELETE_PHOTO", "Delete photo"],
    ["FLAG_VENUE", "FLAGGED_PLACE", "Flagged Place"], ["FLAG_IMAGE", "FLAGGED_PHOTO", "Flagged photo"],
  ];
  const MS_ISSUE_TYPE_LISTS = {
    ur() {
      const table = msI18n("update_requests.types");
      const list = Object.entries(table && typeof table === "object" ? table : {}).filter(([, label]) => typeof label === "string").map(([id, label]) => [Number(id), label]);
      return list.length ? list : MS_UR_TYPES;
    },
    mp() {
      const table = msI18n("problems.types");
      return Object.entries(table && typeof table === "object" ? table : {}).filter(([, t]) => t && typeof t.title === "string").map(([id, t]) => [Number(id), t.title]);
    },
    sug: () => [["edit", "Edit"], ["road", "New road"]],
    pur() {
      const names = msI18n("issue_tracker.filters.PLACE_UPDATE_REQUESTS.options") || {};
      return MS_PUR_TYPES.map(([code, key, label]) => [code, typeof names[key] === "string" ? names[key] : label]);
    },
  };
  const msIssueTypeMemo = new Map();
  function msIssueTypes(kind) {
    if (!msIssueTypeMemo.has(kind)) {
      let list = [];
      try { list = MS_ISSUE_TYPE_LISTS[kind]() || []; } catch (e) {}
      msIssueTypeMemo.set(kind, list);
    }
    return msIssueTypeMemo.get(kind);
  }
  function msIssueSubtypeCode(raw) {
    if (raw.kind === "ur") return modelAttr(raw.m, "type");
    if (raw.kind === "mp") return modelAttr(raw.m, "subType");
    if (raw.kind === "sug") return raw.road ? "road" : "edit";
    const type = raw.request.updateType;
    return type === "flag" ? (modelGet(raw.m, "subject") === "IMAGE" ? "FLAG_IMAGE" : "FLAG_VENUE") : type;
  }
  function msIssueSubtype(raw) {
    const code = msIssueSubtypeCode(raw);
    const hit = msIssueTypes(raw.kind).find((o) => String(o[0]) === String(code));
    if (hit) return hit[1];
    if (raw.kind === "ur") return modelAttr(raw.m, "typeText") || (code == null ? "" : String(code));
    if (raw.kind === "mp") return modelAttr(raw.m, "problemType") || (code == null ? "" : String(code));
    return code == null ? "" : String(code);
  }
  // A pick-list of one kind's types, over the Subtype column: issues of the
  // other kinds have no value for it. Types WME gives the same name are one choice.
  const MS_ISSUE_TYPE_FIELDS = { urType: "ur", mpType: "mp", sugType: "sug", purType: "pur" };
  function msIssueTypeField(key, label) {
    const kind = MS_ISSUE_TYPE_FIELDS[key];
    const def = {
      key, label, type: "enum", group: "Types", filterOnly: true, needs: ["kind", "subtype"],
      options: () => msIssueTypes(kind).filter((o, i, all) => all.findIndex((x) => x[1] === o[1]) === i),
      from(get) {
        if (get("kind") !== kind) return null;
        const name = get("subtype"), hit = msOptions(def).find((o) => o[1] === name);
        return hit ? hit[0] : name;
      },
    };
    return def;
  }
  function msIssueDescription(raw) {
    if (raw.kind === "ur" || raw.kind === "mp") return modelAttr(raw.m, "description") || "";
    if (raw.kind === "pur") return raw.request.comment || raw.request.flagType || raw.request.fields.join(", ");
    if (raw.road) return "";
    const edits = raw.edit.suggestions.flatMap((x) => x.edits).map((e) => [actionTypeName(e.actionType), String(e.objectType || "").toLowerCase()].filter(Boolean).join(" "));
    return [...new Set(edits)].join(", ");
  }
  const msIssuePlaceStreet = (raw, cx) => (raw.kind === "pur" ? cx.issueStreets.get(modelAttr(raw.venue, "streetID")) : null);
  function msIssueStreet(raw, cx) {
    if (raw.kind === "mp") return modelAttr(raw.m, "street") || "";
    if (raw.kind === "sug") return (raw.road && modelAttr(raw.m, "streetName")) || "";
    const street = msIssuePlaceStreet(raw, cx);
    return street && !modelAttr(street, "isEmpty") ? modelAttr(street, "name") || "" : "";
  }
  function msIssueCity(raw, cx) {
    if (raw.kind !== "pur") return modelAttr(raw.m, "cityName") || "";
    const street = msIssuePlaceStreet(raw, cx), city = street && cx.issueCities.get(modelAttr(street, "cityID"));
    return city && !modelAttr(city, "isEmpty") ? modelAttr(city, "name") || "" : "";
  }
  function msIssueCreatedOn(raw) {
    if (raw.kind === "ur") return toEpochMs(modelCall(raw.m, "getDriveDate", modelAttr(raw.m, "driveDate")));
    if (raw.kind === "pur") return toEpochMs(raw.request.dateAdded);
    return toEpochMs(raw.edit ? raw.edit.modificationData.createdOn : modelAttr(raw.m, "createdOn"));
  }
  function msIssueCreatedBy(raw, cx) {
    const id = raw.kind === "pur" ? raw.request.createdBy : raw.edit ? raw.edit.modificationData.createdBy : null;
    return id == null ? "" : issueUserName(cx.names, id) || String(id);
  }
  function msIssueSource(raw) {
    if (raw.kind === "ur") return updateRequestSourceName(modelAttr(raw.m, "source")) || "";
    if (raw.kind === "mp") return modelAttr(raw.m, "provider") || "";
    if (raw.kind === "sug") return editSuggestionSourceName(modelAttr(raw.m, "source")) || "";
    return "";
  }
  // An Update Request's comments, oldest first: [{ text, on, by }] (null for the other kinds).
  const msIssueComments = (raw, cx) => (raw.kind === "ur" ? (cx.extras && cx.extras.get(String(raw.id))) || [] : null);
  const msLastComment = (part) => (raw, cx) => {
    const list = msIssueComments(raw, cx);
    return list && list.length ? list[list.length - 1][part] : null;
  };

  // A model's own attributes for the Detailed "raw:" columns: models point at
  // each other, so only plain values and what can be written as JSON are kept.
  function msIssueRaw(raw) {
    const out = {};
    for (const [k, v] of Object.entries((raw.m && raw.m.attributes) || raw.m || {})) {
      if (k === "geometry" || k === "geoJSONGeometry" || k === "bounds" || v == null || typeof v === "function") continue;
      if (typeof v !== "object") { out[k] = v; continue; }
      try { out[k] = JSON.parse(JSON.stringify(v)); } catch (e) {}
    }
    return out;
  }

  msDefineType("issue", {
    label: "Issue", plural: "Issues", color: "#c2255c", starter: "status",
    note: "Update Requests, Map Problems, Map Suggestions and Place Update Requests.",
    // Comments take a request per `MS_COMMENT_BATCH` matching Update Requests: cheap enough for every scrape.
    enrichAlways: true,
    // Only the lists a held issue's fields read are kept, not the whole reply.
    keep: (cx) => ({ names: cx.names, issueStreets: cx.issueStreets, issueCities: cx.issueCities }),
    // The comments of the held Update Requests that have any: id -> [{ text, on, by }].
    async enrich(held, api) {
      const ids = [...new Set(held.filter((h) => h.raw.kind === "ur" && modelAttr(h.raw.m, "hasComments")).map((h) => h.raw.id))];
      const comments = new Map(), batches = [];
      for (let i = 0; i < ids.length; i += MS_COMMENT_BATCH) batches.push({ ids: ids.slice(i, i + MS_COMMENT_BATCH) });
      if (!batches.length) return comments;
      const recorder = {
        collect(reply, batch, users) {
          for (const session of (reply.updateRequestSessions && reply.updateRequestSessions.objects) || []) {
            const list = (session.comments || []).map((c) => ({
              text: c.text || "", on: toEpochMs(c.createdOn),
              by: c.userID > 0 ? users.get(c.userID) || String(c.userID) : "Reporter", // the driver has no user id
            }));
            comments.set(String(session.id), list.sort((a, b) => (a.on || 0) - (b.on || 0)));
          }
        },
      };
      await runPass({ label: "comments", tiles: batches, fetch: (a, batch) => a.updateRequests(batch.ids) }, [recorder], api, scrapeState);
      return comments;
    },
    id: (raw) => raw.id,
    uid: (raw) => `${raw.kind}${raw.road ? "-road" : ""}:${raw.id}`,
    geometry: (raw) => raw.geometry,
    rawOf: msIssueRaw,
    link(raw, box) {
      if (raw.kind === "ur") return msLink("report", raw.id, box);
      if (raw.kind === "mp") return msLink("mapProblem", raw.id, box);
      if (raw.kind === "pur") return msLink("venue", modelCall(raw.venue, "getID", modelAttr(raw.venue, "id")), box);
      return msLink(raw.road ? "segmentSuggestion" : "editSuggestion", raw.id, box);
    },
    passes(prof, job) {
      const want = msIssueWanted(job.flow.filters);
      const filters = msIssueFilters(want);
      if (!Object.keys(filters).length) return [];
      return [{
        ...issuePass([], prof.region.coordinates, filters, () => !scrapeState.running, MS_ISSUE_MIN_TILE_DEG),
        items: (reply) => msIssueItems(reply, want),
        context: msIssueContext,
      }];
    },
    fields: [
      { key: "kind", label: "Issue Type", type: "enum", group: "General", basic: true, options: MS_ISSUE_KINDS, get: (raw) => raw.kind },
      { key: "status", label: "Issue Status", type: "enum", group: "General", basic: true, options: MS_ISSUE_STATUSES,
        fresh: () => ({ op: "any", value: ["open"] }), get: (raw) => (msIssueOpen(raw) ? "open" : "closed") },
      msIssueTypeField("urType", "Update Request Type"),
      msIssueTypeField("mpType", "Map Problem Type"),
      msIssueTypeField("sugType", "Map Suggestion Type"),
      msIssueTypeField("purType", "Place Update Request Type"),
      { key: "subtype", label: "Subtype", type: "text", outputOnly: true, basic: true, get: msIssueSubtype },
      { key: "description", label: "Description", hint: "Description text", type: "text", group: "General", basic: true, get: msIssueDescription },
      { key: "place", label: "Place Name", hint: "Place name", type: "text", group: "Location", basic: true, get: (raw) => (raw.kind === "pur" ? modelCall(raw.venue, "getName", modelAttr(raw.venue, "name")) || "" : "") },
      { key: "street", label: "Street Name", hint: "Street name", type: "text", group: "Location", basic: true, get: msIssueStreet },
      { key: "city", label: "City Name", hint: "City name", type: "text", group: "Location", basic: true, get: msIssueCity },
      { key: "createdOn", label: "Created On", type: "date", group: "History", basic: true, get: msIssueCreatedOn },
      { key: "createdBy", label: "Created By", hint: "Username", type: "text", group: "History", basic: true, get: msIssueCreatedBy },
      { key: "updatedOn", label: "Updated On", type: "date", group: "History", get: (raw) => (raw.kind === "pur" ? null : toEpochMs(modelAttr(raw.m, "updatedOn") || null)) },
      { key: "closedOn", label: "Closed On", type: "date", group: "History", get: (raw) => (raw.kind === "pur" ? null : toEpochMs(modelAttr(raw.m, "resolvedOn") || null)) },
      { key: "closedBy", label: "Closed By", hint: "Username", type: "text", group: "History",
        get: (raw, cx) => { const id = raw.kind === "pur" ? null : modelAttr(raw.m, "resolvedBy"); return id == null || id < 0 ? "" : issueUserName(cx.names, id) || String(id); } },
      { key: "resolution", label: "Resolution", type: "enum", group: "History", options: [[0, "Solved"], [1, "Not identified"]],
        get: (raw) => { const r = raw.kind === "pur" || raw.kind === "sug" ? null : modelAttr(raw.m, "resolution"); return r == null ? null : r; } },
      { key: "suggestionStatus", label: "Map Suggestion Status", type: "enum", group: "History",
        options: [["OPEN", "Open"], ["ACCEPTED", "Accepted"], ["REJECTED", "Rejected"], ["REJECTION_ACCEPTED", "Rejection accepted"], ["REJECTION_REJECTED", "Rejection rejected"]], get: msIssueStatus },
      { key: "source", label: "Source", hint: "Source name", type: "text", group: "General", get: msIssueSource },
      { key: "hasComments", label: "Has Comments", type: "bool", group: "Comments", get: (raw) => (raw.kind === "ur" ? !!modelAttr(raw.m, "hasComments") : null) },
      { key: "commentCount", label: "Number of Comments", hint: "Count", type: "number", group: "Comments", extra: true, basic: true, get: (raw, cx) => { const list = msIssueComments(raw, cx); return list ? list.length : null; } },
      { key: "commentText", label: "Comment Text", hint: "Comment text", type: "texts", group: "Comments", extra: true, basic: true, get: (raw, cx) => (msIssueComments(raw, cx) || []).map((c) => c.text) },
      { key: "lastCommentOn", label: "Last Comment On", type: "date", group: "Comments", extra: true, basic: true, get: msLastComment("on") },
      { key: "lastCommentBy", label: "Last Comment By", hint: "Username or Reporter", type: "text", group: "Comments", extra: true, basic: true, get: msLastComment("by") },
      { key: "lock", label: "Place Lock Level", hint: "1–6", type: "number", group: "Location", get: (raw) => (raw.kind === "pur" ? msLock(modelAttr(raw.venue, "lockRank")) : null) },
    ],
  });

  // Popup styles. Everything is spelled out (fonts, margins, heights) because
  // the popup sits on the page itself, under WME's own form styles.
  const MS_STYLE = `
    .was-ms-overlay { position: fixed; inset: 0; z-index: 100000; display: flex; align-items: center; justify-content: center;
      background: rgba(15,23,32,.55); font: 13px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--text);
      --text: var(--content_default, #202124); --muted: var(--content_p2, #55595e); --border: var(--hairline, #d5d7db);
      --hover: var(--surface_variant, #e8eaed); --subtle: var(--background_variant, #f2f4f7); --was-well: var(--surface_variant, #e8eaed);
      --accent: var(--primary_variant, #0075e3); --go: var(--safe_variant, #118742); }
    .was-ms-overlay *, .was-ms-overlay *::before, .was-ms-overlay *::after { box-sizing: border-box; }
    .was-ms-modal { width: 94vw; height: 92vh; display: flex; flex-direction: column; overflow: hidden; outline: none;
      background: var(--subtle); border-radius: 12px; box-shadow: 0 24px 70px rgba(0,0,0,.5); }
    .was-ms-head { display: flex; align-items: center; padding: 10px 14px 10px 18px; background: #fff; border-bottom: 1px solid var(--border); }
    .was-ms-head h2 { flex: 1; margin: 0; font-size: 17px; font-weight: 700; color: var(--text); }
    .was-ms-close { width: 32px; height: 32px; padding: 0; border: none; border-radius: 6px; background: none; font-size: 22px; line-height: 1; color: var(--muted); cursor: pointer; }
    .was-ms-close:hover { background: var(--subtle); color: var(--text); }
    .was-ms-body { flex: 1; min-height: 0; display: flex; }
    .was-ms-side { flex: none; width: 230px; padding: 14px; overflow: auto; background: #fff; border-right: 1px solid var(--border);
      display: flex; flex-direction: column; gap: 8px; }
    .was-ms-side h3, .was-ms-col h3 { margin: 0; font-size: 11px; font-weight: 700; line-height: 1.4; letter-spacing: .08em; text-transform: uppercase; color: var(--muted); }
    .was-ms-side h3:not(:first-child) { margin-top: 14px; }
    .was-ms-flow { flex: 1; min-width: 0; display: grid; gap: 12px; padding: 14px; overflow-x: auto;
      grid-template-columns: minmax(170px, 1fr) minmax(170px, 1fr) minmax(320px, 2.4fr) minmax(170px, 1fr); }
    .was-ms-col { min-height: 0; min-width: 0; display: flex; flex-direction: column; background: var(--was-well); border-radius: 10px; }
    .was-ms-col h3 { padding: 12px 14px 4px; }
    .was-ms-col-body { flex: 1; min-height: 0; overflow: auto; padding: 8px 14px 16px; display: flex; flex-direction: column; align-items: flex-start; gap: 9px; }
    .was-ms-foot { display: flex; align-items: center; gap: 14px; padding: 10px 14px 10px 18px; background: #fff; border-top: 1px solid var(--border); }
    .was-ms-note { flex: 1; min-width: 0; color: var(--muted); }
    .was-ms-go { padding: 9px 38px; border: 1px solid transparent; border-radius: 8px; background: var(--go); color: #fff; font: inherit; font-size: 15px; font-weight: 700; cursor: pointer; }
    .was-ms-go:disabled { opacity: .45; cursor: not-allowed; }

    /* Blocks. */
    .was-ms-block { --c: #3b82f6; position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; max-width: 100%; margin: 0;
      padding: 8px 10px; border: none; border-radius: 8px; background: var(--c); color: #fff; font: inherit; font-weight: 600; text-align: left;
      box-shadow: inset 0 -2px 0 rgba(0,0,0,.22), 0 1px 2px rgba(0,0,0,.25); }
    .was-ms-choice { width: 100%; padding: 10px 12px; cursor: pointer; }
    .was-ms-choice:hover { filter: brightness(1.1); }
    .was-ms-choice:disabled { opacity: .45; cursor: not-allowed; filter: none; }
    .was-ms-word { white-space: nowrap; }
    .was-ms-value { max-width: 100%; padding: 2px 9px; border-radius: 12px; background: rgba(255,255,255,.24); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .was-ms-block select, .was-ms-block input[type=text], .was-ms-block input[type=number], .was-ms-block input[type=date], .was-ms-pill, .was-ms-group-head select {
      width: auto; height: 24px; min-height: 0; margin: 0; padding: 0 8px; border: none; border-radius: 12px; background: #fff; color: var(--text);
      font: inherit; font-weight: 500; line-height: 24px; box-shadow: none; outline: none; }
    .was-ms-block select, .was-ms-group-head select { max-width: 100%; padding: 0 4px 0 8px; cursor: pointer; }
    .was-ms-block input.was-ms-text { width: 150px; }
    .was-ms-block input.was-ms-num { width: 76px; }
    .was-ms-block input::placeholder { color: #8a949e; opacity: 1; }
    .was-ms-pill { max-width: 230px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
    .was-ms-x { flex: none; width: 20px; height: 20px; margin-left: auto; padding: 0; border: none; border-radius: 50%; background: rgba(0,0,0,.2); color: #fff; font-size: 14px; line-height: 1; cursor: pointer; }
    .was-ms-x:hover { background: rgba(0,0,0,.45); }
    /* A block's remove button stays at its top right however the block wraps. */
    .was-ms-closable { padding-right: 36px; }
    .was-ms-closable > .was-ms-x { position: absolute; top: 10px; right: 8px; margin: 0; }
    .was-ms-line { flex-basis: 100%; display: flex; align-items: center; gap: 6px; margin: 2px 0 0; font-weight: 500; cursor: pointer; }
    .was-ms-line input { width: auto; margin: 0; }
    .was-ms-off { opacity: .55; }
    .was-ms-add { padding: 6px 12px; border: 1.5px dashed #9aa4ad; border-radius: 8px; background: transparent; color: #46505a; font: inherit; font-weight: 600; cursor: pointer; }
    .was-ms-add:hover { border-color: #5c6670; background: rgba(255,255,255,.6); }
    .was-ms-add:disabled { opacity: .45; cursor: not-allowed; }
    .was-ms-hint { color: var(--muted); font-size: 12px; }

    /* A group is a block that holds blocks. */
    .was-ms-group { --c: #c77700; align-self: stretch; padding-bottom: 8px; border-radius: 8px; background: var(--c); box-shadow: inset 0 -2px 0 rgba(0,0,0,.22), 0 1px 2px rgba(0,0,0,.25); }
    .was-ms-group-head { display: flex; align-items: center; gap: 6px; padding: 8px 10px; }
    .was-ms-group-body { margin-left: 12px; padding: 9px 10px 12px; border-radius: 8px 0 0 8px; background: var(--was-well);
      display: flex; flex-direction: column; align-items: flex-start; gap: 9px; }

    /* Lanes: a count stepper and one lane sign per lane. */
    .was-ms-stepper { display: inline-flex; align-items: center; height: 24px; border-radius: 12px; background: #fff; color: var(--text); overflow: hidden; }
    .was-ms-stepper button { width: 22px; height: 24px; padding: 0; border: none; background: none; color: var(--text); font: inherit; font-weight: 700; cursor: pointer; }
    .was-ms-stepper button:hover { background: var(--hover); }
    .was-ms-stepper span { min-width: 18px; text-align: center; font-weight: 600; }
    /* The signs themselves are the editor's own (.lane-arrow, from WME's stylesheet), on white as in its Lanes panel. */
    .was-ms-lanes { display: inline-flex; gap: 3px; padding: 5px 6px 9px; border-radius: 8px; background: #fff; }
    .was-ms-lane, .was-ms-arrow { padding: 0; border: none; border-radius: 3px; background: none; line-height: 0; cursor: pointer; }
    .was-ms-lane:hover, .was-ms-arrow:hover { filter: brightness(1.08); }
    .was-ms-lane .lane-arrow, .was-ms-arrow .lane-arrow { display: block; margin: 0; }
    .was-ms-lane-any { font: 500 10px/38px system-ui, sans-serif; color: #fff; }

    /* Dropdown panels: the add-filter menu, checklists, the arrow picker. */
    .was-ms-pop { position: fixed; z-index: 1; max-width: 380px; padding: 8px; border: 1px solid var(--border); border-radius: 8px; background: #fff; box-shadow: 0 8px 28px rgba(0,0,0,.3); }
    .was-ms-menu { display: flex; flex-direction: column; gap: 6px; min-width: 230px; }
    .was-ms-menu.was-ms-arrows { display: flex; flex-direction: row; gap: 5px; min-width: 0; padding: 2px 2px 6px; }
    .was-ms-menu input[type=text] { width: 100%; height: 28px; margin: 0; padding: 0 8px; border: 1px solid var(--border); border-radius: 6px; background: #fff; color: var(--text); font: inherit; box-shadow: none; }
    .was-ms-menu-list, .was-ms-checks { max-height: 46vh; overflow: auto; display: flex; flex-direction: column; }
    .was-ms-menu-group { padding: 6px 6px 2px; font-size: 10px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--muted); }
    .was-ms-menu-item { padding: 5px 8px; border: none; border-radius: 5px; background: none; color: var(--text); font: inherit; text-align: left; cursor: pointer; }
    .was-ms-menu-item:hover { background: var(--subtle); }
    .was-ms-menu-item:disabled { opacity: .4; cursor: default; background: none; }
    .was-ms-menu-tools { display: flex; gap: 6px; }
    .was-ms-menu-tools button { padding: 2px 10px; border: 1px solid var(--border); border-radius: 12px; background: #fff; color: var(--text); font: inherit; font-size: 12px; cursor: pointer; }
    .was-ms-check { display: flex; align-items: center; gap: 7px; margin: 0; padding: 4px 6px; border-radius: 5px; color: var(--text); font-weight: 400; cursor: pointer; }
    .was-ms-check:hover { background: var(--subtle); }
    .was-ms-check input { width: auto; margin: 0; }

    /* Left panel. */
    .was-ms-presets, .was-ms-detail { display: flex; flex-direction: column; gap: 4px; }
    .was-ms-preset { display: flex; align-items: center; gap: 2px; padding-right: 3px; border: 1px solid var(--border); border-radius: 7px; background: var(--subtle); }
    .was-ms-preset:hover { border-color: #9aa4ad; }
    .was-ms-preset-name { flex: 1; min-width: 0; padding: 7px 9px; border: none; background: none; color: var(--text); font: inherit; font-weight: 600; text-align: left; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .was-ms-preset input { flex: 1; min-width: 0; height: 30px; margin: 0 -3px 0 0; padding: 0 8px; border: 1px solid var(--accent); border-radius: 6px; background: #fff; color: var(--text); font: inherit; box-shadow: none; }
    .was-ms-icon { flex: none; width: 24px; height: 24px; padding: 0; border: none; border-radius: 5px; background: none; color: var(--muted); font-size: 14px; line-height: 1; cursor: pointer; }
    .was-ms-icon:hover { background: var(--hover); color: var(--text); }
    .was-ms-side .was-ms-add { width: 100%; }
    .was-ms-radio { display: flex; align-items: flex-start; gap: 8px; margin: 0; padding: 7px 9px; border: 1px solid var(--border); border-radius: 7px; font-weight: 400; cursor: pointer; }
    .was-ms-radio.on { border-color: var(--accent); background: var(--surface_alt, #e5f6ff); }
    .was-ms-radio input { width: auto; margin: 3px 0 0; }
    .was-ms-radio b, .was-ms-radio small { display: block; }
    .was-ms-radio small { color: var(--muted); font-size: 11px; }
    .was-ms-units { display: flex; border: 1px solid var(--border); border-radius: 7px; overflow: hidden; }
    .was-ms-unit { flex: 1; padding: 6px 0; border: none; background: var(--subtle); color: var(--text); font: inherit; font-weight: 600; cursor: pointer; }
    .was-ms-unit + .was-ms-unit { border-left: 1px solid var(--border); }
    .was-ms-unit.on { background: var(--accent); color: #fff; }
  `;

  // ---------------------------------------------------------------------------
  // Bootstrap
  // ---------------------------------------------------------------------------
  let settings = defaultSettings();

  async function bootstrap() {
    sdk = PAGE.getWmeSdk({ scriptId: SCRIPT_ID, scriptName: SCRIPT_NAME, mode: "async" });
    settings = loadSettings();
    await refreshWmeInfo();

    // A tab closed mid-scan by an older version left the scan's layer choices
    // behind; put the editor's own layers back.
    await restoreLegacyLayers();

    // Migrate a region stored by an earlier version (raw, un-thinned OSM outline)
    // so its coastline no longer freezes tile culling. Re-simplify in place.
    for (const { region } of settings.regions) {
      if (!region || !region.coordinates) continue;
      const outer = region.coordinates[0] || [];
      if (!region.points || outer.length > 800) {
        const simplified = simplifyPolygonCoords(region.coordinates);
        region.sourcePoints = region.sourcePoints || outer.length;
        region.coordinates = simplified;
        region.points = (simplified[0] || []).length;
        saveSettings();
      }
    }

    // Cache localized road-type names.
    try {
      for (const rt of await sdk.DataModel.Segments.getRoadTypes()) roadTypeNames[rt.id] = rt.localizedName || rt.name;
    } catch (e) {}

    // Identify the current user and, on first load, whitelist them by default
    // (removable — we only seed once, tracked by whitelistSeeded).
    let selfUserName = null;
    try {
      const info = await sdk.State.getUserInfo();
      if (info && info.userName) {
        selfUserName = info.userName;
        noteUsername(info.userName, info.rank);
      }
    } catch (e) {}
    if (!settings.whitelistSeeded) {
      if (selfUserName && !settings.whitelist.some((w) => w.toLowerCase() === selfUserName.toLowerCase())) {
        settings.whitelist.push(selfUserName);
      }
      settings.whitelistSeeded = true;
      saveSettings();
    }

    // Inject styles + sidebar tab.
    kit.addStyles(STYLE + MS_STYLE);
    try { mapViewportEl = await sdk.Map.getMapViewportElement(); } catch (e) {}
    sdk.Sidebar.registerScriptTab().then(({ tabLabel, tabPane: pane }) => {
      tabLabel.textContent = "Auto Scan";
      tabLabel.title = SCRIPT_NAME;
      tabPane = pane;
      refreshUI();
      startStatusTicker();
    });
  }

  // `SDK_INITIALIZED` is a Promise the WME SDK sets on the page window. It may
  // not exist yet when our userscript runs, so poll until it appears.
  function whenSdkReady(cb) {
    const ready = () => PAGE.SDK_INITIALIZED && typeof PAGE.SDK_INITIALIZED.then === "function";
    if (ready()) {
      PAGE.SDK_INITIALIZED.then(cb);
      return;
    }
    const iv = setInterval(() => {
      if (ready()) {
        clearInterval(iv);
        PAGE.SDK_INITIALIZED.then(cb);
      }
    }, 150);
  }

  whenSdkReady(bootstrap);
})();
