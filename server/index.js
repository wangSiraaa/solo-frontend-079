import http from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC_DIR = resolve(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const store = createStore(process.env.SEED ? Number(process.env.SEED) : 20241211);

// 启动时在内存中「铺设」长卷影像与病害记录：预生成每卷缩略图/总览，
// 并预热最低两级的基座瓦片，使首屏与初次展卷近乎零等待。
// 全程仅驻留内存，不向仓库写入任何图片或缓存文件。
async function warmImageAssets() {
  const started = Date.now();
  let tiles = 0;
  for (const scroll of store.scrolls) {
    store.getThumbnail(scroll);
    store.getOverview(scroll);
    for (const level of [0, 1]) {
      const info = store.levelInfo(scroll, level);
      if (!info) continue;
      for (let r = 0; r < info.rows; r++) {
        for (let c = 0; c < info.cols; c++) {
          const entry = await store.getTilePng(scroll.id, level, c, r);
          if (entry) tiles += 1;
        }
      }
    }
  }
  return { tiles, ms: Date.now() - started };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, body, extraHeaders = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(data);
}

function sendPng(res, entry, cacheHint = 'public, max-age=3600') {
  if (!entry) return sendJson(res, 404, { error: 'NOT_FOUND' });
  res.writeHead(200, {
    'Content-Type': entry.contentType || 'image/png',
    'Content-Length': entry.png.length,
    'Cache-Control': cacheHint,
  });
  res.end(entry.png);
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function matchStatic(pathname) {
  let rel = pathname;
  if (rel === '/' || rel === '') rel = '/index.html';
  const safe = normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(PUBLIC_DIR, safe);
  if (!filePath.startsWith(PUBLIC_DIR)) return null;
  try {
    const st = statSync(filePath);
    if (st.isFile()) return { filePath, size: st.size, mtime: st.mtimeMs };
  } catch {
    return null;
  }
  return null;
}

function serveStatic(req, res, hit) {
  const type = MIME[extname(hit.filePath)] || 'application/octet-stream';
  const etag = `W/"${hit.size}-${Math.floor(hit.mtime)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
    return res.end();
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': hit.size,
    'Cache-Control': 'no-cache',
    ETag: etag,
  });
  createReadStream(hit.filePath).pipe(res);
}

function parseTileRoute(pathname, searchParams) {
  // /api/tiles/:scrollId/:level/:col/:row.png
  let m = pathname.match(/^\/api\/tiles\/([\w-]+)\/(\d+)\/(\d+)\/(\d+)(?:\.png)?$/);
  if (m) return { scrollId: m[1], level: +m[2], col: +m[3], row: +m[4] };
  // /api/tiles/:scrollId?level=&col=&row=
  m = pathname.match(/^\/api\/tiles\/([\w-]+)\/?$/);
  if (m && searchParams.has('level') && searchParams.has('col') && searchParams.has('row')) {
    return {
      scrollId: m[1],
      level: +searchParams.get('level'),
      col: +searchParams.get('col'),
      row: +searchParams.get('row'),
    };
  }
  // /tiles/:scrollId/:level/:col/:row.png (alias)
  m = pathname.match(/^\/tiles\/([\w-]+)\/(\d+)\/(\d+)\/(\d+)(?:\.png)?$/);
  if (m) return { scrollId: m[1], level: +m[2], col: +m[3], row: +m[4] };
  // /api/tile?scrollId=&level=&col=&row=
  if (pathname === '/api/tile') {
    return {
      scrollId: searchParams.get('scrollId') || searchParams.get('scroll') || '',
      level: +(searchParams.get('level') ?? searchParams.get('z') ?? 0),
      col: +(searchParams.get('col') ?? searchParams.get('x') ?? 0),
      row: +(searchParams.get('row') ?? searchParams.get('y') ?? 0),
    };
  }
  return null;
}

async function handleApi(req, res, url) {
  const { pathname, searchParams } = url;
  const method = req.method || 'GET';

  // 目录
  if (pathname === '/api/catalog' && method === 'GET') {
    return sendJson(res, 200, {
      scrolls: store.scrolls.map((s) => store.scrollSummary(s)),
      rooms: store.seed.rooms,
      severity: store.seed.severity,
      climateStandard: store.seed.climateStandard,
      stats: store.stats(),
    });
  }

  if (pathname === '/api/severity' && method === 'GET') {
    return sendJson(res, 200, {
      levels: store.seed.severity,
      catalog: store.seed.diseasesCatalog,
      climateStandard: store.seed.climateStandard,
    });
  }

  if (pathname === '/api/stats' && method === 'GET') {
    return sendJson(res, 200, store.stats());
  }

  // 瓦片
  const tile = parseTileRoute(pathname, searchParams);
  if (tile) {
    if (!store.scrollById(tile.scrollId)) return sendJson(res, 404, { error: 'SCROLL_NOT_FOUND' });
    const entry = await store.getTilePng(tile.scrollId, tile.level, tile.col, tile.row);
    return sendPng(res, entry);
  }

  // 缩略图/总览
  let m = pathname.match(/^\/api\/scrolls\/([\w-]+)\/(thumbnail|overview)(?:\.png)?$/);
  if (m && method === 'GET') {
    const scroll = store.scrollById(m[1]);
    if (!scroll) return sendJson(res, 404, { error: 'SCROLL_NOT_FOUND' });
    const entry = m[2] === 'thumbnail' ? store.getThumbnail(scroll) : store.getOverview(scroll);
    return sendPng(res, entry);
  }

  // 单卷详情
  m = pathname.match(/^\/api\/scrolls\/([\w-]+)$/);
  if (m && method === 'GET') {
    const scroll = store.scrollById(m[1]);
    if (!scroll) return sendJson(res, 404, { error: 'SCROLL_NOT_FOUND' });
    return sendJson(res, 200, store.scrollDetail(scroll));
  }

  // 病害复核（升版）
  m = pathname.match(/^\/api\/scrolls\/([\w-]+)\/review$/);
  if (m && method === 'POST') {
    const body = await readBody(req);
    const result = store.reviewScroll(m[1], body);
    if (!result) return sendJson(res, 404, { error: 'SCROLL_NOT_FOUND' });
    return sendJson(res, 200, {
      scroll: store.scrollDetail(result.scroll),
      changed: result.changed,
    });
  }

  // 批文列表
  if (pathname === '/api/approvals' && method === 'GET') {
    const scrollId = searchParams.get('scrollId') || undefined;
    return sendJson(res, 200, { approvals: store.listApprovals(scrollId) });
  }

  // 签发批文
  if (pathname === '/api/approvals' && method === 'POST') {
    const body = await readBody(req);
    const result = store.createApproval(body);
    return sendJson(res, result.status || (result.ok ? 201 : 400), result);
  }

  // 库房封存开关
  m = pathname.match(/^\/api\/rooms\/([\w-]+)\/seal$/);
  if (m && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    const body = await readBody(req);
    const sealed = typeof body.sealed === 'boolean' ? body.sealed : body.seal === true || body.sealed === 'true';
    const room = store.setRoomSeal(m[1], sealed);
    if (!room) return sendJson(res, 404, { error: 'ROOM_NOT_FOUND' });
    return sendJson(res, 200, { room });
  }

  // 库房温湿度调整（测试/演示）
  m = pathname.match(/^\/api\/rooms\/([\w-]+)\/climate$/);
  if (m && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    const body = await readBody(req);
    const room = store.setRoomClimate(m[1], body);
    if (!room) return sendJson(res, 404, { error: 'ROOM_NOT_FOUND' });
    return sendJson(res, 200, { room });
  }

  if (pathname === '/api/rooms' && method === 'GET') {
    return sendJson(res, 200, {
      rooms: store.seed.rooms.map((r) => ({ ...r, climate: store.climateStatus(r) })),
    });
  }

  return sendJson(res, 404, { error: 'NOT_FOUND', path: pathname });
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { error: 'BAD_REQUEST' });
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  try {
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/tiles/')) {
      return await handleApi(req, res, url);
    }
    const hit = matchStatic(url.pathname);
    if (hit) return serveStatic(req, res, hit);
    // SPA 回退：非资源路径回首页
    if ((req.method === 'GET' || req.method === 'HEAD') && !extname(url.pathname)) {
      const index = matchStatic('/index.html');
      if (index) return serveStatic(req, res, index);
    }
    return sendJson(res, 404, { error: 'NOT_FOUND', path: url.pathname });
  } catch (err) {
    if (err && err.message === 'INVALID_JSON') return sendJson(res, 400, { error: 'INVALID_JSON' });
    if (err && err.message === 'BODY_TOO_LARGE') return sendJson(res, 413, { error: 'BODY_TOO_LARGE' });
    console.error('[server] error', err);
    return sendJson(res, 500, { error: 'INTERNAL_ERROR' });
  }
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  console.log(JSON.stringify({ event: 'ready', port: addr.port, host: HOST, stats: store.stats() }));
  warmImageAssets()
    .then((info) => {
      console.log(JSON.stringify({ event: 'assets-warmed', tiles: info.tiles, ms: info.ms, stats: store.stats() }));
    })
    .catch((err) => {
      console.error('[server] warm failed', err);
    });
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

export { server, store };
