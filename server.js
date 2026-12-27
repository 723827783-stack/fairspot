// 各让一步 · FairSpot — 给 N 个人找一个对所有人都公平的见面点
// 高德开放平台 Web服务 API：地理编码 + POI 周边搜索 + 路径规划 + 静态地图
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { URL } = require('node:url');

const PORT = Number(process.env.PORT || 8787);
const KEY_FILE = process.env.AMAP_KEY_FILE || path.join(os.homedir(), '.config', 'amap', 'key_web');
const PUBLIC_DIR = path.join(__dirname, 'public');
const AMAP = 'https://restapi.amap.com';

function getKey() { try { return fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch (e) { return ''; } }
const stats = { startedAt: new Date().toISOString(), calls: 0, errors: 0, cacheHits: 0, cache: 0 };

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 高德客户端：串行 + 最小间隔 + 缓存 + CUQPS 重试 ----------
const CACHE = new Map();
let lastAt = 0, chain = Promise.resolve();
function cacheGet(k) { const v = CACHE.get(k); if (v && v.exp > Date.now()) return v.d; CACHE.delete(k); return null; }
function cacheSet(k, d, ttl) { CACHE.set(k, { d, exp: Date.now() + ttl }); stats.cache = CACHE.size; }

function amap(pathname, params, ttl = 3600 * 1000) {
  const ck = pathname + '?' + JSON.stringify(params);
  const hit = cacheGet(ck);
  if (hit) { stats.cacheHits++; return Promise.resolve(hit); }
  const task = async () => {
    const hit2 = cacheGet(ck);
    if (hit2) { stats.cacheHits++; return hit2; }
    for (let attempt = 0; attempt < 4; attempt++) {
      const wait = 1250 - (Date.now() - lastAt);
      if (wait > 0) await sleep(wait);
      lastAt = Date.now();
      const u = new URL(AMAP + pathname);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
      u.searchParams.set('key', getKey());
      try {
        const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
        const d = await r.json();
        stats.calls++;
        if (d.status === '1') { cacheSet(ck, d, ttl); return d; }
        if (String(d.infocode) === '10019' || /CUQPS/i.test(String(d.info))) { await sleep(1500); continue; }
        stats.errors++; return d;
      } catch (e) {
        if (attempt === 3) throw e;
        await sleep(1200);
      }
    }
    throw new Error('amap retries exhausted (QPS)');
  };
  const p = chain.then(task, task);
  chain = p.then(() => {}, () => {});
  return p;
}

const NUM = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
function haversine(a, b) {
  const R = 6371000, dLat = (b.lat - a.lat) * Math.PI / 180, dLng = (b.lng - a.lng) * Math.PI / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

const MODES = {
  driving: { path: '/v3/direction/driving', label: '驾车', emoji: '🚗' },
  bicycling: { path: '/v3/direction/bicycling', label: '骑行', emoji: '🚲' },
  walking: { path: '/v3/direction/walking', label: '步行', emoji: '🚶' }
};

async function geocode(addr) {
  const g = await amap('/v3/geocode/geo', { address: addr });
  if (g.status !== '1' || !g.geocodes || !g.geocodes.length) throw new Error(`高德找不到这个地址：「${addr}」`);
  const gc = g.geocodes[0];
  const [lng, lat] = String(gc.location).split(',').map(Number);
  return { address: addr, formatted: gc.formatted_address || addr, city: gc.city || '', adcode: gc.adcode || '', lng, lat };
}

async function route(mode, from, destLoc) {
  const m = MODES[mode] || MODES.driving;
  const d = await amap(m.path, { origin: `${from.lng.toFixed(6)},${from.lat.toFixed(6)}`, destination: destLoc, extensions: 'base' });
  if (d.status !== '1') return null;
  const p = d.route && d.route.paths && d.route.paths[0];
  if (!p) return null;
  return { duration: NUM(p.duration), distance: NUM(p.distance) };
}

async function meet(addresses, mode, k) {
  const t0 = Date.now();
  const people = [];
  for (const a of addresses) people.push(await geocode(a));

  // 质心（经纬度平均；城市尺度的几何中点）
  const cLng = people.reduce((s, p) => s + p.lng, 0) / people.length;
  const cLat = people.reduce((s, p) => s + p.lat, 0) / people.length;

  // 候选点：质心周边 1500m 的咖啡 / 公园 / 餐厅 / 商场
  const ar = await amap('/v3/place/around', { location: `${cLng.toFixed(6)},${cLat.toFixed(6)}`, keywords: '咖啡|公园|餐厅|商场', radius: 1500, offset: 25, page: 1, extensions: 'base' });
  let pois = (ar.pois || []).filter((p) => p.location).map((p) => {
    const [lng, lat] = String(p.location).split(',').map(Number);
    return { name: p.name, type: (p.type || '').split(';').slice(-1)[0], address: (typeof p.address === 'string' ? p.address : ''), lng, lat, distMid: NUM(p.distance) };
  });
  pois.sort((a, b) => a.distMid - b.distMid);
  const K = Math.max(3, Math.min(12, Number(k) || 8));
  const picked = pois.slice(0, K);

  // 对每个候选点：从每个人出发的耗时
  const cand = [];
  for (const c of picked) {
    const dl = `${c.lng.toFixed(6)},${c.lat.toFixed(6)}`;
    const times = [];
    let ok = true;
    for (const p of people) {
      const r = await route(mode, p, dl);
      if (!r || !r.duration) { ok = false; break; }
      times.push(r.duration);
    }
    if (!ok) continue;
    const mn = Math.min(...times), mx = Math.max(...times);
    const avg = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
    const fairness = mx ? Math.round(100 * (1 - (mx - mn) / mx)) : 100; // 0-100：时间越对等越高
    cand.push({ ...c, times: times.map((t) => Math.round(t / 60)), timesSec: times, avgMin: Math.round(avg / 60), maxMin: Math.round(mx / 60), diffMin: Math.round((mx - mn) / 60), fairness });
  }
  if (!cand.length) throw new Error('附近的候选点都算不出路线，换个地址或换一种出行方式试试');

  // 排序：先公平度，再平均耗时
  cand.sort((a, b) => b.fairness - a.fairness || a.avgMin - b.avgMin);
  const winner = cand[0];
  const v = cand.filter((c) => c !== winner && c.fairness === winner.fairness && c.avgMin === winner.avgMin);
  // 「为什么是它」的一句话
  const timesTxt = people.map((p, i) => `${i === 0 ? '你' : i === 1 ? 'TA' : '第' + (i + 1) + '人'} ${winner.times[i]} 分钟`).join(' · ');
  const verdict = `选了「${winner.name}」：${timesTxt}，相差 ${winner.diffMin} 分钟，公平度 ${winner.fairness}/100。`;

  const straight = people.length === 2 ? Math.round(haversine(people[0], people[1])) : null;

  return {
    ok: true, mode, modeLabel: MODES[mode] ? MODES[mode].label : mode,
    people: people.map((p) => ({ address: p.address, formatted: p.formatted, city: p.city, adcode: p.adcode, lng: p.lng, lat: p.lat })),
    centroid: { lng: cLng, lat: cLat },
    straightMeters: straight,
    candidateCount: pois.length, evaluated: cand.length,
    winner, candidates: cand, verdict,
    calls: stats.calls, cacheHits: stats.cacheHits, elapsedMs: Date.now() - t0
  };
}

function zoomFor(people, c) {
  const pts = [...people, c];
  const lngs = pts.map((p) => p.lng), lats = pts.map((p) => p.lat);
  const span = Math.max(Math.max(...lngs) - Math.min(...lngs), Math.max(...lats) - Math.min(...lats));
  return span <= 0.02 ? 14 : span <= 0.05 ? 13 : span <= 0.12 ? 12 : span <= 0.3 ? 11 : 10;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (p === '/' || p === '/index.html') {
    try {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')));
    } catch (e) { res.writeHead(500); res.end('index.html missing'); }
    return;
  }

  if (p === '/api/health') {
    return sendJson(res, 200, { ok: true, service: '各让一步 · FairSpot', time: new Date().toISOString(), amap_key_loaded: Boolean(getKey()), stats });
  }

  if (p === '/api/meet') {
    const addrs = (url.searchParams.getAll('a') || []).map((s) => s.trim()).filter(Boolean).slice(0, 3);
    const mode = (url.searchParams.get('mode') || 'driving').toLowerCase();
    const k = Number(url.searchParams.get('k') || 8);
    if (addrs.length < 2) return sendJson(res, 400, { ok: false, error: '至少要两个地址：a=...&a=...（可再加第三个）' });
    if (addrs.some((x) => x.length > 40)) return sendJson(res, 400, { ok: false, error: '地址太长（≤40 字）' });
    if (!MODES[mode]) return sendJson(res, 400, { ok: false, error: 'mode 只能是 driving / bicycling / walking' });
    try { return sendJson(res, 200, await meet(addrs, mode, k)); }
    catch (e) { stats.errors++; return sendJson(res, 502, { ok: false, error: String(e.message || e) }); }
  }

  if (p === '/api/map') {
    // 静态地图：p= lng,lat（可多个）；win=lng,lat；返回 PNG
    const pts = url.searchParams.getAll('p').map((s) => s.split(',').map(Number)).filter((a) => a.length === 2 && a.every(Number.isFinite)).slice(0, 3);
    const winS = url.searchParams.get('win') || '';
    const win = winS.split(',').map(Number);
    if (!pts.length || win.length !== 2 || win.some((x) => !Number.isFinite(x))) return sendJson(res, 400, { ok: false, error: 'p / win 必填' });
    const colors = ['0x3B82F6', '0xF472B6', '0xA78BFA']; const letters = ['A', 'B', 'C'];
    const markers = pts.map((q, i) => `mid,${colors[i]},${letters[i]}:${q[0]},${q[1]}`).join('|') + `|large,0x10B981,★:${win[0]},${win[1]}`;
    const clng = (pts.reduce((s, q) => s + q[0], 0) + win[0]) / (pts.length + 1);
    const clat = (pts.reduce((s, q) => s + q[1], 0) + win[1]) / (pts.length + 1);
    const zoom = zoomFor(pts.map((q) => ({ lng: q[0], lat: q[1] })), { lng: win[0], lat: win[1] });
    const u = new URL(AMAP + '/v3/staticmap');
    u.searchParams.set('key', getKey()); u.searchParams.set('location', `${clng.toFixed(6)},${clat.toFixed(6)}`);
    u.searchParams.set('zoom', String(zoom)); u.searchParams.set('size', '640*380'); u.searchParams.set('markers', markers);
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(20000) });
      const ct = r.headers.get('content-type') || '';
      if (!ct.includes('image')) return sendJson(res, 502, { ok: false, error: 'staticmap failed' });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=600' });
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) { return sendJson(res, 502, { ok: false, error: String(e.message || e) }); }
    return;
  }

  if (p === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found');
});

server.listen(PORT, '0.0.0.0', () => console.log(`[FairSpot] listening ${PORT} key=${getKey().length} at ${new Date().toISOString()}`));
