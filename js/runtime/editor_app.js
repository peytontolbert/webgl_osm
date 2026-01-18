import { getGl, isWebGL2 } from './gl.js';
import { Camera } from './camera.js';
import { TerrainRenderer } from './terrain_renderer.js';
import { LinesRenderer } from './lines_renderer.js';
import { loadDatasetManifest, resolveDatasetBundle, loadWgs84LineGeoJson, loadWgs84BuildingsGeoJson, loadWgs84RoadsGeoJson } from './osm_loader.js';
import { loadHeightmapU16 } from './heightmap_loader.js';
import { InstancedBoxRenderer } from './instanced_box_renderer.js';
import { generateAiCity } from './procedural_ai_city.js';
import { PlayerController } from './player_controller.js';
import { el, clear, clamp } from '../ui/dom.js';
import { mat4 } from 'gl-matrix';

function pickCellFromWorld(map, x, z) {
  const b = map.bounds;
  const w = map.grid.width;
  const h = map.grid.height;
  const u = (x - b.minX) / Math.max(1e-6, (b.maxX - b.minX));
  const v = (z - b.minY) / Math.max(1e-6, (b.maxY - b.minY));
  const ix = Math.round(clamp(u, 0, 1) * (w - 1));
  const iy = Math.round(clamp(v, 0, 1) * (h - 1));
  return { ix, iy };
}

function heightAtCell(map, ix, iy) {
  const w = map.grid.width;
  const h = map.grid.height;
  const x = clamp(ix, 0, w - 1);
  const y = clamp(iy, 0, h - 1);
  const u16 = map.data.heightsU16[y * w + x] || 0;
  const height01 = u16 / 65535.0;
  return map.bounds.minZ + height01 * (map.bounds.maxZ - map.bounds.minZ);
}

function heightAtWorld(map, x, z) {
  const b = map.bounds;
  const w = map.grid.width;
  const h = map.grid.height;
  const du = Math.max(1e-6, (b.maxX - b.minX));
  const dv = Math.max(1e-6, (b.maxY - b.minY));
  const u = clamp((x - b.minX) / du, 0, 1);
  const v = clamp((z - b.minY) / dv, 0, 1);
  const fx = u * (w - 1);
  const fy = v * (h - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;

  const h00 = heightAtCell(map, x0, y0);
  const h10 = heightAtCell(map, x1, y0);
  const h01 = heightAtCell(map, x0, y1);
  const h11 = heightAtCell(map, x1, y1);

  const hx0 = h00 + (h10 - h00) * tx;
  const hx1 = h01 + (h11 - h01) * tx;
  return hx0 + (hx1 - hx0) * ty;
}

function makeBoundsSquareXY(b) {
  // Keep center, pad the shorter axis so (maxX-minX) == (maxY-minY).
  const minX = Number(b?.minX) || 0;
  const maxX = Number(b?.maxX) || 0;
  const minY = Number(b?.minY) || 0;
  const maxY = Number(b?.maxY) || 0;
  const dx = maxX - minX;
  const dy = maxY - minY;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || dx <= 0 || dy <= 0) return;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const half = Math.max(dx, dy) * 0.5;
  b.minX = cx - half;
  b.maxX = cx + half;
  b.minY = cy - half;
  b.maxY = cy + half;
}

function appendBoundsOutlineLines(outVerts, b, y = 0.12) {
  // LinesRenderer draws GL.LINES, so we emit pairs.
  const minX = Number(b?.minX) || 0;
  const maxX = Number(b?.maxX) || 0;
  const minY = Number(b?.minY) || 0;
  const maxY = Number(b?.maxY) || 0;
  // corners on XZ plane (map schema minY/maxY is Z axis in renderer)
  const ax = minX, az = minY;
  const bx = maxX, bz = minY;
  const cx = maxX, cz = maxY;
  const dx = minX, dz = maxY;
  // a-b
  outVerts.push(ax, y, az, bx, y, bz);
  // b-c
  outVerts.push(bx, y, bz, cx, y, cz);
  // c-d
  outVerts.push(cx, y, cz, dx, y, dz);
  // d-a
  outVerts.push(dx, y, dz, ax, y, az);
}

function ensureRightDock(uiRoot) {
  let dock = uiRoot.querySelector('.rightDock');
  if (dock) return /** @type {HTMLDivElement} */ (dock);
  dock = el('div', { class: 'rightDock' });
  uiRoot.appendChild(dock);
  return /** @type {HTMLDivElement} */ (dock);
}

function ensureLeftDock(uiRoot) {
  let dock = uiRoot.querySelector('.leftDock');
  if (dock) return /** @type {HTMLDivElement} */ (dock);
  dock = el('div', { class: 'leftDock' });
  uiRoot.appendChild(dock);
  return /** @type {HTMLDivElement} */ (dock);
}

function ensureBottomDock(uiRoot) {
  let dock = uiRoot.querySelector('.bottomDock');
  if (dock) return /** @type {HTMLDivElement} */ (dock);
  dock = el('div', { class: 'bottomDock' });
  uiRoot.appendChild(dock);
  return /** @type {HTMLDivElement} */ (dock);
}

export class EditorApp {
  constructor(canvas, uiRoot, store) {
    this.canvas = canvas;
    this.uiRoot = uiRoot;
    this.store = store;
    this.gl = getGl(canvas);
    if (!isWebGL2(this.gl)) {
      console.warn('WebGL2 not detected; editor expects WebGL2 for R32F height texture.');
    }

    this.camera = new Camera();
    this.camera.attach(canvas);

    this.terrain = new TerrainRenderer(this.gl);
    this.osmLines = new LinesRenderer(this.gl);
    this.osmRoads = new InstancedBoxRenderer(this.gl);
    this.osmBuildings = new InstancedBoxRenderer(this.gl);
    this.instances = new InstancedBoxRenderer(this.gl);
    this.playerViz = new InstancedBoxRenderer(this.gl);
    this._datasetManifest = null;
    this._datasetManifestPromise = null;
    this._datasetCache = new Map(); // id -> { positions, bounds }
    this._datasetBuildingsCache = new Map(); // id -> { instances, bounds, buildingCount }
    this._datasetRoadsCache = new Map(); // id@origin -> { instances, bounds, segmentCount }
    this._datasetOriginByDatasetId = new Map(); // datasetId -> [originLon, originLat]
    this._datasetStreaming = {
      enabled: true,
      chunkSizeMeters: 800,
      radiusChunksRoads: 10,
      // Buildings are visually important; keep a larger default radius than before.
      radiusChunksBuildings: 10,
      updateEveryMs: 200,
    };
    this._activeDatasetStreamState = null;
    this._datasetLoadStatus = {
      phase: 'idle', // idle | loading | loaded | error
      datasetId: '',
      message: '',
      roadsCount: 0,
      buildingsCount: 0,
      lastError: '',
    };

    this.map = null;

    // Debug: add ?debugBounds=1 to URL to draw a bounds outline and expose metrics on globalThis.
    this._debugBounds = false;
    try {
      const sp = new URLSearchParams(String(globalThis?.location?.search || ''));
      this._debugBounds = sp.get('debugBounds') === '1' || sp.get('debugBounds') === 'true';
    } catch { /* ignore */ }

    // App mode
    this.appMode = 'editor'; // 'editor' | 'gameplay'

    // Gameplay (simple follow/FP camera + proxy player cube)
    this.gameplayEnabled = false;
    this._keys = new Set();
    this._bindKeys();
    this.player = new PlayerController({
      getHeightAtXY: (x, y) => this._heightAtXY(x, y),
    });

    // Editor state
    // Tooling/UI
    this.tool = 'navigate'; // navigate | paint | sculpt | select | place
    this.inspectorTab = 'terrain'; // map | terrain | datasets | ai
    this.mode = 'paint'; // paint | height
    this.paintKind = 'grass'; // grass | dirt | road | street
    this.brushRadius = 2;
    this.heightDelta = 1200; // u16 delta per stroke
    this._pointer = { x: 0, y: 0, down: false };
    this._lastFrameMs = performance.now();
    this._autosaveTimer = null;

    this._dockRight = ensureRightDock(uiRoot);
    this._dockLeft = ensureLeftDock(uiRoot);
    this._dockBottom = ensureBottomDock(uiRoot);
    this._dockRight.style.display = 'block';
    this._dockLeft.style.display = 'block';
    this._dockBottom.style.display = 'block';
    this._buildDockUi();

    this._attachInput();
  }

  async _ensureDatasetManifestLoaded() {
    if (Array.isArray(this._datasetManifest)) return this._datasetManifest;
    if (this._datasetManifestPromise) return await this._datasetManifestPromise;
    this._datasetManifestPromise = (async () => {
      try {
        this._datasetManifest = await loadDatasetManifest('assets/datasets/manifest.json');
      } catch {
        this._datasetManifest = [];
      } finally {
        this._datasetManifestPromise = null;
      }
      return this._datasetManifest;
    })();
    return await this._datasetManifestPromise;
  }

  _bindKeys() {
    window.addEventListener('keydown', (e) => {
      this._keys.add(e.code);
      // Gameplay camera toggle
      if (this.gameplayEnabled && (e.code === 'KeyV')) {
        try { this.player.toggleViewMode(); } catch { /* ignore */ }
        try { this._renderEditorUi(); } catch { /* ignore */ }
      }
      // Gameplay camera side toggle (over-shoulder)
      if (this.gameplayEnabled && (e.code === 'Tab')) {
        // Prevent focus switching in browser while playing.
        try { e.preventDefault(); } catch { /* ignore */ }
        try { this.player.toggleCameraSide(); } catch { /* ignore */ }
      }
    });
    window.addEventListener('keyup', (e) => { this._keys.delete(e.code); });
  }

  _heightAtXY(x, y) {
    if (!this.map) return 0;
    const w = this.map.grid.width;
    const h = this.map.grid.height;
    const b = this.map.bounds;
    const u = (x - b.minX) / Math.max(1e-6, (b.maxX - b.minX));
    const v = (y - b.minY) / Math.max(1e-6, (b.maxY - b.minY));
    const ix = Math.round(clamp(u, 0, 1) * (w - 1));
    const iy = Math.round(clamp(v, 0, 1) * (h - 1));
    const u16 = this.map.data.heightsU16[iy * w + ix] || 0;
    const h01 = u16 / 65535.0;
    return b.minZ + h01 * (b.maxZ - b.minZ);
  }

  _attachInput() {
    // Prevent right-click menu so RMB drag can be used for orbit/look.
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    // Gameplay look drag state (RMB)
    this._lookDrag = { active: false, x: 0, y: 0 };

    this.canvas.addEventListener('pointermove', (e) => {
      this._pointer.x = e.clientX;
      this._pointer.y = e.clientY;
      if (this.gameplayEnabled && this._lookDrag.active) {
        const dx = e.clientX - this._lookDrag.x;
        const dy = e.clientY - this._lookDrag.y;
        this._lookDrag.x = e.clientX;
        this._lookDrag.y = e.clientY;
        try { this.player.look(dx, dy); } catch { /* ignore */ }
      }
    });
    this.canvas.addEventListener('pointerdown', (e) => {
      // RMB in gameplay = look
      if (e.button === 2 && this.gameplayEnabled) {
        this._lookDrag.active = true;
        this._lookDrag.x = e.clientX;
        this._lookDrag.y = e.clientY;
        return;
      }
    });
    this.canvas.addEventListener('pointerup', (e) => {
      if (e.button === 2) this._lookDrag.active = false;
    });

    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      this._pointer.down = true;
      this._pointer.painting = (this.tool === 'paint' || this.tool === 'sculpt');
      if (this._pointer.painting) this._applyBrushFromPointer();
    });
    this.canvas.addEventListener('pointerup', (e) => {
      if (e.button !== 0) return;
      this._pointer.down = false;
      this._pointer.painting = false;
    });
  }

  _buildDockUi() {
    this._renderEditorUi();
  }

  _syncDock() {
    // Minimal: hide paint selector when sculpting, but keep UI simple.
    // (We keep it always visible for now.)
  }

  _setTool(toolId) {
    this.tool = String(toolId || 'navigate');
    if (this.tool === 'paint') this.mode = 'paint';
    if (this.tool === 'sculpt') this.mode = 'height';
    // Tool-driven mouse behavior:
    // - Navigate: LMB orbit
    // - Paint/Sculpt: LMB edits (disable LMB orbit; RMB orbit still works)
    try { this.camera.setAllowOrbitLmb?.(!(this.tool === 'paint' || this.tool === 'sculpt')); } catch { /* ignore */ }
    this._renderEditorUi();
  }

  _setTab(tabId) {
    this.inspectorTab = String(tabId || 'terrain');
    this._renderEditorUi();
  }

  _renderEditorUi() {
    const mkToolBtn = (id, label) => el('button', {
      class: 'toolBtn' + (this.tool === id ? ' active' : ''),
      onclick: () => this._setTool(id),
    }, [label]);

    // LEFT: tools
    clear(this._dockLeft);
    this._dockLeft.appendChild(el('div', { class: 'dockTitle' }, ['Tools']));
    this._dockLeft.appendChild(mkToolBtn('navigate', 'Navigate'));
    this._dockLeft.appendChild(mkToolBtn('paint', 'Paint'));
    this._dockLeft.appendChild(mkToolBtn('sculpt', 'Sculpt'));
    this._dockLeft.appendChild(mkToolBtn('select', 'Select (soon)'));
    this._dockLeft.appendChild(mkToolBtn('place', 'Place (soon)'));
    this._dockLeft.appendChild(el('div', { class: 'card' }, [
      el('div', { class: 'muted' }, [
        'Camera: ',
        el('span', { class: 'kbd' }, ['WASD']),
        ' + ',
        el('span', { class: 'kbd' }, ['Q/E']),
        ', drag orbit (RMB always, LMB in Navigate), wheel zoom.\n',
        'Paint/Sculpt tools: LMB edits, RMB orbits.',
      ]),
    ]));

    // RIGHT: inspector tabs
    clear(this._dockRight);
    this._dockRight.appendChild(el('div', { class: 'dockTitle' }, ['Inspector']));
    const tabs = [
      ['map', 'Map'],
      ['terrain', 'Terrain'],
      ['datasets', 'Datasets'],
      ['ai', 'AI'],
    ];
    this._dockRight.appendChild(el('div', { class: 'tabRow' }, tabs.map(([id, label]) => el('button', {
      class: 'tabBtn' + (this.inspectorTab === id ? ' active' : ''),
      onclick: () => this._setTab(id),
    }, [label]))));

    const body = el('div', {});
    this._dockRight.appendChild(body);

    const saveBtn = el('button', { class: 'primary', onclick: () => this.requestAutosave(true) }, ['Save now']);

    if (this.inspectorTab === 'map') {
      const regenBtn = el('button', {
        onclick: async () => {
          if (!this.map) return;
          if (this.map.templateId !== 'ai_city') return;
          const seed = String(this.map?.ai?.seed || 'ai_city');
          const gen = generateAiCity({ seed, gridW: this.map.grid.width, gridH: this.map.grid.height, bounds: this.map.bounds });
          this.map.ai = gen.ai;
          this.map.bounds = gen.bounds;
          this.map.grid = gen.grid;
          this.map.data.heightsU16 = gen.heightsU16;
          this.map.data.paintMaskRgba = gen.paintMaskRgba;
          this.map.data.instances = gen.instances;
          this.terrain.setBounds(this.map.bounds);
          this.terrain.uploadHeightU16(this.map.grid.width, this.map.grid.height, this.map.data.heightsU16);
          this.terrain.uploadMaskRgba(this.map.grid.width, this.map.grid.height, this.map.data.paintMaskRgba);
          this._rebuildInstanceBuffer();
          this.requestAutosave(true);
        },
      }, ['Regenerate AI City']);

      const spawnBtn = el('button', {
        onclick: () => {
          if (!this.map) return;
          const x = (this.map.bounds.minX + this.map.bounds.maxX) * 0.5;
          const y = (this.map.bounds.minY + this.map.bounds.maxY) * 0.5;
          this.player.spawnAt(x, y);
          this.appMode = 'gameplay';
          this.gameplayEnabled = true;
          this.player.setViewMode('third'); // default
          // Avoid accidental edits while in gameplay mode + keep LMB orbit available.
          try { this._setTool('navigate'); } catch { /* ignore */ }
          this._renderEditorUi();
        },
      }, ['Spawn character']);

      const viewBtn = el('button', {
        onclick: () => {
          this.player.toggleViewMode();
          this._renderEditorUi();
        },
        title: 'Toggle camera view (V)',
      }, [this.player.viewMode === 'first' ? 'First person' : 'Third person']);

      const gameplayBtn = el('button', {
        class: this.gameplayEnabled ? 'danger' : '',
        onclick: () => {
          this.gameplayEnabled = !this.gameplayEnabled;
          this.appMode = this.gameplayEnabled ? 'gameplay' : 'editor';
          this._renderEditorUi();
        },
      }, [this.gameplayEnabled ? 'Exit gameplay' : 'Gameplay']);

      body.appendChild(el('div', { class: 'card' }, [
        el('div', { class: 'mapName' }, ['Map']),
        el('div', { class: 'muted', style: { marginTop: '6px', whiteSpace: 'pre-line' } }, [
          (() => {
            const n = this.map?.name || '';
            const t = this.map?.templateId || '';
            const s = this.map?.ai?.seed || '';
            const parts = [];
            if (n) parts.push(`Name: ${n}`);
            if (t) parts.push(`Template: ${t}`);
            if (t === 'ai_city' && s) parts.push(`Seed: ${s}`);
            return parts.join('\n') || 'No map loaded.';
          })(),
        ]),
        el('div', { class: 'row', style: { marginTop: '10px' } }, [saveBtn, regenBtn]),
        el('div', { class: 'row', style: { marginTop: '8px' } }, [spawnBtn, gameplayBtn]),
        el('div', { class: 'row', style: { marginTop: '8px' } }, [viewBtn]),
        el('div', { class: 'muted', style: { marginTop: '8px', whiteSpace: 'pre-line' } }, [
          'Gameplay: WASD move, Shift run. Character is a placeholder cube until assets exist.\n' +
          (() => {
            const p = this.player?.pos;
            const on = !!this.player?.enabled;
            if (!on || !p) return 'Player: not spawned';
            return `Player: spawned at x=${p.x.toFixed(2)} y=${p.y.toFixed(2)} z=${p.z.toFixed(2)}`;
          })(),
        ]),
      ]));
    } else if (this.inspectorTab === 'terrain') {
      const paintSel = el('select', {
        value: this.paintKind,
        onchange: (e) => { this.paintKind = e.target.value; },
      }, [
        el('option', { value: 'grass' }, ['Grass']),
        el('option', { value: 'dirt' }, ['Dirt']),
        el('option', { value: 'road' }, ['Road']),
        el('option', { value: 'street' }, ['Street']),
      ]);
      const radius = el('input', {
        type: 'range', min: '1', max: '12', step: '1', value: String(this.brushRadius),
        oninput: (e) => { this.brushRadius = Number(e.target.value) || 2; },
      });
      const heightDelta = el('input', {
        type: 'range', min: '50', max: '5000', step: '50', value: String(this.heightDelta),
        oninput: (e) => { this.heightDelta = Number(e.target.value) || 1200; },
      });

      body.appendChild(el('div', { class: 'card' }, [
        el('div', { class: 'mapName' }, ['Terrain']),
        el('div', { class: 'muted', style: { marginTop: '6px' } }, [
          'Workflow:\n- Select Paint or Sculpt tool\n- LMB drag edits\n- RMB drag orbits camera',
        ]),
        el('div', { class: 'muted', style: { marginTop: '10px' } }, ['Paint kind']),
        paintSel,
        el('div', { class: 'muted', style: { marginTop: '10px' } }, [`Brush radius: ${this.brushRadius}`]),
        radius,
        el('div', { class: 'muted', style: { marginTop: '10px' } }, [`Sculpt delta: ${this.heightDelta}`]),
        heightDelta,
        el('div', { style: { marginTop: '10px' } }, [saveBtn]),
      ]));
    } else if (this.inspectorTab === 'datasets') {
      // Load manifest in background so the list is data-driven.
      if (!Array.isArray(this._datasetManifest) && !this._datasetManifestPromise) {
        this._ensureDatasetManifestLoaded()
          .then(() => { try { this._renderEditorUi(); } catch { /* ignore */ } })
          .catch(() => { try { this._renderEditorUi(); } catch { /* ignore */ } });
      }

      const currentDatasetId = (this.map?.dataset?.enabled && this.map?.dataset?.datasetId) ? String(this.map.dataset.datasetId) : '';
      const items = Array.isArray(this._datasetManifest) ? this._datasetManifest.slice() : [];
      items.sort((a, b) => String(a?.label || a?.id || '').localeCompare(String(b?.label || b?.id || '')));

      const datasetSel = el('select', { value: currentDatasetId, onchange: async (e) => this._setDataset(String(e.target.value || '')) }, [
        el('option', { value: '' }, ['Dataset overlay: none']),
        ...items.map((d) => el('option', { value: String(d?.id || '') }, [String(d?.label || d?.id || '')])),
      ]);

      const streamToggle = el('label', { class: 'muted', style: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '10px' } }, [
        el('input', {
          type: 'checkbox',
          checked: !!this._datasetStreaming?.enabled,
          onchange: async (e) => {
            this._datasetStreaming.enabled = !!e.target.checked;
            // Reload current dataset so the chosen mode applies immediately.
            const cur = (this.map?.dataset?.enabled && this.map?.dataset?.datasetId) ? String(this.map.dataset.datasetId) : '';
            try { await this._setDataset(cur); } catch { /* ignore */ }
          },
        }),
        el('span', {}, ['Stream by camera (recommended for very large datasets)']),
      ]);

      const radiusRow = el('div', { class: 'muted', style: { marginTop: '10px' } }, [
        el('div', { style: { marginBottom: '6px' } }, [`Streaming radius (chunks of ~${this._datasetStreaming.chunkSizeMeters}m)`]),
        el('div', { class: 'row' }, [
          el('span', { style: { minWidth: '90px' } }, [`Roads: ${this._datasetStreaming.radiusChunksRoads}`]),
          el('input', {
            type: 'range',
            min: '1',
            max: '10',
            step: '1',
            value: String(this._datasetStreaming.radiusChunksRoads),
            oninput: (e) => {
              this._datasetStreaming.radiusChunksRoads = Math.max(1, Number(e.target.value) || 4);
              try { this._updateDatasetStreaming(true); } catch { /* ignore */ }
              try { this._renderEditorUi(); } catch { /* ignore */ }
            },
          }),
        ]),
        el('div', { class: 'row', style: { marginTop: '6px' } }, [
          el('span', { style: { minWidth: '90px' } }, [`Buildings: ${this._datasetStreaming.radiusChunksBuildings}`]),
          el('input', {
            type: 'range',
            min: '1',
            max: '10',
            step: '1',
            value: String(this._datasetStreaming.radiusChunksBuildings),
            oninput: (e) => {
              this._datasetStreaming.radiusChunksBuildings = Math.max(1, Number(e.target.value) || 4);
              try { this._updateDatasetStreaming(true); } catch { /* ignore */ }
              try { this._renderEditorUi(); } catch { /* ignore */ }
            },
          }),
        ]),
      ]);

      const st = this._datasetLoadStatus || {};
      const statusText = [
        `Status: ${st.phase || 'idle'}`,
        st.datasetId ? `Dataset: ${st.datasetId}` : '',
        st.message ? `Note: ${st.message}` : '',
        (Number.isFinite(st.roadsCount) && st.roadsCount > 0) ? `Road boxes: ${st.roadsCount}` : '',
        (Number.isFinite(st.buildingsCount) && st.buildingsCount > 0) ? `Building boxes: ${st.buildingsCount}` : '',
        st.lastError ? `Error: ${st.lastError}` : '',
      ].filter(Boolean).join('\n');
      const statusBox = el('div', { class: 'muted', style: { marginTop: '10px', whiteSpace: 'pre-line' } }, [statusText || '']);
      body.appendChild(el('div', { class: 'card' }, [
        el('div', { class: 'mapName' }, ['Datasets']),
        el('div', { class: 'muted', style: { marginTop: '6px' } }, ['Overlay-only for now.']),
        datasetSel,
        streamToggle,
        radiusRow,
        statusBox,
      ]));
    } else {
      body.appendChild(el('div', { class: 'card' }, [
        el('div', { class: 'mapName' }, ['AI Pipeline']),
        el('div', { class: 'muted', style: { marginTop: '6px' } }, ['Use the bottom Asset Browser to queue generation requests and search assets.']),
      ]));
    }

    // BOTTOM: Asset browser + generation
    clear(this._dockBottom);
    this._dockBottom.appendChild(el('div', { class: 'dockTitle' }, ['Asset Browser']));
    const bottomGrid = el('div', { class: 'bottomGrid' });
    this._dockBottom.appendChild(bottomGrid);

    const assetQuery = el('input', { placeholder: 'Search assets (in assets/)…', value: '' });
    const assetList = el('div', { class: 'scrollArea' });
    const searchBtn = el('button', {
      onclick: async () => {
        const q = String(assetQuery.value || '');
        const res = await fetch(`/__editor_assets_index?query=${encodeURIComponent(q)}&ext=.obj,.bin,.ktx2,.png,.jpg,.glb,.gltf,.geojson`);
        const j = await res.json().catch(() => null);
        clear(assetList);
        if (!j?.ok) {
          assetList.appendChild(el('div', { class: 'muted' }, ['Asset index failed (dev server only).']));
          return;
        }
        const items = (j.items || []).slice(0, 60);
        if (!items.length) assetList.appendChild(el('div', { class: 'muted' }, ['No matches']));
        for (const it of items) {
          assetList.appendChild(el('div', { class: 'row' }, [
            el('div', { class: 'muted', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, [it.path]),
            el('button', {
              onclick: () => {
                if (!this.map) return;
                this.map.data.instances.push({
                  id: 'inst_' + Math.random().toString(36).slice(2, 10),
                  kind: 'custom',
                  assetPath: it.path,
                  pos: [0, 0, 0],
                  yawDeg: 0,
                  scale: 1.0,
                  snapToTerrain: true,
                });
                this._rebuildInstanceBuffer();
                this.requestAutosave();
              },
            }, ['Place']),
          ]));
        }
      },
    }, ['Search']);

    const left = el('div', { class: 'card', style: { marginTop: '0' } }, [
      el('div', { class: 'mapName' }, ['Search']),
      el('div', { class: 'row', style: { marginTop: '8px' } }, [assetQuery, searchBtn]),
      el('div', { style: { marginTop: '8px' } }, [assetList]),
    ]);

    const genPrompt = el('textarea', { rows: 3, placeholder: 'Request an asset… (model/texture/etc)' });
    const genBtn = el('button', {
      onclick: async () => {
        const prompt = String(genPrompt.value || '').trim();
        if (!prompt) return;
        const payload = {
          kind: 'model',
          prompt,
          nameHint: prompt.slice(0, 60),
          desiredFormats: ['.bin', '.ktx2'],
          targetDir: 'assets/user_generated/',
          mapId: this.map?.id || null,
        };
        const resp = await fetch('/__editor_request_asset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        const j = await resp.json().catch(() => null);
        if (j?.ok) {
          genPrompt.value = '';
          alert('Asset request saved (dev server).');
        } else {
          alert('Asset request failed (dev server only).');
        }
      },
    }, ['Request generation']);

    const genAiCityPackBtn = el('button', {
      onclick: async () => {
        if (!this.map || this.map.templateId !== 'ai_city') {
          alert('Load an AI City map first.');
          return;
        }
        const requests = [
          { kind: 'model', nameHint: 'ai_city_tree_01', prompt: 'Stylized game-ready tree, trunk + canopy, suitable for instancing.', desiredFormats: ['.bin', '.ktx2'], targetDir: 'assets/ai_city/trees/' },
          { kind: 'model', nameHint: 'ai_city_house_01', prompt: 'Small suburban house, 1-2 floors, simple roof, game-ready.', desiredFormats: ['.bin', '.ktx2'], targetDir: 'assets/ai_city/houses/' },
          { kind: 'model', nameHint: 'ai_city_building_01', prompt: 'Small city mid-rise building, 6-10 floors, simple facade, game-ready.', desiredFormats: ['.bin', '.ktx2'], targetDir: 'assets/ai_city/buildings/' },
          { kind: 'model', nameHint: 'ai_city_car_01', prompt: 'Compact car, low poly game-ready, clean topology.', desiredFormats: ['.bin', '.ktx2'], targetDir: 'assets/ai_city/cars/' },
        ];
        for (const r of requests) {
          // eslint-disable-next-line no-await-in-loop
          await fetch('/__editor_request_asset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...r, mapId: this.map.id }) });
        }
        alert('AI City asset pack requests saved (dev server).');
      },
    }, ['Request AI City asset pack']);

    const right = el('div', { class: 'card', style: { marginTop: '0' } }, [
      el('div', { class: 'mapName' }, ['Generation']),
      el('div', { class: 'muted', style: { marginTop: '6px' } }, ['Writes JSON requests for your external generator.']),
      genPrompt,
      el('div', { class: 'row', style: { marginTop: '8px' } }, [genBtn, genAiCityPackBtn]),
    ]);

    bottomGrid.appendChild(left);
    bottomGrid.appendChild(right);

    // When in gameplay mode, hide heavy editor panels and show minimal UI.
    const inGame = this.appMode === 'gameplay';
    try { this._dockBottom.style.display = inGame ? 'none' : 'block'; } catch { /* ignore */ }
    try { this._dockLeft.style.display = inGame ? 'none' : 'block'; } catch { /* ignore */ }
  }

  async loadMap(map) {
    this.map = map;
    // Initialize renderers
    await this.terrain.init(map.grid.width, map.grid.height);
    await this.osmLines.init();
    await this.osmRoads.init();
    await this.osmBuildings.init();
    await this.instances.init();
    await this.playerViz.init();
    this.terrain.setBounds(map.bounds);
    this.terrain.uploadHeightU16(map.grid.width, map.grid.height, map.data.heightsU16);
    this.terrain.uploadMaskRgba(map.grid.width, map.grid.height, map.data.paintMaskRgba);
    this._rebuildInstanceBuffer();

    // Frame camera close to map
    const b = map.bounds;
    const aabbMin = [b.minX, b.minZ, b.minY];
    const aabbMax = [b.maxX, b.maxZ, b.maxY];
    this.camera.frameAABB(aabbMin, aabbMax);

    // Load dataset overlay if enabled
    if (map.dataset?.enabled && map.dataset?.datasetId) {
      await this._setDataset(map.dataset.datasetId);
    } else {
      this.osmLines.setLinesPositions(new Float32Array(0));
      this.osmRoads.setInstances(new Float32Array(0), 0);
      this.osmBuildings.setInstances(new Float32Array(0), 0);
    }
  }

  async _setDataset(datasetId) {
    if (!this.map) return;
    if (!datasetId) {
      this.map.dataset = { enabled: false, datasetId: '', fitToBounds: true };
      this.osmLines.setLinesPositions(new Float32Array(0));
      this.osmRoads.setInstances(new Float32Array(0), 0);
      this.osmBuildings.setInstances(new Float32Array(0), 0);
      this._activeDatasetStreamState = null;
      this._datasetLoadStatus = { phase: 'idle', datasetId: '', message: '', roadsCount: 0, buildingsCount: 0, lastError: '' };
      this.requestAutosave();
      return;
    }
    this.map.dataset = { enabled: true, datasetId, fitToBounds: true };
    this.requestAutosave();

    this._datasetLoadStatus = { phase: 'loading', datasetId, message: 'Loading…', roadsCount: 0, buildingsCount: 0, lastError: '' };
    try { this._renderEditorUi(); } catch { /* ignore */ }

    await this._ensureDatasetManifestLoaded();
    const ids = resolveDatasetBundle(this._datasetManifest, datasetId);
    const allVerts = [];
    let boundsMin = [Infinity, Infinity, Infinity];
    let boundsMax = [-Infinity, -Infinity, -Infinity];
    const roadInst = [];
    const buildingInst = [];
    const floatsPerRoad = 11;
    const floatsPerInst = 11; // InstancedBoxRenderer packing
    let originLonLat = this._datasetOriginByDatasetId.get(datasetId) || null;

    // Clear current overlay immediately so we don't show stale data while loading.
    this.osmLines.setLinesPositions(new Float32Array(0));
    this.osmRoads.setInstances(new Float32Array(0), 0);
    this.osmBuildings.setInstances(new Float32Array(0), 0);
    this._activeDatasetStreamState = null;

    const originKey = (ol) => {
      const lon = Number(ol?.[0]);
      const lat = Number(ol?.[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return 'none';
      return `${lon.toFixed(6)},${lat.toFixed(6)}`;
    };

    const kindPri = (k) => (k === 'heightmap-u16' ? -1 : (k === 'geojson-wgs84-lines' ? 0 : (k === 'geojson-wgs84-roads' ? 1 : (k === 'geojson-wgs84-buildings' ? 2 : 99))));
    const entries = [];
    for (const id of ids) {
      const entry = this._datasetManifest.find((d) => d.id === id);
      if (!entry) continue;
      if (entry.kind !== 'geojson-wgs84-lines' && entry.kind !== 'geojson-wgs84-buildings' && entry.kind !== 'geojson-wgs84-roads' && entry.kind !== 'heightmap-u16') continue;
      entries.push(entry);
    }
    entries.sort((a, b) => kindPri(a.kind) - kindPri(b.kind));

    const applyOverlayPartial = ({ applyRoads = true, applyBuildings = true } = {}) => {
      this.osmLines.setLinesPositions(new Float32Array(allVerts));
      const roadsFull = applyRoads ? new Float32Array(roadInst) : new Float32Array(0);
      const buildingsFull = applyBuildings ? new Float32Array(buildingInst) : new Float32Array(0);
      const roadCountFull = Math.floor(roadsFull.length / floatsPerRoad);
      const buildingCountFull = Math.floor(buildingsFull.length / floatsPerInst);
      try {
        this._datasetLoadStatus.roadsCount = roadCountFull;
        this._datasetLoadStatus.buildingsCount = buildingCountFull;
        this._datasetLoadStatus.message = applyBuildings ? 'Loaded roads+buildings (may stream by camera).' : 'Loaded roads; buildings still loading…';
        this._datasetLoadStatus.phase = 'loading';
        this._renderEditorUi();
      } catch { /* ignore */ }

      // Stream if very large so the renderer always shows something near the camera.
      const isHugeMetro = String(datasetId || '').includes('hampton_roads');
      const shouldStream = !!this._datasetStreaming?.enabled && (isHugeMetro || roadCountFull > 90000 || buildingCountFull > 25000);
      if (shouldStream) {
        this._activeDatasetStreamState = this._buildDatasetStreamState({
          datasetId,
          roadsFull,
          buildingsFull,
          floatsPerRoad,
          floatsPerInst,
          chunkSizeMeters: this._datasetStreaming.chunkSizeMeters,
        });
        this._updateDatasetStreaming(true);
      } else {
        this._activeDatasetStreamState = null;
        this.osmRoads.setInstances(roadsFull, roadCountFull);
        this.osmBuildings.setInstances(buildingsFull, buildingCountFull);
      }
    };

    let startedBuildings = false;
    try {
      for (const entry of entries) {
      const id = entry.id;
      if (entry.kind === 'heightmap-u16') {
        try {
          const hm = await loadHeightmapU16(entry.url);
          if (!this.map) continue;

          const w = hm.width;
          const h = hm.height;
          const needResize = this.map.grid?.width !== w || this.map.grid?.height !== h;

          // Ensure map buffers match.
          this.map.grid = { width: w, height: h };
          this.map.data.heightsU16 = (hm.heightsU16 instanceof Uint16Array) ? hm.heightsU16 : new Uint16Array(w * h);
          if (!this.map.data.paintMaskRgba || this.map.data.paintMaskRgba.length !== w * h * 4) {
            const mask = new Uint8Array(w * h * 4);
            for (let i = 0; i < w * h; i++) {
              const bi = i * 4;
              mask[bi + 0] = 255; // grass default
              mask[bi + 1] = 0;
              mask[bi + 2] = 0;
              mask[bi + 3] = 0;
            }
            this.map.data.paintMaskRgba = mask;
          }

          // Apply vertical range in meters (keeps existing XY extents, which may be set by vector overlays).
          const b = this.map.bounds;
          if (Number.isFinite(hm.minZ)) b.minZ = hm.minZ;
          if (Number.isFinite(hm.maxZ)) b.maxZ = hm.maxZ;

          // Stash geographic bbox so we can later set XY bounds consistently once the dataset origin is known.
          // (The OSM overlay uses a projected-meters frame around an originLonLat; fitToBounds uses that too.)
          try {
            const bb = hm?.meta?.bbox;
            if (bb && typeof bb === 'object') {
              this.map.heightmap = {
                bbox: {
                  minLon: Number(bb.minLon),
                  minLat: Number(bb.minLat),
                  maxLon: Number(bb.maxLon),
                  maxLat: Number(bb.maxLat),
                },
              };
            }
          } catch { /* ignore */ }

          // Re-init terrain buffers if resolution changed (more detail).
          if (needResize) {
            try { this.terrain.dispose(); } catch { /* ignore */ }
            await this.terrain.init(w, h);
          }

          this.terrain.setBounds(b);
          this.terrain.uploadHeightU16(w, h, this.map.data.heightsU16);
          this.terrain.uploadMaskRgba(w, h, this.map.data.paintMaskRgba);
          this.requestAutosave();

          try {
            this._datasetLoadStatus.message = `Loaded heightmap (${w}×${h})`;
            this._renderEditorUi();
          } catch { /* ignore */ }
        } catch (e) {
          // Allow optional heightmaps: if a DEM isn't present locally, still load vector overlays.
          if (!entry.optional) throw e;
          try {
            this._datasetLoadStatus.message = `Heightmap missing (optional): ${String(e?.message || e)}`;
            this._renderEditorUi();
          } catch { /* ignore */ }
        }
        continue;
      }
      if (!startedBuildings && entry.kind === 'geojson-wgs84-buildings') {
        // Make "something" appear (roads + overview lines) before we start the heavy building fetch/parse.
        applyOverlayPartial({ applyRoads: true, applyBuildings: false });
        startedBuildings = true;
      }

      if (entry.kind === 'geojson-wgs84-lines') {
        const maxSegments = Math.max(0, Number(entry.maxSegments ?? 250000) || 250000);
        const k = `${id}@${originKey(originLonLat)}@ms${maxSegments}`;
        let cached = this._datasetCache.get(k);
        if (!cached) {
          const { positions, bounds } = await loadWgs84LineGeoJson(entry.url, { maxSegments, originLonLat });
          cached = { positions, bounds };
          this._datasetCache.set(k, cached);
        }
        if (!originLonLat && cached.bounds?.originLonLat) {
          originLonLat = cached.bounds.originLonLat;
          this._datasetOriginByDatasetId.set(datasetId, originLonLat);
        }
        const pos = cached.positions;
        for (let i = 0; i < pos.length; i++) allVerts.push(pos[i]);

        // Update bounds (XZ plane)
        if (cached.bounds) {
          boundsMin[0] = Math.min(boundsMin[0], cached.bounds.min[0]);
          boundsMin[2] = Math.min(boundsMin[2], cached.bounds.min[2]);
          boundsMax[0] = Math.max(boundsMax[0], cached.bounds.max[0]);
          boundsMax[2] = Math.max(boundsMax[2], cached.bounds.max[2]);
        }
      } else if (entry.kind === 'geojson-wgs84-roads') {
        // Overview LOD: draw lightweight lines for the whole dataset so zoomed-out views still show "everything".
        // Near-camera LOD: instanced road boxes (possibly camera-streamed).
        const overviewMaxSegments = Math.max(0, Number(entry.overviewMaxSegments ?? 0) || 0);
        if (overviewMaxSegments > 0) {
          const kLine = `${id}@${originKey(originLonLat)}@overview@ms${overviewMaxSegments}`;
          let cachedLine = this._datasetCache.get(kLine);
          if (!cachedLine) {
            const { positions, bounds } = await loadWgs84LineGeoJson(entry.url, { maxSegments: overviewMaxSegments, originLonLat });
            cachedLine = { positions, bounds };
            this._datasetCache.set(kLine, cachedLine);
          }
          if (!originLonLat && cachedLine.bounds?.originLonLat) {
            originLonLat = cachedLine.bounds.originLonLat;
            this._datasetOriginByDatasetId.set(datasetId, originLonLat);
          }
          const pos = cachedLine.positions;
          for (let i = 0; i < pos.length; i++) allVerts.push(pos[i]);
          if (cachedLine.bounds) {
            boundsMin[0] = Math.min(boundsMin[0], cachedLine.bounds.min[0]);
            boundsMin[2] = Math.min(boundsMin[2], cachedLine.bounds.min[2]);
            boundsMax[0] = Math.max(boundsMax[0], cachedLine.bounds.max[0]);
            boundsMax[2] = Math.max(boundsMax[2], cachedLine.bounds.max[2]);
          }
        }

        const maxSegments = Math.max(0, Number(entry.maxSegments ?? 250000) || 250000);
        const thicknessMeters = Number(entry.thicknessMeters ?? 0.12) || 0.12;
        const minSegmentMeters = Number(entry.minSegmentMeters ?? 2.0) || 2.0;
        const k = `${id}@${originKey(originLonLat)}@ms${maxSegments}@th${thicknessMeters}@min${minSegmentMeters}`;
        let cached = this._datasetRoadsCache.get(k);
        if (!cached) {
          const { instances, bounds, segmentCount } = await loadWgs84RoadsGeoJson(entry.url, { originLonLat, maxSegments, thicknessMeters, minSegmentMeters });
          cached = { instances, bounds, segmentCount };
          this._datasetRoadsCache.set(k, cached);
        }
        if (!originLonLat && cached.bounds?.originLonLat) {
          originLonLat = cached.bounds.originLonLat;
          this._datasetOriginByDatasetId.set(datasetId, originLonLat);
        }
        const inst = cached.instances;
        for (let i = 0; i < inst.length; i++) roadInst.push(inst[i]);

        if (cached.bounds) {
          boundsMin[0] = Math.min(boundsMin[0], cached.bounds.min[0]);
          boundsMin[2] = Math.min(boundsMin[2], cached.bounds.min[2]);
          boundsMax[0] = Math.max(boundsMax[0], cached.bounds.max[0]);
          boundsMax[2] = Math.max(boundsMax[2], cached.bounds.max[2]);
        }
      } else if (entry.kind === 'geojson-wgs84-buildings') {
        const maxBuildings = Math.max(0, Number(entry.maxBuildings ?? 20000) || 20000);
        const k = `${id}@${originKey(originLonLat)}@mb${maxBuildings}`;
        let cached = this._datasetBuildingsCache.get(k);
        if (!cached) {
          const { instances, bounds, buildingCount } = await loadWgs84BuildingsGeoJson(entry.url, { maxBuildings, originLonLat });
          cached = { instances, bounds, buildingCount };
          this._datasetBuildingsCache.set(k, cached);
        }
        if (!originLonLat && cached.bounds?.originLonLat) {
          originLonLat = cached.bounds.originLonLat;
          this._datasetOriginByDatasetId.set(datasetId, originLonLat);
        }
        const inst = cached.instances;
        for (let i = 0; i < inst.length; i++) buildingInst.push(inst[i]);

        if (cached.bounds) {
          boundsMin[0] = Math.min(boundsMin[0], cached.bounds.min[0]);
          boundsMin[2] = Math.min(boundsMin[2], cached.bounds.min[2]);
          boundsMax[0] = Math.max(boundsMax[0], cached.bounds.max[0]);
          boundsMax[2] = Math.max(boundsMax[2], cached.bounds.max[2]);
        }
      }
      }
    } catch (e) {
      const msg = String(e?.message || e || 'Dataset load failed');
      this._datasetLoadStatus = { ...this._datasetLoadStatus, phase: 'error', lastError: msg, message: 'Failed while loading dataset.' };
      try { this._renderEditorUi(); } catch { /* ignore */ }
      throw e;
    }

    this.osmLines.setLinesPositions(new Float32Array(allVerts));
    const roadsFull = new Float32Array(roadInst);
    const buildingsFull = new Float32Array(buildingInst);
    const roadCountFull = Math.floor(roadsFull.length / floatsPerRoad);
    const buildingCountFull = Math.floor(buildingsFull.length / floatsPerInst);

    // Camera-based streaming/culling for heavy overlays (modeled after the older viewer's chunk streamers).
    // For small datasets, upload everything as before.
    const isHugeMetro = String(datasetId || '').includes('hampton_roads');
    const shouldStream = !!this._datasetStreaming?.enabled && (isHugeMetro || roadCountFull > 90000 || buildingCountFull > 25000);
    if (shouldStream) {
      this._activeDatasetStreamState = this._buildDatasetStreamState({
        datasetId,
        roadsFull,
        buildingsFull,
        floatsPerRoad,
        floatsPerInst,
        chunkSizeMeters: this._datasetStreaming.chunkSizeMeters,
      });
      this._updateDatasetStreaming(true);
    } else {
      this._activeDatasetStreamState = null;
      this.osmRoads.setInstances(roadsFull, roadCountFull);
      this.osmBuildings.setInstances(buildingsFull, buildingCountFull);
    }
    this._datasetLoadStatus = { ...this._datasetLoadStatus, phase: 'loaded', message: 'Loaded.', roadsCount: roadCountFull, buildingsCount: buildingCountFull, lastError: '' };
    try { this._renderEditorUi(); } catch { /* ignore */ }
    if (Number.isFinite(boundsMin[0]) && this.map?.dataset?.fitToBounds) {
      // Optionally:
      // - Re-frame camera to include dataset overlay
      // - AND update map XY bounds to match dataset meters so painting aligns with real-world overlays.
      try {
        const b = this.map.bounds;
        // Dataset is rendered on XZ plane; map uses (X, Y) as ground plane in its schema.
        // IMPORTANT: Keep the overlay meter bounds as the world extents.
        // Using the DEM bbox meters here will "shrink" the world if the DEM bbox is tighter than the OSM scene.
        b.minX = boundsMin[0];
        b.maxX = boundsMax[0];
        b.minY = boundsMin[2];
        b.maxY = boundsMax[2];
        // If we have a square height grid (common: 512x512), pad world extents to a square so the terrain
        // doesn't visually "squash" into a rectangle. This keeps overlay coordinates correct (adds margins).
        if (this.map?.grid?.width === this.map?.grid?.height) makeBoundsSquareXY(b);
        // Keep minZ/maxZ as-is (vertical range, set by heightmap).
        this.terrain.setBounds(b);

        // Export debug metrics for quick verification.
        try {
          const dx = (Number(b.maxX) || 0) - (Number(b.minX) || 0);
          const dy = (Number(b.maxY) || 0) - (Number(b.minY) || 0);
          globalThis.__debugMapBounds = {
            minX: b.minX, maxX: b.maxX, minY: b.minY, maxY: b.maxY,
            dx, dy,
            aspect: (dy !== 0) ? (dx / dy) : null,
            grid: { w: this.map?.grid?.width, h: this.map?.grid?.height },
            datasetId,
          };
        } catch { /* ignore */ }
      } catch { /* ignore */ }

      // Frame using the *final* map bounds (after optional squaring), otherwise the camera still frames the
      // original rectangular overlay extents and it looks like nothing changed.
      const b2 = this.map?.bounds;
      const min = [Number(b2?.minX) || boundsMin[0], 0, Number(b2?.minY) || boundsMin[2]];
      const max = [Number(b2?.maxX) || boundsMax[0], 0, Number(b2?.maxY) || boundsMax[2]];
      // Give it some Y extents so frameAABB doesn't collapse.
      min[1] = -5; max[1] = 5;
      this.camera.frameAABB(min, max);
    }

    // Optional visual debug: draw map bounds outline so it's obvious whether bounds are square or not.
    if (this._debugBounds && this.map?.bounds) {
      try { appendBoundsOutlineLines(allVerts, this.map.bounds, 0.2); } catch { /* ignore */ }
    }

    // With a real heightmap, the terrain is no longer y=0. The OSM overlays are authored at y≈0,
    // so they will float or be buried unless we "ground" them to the terrain height.
    //
    // We do this AFTER fitToBounds updates map XY extents, so XZ->heightmap sampling is consistent.
    if (this.map?.data?.heightsU16 && this.map.grid?.width > 1 && this.map.grid?.height > 1) {
      const b = this.map.bounds;
      const dz = (Number(b.maxZ) || 0) - (Number(b.minZ) || 0);
      const hasElevation = Number.isFinite(dz) && Math.abs(dz) > 0.01;
      if (hasElevation) {
        const applyGround = (arr, floatsPer) => {
          for (let off = 0; off + floatsPer - 1 < arr.length; off += floatsPer) {
            const tx = arr[off + 0];
            const tz = arr[off + 2];
            const baseY = heightAtWorld(this.map, tx, tz);
            // ty is center-y in InstancedBoxRenderer packing; add base height.
            arr[off + 1] = (arr[off + 1] || 0) + baseY;
          }
        };
        applyGround(roadsFull, floatsPerRoad);
        applyGround(buildingsFull, floatsPerInst);

        // Re-upload / re-stream with grounded positions.
        if (shouldStream) {
          this._activeDatasetStreamState = this._buildDatasetStreamState({
            datasetId,
            roadsFull,
            buildingsFull,
            floatsPerRoad,
            floatsPerInst,
            chunkSizeMeters: this._datasetStreaming.chunkSizeMeters,
          });
          this._updateDatasetStreaming(true);
        } else {
          this.osmRoads.setInstances(roadsFull, roadCountFull);
          this.osmBuildings.setInstances(buildingsFull, buildingCountFull);
        }
      }
    }
  }

  _buildDatasetStreamState({ datasetId, roadsFull, buildingsFull, floatsPerRoad, floatsPerInst, chunkSizeMeters }) {
    const chunkSize = Math.max(50, Number(chunkSizeMeters) || 600);
    const chunkKey = (ix, iz) => `${ix},${iz}`;
    const floorDiv = (v, d) => Math.floor((Number(v) || 0) / d);

    /** @type {Map<string, Float32Array>} */
    const roadChunks = new Map();
    /** @type {Map<string, Float32Array>} */
    const buildingChunks = new Map();

    const buildChunks = (src, floatsPer, outMap) => {
      /** @type {Map<string, number[]>} */
      const tmp = new Map();
      for (let off = 0; off + floatsPer - 1 < src.length; off += floatsPer) {
        const tx = src[off + 0];
        const tz = src[off + 2];
        const ix = floorDiv(tx, chunkSize);
        const iz = floorDiv(tz, chunkSize);
        const k = chunkKey(ix, iz);
        let arr = tmp.get(k);
        if (!arr) { arr = []; tmp.set(k, arr); }
        for (let j = 0; j < floatsPer; j++) arr.push(src[off + j]);
      }
      for (const [k, arr] of tmp) outMap.set(k, new Float32Array(arr));
    };

    buildChunks(roadsFull, floatsPerRoad, roadChunks);
    buildChunks(buildingsFull, floatsPerInst, buildingChunks);

    return {
      datasetId,
      chunkSize,
      floatsPerRoad,
      floatsPerInst,
      roadChunks,
      buildingChunks,
      lastCamChunk: null,
      lastUpdateMs: 0,
    };
  }

  _updateDatasetStreaming(force = false) {
    const st = this._activeDatasetStreamState;
    if (!st || !this._datasetStreaming?.enabled) return;
    const now = performance.now();
    if (!force && (now - (st.lastUpdateMs || 0)) < (this._datasetStreaming.updateEveryMs || 200)) return;

    const chunkSize = st.chunkSize;
    const cx = Math.floor((this.camera?.position?.[0] || 0) / chunkSize);
    const cz = Math.floor((this.camera?.position?.[2] || 0) / chunkSize);
    const camKey = `${cx},${cz}`;
    if (!force && st.lastCamChunk === camKey) return;
    st.lastCamChunk = camKey;
    st.lastUpdateMs = now;

    const collect = (out, chunks, r) => {
      out.length = 0;
      const rr = Math.max(0, r | 0);
      for (let dz = -rr; dz <= rr; dz++) {
        for (let dx = -rr; dx <= rr; dx++) {
          const k = `${cx + dx},${cz + dz}`;
          const c = chunks.get(k);
          if (!c) continue;
          out.push(c);
        }
      }
    };

    /** @type {Float32Array[]} */
    const roadPicked = [];
    /** @type {Float32Array[]} */
    const bldgPicked = [];
    collect(roadPicked, st.roadChunks, this._datasetStreaming.radiusChunksRoads);
    collect(bldgPicked, st.buildingChunks, this._datasetStreaming.radiusChunksBuildings);

    const concat = (arrays) => {
      let n = 0;
      for (const a of arrays) n += a.length;
      const out = new Float32Array(n);
      let o = 0;
      for (const a of arrays) { out.set(a, o); o += a.length; }
      return out;
    };

    const roads = concat(roadPicked);
    const bldgs = concat(bldgPicked);
    this.osmRoads.setInstances(roads, Math.floor(roads.length / st.floatsPerRoad));
    this.osmBuildings.setInstances(bldgs, Math.floor(bldgs.length / st.floatsPerInst));
  }

  requestAutosave(immediate = false) {
    if (!this.map) return;
    if (immediate) {
      this.store.saveMap(this.map);
      return;
    }
    if (this._autosaveTimer) return;
    this._autosaveTimer = setTimeout(() => {
      this._autosaveTimer = null;
      try { if (this.map) this.store.saveMap(this.map); } catch { /* ignore */ }
    }, 400);
  }

  _applyBrushFromPointer() {
    if (!this.map) return;
    const rect = this.canvas.getBoundingClientRect();
    const nx = (this._pointer.x - rect.left) / Math.max(1, rect.width);
    const ny = (this._pointer.y - rect.top) / Math.max(1, rect.height);

    // Extremely simple "pick": intersect with ground plane at y=0 in world space.
    // This is not exact for a displaced terrain, but it is stable and good enough for grid painting.
    // We approximate by unprojecting a point at y=0 along the view ray via a binary-ish solve on t.
    const invVP = mat4.create();
    mat4.invert(invVP, this.camera.viewProj);

    const unproject = (sx, sy, sz) => {
      const x = sx * 2 - 1;
      const y = (1 - sy) * 2 - 1;
      const z = sz * 2 - 1;
      const p = [x, y, z, 1];
      const out = [0, 0, 0, 0];
      // mat4 * vec4
      out[0] = invVP[0]*p[0] + invVP[4]*p[1] + invVP[8]*p[2] + invVP[12]*p[3];
      out[1] = invVP[1]*p[0] + invVP[5]*p[1] + invVP[9]*p[2] + invVP[13]*p[3];
      out[2] = invVP[2]*p[0] + invVP[6]*p[1] + invVP[10]*p[2] + invVP[14]*p[3];
      out[3] = invVP[3]*p[0] + invVP[7]*p[1] + invVP[11]*p[2] + invVP[15]*p[3];
      const iw = out[3] ? 1 / out[3] : 1;
      return [out[0] * iw, out[1] * iw, out[2] * iw];
    };

    const p0 = unproject(nx, ny, 0.0);
    const p1 = unproject(nx, ny, 1.0);
    const dir = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    const dy = dir[1];
    if (Math.abs(dy) < 1e-6) return;
    const t = (0.0 - p0[1]) / dy;
    const hit = [p0[0] + dir[0]*t, 0.0, p0[2] + dir[2]*t];

    const { ix, iy } = pickCellFromWorld(this.map, hit[0], hit[2]);
    this._applyBrushAt(ix, iy, hit[0], hit[2]);
  }

  _applyBrushAt(ix, iy, worldX, worldZ) {
    if (!this.map) return;
    const w = this.map.grid.width;
    const h = this.map.grid.height;
    const r = Math.max(1, this.brushRadius | 0);
    let changedHeight = false;
    let changedMask = false;

    for (let yy = -r; yy <= r; yy++) {
      for (let xx = -r; xx <= r; xx++) {
        if (xx*xx + yy*yy > r*r) continue;
        const x = ix + xx;
        const y = iy + yy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const idx = y * w + x;
        if (this.mode === 'height') {
          const cur = this.map.data.heightsU16[idx] || 0;
          const next = clamp(cur + this.heightDelta, 0, 65535);
          this.map.data.heightsU16[idx] = next;
          changedHeight = true;
        } else {
          const bi = idx * 4;
          const setOneHot = (r0, g0, b0, a0) => {
            this.map.data.paintMaskRgba[bi + 0] = r0;
            this.map.data.paintMaskRgba[bi + 1] = g0;
            this.map.data.paintMaskRgba[bi + 2] = b0;
            this.map.data.paintMaskRgba[bi + 3] = a0;
          };
          if (this.paintKind === 'dirt') setOneHot(0, 255, 0, 0);
          else if (this.paintKind === 'road') setOneHot(0, 0, 255, 0);
          else if (this.paintKind === 'street') setOneHot(0, 0, 0, 255);
          else setOneHot(255, 0, 0, 0);
          changedMask = true;
        }
      }
    }

    // Re-upload whole textures for simplicity (100x100 is tiny). Later we can do texSubImage2D for brush rects.
    if (changedHeight) this.terrain.uploadHeightU16(w, h, this.map.data.heightsU16);
    if (changedMask) this.terrain.uploadMaskRgba(w, h, this.map.data.paintMaskRgba);

    // Keep instances grounded to terrain at cursor (simple behavior: move last selected / last created later).
    // For now, just autosave.
    if (changedHeight || changedMask) this.requestAutosave();
  }

  _rebuildInstanceBuffer() {
    if (!this.map) return;
    const inst = Array.isArray(this.map.data?.instances) ? this.map.data.instances : [];
    const floatsPer = 11; // matches InstancedBoxRenderer
    const buf = new Float32Array(inst.length * floatsPer);

    const heightAtXY = (x, y) => this._heightAtXY(x, y);

    const kindToDims = (k) => {
      const kk = String(k || '');
      if (kk === 'tree') return { sx: 1.0, sy: 6.0, sz: 1.0, yOff: 3.0, col: [0.18, 0.45, 0.2, 1] };
      if (kk === 'house') return { sx: 4.0, sy: 3.2, sz: 4.0, yOff: 1.6, col: [0.62, 0.52, 0.42, 1] };
      if (kk === 'building') return { sx: 6.0, sy: 10.0, sz: 6.0, yOff: 5.0, col: [0.55, 0.58, 0.62, 1] };
      if (kk === 'car') return { sx: 2.2, sy: 1.1, sz: 4.2, yOff: 0.55, col: [0.2, 0.25, 0.35, 1] };
      return { sx: 2.0, sy: 2.0, sz: 2.0, yOff: 1.0, col: [0.8, 0.8, 0.8, 1] };
    };

    for (let i = 0; i < inst.length; i++) {
      const it = inst[i] || {};
      const pos = it.pos || [0, 0, 0];
      const x = Number(pos[0]) || 0;
      const y = Number(pos[1]) || 0;
      const snap = (it.snapToTerrain !== false);
      const hz = snap ? heightAtXY(x, y) : (Number(pos[2]) || 0);
      const yawRad = ((Number(it.yawDeg) || 0) * Math.PI) / 180;
      const sc = Number(it.scale);
      const s = Number.isFinite(sc) ? sc : 1.0;
      const dims = kindToDims(it.kind);
      const col = Array.isArray(it.color) ? it.color : dims.col;

      const base = i * floatsPer;
      // translate (x, yUp, zPlane)
      buf[base + 0] = x;
      buf[base + 1] = hz + dims.yOff * s;
      buf[base + 2] = y;
      // scale
      buf[base + 3] = dims.sx * s;
      buf[base + 4] = dims.sy * s;
      buf[base + 5] = dims.sz * s;
      // yaw
      buf[base + 6] = yawRad;
      // color
      buf[base + 7] = Number(col[0] ?? 1);
      buf[base + 8] = Number(col[1] ?? 1);
      buf[base + 9] = Number(col[2] ?? 1);
      buf[base + 10] = Number(col[3] ?? 1);
    }

    this.instances.setInstances(buf, inst.length);
  }

  _updatePlayerViz() {
    if (!this.player?.enabled) {
      try { this.playerViz.setInstances(new Float32Array(0), 0); } catch { /* ignore */ }
      return;
    }
    const p = this.player.pos;
    const floatsPer = 11;
    const buf = new Float32Array(floatsPer);
    // translate (x, yUp, zPlane)
    buf[0] = p.x;
    buf[1] = p.z + 0.9;
    buf[2] = p.y;
    // scale
    buf[3] = 0.8;
    buf[4] = 1.8;
    buf[5] = 0.8;
    // yaw
    buf[6] = Number(this.player.yawRad) || 0.0;
    // color (red)
    buf[7] = 0.9;
    buf[8] = 0.2;
    buf[9] = 0.2;
    buf[10] = 1.0;
    this.playerViz.setInstances(buf, 1);
  }

  render() {
    const gl = this.gl;
    const now = performance.now();
    const dt = (now - this._lastFrameMs) / 1000;
    this._lastFrameMs = now;

    // Canvas aspect
    this.camera.setAspect(this.canvas.width, this.canvas.height);
    if (this.gameplayEnabled) this.player.tick(dt, this.camera, this._keys);
    else this.camera.tick(dt);

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.02, 0.03, 0.05, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    if (this.map) {
      this.terrain.render(this.camera.viewProj);
      this.osmLines.render(this.camera.viewProj, { color: [0.98, 0.65, 0.22, 0.65], depthTest: false });
      // Keep streamed overlays updated as the camera moves.
      try { this._updateDatasetStreaming(false); } catch { /* ignore */ }
      this.osmRoads.render(this.camera.viewProj, { lightDir: [0.25, 0.95, 0.25] });
      this.osmBuildings.render(this.camera.viewProj);
      this.instances.render(this.camera.viewProj);
      this._updatePlayerViz();
      this.playerViz.render(this.camera.viewProj);
      if (this._pointer.down && this._pointer.painting && (this.tool === 'paint' || this.tool === 'sculpt')) this._applyBrushFromPointer();
    }
  }

  dispose() {
    try { this.terrain.dispose(); } catch { /* ignore */ }
    try { this.osmLines.setLinesPositions(new Float32Array(0)); } catch { /* ignore */ }
    try { this.osmRoads.dispose(); } catch { /* ignore */ }
    try { this.osmBuildings.dispose(); } catch { /* ignore */ }
    try { this.instances.dispose(); } catch { /* ignore */ }
    try { this.playerViz.dispose(); } catch { /* ignore */ }
    try { if (this._dockRight) this._dockRight.style.display = 'none'; } catch { /* ignore */ }
    try { if (this._dockLeft) this._dockLeft.style.display = 'none'; } catch { /* ignore */ }
    try { if (this._dockBottom) this._dockBottom.style.display = 'none'; } catch { /* ignore */ }
  }
}


