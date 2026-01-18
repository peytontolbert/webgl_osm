# WebGL OSM Viewer (Standalone)

![Standalone viewer screenshot](./example.jpg)

This folder (aka **`webgl_osm`**) contains a **standalone WebGL map viewer/editor** that can load **OpenStreetMap (OSM)**-based datasets (and optional **Overture** building overlays) from `assets/datasets/`.

## Quick start

```bash
cd webgl_viewer_standalone
npm install
npm run dev
```

- Dev server: `http://127.0.0.1:5179`
- Preview build:

```bash
cd webgl_viewer_standalone
npm run build
npm run preview
```

- Preview server: `http://127.0.0.1:5180`

## What you’ll see

On launch, the start screen lets you create example maps:

- **AI City** (procedural)
- **Richmond (OSM)**
- **Hampton Roads (OSM)**
- **Hampton Roads (OSM roads + Overture buildings)**

Maps are stored in the browser via **localStorage** (up to 5).

## Datasets

- Dataset manifest: `assets/datasets/manifest.json`
- Notes on sources (no API key): `OPEN_DATA_SOURCES_NO_API_KEY.md`


