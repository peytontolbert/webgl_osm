function clamp(n, a, b) {
  const x = Number(n);
  if (!Number.isFinite(x)) return a;
  return Math.max(a, Math.min(b, x));
}

async function fetchJsonMaybeGzip(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to fetch ${url}: ${resp.status}`);
  const u = String(url || '').toLowerCase();
  if (u.endsWith('.gz')) {
    if (!resp.body) throw new Error(`Failed to stream ${url}`);
    if (typeof DecompressionStream === 'undefined') {
      throw new Error(`DecompressionStream not available; cannot read ${url}. Use .geojson instead of .geojson.gz.`);
    }
    const ds = new DecompressionStream('gzip');
    const decompressed = resp.body.pipeThrough(ds);
    const text = await new Response(decompressed).text();
    return JSON.parse(text);
  }
  return await resp.json();
}

function toRad(deg) {
  return (Number(deg) || 0) * Math.PI / 180;
}

// Equirectangular projection around a chosen origin (good enough for city-scale).
function projectLonLatMeters(lon, lat, originLon, originLat) {
  const R = 6378137.0;
  const lam = toRad(lon);
  const phi = toRad(lat);
  const lam0 = toRad(originLon);
  const phi0 = toRad(originLat);
  const x = (lam - lam0) * Math.cos(phi0) * R;
  const y = (phi - phi0) * R;
  return [x, y];
}

function extractLineStrings(geojson) {
  const out = [];
  const feats = geojson?.features;
  if (!Array.isArray(feats)) return out;
  for (const f of feats) {
    const g = f?.geometry;
    if (!g) continue;
    const t = g.type;
    const coords = g.coordinates;
    if (t === 'LineString' && Array.isArray(coords)) out.push(coords);
    if (t === 'MultiLineString' && Array.isArray(coords)) {
      for (const ls of coords) if (Array.isArray(ls)) out.push(ls);
    }
    // Buildings sometimes come as Polygon outlines; treat exterior ring as line
    if (t === 'Polygon' && Array.isArray(coords) && Array.isArray(coords[0])) out.push(coords[0]);
    if (t === 'MultiPolygon' && Array.isArray(coords)) {
      for (const p of coords) if (Array.isArray(p) && Array.isArray(p[0]) && Array.isArray(p[0][0])) out.push(p[0][0]);
    }
  }
  return out;
}

function computeLonLatBounds(lines) {
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const ls of lines) {
    for (const pt of ls) {
      const lon = Number(pt?.[0]);
      const lat = Number(pt?.[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      minLon = Math.min(minLon, lon);
      minLat = Math.min(minLat, lat);
      maxLon = Math.max(maxLon, lon);
      maxLat = Math.max(maxLat, lat);
    }
  }
  if (!Number.isFinite(minLon)) return null;
  return { minLon, minLat, maxLon, maxLat };
}

function extractRoadLineStrings(geojson) {
  /** @type {{ coords: any[], props: any }[]} */
  const out = [];
  const feats = geojson?.features;
  if (!Array.isArray(feats)) return out;
  for (const f of feats) {
    const g = f?.geometry;
    if (!g) continue;
    const t = g.type;
    const coords = g.coordinates;
    const props = f?.properties || null;
    if (t === 'LineString' && Array.isArray(coords)) out.push({ coords, props });
    if (t === 'MultiLineString' && Array.isArray(coords)) {
      for (const ls of coords) if (Array.isArray(ls)) out.push({ coords: ls, props });
    }
  }
  return out;
}

function inferRoadWidthMeters(props) {
  const highway = String(props?.highway ?? '').toLowerCase();
  const surface = String(props?.surface ?? '').toLowerCase();
  const lanesRaw = props?.lanes;
  const lanes = (lanesRaw != null) ? Number(String(lanesRaw).split(';')[0]) : NaN;
  const explicitWidthRaw = props?.width;
  const explicitWidth = (explicitWidthRaw != null) ? Number(String(explicitWidthRaw).replace(/[^\d.+-]/g, '')) : NaN;
  if (Number.isFinite(explicitWidth) && explicitWidth > 0) return Math.max(1.5, Math.min(40, explicitWidth));

  // Rough defaults: lane ≈ 3.2m, plus some shoulder.
  const laneW = 3.2;
  const laneCount = Number.isFinite(lanes) && lanes > 0 ? lanes : NaN;
  if (Number.isFinite(laneCount)) return Math.max(3.0, Math.min(40, laneCount * laneW + 1.0));

  if (highway === 'motorway') return 14.0;
  if (highway === 'trunk') return 12.0;
  if (highway === 'primary') return 10.0;
  if (highway === 'secondary') return 9.0;
  if (highway === 'tertiary') return 8.0;
  if (highway === 'residential') return 6.5;
  if (highway === 'unclassified') return 6.0;
  if (highway === 'service') return 4.5;
  if (highway === 'living_street') return 5.0;
  if (highway === 'track') return 3.0;
  if (highway === 'path' || highway === 'footway' || highway === 'cycleway') return 2.5;

  // Surface hints (fallback)
  if (surface === 'asphalt' || surface === 'concrete') return 6.0;
  return 5.5;
}

function inferRoadColor(props) {
  const surface = String(props?.surface ?? '').toLowerCase();
  if (surface === 'asphalt') return [0.14, 0.14, 0.16, 1.0];
  if (surface === 'concrete') return [0.20, 0.20, 0.22, 1.0];
  if (surface === 'gravel' || surface === 'dirt' || surface === 'ground') return [0.25, 0.20, 0.16, 1.0];
  return [0.16, 0.16, 0.18, 1.0];
}

function looksLikeBuildingProps(props) {
  if (!props) return false;
  const b = props.building;
  if (b != null && String(b).toLowerCase() !== 'no' && String(b).trim() !== '') return true;
  // Common alternatives
  if (props['building:part'] != null) return true;
  if (props.amenity === 'parking' && (props.parking === 'multi-storey' || props.parking === 'multi_storey')) return true;
  return false;
}

function extractBuildingPolygons(geojson) {
  /** @type {{ ring: any[], props: any }[]} */
  const out = [];
  const feats = geojson?.features;
  if (!Array.isArray(feats)) return out;
  for (const f of feats) {
    const g = f?.geometry;
    if (!g) continue;
    const t = g.type;
    const coords = g.coordinates;
    const props = f?.properties || null;
    if (!looksLikeBuildingProps(props)) continue;

    if (t === 'Polygon' && Array.isArray(coords) && Array.isArray(coords[0])) {
      out.push({ ring: coords[0], props });
      continue;
    }
    if (t === 'MultiPolygon' && Array.isArray(coords)) {
      for (const p of coords) {
        if (Array.isArray(p) && Array.isArray(p[0])) out.push({ ring: p[0], props });
      }
    }
  }
  return out;
}

function parseBuildingHeightMeters(props, { defaultMeters = 7.5, metersPerLevel = 3.0, minMeters = 3.0, maxMeters = 120.0 } = {}) {
  const clamp = (v) => Math.max(minMeters, Math.min(maxMeters, v));
  if (!props) return clamp(defaultMeters);

  // OSM: height in meters (often "12", "12 m", "12.5")
  // Common keys: height, building:height, est_height
  const hRaw = props.height ?? props['building:height'] ?? props.est_height;
  if (hRaw != null) {
    const n = Number(String(hRaw).replace(/[^\d.+-]/g, ''));
    if (Number.isFinite(n) && n > 0) return clamp(n);
  }

  // Roof height can exist separately; if present, add it.
  const roofRaw = props['roof:height'];
  const roofH = (roofRaw != null) ? Number(String(roofRaw).replace(/[^\d.+-]/g, '')) : NaN;

  // OSM: building:levels (string/integer)
  // Prefer explicit aboveground if present.
  const lvRaw = props['building:levels:aboveground'] ?? props['building:levels'] ?? props.levels;
  if (lvRaw != null) {
    const n = Number(String(lvRaw).split(';')[0]);
    if (Number.isFinite(n) && n > 0) {
      const base = n * metersPerLevel;
      const extra = (Number.isFinite(roofH) && roofH > 0) ? roofH : 0;
      return clamp(base + extra);
    }
  }

  // Fallback: default + optional roof
  const extra = (Number.isFinite(roofH) && roofH > 0) ? roofH : 0;
  return clamp(defaultMeters + extra);
}

function parseBuildingMinHeightMeters(props, { defaultMeters = 0.0, minMeters = 0.0, maxMeters = 120.0 } = {}) {
  const clamp = (v) => Math.max(minMeters, Math.min(maxMeters, v));
  if (!props) return clamp(defaultMeters);

  // OSM commonly uses min_height for building parts (e.g. overhangs).
  const raw = props.min_height ?? props['building:min_height'] ?? props['building:min_height:meters'];
  if (raw != null) {
    const n = Number(String(raw).replace(/[^\d.+-]/g, ''));
    if (Number.isFinite(n) && n >= 0) return clamp(n);
  }

  // building:min_level is not directly meters; ignore here (needs floor height assumption).
  return clamp(defaultMeters);
}

function inferBuildingCategory(props) {
  const b = String(props?.building ?? '').toLowerCase();
  const use = String(props?.['building:use'] ?? '').toLowerCase();
  const amenity = String(props?.amenity ?? '').toLowerCase();
  const shop = String(props?.shop ?? '').toLowerCase();
  const office = String(props?.office ?? '').toLowerCase();
  const manMade = String(props?.man_made ?? '').toLowerCase();
  const parking = String(props?.parking ?? '').toLowerCase();

  if (parking === 'multi-storey' || parking === 'multi_storey' || b.includes('parking')) return 'parking';
  if (amenity === 'school' || amenity === 'university' || amenity === 'college') return 'education';
  if (amenity === 'hospital' || amenity === 'clinic') return 'health';
  if (amenity === 'place_of_worship' || b.includes('church') || b.includes('mosque') || b.includes('temple')) return 'religious';
  if (b.includes('industrial') || b.includes('warehouse') || use.includes('industrial')) return 'industrial';
  if (b.includes('commercial') || b.includes('retail') || shop || office || use.includes('commercial')) return 'commercial';
  if (b.includes('apartments') || b.includes('residential') || b.includes('house') || use.includes('residential')) return 'residential';
  if (manMade) return 'infrastructure';
  if (b) return 'generic';
  return 'generic';
}

function inferDefaultHeightMeters(props, category) {
  // Small heuristic defaults when no height/levels exist.
  // These are intentionally conservative to keep city readable.
  const b = String(props?.building ?? '').toLowerCase();
  if (category === 'parking') return 12.0;
  if (category === 'industrial') return 9.0;
  if (category === 'commercial') return (b.includes('skyscraper') || b.includes('highrise')) ? 60.0 : 15.0;
  if (category === 'education') return 12.0;
  if (category === 'health') return 18.0;
  if (category === 'religious') return 14.0;
  if (b.includes('apartments')) return 18.0;
  if (category === 'residential') return 7.5;
  return 9.0;
}

function parseColorHex(s) {
  const str = String(s || '').trim();
  if (!str) return null;
  const m = str.match(/^#?([0-9a-f]{6}|[0-9a-f]{3})$/i);
  if (!m) return null;
  const hex = m[1];
  const full = (hex.length === 3)
    ? (hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2])
    : hex;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return [r / 255, g / 255, b / 255];
}

function parseNamedColor(s) {
  const k = String(s || '').trim().toLowerCase();
  if (!k) return null;
  const table = {
    white: [0.92, 0.92, 0.92],
    black: [0.08, 0.08, 0.08],
    grey: [0.55, 0.55, 0.55],
    gray: [0.55, 0.55, 0.55],
    lightgrey: [0.75, 0.75, 0.75],
    lightgray: [0.75, 0.75, 0.75],
    darkgrey: [0.30, 0.30, 0.30],
    darkgray: [0.30, 0.30, 0.30],
    red: [0.70, 0.20, 0.20],
    green: [0.20, 0.55, 0.25],
    blue: [0.22, 0.30, 0.70],
    brown: [0.45, 0.33, 0.24],
    beige: [0.78, 0.72, 0.62],
    tan: [0.75, 0.67, 0.55],
    brick: [0.60, 0.28, 0.20],
  };
  return table[k] || null;
}

function inferMaterialColor(mat) {
  const m = String(mat || '').toLowerCase();
  if (!m) return null;
  if (m.includes('brick')) return [0.60, 0.28, 0.20];
  if (m.includes('concrete')) return [0.62, 0.64, 0.66];
  if (m.includes('glass')) return [0.55, 0.65, 0.75];
  if (m.includes('metal')) return [0.55, 0.58, 0.62];
  if (m.includes('wood')) return [0.55, 0.42, 0.30];
  if (m.includes('stone')) return [0.58, 0.56, 0.52];
  return null;
}

function inferBuildingColor(props, { category = 'generic', heightMeters = 10 } = {}) {
  // Prefer explicit color tags if present.
  const cRaw = props?.['building:colour'] ?? props?.['building:color'] ?? props?.colour ?? props?.color;
  const c = parseColorHex(cRaw) || parseNamedColor(cRaw);
  if (c) return [...c, 0.92];

  const matRaw = props?.['building:material'] ?? props?.material ?? props?.['facade:material'];
  const mc = inferMaterialColor(matRaw);
  if (mc) return [...mc, 0.92];

  // Category/height based fallback palette.
  if (category === 'residential') return [0.72, 0.70, 0.66, 0.90];
  if (category === 'commercial') return (heightMeters >= 30) ? [0.58, 0.64, 0.72, 0.92] : [0.70, 0.72, 0.74, 0.90];
  if (category === 'industrial') return [0.55, 0.56, 0.58, 0.92];
  if (category === 'parking') return [0.52, 0.54, 0.56, 0.92];
  if (category === 'religious') return [0.70, 0.66, 0.60, 0.92];
  if (category === 'education') return [0.68, 0.66, 0.62, 0.92];
  if (category === 'health') return [0.74, 0.74, 0.76, 0.92];
  return (heightMeters >= 30) ? [0.62, 0.66, 0.70, 0.92] : [0.72, 0.72, 0.74, 0.90];
}

function inferYawFromRingMeters(ringMeters) {
  // Use the longest edge direction as a cheap orientation estimate.
  if (!Array.isArray(ringMeters) || ringMeters.length < 2) return 0.0;
  let best = 0;
  let bestDx = 0, bestDz = 0;
  for (let i = 0; i < ringMeters.length - 1; i++) {
    const a = ringMeters[i];
    const b = ringMeters[i + 1];
    const dx = (b[0] - a[0]);
    const dz = (b[1] - a[1]);
    const l = Math.hypot(dx, dz);
    if (l > best) {
      best = l;
      bestDx = dx;
      bestDz = dz;
    }
  }
  if (best <= 1e-6) return 0.0;
  // Our yaw convention matches PlayerController: forward uses sin(yaw) for x and cos(yaw) for z.
  return Math.atan2(bestDx, bestDz);
}

export async function loadWgs84LineGeoJson(url, { maxSegments = 500000, originLonLat = null } = {}) {
  const geojson = await fetchJsonMaybeGzip(url);
  const lines = extractLineStrings(geojson);
  const b = computeLonLatBounds(lines);
  if (!b) return { positions: new Float32Array(0), bounds: null };
  const originLon = Number(originLonLat?.[0]);
  const originLat = Number(originLonLat?.[1]);
  const useLon = Number.isFinite(originLon) ? originLon : (b.minLon + b.maxLon) * 0.5;
  const useLat = Number.isFinite(originLat) ? originLat : (b.minLat + b.maxLat) * 0.5;

  // Build WebGL lines: pairs of vertices. World space is XZ plane (Y up).
  const verts = [];
  let segs = 0;
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;

  for (const ls of lines) {
    for (let i = 0; i < ls.length - 1; i++) {
      if (segs >= maxSegments) break;
      const a = ls[i], c = ls[i + 1];
      const lon0 = Number(a?.[0]), lat0 = Number(a?.[1]);
      const lon1 = Number(c?.[0]), lat1 = Number(c?.[1]);
      if (!Number.isFinite(lon0) || !Number.isFinite(lat0) || !Number.isFinite(lon1) || !Number.isFinite(lat1)) continue;
      const [x0, z0] = projectLonLatMeters(lon0, lat0, useLon, useLat);
      const [x1, z1] = projectLonLatMeters(lon1, lat1, useLon, useLat);
      verts.push(x0, 0.05, z0, x1, 0.05, z1);
      minX = Math.min(minX, x0, x1);
      maxX = Math.max(maxX, x0, x1);
      minZ = Math.min(minZ, z0, z1);
      maxZ = Math.max(maxZ, z0, z1);
      segs++;
    }
    if (segs >= maxSegments) break;
  }

  const bounds = {
    min: [minX, 0, minZ],
    max: [maxX, 0, maxZ],
    originLonLat: [useLon, useLat],
  };
  return { positions: new Float32Array(verts), bounds };
}

export async function loadWgs84BuildingsGeoJson(url, {
  maxBuildings = 20000,
  minFootprintMeters = 1.5,
  defaultHeightMeters = 7.5,
  originLonLat = null,
} = {}) {
  const geojson = await fetchJsonMaybeGzip(url);

  const polys = extractBuildingPolygons(geojson);
  if (!polys.length) return { instances: new Float32Array(0), bounds: null, buildingCount: 0 };

  // First pass: lon/lat bounds (for auto origin + future use).
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const p of polys) {
    const ring = p.ring;
    if (!Array.isArray(ring)) continue;
    for (const pt of ring) {
      const lon = Number(pt?.[0]);
      const lat = Number(pt?.[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      minLon = Math.min(minLon, lon);
      minLat = Math.min(minLat, lat);
      maxLon = Math.max(maxLon, lon);
      maxLat = Math.max(maxLat, lat);
    }
  }
  if (!Number.isFinite(minLon)) return { instances: new Float32Array(0), bounds: null, buildingCount: 0 };
  const oLon = Number(originLonLat?.[0]);
  const oLat = Number(originLonLat?.[1]);
  const originLon = Number.isFinite(oLon) ? oLon : (minLon + maxLon) * 0.5;
  const originLat = Number.isFinite(oLat) ? oLat : (minLat + maxLat) * 0.5;

  const floatsPer = 11; // InstancedBoxRenderer
  const out = [];
  let placed = 0;
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;

  // If the dataset contains building parts, suppress parent building outlines where a part is inside.
  // We don't have relation data here, so we do a cheap bbox-based heuristic.
  const partsCenters = [];
  for (const p of polys) {
    const props = p.props || null;
    if (!props || props['building:part'] == null) continue;
    const ring = p.ring;
    if (!Array.isArray(ring) || ring.length < 3) continue;
    let bx0 = Infinity, bz0 = Infinity, bx1 = -Infinity, bz1 = -Infinity;
    for (const pt of ring) {
      const lon = Number(pt?.[0]);
      const lat = Number(pt?.[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      const [x, z] = projectLonLatMeters(lon, lat, originLon, originLat);
      bx0 = Math.min(bx0, x);
      bz0 = Math.min(bz0, z);
      bx1 = Math.max(bx1, x);
      bz1 = Math.max(bz1, z);
    }
    if (!Number.isFinite(bx0)) continue;
    partsCenters.push({ x: (bx0 + bx1) * 0.5, z: (bz0 + bz1) * 0.5 });
  }

  for (const p of polys) {
    if (placed >= maxBuildings) break;
    const ring = p.ring;
    if (!Array.isArray(ring) || ring.length < 3) continue;

    const ringMeters = [];
    let bx0 = Infinity, bz0 = Infinity, bx1 = -Infinity, bz1 = -Infinity;
    for (const pt of ring) {
      const lon = Number(pt?.[0]);
      const lat = Number(pt?.[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      const [x, z] = projectLonLatMeters(lon, lat, originLon, originLat);
      ringMeters.push([x, z]);
      bx0 = Math.min(bx0, x);
      bz0 = Math.min(bz0, z);
      bx1 = Math.max(bx1, x);
      bz1 = Math.max(bz1, z);
    }
    if (!Number.isFinite(bx0)) continue;

    const isPart = (p.props && p.props['building:part'] != null);
    const isOutline = (p.props && p.props.building != null);
    if (!isPart && isOutline && partsCenters.length) {
      // Suppress parent outline if any part center falls inside this outline bbox.
      // (bbox containment is coarse but works well enough to remove most duplicates)
      let hasPartInside = false;
      for (let i = 0; i < partsCenters.length; i++) {
        const c = partsCenters[i];
        if (c.x >= bx0 && c.x <= bx1 && c.z >= bz0 && c.z <= bz1) { hasPartInside = true; break; }
      }
      if (hasPartInside) continue;
    }

    const sx = Math.max(minFootprintMeters, bx1 - bx0);
    const sz = Math.max(minFootprintMeters, bz1 - bz0);
    const cx = (bx0 + bx1) * 0.5;
    const cz = (bz0 + bz1) * 0.5;
    const category = inferBuildingCategory(p.props);
    const inferredDefaultH = inferDefaultHeightMeters(p.props, category);
    const baseDefault = Number.isFinite(defaultHeightMeters) ? defaultHeightMeters : inferredDefaultH;
    const topH = parseBuildingHeightMeters(p.props, { defaultMeters: baseDefault });
    const minH = parseBuildingMinHeightMeters(p.props, { defaultMeters: 0.0, maxMeters: Math.max(0, topH) });
    const spanH = Math.max(0.25, topH - minH);

    // Instanced box is centered; translate.y should be at the center of the vertical span.
    const tx = cx;
    const ty = minH + spanH * 0.5;
    const tz = cz;

    const yaw = inferYawFromRingMeters(ringMeters);
    const col = inferBuildingColor(p.props, { category, heightMeters: spanH });

    out.push(
      tx, ty, tz,
      sx, spanH, sz,
      yaw,
      col[0], col[1], col[2], col[3]
    );

    minX = Math.min(minX, bx0);
    maxX = Math.max(maxX, bx1);
    minZ = Math.min(minZ, bz0);
    maxZ = Math.max(maxZ, bz1);
    placed++;
  }

  const bounds = {
    min: [minX, 0, minZ],
    max: [maxX, 0, maxZ],
    originLonLat: [originLon, originLat],
  };
  return { instances: new Float32Array(out), bounds, buildingCount: placed, floatsPer };
}

export async function loadWgs84RoadsGeoJson(url, {
  maxSegments = 250000,
  originLonLat = null,
  thicknessMeters = 0.12,
  minSegmentMeters = 2.0,
} = {}) {
  const geojson = await fetchJsonMaybeGzip(url);

  const roads = extractRoadLineStrings(geojson);
  if (!roads.length) return { instances: new Float32Array(0), bounds: null, segmentCount: 0, floatsPer: 11 };

  // Bounds for choosing an origin if not supplied.
  const allLines = roads.map((r) => r.coords);
  const b = computeLonLatBounds(allLines);
  if (!b) return { instances: new Float32Array(0), bounds: null, segmentCount: 0, floatsPer: 11 };

  const oLon = Number(originLonLat?.[0]);
  const oLat = Number(originLonLat?.[1]);
  const originLon = Number.isFinite(oLon) ? oLon : (b.minLon + b.maxLon) * 0.5;
  const originLat = Number.isFinite(oLat) ? oLat : (b.minLat + b.maxLat) * 0.5;

  const out = [];
  const floatsPer = 11;
  let segs = 0;
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;

  for (const r of roads) {
    const coords = r.coords;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const props = r.props || null;
    const width = inferRoadWidthMeters(props);
    const col = inferRoadColor(props);

    for (let i = 0; i < coords.length - 1; i++) {
      if (segs >= maxSegments) break;
      const a = coords[i], c = coords[i + 1];
      const lon0 = Number(a?.[0]), lat0 = Number(a?.[1]);
      const lon1 = Number(c?.[0]), lat1 = Number(c?.[1]);
      if (!Number.isFinite(lon0) || !Number.isFinite(lat0) || !Number.isFinite(lon1) || !Number.isFinite(lat1)) continue;
      const [x0, z0] = projectLonLatMeters(lon0, lat0, originLon, originLat);
      const [x1, z1] = projectLonLatMeters(lon1, lat1, originLon, originLat);
      const dx = x1 - x0;
      const dz = z1 - z0;
      const len = Math.hypot(dx, dz);
      if (!Number.isFinite(len) || len < minSegmentMeters) continue;

      const cx = (x0 + x1) * 0.5;
      const cz = (z0 + z1) * 0.5;
      const yaw = Math.atan2(dx, dz);

      // Box centered; place it slightly above ground to avoid z-fighting with terrain.
      const tx = cx;
      const ty = (Number(thicknessMeters) || 0.1) * 0.5 + 0.02;
      const tz = cz;

      const sx = Math.max(1.0, width);
      const sy = Math.max(0.02, Number(thicknessMeters) || 0.1);
      const sz = len;

      out.push(
        tx, ty, tz,
        sx, sy, sz,
        yaw,
        col[0], col[1], col[2], col[3]
      );

      minX = Math.min(minX, x0, x1);
      maxX = Math.max(maxX, x0, x1);
      minZ = Math.min(minZ, z0, z1);
      maxZ = Math.max(maxZ, z0, z1);
      segs++;
    }
    if (segs >= maxSegments) break;
  }

  const bounds = {
    min: [minX, 0, minZ],
    max: [maxX, 0, maxZ],
    originLonLat: [originLon, originLat],
  };
  return { instances: new Float32Array(out), bounds, segmentCount: segs, floatsPer };
}

export async function loadDatasetManifest(url = 'assets/datasets/manifest.json') {
  const obj = await fetchJsonMaybeGzip(url);
  return obj?.datasets || [];
}

export function resolveDatasetBundle(datasets, id) {
  const byId = new Map();
  for (const d of datasets) byId.set(d.id, d);
  const d = byId.get(id);
  if (!d) return [];
  if (d.kind === 'bundle' && Array.isArray(d.bundle)) return d.bundle.slice();
  return [id];
}


