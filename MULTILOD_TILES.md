### Multi-LOD building tiles (standalone)

This repo supports a **multi-LOD buildings tileset** where:
- **LOD1 (near)**: per-building instanced boxes (BUI2 tiles, packed on GPU)
- **LOD0 (mid/far)**: coarse “block” instanced boxes (BUI2 tiles, aggregated from LOD1)
- **LOD2 (super-far, optional)**: ultra-coarse “mass” blocks (BUI2 tiles, aggregated from LOD1)

This avoids:
- parsing huge GeoJSON at runtime
- creating/merging giant float32 instance buffers

### Step 1: Build LOD1 (near) tiles

Use the existing tiler to generate a BUI2 tileset:

```bash
cd webgl_viewer_standalone
python3 tools/tile_instanced_buildings.py \
  --in <your_buildings.geojson> \
  --outdir <outdir_lod1> \
  --chunk-size-m 512 \
  --format packed16 \
  --overwrite
```

### Step 2: Build LOD0 (+ optional LOD2) tiles + a multi-LOD index

```bash
cd webgl_viewer_standalone
python3 tools/build_lod0_from_bui2_tiles.py \
  --lod1 <outdir_lod1> \
  --outdir <outdir_multilod> \
  --lod0-mult 4 \
  --cell-m 64 \
  --lod2-mult 16 \
  --lod2-cell-m 256 \
  --overwrite
```

This writes:
- `<outdir_multilod>/lod0/index.json` (+ `lod0/chunks/*.bin`)
- `<outdir_multilod>/lod2/index.json` (+ `lod2/chunks/*.bin`) (unless `--no-lod2`)
- `<outdir_multilod>/multilod_index.json`

### Step 3: Add a dataset entry

In `assets/datasets/manifest.json`, add an entry like:

```json
{
  "id": "my_city_buildings_multilod",
  "label": "My City — buildings (multi-LOD tiles)",
  "kind": "instanced-tiles-buildings-multilod",
  "url": "assets/datasets/tiles/<outdir_multilod>/multilod_index.json"
}
```

The runtime expects the `multilod_index.json` schema:
- **`schema`**: `webglgta-buildings-multilod-v1`
- **`lod0.indexUrl`**: relative/absolute URL to the LOD0 tiles `index.json`
- **`lod1.indexUrl`**: relative/absolute URL to the LOD1 tiles `index.json`
- **`lod2.indexUrl`**: (optional) relative/absolute URL to the LOD2 tiles `index.json`


