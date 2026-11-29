(function () {
  "use strict";

  const EARTH_RADIUS_M = 6378137;

  const AREA_UNITS = {
    acres:   { label: "ac",      factor: 0.000247105381 },
    sqft:    { label: "ft²",     factor: 10.7639104167 },
    hectares:{ label: "ha",      factor: 0.0001 },
    sqm:     { label: "m²",      factor: 1 },
    sqkm:    { label: "km²",     factor: 0.000001 },
    sqyd:    { label: "yd²",     factor: 1.19599004630 },
    sqmi:    { label: "mi²",     factor: 3.86102159e-7 },
    rood:    { label: "rood",    factor: 1 / 1011.7141056 },
    perch:   { label: "perch",   factor: 1 / 25.2928526 }
  };

  const LENGTH_UNITS = {
    feet:   { label: "ft", factor: 3.2808398950 },
    miles:  { label: "mi", factor: 0.0006213712 },
    meters: { label: "m",  factor: 1 },
    km:     { label: "km", factor: 0.001 },
    yards:  { label: "yd", factor: 1.0936132983 }
  };

  const DEFAULT_SETTINGS = {
    areaUnit: "acres",
    lengthUnit: "feet",
    basemap: "satellite",
    rotateCompass: true,
    autoPauseOnBackground: true,
    offlineRetentionDays: 365,        // "forever" or a day count
    offlineMaxBytes: 1073741824       // 1 GB
  };

  const ACCURACY_GOOD_M = 5;
  const ACCURACY_FAIR_M = 15;
  // Vertical GPS accuracy is typically worse than horizontal, and many
  // devices/browsers don't report altitudeAccuracy at all (null) — treated
  // as low-confidence rather than assumed good.
  const ELEVATION_ACCURACY_GOOD_M = 20;

  // ---------------------------------------------------------------- state
  const settings = loadSettings();
  let mode = null;            // null | "draw" | "record"
  let drawShapeType = "area"; // "area" | "path" | "application" — "application" only reachable by editing a saved one
  let drawPoints = [];        // [{lat,lng}]
  let recordShapeType = "boundary"; // "boundary" | "path" | "application" — chosen when Record is tapped
  let recordImplementWidthM = 0;    // swath width for an in-progress Application recording
  let recordPoints = [];
  let recording = false;
  let paused = false;
  let recordStartTime = null; // ms epoch when Start was pressed
  let recordPausedMs = 0;     // accumulated paused duration this session
  let pauseStartedAt = null;  // ms epoch when the current pause began, else null
  let recordEndTime = null;   // ms epoch when Finish was pressed; runtime freezes here
  let wakeLock = null;        // Screen Wake Lock while recording, so the phone doesn't sleep
  let autoPausedPending = false; // true from an auto-pause until the user answers the return alert
  let backgroundedAt = null;  // ms epoch when the app was hidden, for the alert's duration message
  let watchId = null;
  let lastAccuracyM = null;
  let deviceHeadingDeg = null;
  let userMarker = null;
  let browsePath = [];        // [] | [farm] | [farm,field] | [farm,field,block]
  let editMode = false;
  let selectedIndex = null;
  let recordClosed = false;   // true once a recorded Boundary has been Finished
  let hasInitialCenter = false; // true once the map has centered on the user's first GPS fix
  let editingRef = null;      // {farm,field,block,id,label} when drawPoints came from a saved measurement
  let editingImplementWidthM = null; // set alongside editingRef for an Application measurement
  let editingRuntimeSec = null;      // historical stat from a saved Application record — not recomputable from edited points
  let editingAvgSpeedMps = null;     // ditto

  // -------------------------------------------------------------- library
  // "Directories" are emulated as a Farm -> Field -> Block tree in
  // localStorage, since a static site has no real filesystem to browse.
  function loadLibrary() {
    try {
      const raw = JSON.parse(localStorage.getItem("fam-library"));
      if (raw && raw.farms) return raw;
    } catch (e) { /* ignore corrupt storage */ }
    return { farms: {} };
  }

  const library = loadLibrary();

  function saveLibrary() {
    localStorage.setItem("fam-library", JSON.stringify(library));
  }

  function ensureBlockNode(farm, field, block) {
    if (!library.farms[farm]) library.farms[farm] = { fields: {} };
    const f = library.farms[farm];
    if (!f.fields[field]) f.fields[field] = { blocks: {} };
    const fl = f.fields[field];
    if (!fl.blocks[block]) fl.blocks[block] = { measurements: [] };
    return fl.blocks[block];
  }

  function farmNames() {
    return Object.keys(library.farms).sort();
  }

  function fieldNames(farm) {
    const f = library.farms[farm];
    return f ? Object.keys(f.fields).sort() : [];
  }

  function blockNames(farm, field) {
    const f = library.farms[farm];
    const fl = f && f.fields[field];
    return fl ? Object.keys(fl.blocks).sort() : [];
  }

  // ------------------------------------------------------ KML / Google Earth export
  function escapeXml(str) {
    return String(str).replace(/[<>&'"]/g, (c) => ({
      "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;"
    }[c]));
  }

  function measurementKmlPlacemark(m) {
    const isLine = m.shapeType === "path" || m.shapeType === "application";
    const hasElev = hasElevationData(m.points);
    // Google Earth ignores a coordinate's altitude entirely unless told
    // otherwise (the default altitudeMode drapes everything on the ground).
    const altitudeMode = hasElev ? "<altitudeMode>absolute</altitudeMode>" : "";
    const coords = m.points.map(p => `${p.lng},${p.lat},${hasElev && typeof p.ele === "number" ? p.ele : 0}`);
    if (!isLine) coords.push(coords[0]); // KML requires a closed ring
    const geometry = isLine
      ? `<LineString>${altitudeMode}<tessellate>1</tessellate><coordinates>${coords.join(" ")}</coordinates></LineString>`
      : `<Polygon>${altitudeMode}<outerBoundaryIs><LinearRing><coordinates>${coords.join(" ")}</coordinates></LinearRing></outerBoundaryIs></Polygon>`;
    const date = new Date(m.savedAt).toLocaleString();
    let metrics = m.shapeType === "application"
      ? `${formatArea(m.areaM2)} covered · ${formatLength(m.perimeterM)} · ${formatDuration(m.runtimeSec || 0)} · ${formatSpeed(m.avgSpeedMps || 0)}`
      : m.shapeType === "path"
      ? formatLength(m.perimeterM)
      : `${formatArea(m.areaM2)} · ${formatLength(m.perimeterM)}`;
    if (hasElev) metrics += ` · ↑${formatLength(m.elevGainM || 0)} ↓${formatLength(m.elevLossM || 0)}`;
    return `<Placemark><name>${escapeXml(m.label || date)}</name>` +
      `<description>${escapeXml(`${metrics} · ${date}`)}</description>` +
      `<Style><LineStyle><color>ff3bebff</color><width>3</width></LineStyle>` +
      `<PolyStyle><color>663bebff</color></PolyStyle></Style>${geometry}</Placemark>`;
  }

  function blockKmlPlacemarks(farm, field, block) {
    return library.farms[farm].fields[field].blocks[block].measurements
      .map(measurementKmlPlacemark).join("");
  }

  function fieldKmlFolders(farm, field) {
    return blockNames(farm, field).map(block =>
      `<Folder><name>${escapeXml(block)}</name>${blockKmlPlacemarks(farm, field, block)}</Folder>`
    ).join("");
  }

  function farmKmlFolders(farm) {
    return fieldNames(farm).map(field =>
      `<Folder><name>${escapeXml(field)}</name>${fieldKmlFolders(farm, field)}</Folder>`
    ).join("");
  }

  function wrapKmlDocument(name, innerXml) {
    return `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${escapeXml(name)}</name>${innerXml}</Document></kml>`;
  }

  function safeFilename(s) {
    return String(s).replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "export";
  }

  function downloadKml(filename, kmlString) {
    const blob = new Blob([kmlString], { type: "application/vnd.google-earth.kml+xml" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function exportMeasurement(m) {
    const name = m.label || new Date(m.savedAt).toLocaleString();
    downloadKml(`${safeFilename(name)}.kml`, wrapKmlDocument(name, measurementKmlPlacemark(m)));
    showToast("Exported .kml");
  }

  function exportBlock(farm, field, block) {
    if (!library.farms[farm].fields[field].blocks[block].measurements.length) {
      showToast("Nothing to export yet.");
      return;
    }
    const name = `${farm} / ${field} / ${block}`;
    downloadKml(`${safeFilename(farm + "_" + field + "_" + block)}.kml`,
      wrapKmlDocument(name, blockKmlPlacemarks(farm, field, block)));
    showToast("Exported .kml");
  }

  function exportField(farm, field) {
    const hasAny = blockNames(farm, field).some(b => library.farms[farm].fields[field].blocks[b].measurements.length);
    if (!hasAny) {
      showToast("Nothing to export yet.");
      return;
    }
    const name = `${farm} / ${field}`;
    downloadKml(`${safeFilename(farm + "_" + field)}.kml`,
      wrapKmlDocument(name, fieldKmlFolders(farm, field)));
    showToast("Exported .kml");
  }

  function exportFarm(farm) {
    const hasAny = fieldNames(farm).some(f =>
      blockNames(farm, f).some(b => library.farms[farm].fields[f].blocks[b].measurements.length));
    if (!hasAny) {
      showToast("Nothing to export yet.");
      return;
    }
    downloadKml(`${safeFilename(farm)}.kml`, wrapKmlDocument(farm, farmKmlFolders(farm)));
    showToast("Exported .kml");
  }

  // ------------------------------------------------------------- settings
  function loadSettings() {
    try {
      const raw = localStorage.getItem("fam-settings");
      if (raw) return Object.assign({}, DEFAULT_SETTINGS, JSON.parse(raw));
    } catch (e) { /* ignore corrupt storage */ }
    return Object.assign({}, DEFAULT_SETTINGS);
  }

  function saveSettings() {
    localStorage.setItem("fam-settings", JSON.stringify(settings));
  }

  // ------------------------------------------------------ offline tile cache
  // Map tiles the user explicitly downloads for a small area are kept in
  // IndexedDB (localStorage can't hold binary data at this scale) so they
  // can still be drawn with no signal. Normal panning/zooming only *reads*
  // this cache; only the explicit "Download Offline Map" action writes to it.
  const OFFLINE_DB_NAME = "fam-tiles";
  const OFFLINE_DB_VERSION = 1;
  const OFFLINE_STORE = "tiles";
  const OFFLINE_ZOOM_LEVELS_UP = 3;  // caches current zoom through +3, for precise tapping
  const OFFLINE_MAX_TILES = 3000;    // guard against an accidental huge download

  const BASEMAP_DEFS = {
    satellite: {
      template: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      subdomains: null,
      maxZoom: 20,
      attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics",
      avgTileBytes: 13000 // after the download-time WebP/JPEG recompression below
    },
    street: {
      template: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
      subdomains: ["a", "b", "c"],
      maxZoom: 19,
      attribution: "&copy; OpenStreetMap contributors",
      avgTileBytes: 7000 // flat-colored map tiles recompress less than photographic imagery
    }
  };

  function activeBasemapKey() {
    return settings.basemap === "street" ? "street" : "satellite";
  }

  function buildTileUrl(def, z, x, y) {
    let url = def.template.replace("{z}", z).replace("{x}", x).replace("{y}", y);
    if (def.subdomains) url = url.replace("{s}", def.subdomains[Math.abs(x + y) % def.subdomains.length]);
    return url;
  }

  function tileId(layer, z, x, y) { return `${layer}/${z}/${x}/${y}`; }

  // Re-encodes a downloaded tile at a smaller size before it's cached, since
  // this only ever runs once per tile (at download time) rather than on
  // every read — WebP beats JPEG's compression for photographic imagery at
  // matching visual quality, with no change to tile resolution or the zoom
  // levels downloaded (so none of this affects on-screen sharpness).
  let webpEncodeSupported = null;
  function supportsWebpEncode() {
    if (webpEncodeSupported === null) {
      try {
        const c = document.createElement("canvas");
        c.width = c.height = 1;
        webpEncodeSupported = c.toDataURL("image/webp").indexOf("data:image/webp") === 0;
      } catch (e) {
        webpEncodeSupported = false;
      }
    }
    return webpEncodeSupported;
  }

  async function recompressTileBlob(blob) {
    try {
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      if (bitmap.close) bitmap.close();
      const mime = supportsWebpEncode() ? "image/webp" : "image/jpeg";
      const quality = mime === "image/webp" ? 0.75 : 0.6;
      const outBlob = await new Promise((resolve) => canvas.toBlob(resolve, mime, quality));
      // Flat-colored map tiles sometimes re-encode larger under lossy
      // compression than the original PNG — only keep the result if it helps.
      return (outBlob && outBlob.size > 0 && outBlob.size < blob.size) ? outBlob : blob;
    } catch (e) {
      return blob; // decoding/encoding unsupported or failed — keep the original
    }
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  let tileDbPromise = null;
  function getTileDb() {
    if (!("indexedDB" in window)) return Promise.reject(new Error("indexedDB unavailable"));
    if (!tileDbPromise) {
      tileDbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(OFFLINE_STORE)) {
            const store = db.createObjectStore(OFFLINE_STORE, { keyPath: "id" });
            store.createIndex("by_savedAt", "savedAt");
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return tileDbPromise;
  }

  async function getTile(layer, z, x, y) {
    try {
      const db = await getTileDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(OFFLINE_STORE, "readonly");
        const req = tx.objectStore(OFFLINE_STORE).get(tileId(layer, z, x, y));
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (e) {
      return null;
    }
  }

  async function putTile(layer, z, x, y, blob) {
    const db = await getTileDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE, "readwrite");
      tx.objectStore(OFFLINE_STORE).put({
        id: tileId(layer, z, x, y), layer, z, x, y, blob, size: blob.size, savedAt: Date.now()
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // Lightweight listing (no blobs) for usage stats and pruning.
  async function allTileRecordsLight() {
    const db = await getTileDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE, "readonly");
      const out = [];
      const req = tx.objectStore(OFFLINE_STORE).openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) {
          out.push({ id: cursor.value.id, size: cursor.value.size, savedAt: cursor.value.savedAt });
          cursor.continue();
        } else {
          resolve(out);
        }
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function deleteTiles(ids) {
    if (!ids.length) return;
    const db = await getTileDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE, "readwrite");
      const store = tx.objectStore(OFFLINE_STORE);
      ids.forEach(id => store.delete(id));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function clearAllTiles() {
    try {
      const db = await getTileDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(OFFLINE_STORE, "readwrite");
        tx.objectStore(OFFLINE_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (e) { /* nothing to clear */ }
  }

  function retentionMs() {
    const days = settings.offlineRetentionDays;
    if (days === "forever" || days == null) return Infinity;
    return Number(days) * 24 * 60 * 60 * 1000;
  }

  // Drops tiles past the retention window, then evicts the oldest remaining
  // tiles (regardless of age) until the total fits the configured storage cap.
  async function pruneTileCache() {
    if (!("indexedDB" in window)) return;
    try {
      const records = await allTileRecordsLight();
      const now = Date.now();
      const maxAge = retentionMs();
      const expired = isFinite(maxAge) ? records.filter(r => now - r.savedAt > maxAge) : [];
      const expiredIds = new Set(expired.map(r => r.id));
      const remaining = records.filter(r => !expiredIds.has(r.id));
      let totalBytes = remaining.reduce((s, r) => s + r.size, 0);
      const maxBytes = Number(settings.offlineMaxBytes) || DEFAULT_SETTINGS.offlineMaxBytes;
      const toDelete = expired.slice();
      if (totalBytes > maxBytes) {
        remaining.sort((a, b) => a.savedAt - b.savedAt);
        for (const r of remaining) {
          if (totalBytes <= maxBytes) break;
          toDelete.push(r);
          totalBytes -= r.size;
        }
      }
      await deleteTiles(toDelete.map(r => r.id));
    } catch (e) { /* IndexedDB unavailable or blocked — skip pruning */ }
  }

  // Standard slippy-map tile math (Web Mercator).
  function lngToTileX(lng, z) {
    return Math.floor((lng + 180) / 360 * Math.pow(2, z));
  }
  function latToTileY(lat, z) {
    const rad = lat * Math.PI / 180;
    return Math.floor((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * Math.pow(2, z));
  }

  function tilesForBoundsAtZoom(bounds, z) {
    const maxIndex = Math.pow(2, z) - 1;
    const clamp = (v) => Math.max(0, Math.min(maxIndex, v));
    const minX = clamp(lngToTileX(bounds.getWest(), z));
    const maxX = clamp(lngToTileX(bounds.getEast(), z));
    const minY = clamp(latToTileY(bounds.getNorth(), z));
    const maxY = clamp(latToTileY(bounds.getSouth(), z));
    const tiles = [];
    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) {
        tiles.push({ z, x, y });
      }
    }
    return tiles;
  }

  function planDownloadTiles(bounds, zFrom, zTo) {
    let tiles = [];
    for (let z = zFrom; z <= zTo; z++) tiles = tiles.concat(tilesForBoundsAtZoom(bounds, z));
    return tiles;
  }

  // A Leaflet tile layer that reads cached tiles first (so a downloaded area
  // still renders offline) and otherwise falls back to the network exactly
  // as a normal L.TileLayer would. It never writes to the cache itself —
  // that only happens via the explicit download flow below.
  function makeCacheAwareTileLayer(key) {
    const def = BASEMAP_DEFS[key];
    const options = { maxZoom: def.maxZoom, attribution: def.attribution };
    if (def.subdomains) options.subdomains = def.subdomains;
    const Layer = L.TileLayer.extend({
      createTile: function (coords, done) {
        const img = document.createElement("img");
        img.alt = "";
        let settled = false;
        const finish = (err) => { if (!settled) { settled = true; done(err || null, img); } };
        const networkUrl = this.getTileUrl(coords);
        getTile(key, coords.z, coords.x, coords.y).then((rec) => {
          if (rec && rec.blob) {
            const objUrl = URL.createObjectURL(rec.blob);
            img.onload = () => { URL.revokeObjectURL(objUrl); finish(); };
            img.onerror = () => { URL.revokeObjectURL(objUrl); finish(new Error("cached tile failed")); };
            img.src = objUrl;
          } else {
            img.onload = () => finish();
            img.onerror = () => finish(new Error("tile load error"));
            img.src = networkUrl;
          }
        });
        return img;
      }
    });
    return new Layer(def.template, options);
  }

  // ------------------------------------------------------------- geometry
  // Equirectangular projection around the shape's first vertex. Valid for
  // field-sized areas (well under city scale), avoids pulling in a full
  // geodesy library just to shoelace a polygon.
  function toLocalXY(points) {
    const lat0 = points[0].lat * Math.PI / 180;
    const lon0 = points[0].lng * Math.PI / 180;
    return points.map(p => {
      const lat = p.lat * Math.PI / 180;
      const lon = p.lng * Math.PI / 180;
      return {
        x: EARTH_RADIUS_M * (lon - lon0) * Math.cos(lat0),
        y: EARTH_RADIUS_M * (lat - lat0)
      };
    });
  }

  function polygonAreaM2(points) {
    if (points.length < 3) return 0;
    const xy = toLocalXY(points);
    let sum = 0;
    for (let i = 0; i < xy.length; i++) {
      const a = xy[i], b = xy[(i + 1) % xy.length];
      sum += a.x * b.y - b.x * a.y;
    }
    return Math.abs(sum) / 2;
  }

  function haversineM(p1, p2) {
    const R = 6371000;
    const phi1 = p1.lat * Math.PI / 180, phi2 = p2.lat * Math.PI / 180;
    const dPhi = (p2.lat - p1.lat) * Math.PI / 180;
    const dLambda = (p2.lng - p1.lng) * Math.PI / 180;
    const a = Math.sin(dPhi / 2) ** 2 +
      Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function perimeterM(points, closed) {
    if (points.length < 2) return 0;
    let total = 0;
    for (let i = 0; i < points.length - 1; i++) {
      total += haversineM(points[i], points[i + 1]);
    }
    if (closed && points.length > 2) {
      total += haversineM(points[points.length - 1], points[0]);
    }
    return total;
  }

  // Elevation only ever comes from a live GPS fix (Geolocation's
  // coords.altitude), never from a manually-tapped draw point, so most
  // shapes simply won't have it — these two helpers let every display site
  // skip the elevation row entirely rather than showing a false "0 ft".
  function hasElevationData(points) {
    return points.filter(p => typeof p.ele === "number" && isFinite(p.ele)).length >= 2;
  }

  // Total ascent/descent (not a net signed change) — the conventional way
  // hiking/cycling apps report elevation for a track.
  function elevationStats(points) {
    const withEle = points.filter(p => typeof p.ele === "number" && isFinite(p.ele));
    let gainM = 0, lossM = 0;
    for (let i = 1; i < withEle.length; i++) {
      const delta = withEle[i].ele - withEle[i - 1].ele;
      if (delta > 0) gainM += delta; else lossM += -delta;
    }
    return { gainM, lossM };
  }

  function formatArea(m2) {
    const u = AREA_UNITS[settings.areaUnit];
    const v = m2 * u.factor;
    const decimals = v < 10 ? 2 : v < 1000 ? 1 : 0;
    return `${v.toLocaleString(undefined, { maximumFractionDigits: decimals })} ${u.label}`;
  }

  function formatLength(m) {
    const u = LENGTH_UNITS[settings.lengthUnit];
    const v = m * u.factor;
    const decimals = v < 10 ? 1 : 0;
    return `${v.toLocaleString(undefined, { maximumFractionDigits: decimals })} ${u.label}`;
  }

  function formatDuration(totalSeconds) {
    const s = Math.max(0, Math.round(totalSeconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
    if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
    return `${sec}s`;
  }

  // Speed always shown as mph or km/h — whichever family the distance unit
  // belongs to — since an implement-width unit like feet or meters would
  // make for an awkward speed ("18,480 ft/h").
  function formatSpeed(mps) {
    const imperial = settings.lengthUnit === "feet" || settings.lengthUnit === "miles" || settings.lengthUnit === "yards";
    return imperial ? `${(mps * 2.2369362921).toFixed(1)} mph` : `${(mps * 3.6).toFixed(1)} km/h`;
  }

  // Width prompts always use feet or meters — the actual implement-width
  // unit in practice — regardless of the broader distance-unit setting.
  function implementWidthUnitLabel() {
    return (settings.lengthUnit === "meters" || settings.lengthUnit === "km") ? "m" : "ft";
  }

  function implementWidthToMeters(value) {
    return implementWidthUnitLabel() === "m" ? value : value / LENGTH_UNITS.feet.factor;
  }

  // ------------------------------------------------------------------ map
  const map = L.map("map", {
    center: [39.8283, -98.5795],
    zoom: 5,
    zoomControl: true,
    attributionControl: true
  });

  const satelliteLayer = makeCacheAwareTileLayer("satellite");
  const streetLayer = makeCacheAwareTileLayer("street");

  function applyBasemap() {
    [satelliteLayer, streetLayer].forEach(l => map.removeLayer(l));
    (settings.basemap === "street" ? streetLayer : satelliteLayer).addTo(map);
  }
  applyBasemap();

  const drawLayerGroup = L.layerGroup().addTo(map);
  const recordLayerGroup = L.layerGroup().addTo(map);

  function vertexIcon(editable, selected) {
    const size = editable ? 22 : 12;
    const cls = "vertex-dot" + (editable ? " vertex-dot-editable" : "") + (selected ? " vertex-dot-selected" : "");
    return L.divIcon({ className: cls, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
  }

  function midpointIcon() {
    return L.divIcon({ className: "midpoint-dot", iconSize: [14, 14], iconAnchor: [7, 7] });
  }

  // --------------------------------------------------------- draw mode UI
  // `editable` turns vertices into draggable/selectable nodes and adds
  // tappable midpoint markers that split an edge into two segments.
  function redrawShape(group, points, closedPolygon, editable) {
    group.clearLayers();
    let shapeLayer = null;

    points.forEach((p, i) => {
      const marker = L.marker([p.lat, p.lng], {
        icon: vertexIcon(editable, editable && i === selectedIndex),
        draggable: !!editable
      });
      if (editable) {
        marker.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          selectedIndex = selectedIndex === i ? null : i;
          refreshEditButtons();
          redrawShape(group, points, closedPolygon, true);
        });
        marker.on("drag", () => {
          const ll = marker.getLatLng();
          points[i].lat = ll.lat;
          points[i].lng = ll.lng;
          if (shapeLayer) shapeLayer.setLatLngs(points.map(pp => [pp.lat, pp.lng]));
        });
        marker.on("dragend", () => {
          updateResults();
          redrawShape(group, points, closedPolygon, true);
        });
      }
      marker.addTo(group);
    });

    if (points.length >= 2) {
      if (closedPolygon && points.length >= 3) {
        shapeLayer = L.polygon(points.map(p => [p.lat, p.lng]), {
          color: "#ffeb3b", weight: 3, fillColor: "#ffeb3b", fillOpacity: 0.18
        }).addTo(group);
      } else {
        shapeLayer = L.polyline(points.map(p => [p.lat, p.lng]), { color: "#ffeb3b", weight: 3 }).addTo(group);
      }
    }

    if (editable && points.length >= 2) {
      const edgeCount = (closedPolygon && points.length >= 3) ? points.length : points.length - 1;
      for (let i = 0; i < edgeCount; i++) {
        const a = points[i], b = points[(i + 1) % points.length];
        const midLat = (a.lat + b.lat) / 2;
        const midLng = (a.lng + b.lng) / 2;
        const midMarker = L.marker([midLat, midLng], { icon: midpointIcon() });
        midMarker.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          points.splice(i + 1, 0, { lat: midLat, lng: midLng });
          selectedIndex = null;
          refreshEditButtons();
          redrawShape(group, points, closedPolygon, true);
          updateResults();
        });
        midMarker.addTo(group);
      }
    }
  }

  // The shape type currently loaded into whichever mode is active. Draw mode
  // only ever starts "area" or "path" from scratch; "application" is only
  // reachable by re-opening a saved Application record for editing.
  function activeShapeType() {
    if (mode === "draw") return drawShapeType;
    if (mode === "record") return recordShapeType;
    return null;
  }

  // A draw-mode "area" or a Finished record-mode "boundary" is a closed
  // polygon; "path" and "application" always stay open lines.
  function isClosedShape() {
    if (mode === "draw") return drawShapeType === "area";
    if (mode === "record") return recordShapeType === "boundary" && recordClosed;
    return false;
  }

  // A plain open line with no extra metrics (area hidden, "Length" label).
  function isPathShape() {
    return activeShapeType() === "path";
  }

  function isApplicationShape() {
    return activeShapeType() === "application";
  }

  // A path/application only needs 2 points for a length; a polygon needs 3 for an area.
  function activeMinPoints() {
    return (isPathShape() || isApplicationShape()) ? 2 : 3;
  }

  function shapeNoun() {
    if (isApplicationShape()) return "application track";
    if (isPathShape()) return "path";
    return "polygon";
  }

  // Re-renders whichever point set is active, honoring editMode only for
  // that mode's layer group so a stale shape can't be dragged in the background.
  function renderAllShapes() {
    redrawShape(drawLayerGroup, drawPoints, drawShapeType === "area", mode === "draw" && editMode);
    redrawShape(recordLayerGroup, recordPoints, recordShapeType === "boundary" && recordClosed, mode === "record" && editMode);
  }

  function refreshEditButtons() {
    const points = activePoints();
    const hasSelection = editMode && selectedIndex !== null;
    [document.getElementById("btn-edit-draw"), document.getElementById("btn-edit-record")].forEach(btn => {
      btn.classList.toggle("active", editMode);
    });
    [document.getElementById("btn-delete-node-draw"), document.getElementById("btn-delete-node-record")].forEach(btn => {
      btn.disabled = !(hasSelection && points.length > activeMinPoints());
    });
  }

  function setEditMode(on) {
    if (on) {
      const points = activePoints();
      const minPts = activeMinPoints();
      if (points.length < minPts) {
        showToast(`Add at least ${minPts} points before editing nodes.`);
        return;
      }
      if (mode === "record" && recording && !paused) {
        showToast("Pause or finish recording before editing nodes.");
        return;
      }
    }
    editMode = on;
    selectedIndex = null;
    refreshEditButtons();
    renderAllShapes();
  }

  function deleteSelectedNode() {
    if (selectedIndex === null) return;
    const points = activePoints();
    const minPts = activeMinPoints();
    if (points.length <= minPts) {
      showToast(`A ${shapeNoun()} needs at least ${minPts} points.`);
      return;
    }
    points.splice(selectedIndex, 1);
    selectedIndex = null;
    refreshEditButtons();
    renderAllShapes();
    updateResults();
  }

  // Runtime for a live Application recording: frozen at recordEndTime once
  // Finished, otherwise ticking live off Date.now() minus any paused time.
  function liveRuntimeSeconds() {
    if (!recordStartTime) return 0;
    const now = recordEndTime || Date.now();
    const pausedTotal = recordPausedMs + (paused && pauseStartedAt ? now - pauseStartedAt : 0);
    return Math.max(0, now - recordStartTime - pausedTotal) / 1000;
  }

  function updateResults() {
    btnOffline.classList.toggle("hidden", mode !== null);
    const points = activePoints();
    const enough = points.length >= activeMinPoints();
    document.getElementById("btn-edit-draw").disabled = !enough;
    document.getElementById("btn-edit-record").disabled = !enough;
    document.getElementById("btn-save-draw").disabled = !enough;
    document.getElementById("btn-save-record").disabled = !enough;

    const resultsPanel = document.getElementById("results");
    if (mode !== "draw" && mode !== "record") {
      resultsPanel.classList.add("hidden");
      return;
    }
    resultsPanel.classList.remove("hidden");

    const isPath = isPathShape();
    const application = isApplicationShape();
    const hasElev = hasElevationData(points);
    document.getElementById("area-row").classList.toggle("hidden", isPath);
    document.getElementById("elevation-row").classList.toggle("hidden", !hasElev);
    document.getElementById("runtime-row").classList.toggle("hidden", !application);
    document.getElementById("speed-row").classList.toggle("hidden", !application);
    const tall = application || hasElev;
    drawActions.classList.toggle("tall-results", tall);
    recordActions.classList.toggle("tall-results", tall);

    document.getElementById("result-area-label").textContent = application ? "Area Covered" : "Area";
    document.getElementById("result-perimeter-label").textContent =
      application ? "Distance" : (isPath ? "Length" : "Perimeter");

    const closed = isClosedShape();
    const dist = perimeterM(points, closed);
    let area;
    if (application) {
      const widthM = mode === "record" ? recordImplementWidthM : (editingImplementWidthM || 0);
      area = dist * widthM;
    } else {
      area = closed ? polygonAreaM2(points) : 0;
    }
    document.getElementById("result-area").textContent = formatArea(area);
    document.getElementById("result-perimeter").textContent = formatLength(dist);
    document.getElementById("result-points").textContent =
      `${points.length} point${points.length === 1 ? "" : "s"}`;

    if (hasElev) {
      const elev = elevationStats(points);
      document.getElementById("result-elevation").textContent =
        `↑${formatLength(elev.gainM)}  ↓${formatLength(elev.lossM)}`;
    }

    if (application) {
      const runtimeSec = mode === "record" ? liveRuntimeSeconds() : (editingRuntimeSec || 0);
      document.getElementById("result-runtime").textContent = formatDuration(runtimeSec);
      const avgMps = mode === "record"
        ? (runtimeSec > 0 ? dist / runtimeSec : 0)
        : (editingAvgSpeedMps || 0);
      document.getElementById("result-speed").textContent = formatSpeed(avgMps);
    }
  }

  map.on("click", (e) => {
    if (mode !== "draw") return;
    if (editMode) {
      if (selectedIndex !== null) {
        selectedIndex = null;
        refreshEditButtons();
        renderAllShapes();
      }
      return;
    }
    drawPoints.push({ lat: e.latlng.lat, lng: e.latlng.lng });
    renderAllShapes();
    updateResults();
  });

  document.getElementById("btn-undo").addEventListener("click", () => {
    drawPoints.pop();
    if (selectedIndex !== null && selectedIndex >= drawPoints.length) selectedIndex = null;
    refreshEditButtons();
    renderAllShapes();
    updateResults();
  });

  document.getElementById("btn-clear").addEventListener("click", () => {
    drawPoints = [];
    resetEditingApplicationState();
    setEditMode(false);
    renderAllShapes();
    updateResults();
  });

  document.getElementById("btn-edit-draw").addEventListener("click", () => setEditMode(!editMode));
  document.getElementById("btn-edit-record").addEventListener("click", () => setEditMode(!editMode));
  document.getElementById("btn-delete-node-draw").addEventListener("click", deleteSelectedNode);
  document.getElementById("btn-delete-node-record").addEventListener("click", deleteSelectedNode);

  // ------------------------------------------------------- record mode UI
  const recStart = document.getElementById("btn-rec-start");
  const recPause = document.getElementById("btn-rec-pause");
  const recResume = document.getElementById("btn-rec-resume");
  const recFinish = document.getElementById("btn-rec-finish");
  const recClear = document.getElementById("btn-rec-clear");

  function setRecordButtons() {
    recStart.classList.toggle("hidden", recording);
    recPause.classList.toggle("hidden", !(recording && !paused));
    recResume.classList.toggle("hidden", !(recording && paused));
    recFinish.classList.toggle("hidden", !recording);
  }

  // Screen Wake Lock: a long boundary walk or spray pass can easily outlast
  // the phone's screen-lock timeout, which would stop any on-screen ticking
  // but more importantly risks the user thinking it stopped recording.
  async function requestWakeLock() {
    if (!("wakeLock" in navigator)) return;
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    } catch (e) { /* e.g. low battery or no permission — recording still works */ }
  }

  function releaseWakeLock() {
    if (wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  }

  function resumeRecording() {
    if (pauseStartedAt) {
      recordPausedMs += Date.now() - pauseStartedAt;
      pauseStartedAt = null;
    }
    paused = false;
    setRecordButtons();
    updateResults();
  }

  const autoPauseModal = document.getElementById("auto-pause-modal");
  const autoPauseMessageEl = document.getElementById("auto-pause-message");

  // A hidden/backgrounded tab (a call, switching apps, the screen locking —
  // the Page Visibility API can't tell us which) auto-releases the wake
  // lock and stalls GPS updates. We re-acquire the lock either way; if
  // auto-pause is on and a recording was actively running, we also pause it
  // so Runtime/Avg Speed don't silently absorb the gap, and ask on return
  // whether to resume from the current spot or stay paused.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (settings.autoPauseOnBackground && mode === "record" && recording && !paused) {
        paused = true;
        pauseStartedAt = Date.now();
        autoPausedPending = true;
        backgroundedAt = Date.now();
        setRecordButtons();
      }
      return;
    }
    // visible again
    if (recording && !wakeLock) requestWakeLock();
    if (mode === "record") updateResults();
    if (autoPausedPending) {
      const gapSec = backgroundedAt ? (Date.now() - backgroundedAt) / 1000 : 0;
      autoPauseMessageEl.textContent =
        `The recording was auto-paused while the app was in the background for ${formatDuration(gapSec)}.`;
      autoPauseModal.classList.remove("hidden");
    }
  });

  document.getElementById("btn-autopause-resume").addEventListener("click", () => {
    autoPausedPending = false;
    autoPauseModal.classList.add("hidden");
    resumeRecording();
  });

  document.getElementById("btn-autopause-stay").addEventListener("click", () => {
    autoPausedPending = false;
    autoPauseModal.classList.add("hidden");
    showToast("Still paused — tap Resume when you're back in position.");
  });

  recStart.addEventListener("click", () => {
    recordPoints = [];
    recording = true;
    paused = false;
    recordClosed = false;
    recordStartTime = Date.now();
    recordPausedMs = 0;
    pauseStartedAt = null;
    recordEndTime = null;
    autoPausedPending = false;
    backgroundedAt = null;
    setEditMode(false);
    setRecordButtons();
    updateResults();
    requestWakeLock();
    showToast(recordShapeType === "application"
      ? "Recording started — begin your pass."
      : "Recording started — walk the boundary.");
  });

  recPause.addEventListener("click", () => {
    paused = true;
    pauseStartedAt = Date.now();
    setRecordButtons();
    showToast("Paused. Resume to continue — the gap will be a straight line.");
  });

  recResume.addEventListener("click", resumeRecording);

  recFinish.addEventListener("click", () => {
    recording = false;
    paused = false;
    recordClosed = recordShapeType === "boundary";
    recordEndTime = Date.now();
    setRecordButtons();
    renderAllShapes();
    updateResults();
    releaseWakeLock();
    showToast(recordShapeType === "boundary" ? "Boundary finished." : "Recording finished.");
  });

  recClear.addEventListener("click", () => {
    recording = false;
    paused = false;
    recordPoints = [];
    recordClosed = false;
    recordStartTime = null;
    recordPausedMs = 0;
    pauseStartedAt = null;
    recordEndTime = null;
    autoPausedPending = false;
    backgroundedAt = null;
    autoPauseModal.classList.add("hidden");
    setEditMode(false);
    setRecordButtons();
    updateResults();
    releaseWakeLock();
  });

  function maybeRecordPoint(lat, lng, ele) {
    if (!(mode === "record" && recording && !paused)) return;
    recordPoints.push({ lat, lng, ele: (typeof ele === "number" && isFinite(ele)) ? ele : null });
    renderAllShapes();
    updateResults();
  }

  // -------------------------------------------------------------- mode UI
  const btnDraw = document.getElementById("btn-draw");
  const btnRecord = document.getElementById("btn-record");
  const btnOffline = document.getElementById("btn-offline");
  const drawActions = document.getElementById("draw-actions");
  const recordActions = document.getElementById("record-actions");

  function setMode(next) {
    let target = next;
    if (mode === next) {
      if (next === "record" && recording && !paused) {
        showToast("Pause or finish recording before switching modes.");
        return;
      }
      target = null; // tapping the active mode again returns to neutral
    }
    if (mode !== target) setEditMode(false);
    mode = target;
    btnDraw.classList.toggle("active", mode === "draw");
    btnRecord.classList.toggle("active", mode === "record");
    btnDraw.textContent = mode === "draw"
      ? (drawShapeType === "path" ? "📏 Path" : "📐 Area")
      : "➕ New Measurement";
    drawActions.classList.toggle("hidden", mode !== "draw");
    recordActions.classList.toggle("hidden", mode !== "record");
    updateResults();
  }

  const typeModal = document.getElementById("type-modal");
  const recordTypeModal = document.getElementById("record-type-modal");
  const implementWidthModal = document.getElementById("implement-width-modal");

  function resetEditingApplicationState() {
    editingRef = null;
    editingImplementWidthM = null;
    editingRuntimeSec = null;
    editingAvgSpeedMps = null;
  }

  btnDraw.addEventListener("click", () => {
    if (mode === "draw" || drawPoints.length > 0) {
      setMode("draw"); // already drawing, or resuming an existing shape — keep its type
      return;
    }
    typeModal.classList.remove("hidden");
  });

  btnRecord.addEventListener("click", () => {
    if (mode === "record" || recordPoints.length > 0 || recording) {
      setMode("record"); // already recording, or resuming an existing session — keep its type
      return;
    }
    recordTypeModal.classList.remove("hidden");
  });

  document.getElementById("btn-type-area").addEventListener("click", () => {
    drawShapeType = "area";
    resetEditingApplicationState();
    typeModal.classList.add("hidden");
    setMode("draw");
  });
  document.getElementById("btn-type-path").addEventListener("click", () => {
    drawShapeType = "path";
    resetEditingApplicationState();
    typeModal.classList.add("hidden");
    setMode("draw");
  });
  document.getElementById("btn-type-cancel").addEventListener("click", () => {
    typeModal.classList.add("hidden");
  });

  document.getElementById("btn-rectype-boundary").addEventListener("click", () => {
    recordShapeType = "boundary";
    recordTypeModal.classList.add("hidden");
    setMode("record");
  });
  document.getElementById("btn-rectype-path").addEventListener("click", () => {
    recordShapeType = "path";
    recordTypeModal.classList.add("hidden");
    setMode("record");
  });
  document.getElementById("btn-rectype-application").addEventListener("click", () => {
    recordTypeModal.classList.add("hidden");
    const input = document.getElementById("implement-width-input");
    input.value = settings.lastImplementWidth || "";
    document.getElementById("implement-width-unit").textContent = implementWidthUnitLabel();
    implementWidthModal.classList.remove("hidden");
  });
  document.getElementById("btn-rectype-cancel").addEventListener("click", () => {
    recordTypeModal.classList.add("hidden");
  });

  document.getElementById("btn-implement-width-cancel").addEventListener("click", () => {
    implementWidthModal.classList.add("hidden");
  });
  document.getElementById("btn-implement-width-start").addEventListener("click", () => {
    const value = parseFloat(document.getElementById("implement-width-input").value);
    if (!(value > 0)) {
      showToast("Enter a valid implement width.");
      return;
    }
    recordShapeType = "application";
    recordImplementWidthM = implementWidthToMeters(value);
    settings.lastImplementWidth = value;
    saveSettings();
    implementWidthModal.classList.add("hidden");
    setMode("record");
  });

  // ------------------------------------------------------- combo (type-or-pick)
  function createCombo(container, placeholder, getOptions, onInput) {
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = placeholder;
    input.autocomplete = "off";
    input.spellcheck = false;
    const list = document.createElement("ul");
    list.className = "combo-list hidden";
    container.appendChild(input);
    container.appendChild(list);

    function render() {
      const q = input.value.trim().toLowerCase();
      const options = getOptions();
      const filtered = q ? options.filter(o => o.toLowerCase().includes(q)) : options;
      list.innerHTML = "";
      if (!filtered.length) { list.classList.add("hidden"); return; }
      filtered.slice(0, 8).forEach(opt => {
        const li = document.createElement("li");
        li.textContent = opt;
        // mousedown (not click) fires before the input's blur hides the list
        li.addEventListener("mousedown", (e) => {
          e.preventDefault();
          input.value = opt;
          list.classList.add("hidden");
          if (onInput) onInput(input.value);
        });
        list.appendChild(li);
      });
      list.classList.remove("hidden");
    }

    input.addEventListener("focus", render);
    input.addEventListener("input", () => { render(); if (onInput) onInput(input.value); });
    input.addEventListener("blur", () => setTimeout(() => list.classList.add("hidden"), 150));

    return {
      get value() { return input.value.trim(); },
      set value(v) { input.value = v; },
      refresh: render
    };
  }

  // ------------------------------------------------------------- save modal
  const saveModal = document.getElementById("save-modal");
  const saveLabelInput = document.getElementById("save-label");
  const saveSummaryEl = document.getElementById("save-summary");

  let farmCombo, fieldCombo, blockCombo;
  farmCombo = createCombo(document.getElementById("combo-farm"), "Select or type a farm name",
    () => farmNames(),
    () => { fieldCombo.refresh(); blockCombo.refresh(); });
  fieldCombo = createCombo(document.getElementById("combo-field"), "Select or type a field name",
    () => fieldNames(farmCombo.value),
    () => { blockCombo.refresh(); });
  blockCombo = createCombo(document.getElementById("combo-block"), "Select or type a block name",
    () => blockNames(farmCombo.value, fieldCombo.value),
    () => {});

  function activePoints() {
    return mode === "draw" ? drawPoints : recordPoints;
  }

  function openSaveModal() {
    const points = activePoints();
    const minPts = activeMinPoints();
    if (points.length < minPts) {
      showToast(`Add at least ${minPts} points before saving.`);
      return;
    }
    if (editingRef) {
      farmCombo.value = editingRef.farm;
      fieldCombo.value = editingRef.field;
      blockCombo.value = editingRef.block;
      saveLabelInput.value = editingRef.label || "";
    } else {
      farmCombo.value = settings.lastFarm || "";
      fieldCombo.value = settings.lastField || "";
      blockCombo.value = settings.lastBlock || "";
      saveLabelInput.value = "";
    }
    const closed = isClosedShape();
    const dist = perimeterM(points, closed);
    if (isApplicationShape()) {
      const widthM = mode === "record" ? recordImplementWidthM : (editingImplementWidthM || 0);
      const runtimeSec = mode === "record" ? liveRuntimeSeconds() : (editingRuntimeSec || 0);
      const avgMps = mode === "record"
        ? (runtimeSec > 0 ? dist / runtimeSec : 0)
        : (editingAvgSpeedMps || 0);
      saveSummaryEl.textContent =
        `${formatArea(dist * widthM)} covered · ${formatLength(dist)} · ${formatDuration(runtimeSec)} · ${formatSpeed(avgMps)}`;
    } else if (isPathShape()) {
      saveSummaryEl.textContent = `${formatLength(dist)} · ${points.length} points`;
    } else {
      saveSummaryEl.textContent = `${formatArea(polygonAreaM2(points))} · ${formatLength(dist)} · ${points.length} points`;
    }
    if (hasElevationData(points)) {
      const elev = elevationStats(points);
      saveSummaryEl.textContent += ` · ↑${formatLength(elev.gainM)} ↓${formatLength(elev.lossM)}`;
    }
    saveModal.classList.remove("hidden");
  }

  document.getElementById("btn-save-draw").addEventListener("click", openSaveModal);
  document.getElementById("btn-save-record").addEventListener("click", openSaveModal);
  document.getElementById("btn-save-cancel").addEventListener("click", () => saveModal.classList.add("hidden"));

  document.getElementById("btn-save-confirm").addEventListener("click", () => {
    const farm = farmCombo.value, field = fieldCombo.value, block = blockCombo.value;
    if (!farm || !field || !block) {
      showToast("Farm, field and block are all required.");
      return;
    }
    const points = activePoints();
    const minPts = activeMinPoints();
    if (points.length < minPts) {
      showToast(`Add at least ${minPts} points before saving.`);
      return;
    }
    const shapeType = mode === "draw" ? drawShapeType : recordShapeType;
    const closed = isClosedShape();
    const wasEditing = !!editingRef;
    const label = saveLabelInput.value.trim();
    const dist = perimeterM(points, closed);
    const record = {
      id: wasEditing ? editingRef.id : "m" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      savedAt: new Date().toISOString(),
      mode,
      shapeType,
      label,
      points: points.map(p => ({ lat: p.lat, lng: p.lng, ele: typeof p.ele === "number" ? p.ele : null })),
      areaM2: closed ? polygonAreaM2(points) : 0,
      perimeterM: dist
    };
    if (shapeType === "application") {
      const widthM = mode === "record" ? recordImplementWidthM : (editingImplementWidthM || 0);
      const runtimeSec = mode === "record" ? liveRuntimeSeconds() : (editingRuntimeSec || 0);
      record.implementWidthM = widthM;
      record.areaM2 = dist * widthM;
      record.runtimeSec = runtimeSec;
      record.avgSpeedMps = mode === "record"
        ? (runtimeSec > 0 ? dist / runtimeSec : 0)
        : (editingAvgSpeedMps || 0);
    }
    if (hasElevationData(points)) {
      const elev = elevationStats(points);
      record.elevGainM = elev.gainM;
      record.elevLossM = elev.lossM;
    }
    if (wasEditing) {
      const farmNode = library.farms[editingRef.farm];
      const fieldNode = farmNode && farmNode.fields[editingRef.field];
      const oldBlock = fieldNode && fieldNode.blocks[editingRef.block];
      if (oldBlock) {
        const idx = oldBlock.measurements.findIndex(x => x.id === editingRef.id);
        if (idx >= 0) oldBlock.measurements.splice(idx, 1);
      }
    }
    const node = ensureBlockNode(farm, field, block);
    node.measurements.push(record);
    if (wasEditing) editingRef = { farm, field, block, id: record.id, label };
    saveLibrary();
    settings.lastFarm = farm;
    settings.lastField = field;
    settings.lastBlock = block;
    saveSettings();
    saveModal.classList.add("hidden");
    showToast(wasEditing ? `Updated ${farm} / ${field} / ${block}` : `Saved to ${farm} / ${field} / ${block}`);
  });

  // ----------------------------------------------------------- browse modal
  const browseModal = document.getElementById("browse-modal");
  const browseListEl = document.getElementById("browse-list");
  const browseBreadcrumbEl = document.getElementById("browse-breadcrumb");
  const browseBackBtn = document.getElementById("btn-browse-back");
  const viewInfoEl = document.getElementById("view-info");

  function addBrowseRow(title, subtitle, onOpen, onDelete, onExport) {
    const row = document.createElement("div");
    row.className = "browse-row";

    const main = document.createElement("div");
    main.className = "browse-row-main";
    const titleEl = document.createElement("div");
    titleEl.className = "browse-row-title";
    titleEl.textContent = title;
    const subEl = document.createElement("div");
    subEl.className = "browse-row-sub";
    subEl.textContent = subtitle;
    main.appendChild(titleEl);
    main.appendChild(subEl);
    main.addEventListener("click", onOpen);

    row.appendChild(main);

    if (onExport) {
      const exp = document.createElement("button");
      exp.className = "browse-row-export";
      exp.textContent = "⬇️";
      exp.title = "Export as .kml";
      exp.addEventListener("click", (e) => { e.stopPropagation(); onExport(); });
      row.appendChild(exp);
    }

    const del = document.createElement("button");
    del.className = "browse-row-delete";
    del.textContent = "🗑";
    del.addEventListener("click", (e) => { e.stopPropagation(); onDelete(); });
    row.appendChild(del);

    browseListEl.appendChild(row);
  }

  function renderBrowse() {
    browseListEl.innerHTML = "";
    browseBackBtn.style.visibility = browsePath.length ? "visible" : "hidden";

    if (browsePath.length === 0) {
      browseBreadcrumbEl.textContent = "Farms";
      const names = farmNames();
      if (!names.length) browseListEl.innerHTML = '<div class="browse-empty">No saved farms yet.</div>';
      names.forEach(name => {
        const count = fieldNames(name).length;
        addBrowseRow(name, `${count} field${count === 1 ? "" : "s"}`,
          () => { browsePath = [name]; renderBrowse(); },
          () => {
            if (!confirm(`Delete farm "${name}" and everything under it?`)) return;
            delete library.farms[name];
            saveLibrary();
            renderBrowse();
          },
          () => exportFarm(name));
      });
    } else if (browsePath.length === 1) {
      const [farm] = browsePath;
      browseBreadcrumbEl.textContent = `Farms / ${farm}`;
      const names = fieldNames(farm);
      if (!names.length) browseListEl.innerHTML = '<div class="browse-empty">No fields yet.</div>';
      names.forEach(name => {
        const count = blockNames(farm, name).length;
        addBrowseRow(name, `${count} block${count === 1 ? "" : "s"}`,
          () => { browsePath = [farm, name]; renderBrowse(); },
          () => {
            if (!confirm(`Delete field "${name}" and everything under it?`)) return;
            delete library.farms[farm].fields[name];
            saveLibrary();
            renderBrowse();
          },
          () => exportField(farm, name));
      });
    } else if (browsePath.length === 2) {
      const [farm, field] = browsePath;
      browseBreadcrumbEl.textContent = `Farms / ${farm} / ${field}`;
      const names = blockNames(farm, field);
      if (!names.length) browseListEl.innerHTML = '<div class="browse-empty">No blocks yet.</div>';
      names.forEach(name => {
        const count = library.farms[farm].fields[field].blocks[name].measurements.length;
        addBrowseRow(name, `${count} measurement${count === 1 ? "" : "s"}`,
          () => { browsePath = [farm, field, name]; renderBrowse(); },
          () => {
            if (!confirm(`Delete block "${name}" and its measurements?`)) return;
            delete library.farms[farm].fields[field].blocks[name];
            saveLibrary();
            renderBrowse();
          },
          () => exportBlock(farm, field, name));
      });
    } else {
      const [farm, field, block] = browsePath;
      browseBreadcrumbEl.textContent = `Farms / ${farm} / ${field} / ${block}`;
      const measurements = library.farms[farm].fields[field].blocks[block].measurements
        .slice()
        .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
      if (!measurements.length) browseListEl.innerHTML = '<div class="browse-empty">No measurements yet.</div>';
      measurements.forEach(m => {
        const date = new Date(m.savedAt).toLocaleString();
        const metrics = m.shapeType === "application"
          ? `${formatArea(m.areaM2)} covered · ${formatDuration(m.runtimeSec || 0)}`
          : m.shapeType === "path"
          ? formatLength(m.perimeterM)
          : `${formatArea(m.areaM2)} · ${formatLength(m.perimeterM)}`;
        addBrowseRow(m.label || date, `${metrics} · ${date}`,
          () => viewMeasurement(m, [farm, field, block]),
          () => {
            if (!confirm("Delete this measurement?")) return;
            const arr = library.farms[farm].fields[field].blocks[block].measurements;
            const idx = arr.findIndex(x => x.id === m.id);
            if (idx >= 0) arr.splice(idx, 1);
            saveLibrary();
            renderBrowse();
          },
          () => exportMeasurement(m));
      });
    }
  }

  // Opening a saved measurement loads it into draw mode with node-editing
  // already on, so the user can fix a boundary mistake without re-walking
  // or re-drawing it from scratch. Saving while editingRef is set updates
  // the original record in place instead of creating a duplicate.
  function viewMeasurement(m, pathArr) {
    browseModal.classList.add("hidden");

    drawPoints = m.points.map(p => ({ lat: p.lat, lng: p.lng, ele: typeof p.ele === "number" ? p.ele : null }));
    drawShapeType = m.shapeType === "path" ? "path" : m.shapeType === "application" ? "application" : "area";
    editingRef = { farm: pathArr[0], field: pathArr[1], block: pathArr[2], id: m.id, label: m.label || "" };
    editingImplementWidthM = m.implementWidthM || 0;
    editingRuntimeSec = m.runtimeSec || 0;
    editingAvgSpeedMps = m.avgSpeedMps || 0;

    mode = "draw";
    btnDraw.classList.add("active");
    btnRecord.classList.remove("active");
    btnDraw.textContent = drawShapeType === "path" ? "📏 Path" : drawShapeType === "application" ? "🚜 Application" : "📐 Area";
    drawActions.classList.remove("hidden");
    recordActions.classList.add("hidden");

    setEditMode(true);
    updateResults();
    map.fitBounds(L.latLngBounds(drawPoints.map(p => [p.lat, p.lng])), { padding: [40, 40] });

    const date = new Date(m.savedAt).toLocaleString();
    viewInfoEl.innerHTML = "";
    const left = document.createElement("div");
    const title = document.createElement("div");
    title.className = "view-info-title";
    title.textContent = "Editing: " + pathArr.join(" / ") + (m.label ? " — " + m.label : "");
    const sub = document.createElement("div");
    sub.className = "view-info-sub";
    sub.textContent = date;
    left.appendChild(title);
    left.appendChild(sub);

    const closeBtn = document.createElement("button");
    closeBtn.className = "view-info-close";
    closeBtn.textContent = "✕";
    closeBtn.addEventListener("click", () => {
      drawPoints = [];
      resetEditingApplicationState();
      setEditMode(false);
      mode = null;
      btnDraw.classList.remove("active");
      btnDraw.textContent = "➕ New Measurement";
      drawActions.classList.add("hidden");
      renderAllShapes();
      updateResults();
      viewInfoEl.classList.add("hidden");
    });

    viewInfoEl.appendChild(left);
    viewInfoEl.appendChild(closeBtn);
    viewInfoEl.classList.remove("hidden");
  }

  document.getElementById("btn-browse").addEventListener("click", () => {
    browsePath = [];
    renderBrowse();
    browseModal.classList.remove("hidden");
  });
  document.getElementById("btn-browse-close").addEventListener("click", () => browseModal.classList.add("hidden"));
  browseBackBtn.addEventListener("click", () => { browsePath.pop(); renderBrowse(); });

  // ------------------------------------------------------------- geolocation
  function qualityFromAccuracy(acc) {
    if (acc == null || !isFinite(acc)) return "red";
    if (acc <= ACCURACY_GOOD_M) return "green";
    if (acc <= ACCURACY_FAIR_M) return "yellow";
    return "red";
  }

  const compassEl = document.getElementById("compass");
  const compassAccuracyEl = document.getElementById("compass-accuracy");
  const compassRoseEl = document.getElementById("compass-rose");

  function setCompassQuality(acc) {
    lastAccuracyM = acc;
    const q = qualityFromAccuracy(acc);
    compassEl.dataset.quality = q;
    compassAccuracyEl.textContent = (acc == null || !isFinite(acc))
      ? "no fix"
      : `±${formatLength(acc)}`;
  }

  function applyCompassRotation() {
    if (settings.rotateCompass && deviceHeadingDeg != null) {
      compassRoseEl.style.transform = `rotate(${-deviceHeadingDeg}deg)`;
    } else {
      compassRoseEl.style.transform = "rotate(0deg)";
    }
  }

  function onPosition(pos) {
    const { latitude, longitude, accuracy, altitude } = pos.coords;
    setCompassQuality(accuracy);
    if (!userMarker) {
      userMarker = L.circleMarker([latitude, longitude], {
        radius: 7, color: "#2196f3", fillColor: "#2196f3", fillOpacity: 0.9
      }).addTo(map);
    } else {
      userMarker.setLatLng([latitude, longitude]);
    }
    if (!hasInitialCenter) {
      hasInitialCenter = true;
      map.setView([latitude, longitude], 18);
    }
    maybeRecordPoint(latitude, longitude, altitude);
  }

  function onPositionError() {
    setCompassQuality(null);
  }

  function startWatch() {
    if (!("geolocation" in navigator)) {
      setCompassQuality(null);
      showToast("Geolocation isn't available on this device/browser.");
      return;
    }
    watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, {
      enableHighAccuracy: true,
      maximumAge: 2000,
      timeout: 15000
    });
  }
  startWatch();

  let elevationToastTimer = null;
  function showElevationReading(altitude, altitudeAccuracy) {
    const el = document.getElementById("elevation-toast");
    const hasAltitude = typeof altitude === "number" && isFinite(altitude);
    const highConfidence = hasAltitude &&
      typeof altitudeAccuracy === "number" && isFinite(altitudeAccuracy) &&
      altitudeAccuracy <= ELEVATION_ACCURACY_GOOD_M;
    el.textContent = hasAltitude ? `Elevation: ${formatLength(altitude)}` : "Elevation unavailable";
    el.classList.toggle("low-confidence", !highConfidence);
    el.classList.remove("hidden");
    clearTimeout(elevationToastTimer);
    elevationToastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
  }

  document.getElementById("btn-locate").addEventListener("click", () => {
    if (!("geolocation" in navigator)) {
      showToast("Geolocation isn't available.");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        map.setView([pos.coords.latitude, pos.coords.longitude], 18);
        showElevationReading(pos.coords.altitude, pos.coords.altitudeAccuracy);
      },
      () => showToast("Couldn't get your location."),
      { enableHighAccuracy: true, timeout: 10000 }
    );
  });

  // iOS 13+ gates DeviceOrientationEvent behind a user-gesture permission
  // prompt; everyone else just fires the event.
  function requestOrientationPermission() {
    if (typeof DeviceOrientationEvent !== "undefined" &&
        typeof DeviceOrientationEvent.requestPermission === "function") {
      DeviceOrientationEvent.requestPermission().then(state => {
        if (state === "granted") attachOrientationListener();
      }).catch(() => {});
    } else {
      attachOrientationListener();
    }
  }

  function attachOrientationListener() {
    window.addEventListener("deviceorientationabsolute", onOrientation, true);
    window.addEventListener("deviceorientation", onOrientation, true);
  }

  function onOrientation(e) {
    let heading = null;
    if (typeof e.webkitCompassHeading === "number") {
      heading = e.webkitCompassHeading;
    } else if (e.absolute && typeof e.alpha === "number") {
      heading = 360 - e.alpha;
    } else if (typeof e.alpha === "number") {
      heading = 360 - e.alpha;
    }
    if (heading != null) {
      deviceHeadingDeg = heading;
      applyCompassRotation();
    }
  }

  compassEl.addEventListener("click", requestOrientationPermission);
  requestOrientationPermission();

  // ------------------------------------------------------------- settings UI
  const modal = document.getElementById("settings-modal");
  const unitAreaSel = document.getElementById("unit-area");
  const unitLengthSel = document.getElementById("unit-length");
  const basemapSel = document.getElementById("unit-basemap");
  const rotateToggle = document.getElementById("toggle-compass-heading");
  const autoPauseToggle = document.getElementById("toggle-auto-pause");

  function syncSettingsUI() {
    unitAreaSel.value = settings.areaUnit;
    unitLengthSel.value = settings.lengthUnit;
    basemapSel.value = settings.basemap;
    rotateToggle.checked = settings.rotateCompass;
    autoPauseToggle.checked = settings.autoPauseOnBackground;
    document.getElementById("offline-retention").value = String(settings.offlineRetentionDays);
    document.getElementById("offline-max-storage").value = String(settings.offlineMaxBytes);
    refreshOfflineUsageUI();
  }

  document.getElementById("btn-settings").addEventListener("click", () => {
    syncSettingsUI();
    modal.classList.remove("hidden");
  });

  document.getElementById("btn-settings-close").addEventListener("click", () => {
    modal.classList.add("hidden");
  });

  unitAreaSel.addEventListener("change", () => {
    settings.areaUnit = unitAreaSel.value;
    saveSettings();
    updateResults();
  });

  unitLengthSel.addEventListener("change", () => {
    settings.lengthUnit = unitLengthSel.value;
    saveSettings();
    updateResults();
    setCompassQuality(lastAccuracyM);
  });

  basemapSel.addEventListener("change", () => {
    settings.basemap = basemapSel.value;
    saveSettings();
    applyBasemap();
  });

  rotateToggle.addEventListener("change", () => {
    settings.rotateCompass = rotateToggle.checked;
    saveSettings();
    applyCompassRotation();
  });

  autoPauseToggle.addEventListener("change", () => {
    settings.autoPauseOnBackground = autoPauseToggle.checked;
    saveSettings();
  });

  const offlineRetentionSel = document.getElementById("offline-retention");
  const offlineMaxStorageSel = document.getElementById("offline-max-storage");
  const offlineUsageValueEl = document.getElementById("offline-usage-value");

  async function refreshOfflineUsageUI() {
    if (!("indexedDB" in window)) {
      offlineUsageValueEl.textContent = "Not supported on this browser";
      return;
    }
    try {
      const records = await allTileRecordsLight();
      const bytes = records.reduce((s, r) => s + r.size, 0);
      offlineUsageValueEl.textContent = `${formatBytes(bytes)} (${records.length.toLocaleString()} tiles)`;
    } catch (e) {
      offlineUsageValueEl.textContent = "Unavailable";
    }
  }

  offlineRetentionSel.addEventListener("change", () => {
    settings.offlineRetentionDays = offlineRetentionSel.value === "forever"
      ? "forever" : Number(offlineRetentionSel.value);
    saveSettings();
    pruneTileCache().then(refreshOfflineUsageUI);
  });

  offlineMaxStorageSel.addEventListener("change", () => {
    settings.offlineMaxBytes = Number(offlineMaxStorageSel.value);
    saveSettings();
    pruneTileCache().then(refreshOfflineUsageUI);
  });

  document.getElementById("btn-offline-clear-all").addEventListener("click", async () => {
    if (!confirm("Delete all cached offline maps from this device?")) return;
    await clearAllTiles();
    refreshOfflineUsageUI();
    showToast("Offline maps cleared.");
  });

  // -------------------------------------------------------- offline download
  const offlineModal = document.getElementById("offline-modal");
  const offlineEstimateEl = document.getElementById("offline-estimate");
  const offlineProgressEl = document.getElementById("offline-progress");
  const offlineProgressFillEl = document.getElementById("offline-progress-fill");
  const offlineProgressTextEl = document.getElementById("offline-progress-text");
  const btnOfflineStart = document.getElementById("btn-offline-start");

  let plannedDownloadTiles = [];
  let downloadInProgress = false;
  let downloadCancelled = false;

  btnOffline.addEventListener("click", () => {
    if (!("indexedDB" in window)) {
      showToast("Offline map caching isn't supported on this device/browser.");
      return;
    }
    if (downloadInProgress) {
      showToast("A download is already in progress.");
      return;
    }
    const def = BASEMAP_DEFS[activeBasemapKey()];
    const z0 = Math.round(map.getZoom());
    const zTo = Math.min(def.maxZoom, z0 + OFFLINE_ZOOM_LEVELS_UP);
    plannedDownloadTiles = planDownloadTiles(map.getBounds(), z0, zTo);
    const tooMany = plannedDownloadTiles.length > OFFLINE_MAX_TILES;
    offlineEstimateEl.textContent = tooMany
      ? `This view would need ${plannedDownloadTiles.length.toLocaleString()} tiles — zoom in a bit before downloading (max ${OFFLINE_MAX_TILES.toLocaleString()} per download).`
      : `${plannedDownloadTiles.length.toLocaleString()} tiles across zoom ${z0}–${zTo} (~${formatBytes(plannedDownloadTiles.length * def.avgTileBytes)}).`;
    btnOfflineStart.disabled = plannedDownloadTiles.length === 0 || tooMany;
    offlineProgressEl.classList.add("hidden");
    offlineProgressFillEl.style.width = "0%";
    offlineModal.classList.remove("hidden");
  });

  document.getElementById("btn-offline-cancel").addEventListener("click", () => {
    downloadCancelled = true;
    offlineModal.classList.add("hidden");
  });

  btnOfflineStart.addEventListener("click", async () => {
    const key = activeBasemapKey();
    const def = BASEMAP_DEFS[key];
    const tiles = plannedDownloadTiles;
    downloadCancelled = false;
    downloadInProgress = true;
    btnOfflineStart.disabled = true;
    offlineProgressEl.classList.remove("hidden");

    let done = 0, failed = 0, bytes = 0;
    const total = tiles.length;

    async function fetchOne(t) {
      try {
        const res = await fetch(buildTileUrl(def, t.z, t.x, t.y), { mode: "cors" });
        if (!res.ok) throw new Error("bad status");
        const blob = await recompressTileBlob(await res.blob());
        await putTile(key, t.z, t.x, t.y, blob);
        bytes += blob.size;
      } catch (e) {
        failed++;
      }
      done++;
      offlineProgressFillEl.style.width = `${Math.round((done / total) * 100)}%`;
      offlineProgressTextEl.textContent = `${done} / ${total} tiles`;
    }

    // A handful of tiles in flight at once — much faster than one-at-a-time
    // over a real connection, without opening hundreds of sockets at once.
    const DOWNLOAD_CONCURRENCY = 6;
    let nextIndex = 0;
    async function worker() {
      while (nextIndex < total && !downloadCancelled) {
        await fetchOne(tiles[nextIndex++]);
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, total) }, worker)
    );

    await pruneTileCache();
    await refreshOfflineUsageUI();
    downloadInProgress = false;
    btnOfflineStart.disabled = false;
    offlineModal.classList.add("hidden");

    if (downloadCancelled) {
      showToast("Download cancelled.");
    } else if (failed) {
      showToast(`Downloaded ${done - failed} tiles (${failed} failed) — ${formatBytes(bytes)}.`);
    } else {
      showToast(`Downloaded ${done} tiles for offline use (${formatBytes(bytes)}).`);
    }
  });

  // ------------------------------------------------------------------ toast
  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
  }

  // ------------------------------------------------------------------ init
  setCompassQuality(null);
  setRecordButtons();
  refreshEditButtons();
  updateResults();
  pruneTileCache();

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("service-worker.js")
        .then((reg) => reg.update())
        .catch(() => {});
    });
    // Once a newer worker takes control, this tab's assets may still be the
    // old ones it already fetched — reload once to pick up the new version.
    let swRefreshed = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (swRefreshed) return;
      swRefreshed = true;
      window.location.reload();
    });
  }
})();
