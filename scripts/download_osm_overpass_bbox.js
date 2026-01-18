#!/usr/bin/env node
/**
 * Download OSM data from Overpass for a WGS84 bounding box and write GeoJSON.
 *
 * This is intentionally dependency-free (no osmtogeojson). It focuses on:
 * - roads: ways with "highway"
 * - buildings: closed ways with "building" or "building:part"
 *
 * Example (Hampton Roads preset):
 *   node scripts/download_osm_overpass_bbox.js --preset hampton_roads --kind roads
 *   node scripts/download_osm_overpass_bbox.js --preset hampton_roads --kind buildings
 *   node scripts/download_osm_overpass_bbox.js --preset hampton_roads --kind both
 */
import fs from 'node:fs/promises';
import path from 'node:path';

function parseArgs(argv) {
  const args = { preset: '', kind: 'both', outDir: '', tileDeg: 0.12, sleepMs: 350, maxBuildingFeatures: 30000 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--preset') args.preset = String(argv[++i] || '');
    else if (a === '--kind') args.kind = String(argv[++i] || 'both');
    else if (a === '--outDir') args.outDir = String(argv[++i] || '');
    else if (a === '--tileDeg') args.tileDeg = Number(argv[++i]);
    else if (a === '--sleepMs') args.sleepMs = Number(argv[++i]);
    else if (a === '--maxBuildingFeatures') args.maxBuildingFeatures = Number(argv[++i]);
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function clamp(n, a, b) {
  const x = Number(n);
  if (!Number.isFinite(x)) return a;
  return Math.max(a, Math.min(b, x));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function bboxTiles({ minLat, minLon, maxLat, maxLon, tileDeg }) {
  const tiles = [];
  const d = clamp(tileDeg, 0.02, 1.0);
  for (let lat0 = minLat; lat0 < maxLat - 1e-12; lat0 += d) {
    const lat1 = Math.min(maxLat, lat0 + d);
    for (let lon0 = minLon; lon0 < maxLon - 1e-12; lon0 += d) {
      const lon1 = Math.min(maxLon, lon0 + d);
      tiles.push({ minLat: lat0, minLon: lon0, maxLat: lat1, maxLon: lon1 });
    }
  }
  return tiles;
}

function ensureRingClosed(coords) {
  if (!coords.length) return coords;
  const a = coords[0];
  const b = coords[coords.length - 1];
  if (a[0] === b[0] && a[1] === b[1]) return coords;
  return coords.concat([[a[0], a[1]]]);
}

function wayToCoords(way) {
  const g = way?.geometry;
  if (!Array.isArray(g) || g.length < 2) return null;
  const coords = [];
  for (const p of g) {
    const lat = Number(p?.lat);
    const lon = Number(p?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    coords.push([lon, lat]);
  }
  return coords.length >= 2 ? coords : null;
}

function overpassQueryRoadsBBox({ minLat, minLon, maxLat, maxLon }) {
  return `
[out:json][timeout:180];
(
  way["highway"](${minLat},${minLon},${maxLat},${maxLon});
);
out body geom;
`;
}

function overpassQueryBuildingsBBox({ minLat, minLon, maxLat, maxLon }) {
  return `
[out:json][timeout:180];
(
  // Keep this scoped to "interesting" buildings to avoid massive house-scale downloads.
  way["building"]["height"](${minLat},${minLon},${maxLat},${maxLon});
  way["building"]["building:levels"](${minLat},${minLon},${maxLat},${maxLon});
  way["building"~"apartments|commercial|industrial|retail|office|hospital|school|university|college|hotel|parking|warehouse"](${minLat},${minLon},${maxLat},${maxLon});
  way["building:part"]["height"](${minLat},${minLon},${maxLat},${maxLon});
  way["building:part"]["building:levels"](${minLat},${minLon},${maxLat},${maxLon});

  // Important POIs that are often mapped without levels/height
  way["amenity"~"hospital|school|university|college|place_of_worship"](${minLat},${minLon},${maxLat},${maxLon});
  way["shop"](${minLat},${minLon},${maxLat},${maxLon});
  way["office"](${minLat},${minLon},${maxLat},${maxLon});
);
out body geom;
`;
}

async function fetchOverpass(query) {
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.openstreetmap.ru/api/interpreter',
    'https://overpass.nchc.org.tw/api/interpreter',
  ];

  const maxAttempts = 8;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const url = endpoints[(attempt - 1) % endpoints.length];
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: 'data=' + encodeURIComponent(query),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        const retryable = [429, 502, 503, 504].includes(resp.status);
        const err = new Error(`Overpass failed (${url}): ${resp.status} ${resp.statusText}\n${text.slice(0, 400)}`);
        if (!retryable) throw err;
        lastErr = err;
      } else {
        return await resp.json();
      }
    } catch (e) {
      lastErr = e;
    }

    const base = Math.min(20000, 500 * (2 ** (attempt - 1)));
    const jitter = Math.floor(Math.random() * 250);
    const waitMs = base + jitter;
    console.log(`  retrying in ${waitMs}ms (attempt ${attempt}/${maxAttempts})...`);
    await sleep(waitMs);
  }
  throw lastErr || new Error('Overpass failed (unknown error)');
}

function buildFeatureCollectionRoads(elements) {
  /** @type {Map<string, any>} */
  const byId = new Map();
  for (const el of (elements || [])) {
    if (el?.type !== 'way') continue;
    const id = 'way/' + String(el.id);
    const coords = wayToCoords(el);
    if (!coords) continue;
    const tags = el.tags || {};
    const props = { osm_id: id, ...tags };
    byId.set(id, {
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: coords },
      properties: props,
    });
  }
  return { type: 'FeatureCollection', features: Array.from(byId.values()) };
}

function approxBboxAreaMetersFromRing(ringLonLat) {
  // Cheap bbox-area approximation in meters^2 (good enough for ranking).
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const pt of ringLonLat) {
    const lon = Number(pt?.[0]);
    const lat = Number(pt?.[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    minLon = Math.min(minLon, lon);
    minLat = Math.min(minLat, lat);
    maxLon = Math.max(maxLon, lon);
    maxLat = Math.max(maxLat, lat);
  }
  if (!Number.isFinite(minLon)) return 0;
  const midLat = (minLat + maxLat) * 0.5;
  const R = 6378137.0;
  const dx = (maxLon - minLon) * (Math.PI / 180) * Math.cos(midLat * (Math.PI / 180)) * R;
  const dy = (maxLat - minLat) * (Math.PI / 180) * R;
  return Math.max(0, dx) * Math.max(0, dy);
}

function buildFeatureCollectionBuildings(elements, { maxFeatures = 30000 } = {}) {
  /** @type {Map<string, any>} */
  const byId = new Map();
  for (const el of (elements || [])) {
    if (el?.type !== 'way') continue;
    const id = 'way/' + String(el.id);
    const coords = wayToCoords(el);
    if (!coords) continue;
    // Need a closed ring for Polygon.
    const ring = ensureRingClosed(coords);
    if (ring.length < 4) continue;
    const tags = el.tags || {};
    const areaApprox = approxBboxAreaMetersFromRing(ring);
    const props = { osm_id: id, ...tags, _areaApprox: areaApprox };
    byId.set(id, {
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [ring] },
      properties: props,
    });
  }
  const feats = Array.from(byId.values());
  feats.sort((a, b) => Number(b?.properties?._areaApprox || 0) - Number(a?.properties?._areaApprox || 0));
  const keepN = clamp(maxFeatures, 0, feats.length);
  const kept = feats.slice(0, keepN);
  for (const f of kept) {
    if (f?.properties && ('_areaApprox' in f.properties)) delete f.properties._areaApprox;
  }
  return { type: 'FeatureCollection', features: kept };
}

function presets() {
  return {
    // Hampton Roads metro area: VB/Chesapeake/Norfolk/Portsmouth/Suffolk/Hampton/Newport News.
    // You can tweak this bbox if you want tighter/looser coverage.
    hampton_roads: {
      name: 'va_hampton_roads',
      bbox: { minLat: 36.52, minLon: -76.95, maxLat: 37.36, maxLon: -75.68 },
    },
  };
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.preset) {
    console.log(`Usage:
  node scripts/download_osm_overpass_bbox.js --preset hampton_roads --kind roads|buildings|both [--tileDeg 0.12] [--sleepMs 350] [--outDir assets/datasets/osm_va_hampton_roads]
  node scripts/download_osm_overpass_bbox.js --preset hampton_roads --kind buildings [--maxBuildingFeatures 30000]
`);
    process.exit(args.help ? 0 : 1);
  }

  const ps = presets();
  const p = ps[args.preset];
  if (!p) throw new Error(`Unknown preset "${args.preset}". Known: ${Object.keys(ps).join(', ')}`);

  const { minLat, minLon, maxLat, maxLon } = p.bbox;
  const outDir = args.outDir || `assets/datasets/osm_va_hampton_roads`;
  const outAbs = path.resolve(process.cwd(), outDir);
  await fs.mkdir(outAbs, { recursive: true });

  const tiles = bboxTiles({ minLat, minLon, maxLat, maxLon, tileDeg: args.tileDeg });
  console.log(`Preset=${args.preset} tiles=${tiles.length} tileDeg=${args.tileDeg} outDir=${outDir}`);

  /** @type {any[]} */
  const roadEls = [];
  /** @type {any[]} */
  const bldgEls = [];

  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i];
    const label = `tile ${i + 1}/${tiles.length} (${t.minLat.toFixed(3)},${t.minLon.toFixed(3)})-(${t.maxLat.toFixed(3)},${t.maxLon.toFixed(3)})`;
    console.log(`Fetching ${label}...`);

    if (args.kind === 'roads' || args.kind === 'both') {
      const q = overpassQueryRoadsBBox(t);
      const j = await fetchOverpass(q);
      if (Array.isArray(j?.elements)) roadEls.push(...j.elements);
      console.log(`  roads: +${Array.isArray(j?.elements) ? j.elements.length : 0}`);
      await sleep(args.sleepMs);
    }

    if (args.kind === 'buildings' || args.kind === 'both') {
      const q = overpassQueryBuildingsBBox(t);
      const j = await fetchOverpass(q);
      if (Array.isArray(j?.elements)) bldgEls.push(...j.elements);
      console.log(`  buildings: +${Array.isArray(j?.elements) ? j.elements.length : 0}`);
      await sleep(args.sleepMs);
    }
  }

  if (args.kind === 'roads' || args.kind === 'both') {
    const fc = buildFeatureCollectionRoads(roadEls);
    const outPath = path.join(outAbs, `${p.name}_highways.geojson`);
    await fs.writeFile(outPath, JSON.stringify(fc));
    console.log(`Wrote ${outPath} features=${fc.features.length}`);
  }

  if (args.kind === 'buildings' || args.kind === 'both') {
    const fc = buildFeatureCollectionBuildings(bldgEls, { maxFeatures: args.maxBuildingFeatures });
    const outPath = path.join(outAbs, `${p.name}_buildings.geojson`);
    await fs.writeFile(outPath, JSON.stringify(fc));
    console.log(`Wrote ${outPath} features=${fc.features.length}`);
  }
}

main().catch((e) => {
  console.error(e?.stack || String(e));
  process.exit(1);
});


