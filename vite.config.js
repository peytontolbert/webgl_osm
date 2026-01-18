import { defineConfig } from 'vite';
import path from 'node:path';
import fs from 'node:fs';
import sirv from 'sirv';

function contentTypeForPath(p) {
  const ext = String(path.extname(p || '')).toLowerCase();
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.bin') return 'application/octet-stream';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.ktx2') return 'image/ktx2';
  if (ext === '.geojson') return 'application/geo+json; charset=utf-8';
  if (ext === '.obj') return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

function safeJoin(rootDir, urlPath) {
  const rel = String(urlPath || '').replace(/^\/+/, '');
  const full = path.join(rootDir, rel);
  const normRoot = path.resolve(rootDir) + path.sep;
  const normFull = path.resolve(full);
  if (!normFull.startsWith(normRoot)) return null;
  return normFull;
}

function addPrecompressedGzipMiddleware(server, baseUrl, roots) {
  server.middlewares.use(baseUrl, (req, res, next) => {
    try {
      if (!req || !res) return next();
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const ae = String(req.headers?.['accept-encoding'] || '');
      if (!/\bgzip\b/i.test(ae)) return next();
      const rawUrl = String(req.url || '');
      const q = rawUrl.indexOf('?');
      const urlPath = (q >= 0) ? rawUrl.slice(0, q) : rawUrl;
      if (!urlPath || urlPath.endsWith('.gz')) return next();
      const decoded = decodeURIComponent(urlPath);

      for (const root of roots) {
        const full = safeJoin(root, decoded);
        if (!full) continue;
        const gz = full + '.gz';
        if (!fs.existsSync(gz)) continue;

        res.statusCode = 200;
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Type', contentTypeForPath(full));
        res.setHeader('Cache-Control', 'public, max-age=3600');
        fs.createReadStream(gz).pipe(res);
        return;
      }
    } catch {
      // fall through
    }
    next();
  });
}

function listFilesRecursive(rootDir, { maxFiles = 20000 } = {}) {
  const out = [];
  const stack = [rootDir];
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { ents = []; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(p);
      } else if (e.isFile()) {
        out.push(p);
      }
      if (out.length >= maxFiles) break;
    }
  }
  return out;
}

function toPosix(p) {
  return String(p || '').split(path.sep).join('/');
}

export default defineConfig({
  base: './',
  plugins: [
    {
      name: 'webgl-editor-runtime-assets',
      configureServer(server) {
        const root = path.resolve(__dirname);
        const runtimeAssets = path.join(root, 'assets');
        addPrecompressedGzipMiddleware(server, '/assets', [runtimeAssets]);
        server.middlewares.use('/assets', sirv(runtimeAssets, { dev: true, etag: true, single: false }));
        server.middlewares.use('/assets', (req, res, next) => {
          if (res.headersSent) return next();
          res.statusCode = 404;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end('Not found');
        });
      },
      configurePreviewServer(server) {
        const root = path.resolve(__dirname);
        const distAssets = path.join(root, 'dist', 'assets');
        const runtimeAssets = path.join(root, 'assets');
        const hasDist = fs.existsSync(distAssets);
        if (hasDist) {
          addPrecompressedGzipMiddleware(server, '/assets', [distAssets, runtimeAssets]);
          server.middlewares.use('/assets', sirv(distAssets, { dev: false, etag: true, single: false }));
          server.middlewares.use('/assets', sirv(runtimeAssets, { dev: false, etag: true, single: false }));
        } else {
          addPrecompressedGzipMiddleware(server, '/assets', [runtimeAssets]);
          server.middlewares.use('/assets', sirv(runtimeAssets, { dev: false, etag: true, single: false }));
        }
        server.middlewares.use('/assets', (req, res, next) => {
          if (res.headersSent) return next();
          res.statusCode = 404;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end('Not found');
        });
      },
    },
    {
      name: 'webgl-editor-dev-endpoints',
      configureServer(server) {
        const root = path.resolve(__dirname);
        const assetsRoot = path.join(root, 'assets');
        const outDir = path.join(root, 'tools', 'out', 'asset_requests');

        const ensureOut = () => {
          try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* ignore */ }
        };
        const safeStamp = () => new Date().toISOString().replace(/[:.]/g, '-').replace('Z', '');

        // GET /__editor_assets_index?query=foo&ext=.obj,.bin
        server.middlewares.use('/__editor_assets_index', (req, res, next) => {
          try {
            if (req.method !== 'GET') return next();
            const url = new URL(req.url, 'http://127.0.0.1');
            const query = String(url.searchParams.get('query') || '').toLowerCase();
            const extsRaw = String(url.searchParams.get('ext') || '');
            const exts = extsRaw
              ? extsRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
              : [];

            const all = listFilesRecursive(assetsRoot, { maxFiles: 20000 });
            const items = [];
            for (const abs of all) {
              const rel = toPosix(path.relative(root, abs));
              if (!rel.startsWith('assets/')) continue;
              const low = rel.toLowerCase();
              if (query && !low.includes(query)) continue;
              if (exts.length) {
                const ext = String(path.extname(rel)).toLowerCase();
                if (!exts.includes(ext)) continue;
              }
              items.push({ path: rel, bytes: fs.statSync(abs).size });
              if (items.length >= 5000) break;
            }
            res.statusCode = 200;
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ ok: true, root: 'assets', count: items.length, items }));
          } catch (e) {
            res.statusCode = 500;
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e || 'unknown') }));
          }
        });

        // POST /__editor_request_asset  { kind, prompt, nameHint, format, tags, ... }
        server.middlewares.use('/__editor_request_asset', (req, res, next) => {
          if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
            res.end();
            return;
          }
          if (req.method !== 'POST') return next();
          let body = '';
          req.on('data', (c) => { body += c; if (body.length > 2_000_000) req.destroy(); });
          req.on('end', () => {
            try {
              const obj = body ? JSON.parse(body) : {};
              ensureOut();
              const kind = String(obj?.kind || 'asset').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64) || 'asset';
              const p = path.join(outDir, `request_${kind}_${safeStamp()}.json`);
              fs.writeFileSync(p, JSON.stringify({ ...obj, _serverTime: new Date().toISOString() }, null, 2), 'utf8');
              res.statusCode = 200;
              res.setHeader('Access-Control-Allow-Origin', '*');
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.end(JSON.stringify({ ok: true, path: p }));
            } catch (e) {
              res.statusCode = 400;
              res.setHeader('Access-Control-Allow-Origin', '*');
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.end(JSON.stringify({ ok: false, error: String(e?.message || e || 'unknown') }));
            }
          });
        });
      },
    },
  ],
  build: {
    assetsDir: 'bundled',
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
      },
    },
  },
  server: {
    watch: {
      ignored: [
        '**/assets/**',
        '**/dist/**',
      ],
    },
  },
});


