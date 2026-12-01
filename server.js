// PRO SOCCER 27 · servidor online (sin dependencias: solo Node.js >= 18)
// - Sirve el juego (index.html, vid.js, m-*.js + assets.zip)
// - WebSocket (/ws): perfiles, emparejamiento, duelos y marcadores
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DATA_FILE = process.env.DATA_FILE || path.join(ROOT, 'data.json');
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

/* ============ ZIP de recursos (logos, caras, cartas, música) ============ */
let ZIP = {};
// Lee un archivo entero o, si está partido en trozos (.p01, .p02, ...), los junta
function readJoined(fp) {
  if (fs.existsSync(fp)) return fs.readFileSync(fp);
  const parts = [];
  for (let i = 1; ; i++) { const q = fp + '.p' + String(i).padStart(2, '0'); if (!fs.existsSync(q)) break; parts.push(fs.readFileSync(q)); }
  return parts.length ? Buffer.concat(parts) : null;
}
function parseZip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('el paquete del juego no es un zip válido');
  const n = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16); const out = {};
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    p += 46 + nl + el + cl;
    if (name.endsWith('/')) continue;
    const ds = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    out[name] = { method, raw: buf.subarray(ds, ds + csize), data: null };
  }
  return out;
}
let READY = false, LOADERR = '';
async function loadGame() {
  try {
    let buf = null;
    for (const f of ['juego.bin', 'assets.zip']) { const q = path.join(ROOT, f); if (fs.existsSync(q)) { buf = fs.readFileSync(q); break; } }
    if (!buf && process.env.GAME_URL) {
      console.log('[juego] descargando ' + process.env.GAME_URL);
      const r = await fetch(process.env.GAME_URL, { redirect: 'follow' });
      if (!r.ok) throw new Error('no se pudo descargar el juego (HTTP ' + r.status + '). ¿El repositorio es público y el enlace es correcto?');
      buf = Buffer.from(await r.arrayBuffer());
    }
    if (buf) { ZIP = parseZip(buf); console.log('[juego] ' + Object.keys(ZIP).length + ' archivos cargados (' + Math.round(buf.length / 1e6) + ' MB)'); }
    else console.log('[juego] sin paquete: define la variable GAME_URL en Render');
  } catch (e) { LOADERR = e.message; console.log('[juego] ERROR: ' + e.message); }
  READY = true;
}
function zipGet(name) {
  const f = ZIP[name]; if (!f) return null;
  if (!f.data) f.data = f.method === 0 ? f.raw : zlib.inflateRawSync(f.raw);
  return f.data;
}

/* ============ HTTP estático ============ */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json', '.css': 'text/css',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp4': 'video/mp4' };
const COMPRESS = new Set(['.html', '.js', '.json', '.css', '.svg']);
const gzCache = new Map(), diskCache = new Map();
function getFile(rel) {
  if (diskCache.has(rel)) return diskCache.get(rel);
  let buf = null;
  if (/^(index\.html|vid\.js|m-[a-z0-9-]+\.js)$/.test(rel)) buf = readJoined(path.join(ROOT, rel));
  if (!buf) buf = zipGet(rel);
  if (buf && rel === 'index.html') {
    buf = Buffer.from(buf.toString('utf8').replace('<!--PS27_CONFIG-->', '<script>window.PS27_SERVER=location.origin;</script>'));
  }
  if (buf) diskCache.set(rel, buf);
  return buf;
}
function serve(req, res) {
  let u; try { u = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (u === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, online: clients.size, jugadores: profiles.size })); }
  if (!READY || (LOADERR && u === '/')) { res.writeHead(READY ? 500 : 503, { 'content-type': 'text/html; charset=utf-8', 'retry-after': '5' }); return res.end('<meta charset=utf-8><meta http-equiv=refresh content=5><body style="font-family:sans-serif;background:#0b1f2a;color:#fff;text-align:center;padding:60px"><h2>' + (READY ? 'Error al cargar el juego' : 'Cargando el juego…') + '</h2><p>' + (LOADERR || 'Esto tarda unos segundos la primera vez.') + '</p>'); }
  if (u === '/') u = '/index.html';
  const rel = u.replace(/^\/+/, '');
  if (rel.includes('..') || rel.includes('\0')) { res.writeHead(400); return res.end(); }
  const buf = getFile(rel);
  if (!buf) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('No encontrado'); }
  const ext = path.extname(rel).toLowerCase();
  const h = { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': rel === 'index.html' ? 'no-cache' : 'public, max-age=604800' };
  let body = buf;
  if (COMPRESS.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    let gz = gzCache.get(rel); if (!gz) { gz = zlib.gzipSync(buf, { level: 6 }); gzCache.set(rel, gz); }
    body = gz; h['content-encoding'] = 'gzip'; h['vary'] = 'Accept-Encoding';
  }
  h['content-length'] = body.length;
  res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : body);
}

/* ============ Almacenamiento (archivo o Upstash Redis) ============ */
const profiles = new Map(); // id -> perfil
const saveTimers = new Map();
async function upstash(cmd) {
  const r = await fetch(UP_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + UP_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json(); if (j.error) throw new Error(j.error); return j.result;
}
async function loadProfiles() {
  try {
    if (UP_URL && UP_TOKEN) {
      const arr = await upstash(['HGETALL', 'ps27:perfiles']) || [];
      for (let i = 0; i < arr.length; i += 2) { try { profiles.set(arr[i], JSON.parse(arr[i + 1])); } catch (e) {} }
      console.log('[datos] Upstash: ' + profiles.size + ' perfiles');
    } else if (fs.existsSync(DATA_FILE)) {
      const o = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); for (const k in o) profiles.set(k, o[k]);
      console.log('[datos] archivo: ' + profiles.size + ' perfiles (en Render gratis se borra al reiniciar)');
    } else console.log('[datos] sin datos previos');
  } catch (e) { console.log('[datos] error al cargar: ' + e.message); }
}
let fileTimer = null;
function persist(id) {
  if (UP_URL && UP_TOKEN) {
    clearTimeout(saveTimers.get(id));
    saveTimers.set(id, setTimeout(() => { upstash(['HSET', 'ps27:perfiles', id, JSON.stringify(profiles.get(id))]).catch(e => console.log('[datos] ' + e.message)); }, 1500));
  } else {
    clearTimeout(fileTimer);
    fileTimer = setTimeout(() => {
      try { const o = {}; profiles.forEach((v, k) => o[k] = v); fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(o)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); } catch (e) { console.log('[datos] ' + e.message); }
    }, 2000);
  }
}

/* ============ WebSocket (implementación mínima RFC 6455) ============ */
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const clients = new Map(); // id -> conexión
function frame(op, payload) {
  const len = payload.length; let h;
  if (len < 126) h = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(len, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([h, payload]);
}
function wsSend(c, obj) { if (c && !c.dead) { try { c.socket.write(frame(1, Buffer.from(JSON.stringify(obj)))); } catch (e) {} } }
function wsClose(c) { if (c.dead) return; c.dead = true; try { c.socket.end(frame(8, Buffer.alloc(0))); } catch (e) {} try { c.socket.destroy(); } catch (e) {} onClose(c); }
function parse(c) {
  for (;;) {
    const b = c.buf; if (b.length < 2) return;
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0; let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    if (len > 200000) return wsClose(c);
    const need = off + (masked ? 4 : 0) + len; if (b.length < need) return;
    let data = b.subarray(off + (masked ? 4 : 0), need);
    if (masked) { const m = b.subarray(off, off + 4); const o = Buffer.alloc(len); for (let i = 0; i < len; i++) o[i] = data[i] ^ m[i & 3]; data = o; }
    c.buf = b.subarray(need); c.last = Date.now();
    if (op === 8) return wsClose(c);
    if (op === 9) { try { c.socket.write(frame(10, data)); } catch (e) {} continue; }
    if (op === 10) continue;
    if (op === 1 || op === 0) {
      c.frag = c.frag ? Buffer.concat([c.frag, data]) : data;
      if (fin) { const txt = c.frag.toString('utf8'); c.frag = null; let m; try { m = JSON.parse(txt); } catch (e) { continue; } try { onMsg(c, m); } catch (e) { console.log('[ws] ' + e.stack); } }
    }
  }
}
function onUpgrade(req, socket) {
  if (!req.url.startsWith('/ws') || !req.headers['sec-websocket-key']) { socket.destroy(); return; }
  const acc = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  socket.setNoDelay(true);
  const c = { socket, buf: Buffer.alloc(0), frag: null, dead: false, id: null, last: Date.now(), ip: req.headers['x-forwarded-for'] || socket.remoteAddress, rate: { n: 0, t: Date.now() } };
  socket.on('data', d => { c.buf = Buffer.concat([c.buf, d]); parse(c); });
  socket.on('close', () => { if (!c.dead) { c.dead = true; onClose(c); } });
  socket.on('error', () => {});
}

/* ============ Lógica del juego online ============ */
const NICK = /^[\p{L}\p{N}_ .-]{3,16}$/u, HEX = /^[a-f0-9]{8,64}$/;
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const int = (v, a, b, d) => { v = Math.floor(Number(v)); return Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : d; };
const queue = new Map();   // id -> {c,id,nick,div,pow,team,t0}
const matches = new Map(); // mid -> {mid,p:[A,B],t0,timer}
let lastBroadcast = 0, bcTimer = null;
function broadcastOnline() {
  const now = Date.now();
  if (now - lastBroadcast < 3000) { if (!bcTimer) bcTimer = setTimeout(() => { bcTimer = null; broadcastOnline(); }, 3000); return; }
  lastBroadcast = now; clients.forEach(c => wsSend(c, { t: 'online', n: clients.size }));
}
function onClose(c) {
  if (c.id && clients.get(c.id) === c) { clients.delete(c.id); queue.delete(c.id); broadcastOnline(); }
}
function onMsg(c, m) {
  const now = Date.now(); if (now - c.rate.t > 5000) c.rate = { n: 0, t: now }; if (++c.rate.n > 60) return wsClose(c);
  if (!m || typeof m.t !== 'string') return;
  if (m.t === 'ping') return wsSend(c, { t: 'pong' });
  if (m.t === 'hello') return hello(c, m);
  if (!c.id) return;
  const me = profiles.get(c.id);
  switch (m.t) {
    case 'queue': {
      const e = { c, id: c.id, nick: me.nick, div: int(m.div, 0, 100, 100), pow: int(m.pow, 0, 150, 70), team: { c: int(m.team && m.team.c, 0, 999, 0), k: int(m.team && m.team.k, 0, 999, 0), name: String((m.team && m.team.name) || '').slice(0, 40) }, t0: Date.now() };
      queue.set(c.id, e); tryMatch(); break;
    }
    case 'cancel': queue.delete(c.id); break;
    case 'result': {
      const mt = matches.get(String(m.mid)); if (!mt) return;
      const me2 = mt.p.find(x => x.id === c.id); if (!me2 || me2.rep) return;
      me2.rep = { gf: int(m.gf, 0, 30, 0), ga: int(m.ga, 0, 30, 0) };
      if (mt.p[0].rep && mt.p[1].rep) return verdict(mt);
      clearTimeout(mt.timer); mt.timer = setTimeout(() => verdict(mt), 75000); break;
    }
    case 'save': {
      if (JSON.stringify(m).length > 40000) return;
      const s = m.sum || {};
      if (m.temp && typeof m.temp === 'object') me.temp = m.temp;
      me.sum = { div: int(s.div, 0, 100, 100), pts: int(s.pts, 0, 30, 0), titles: int(s.titles, 0, 9999, 0), w: int(s.w, 0, 99999, 0), team: String(s.team || '').slice(0, 40) };
      me.seen = Date.now(); persist(c.id); break;
    }
    case 'board': {
      const arr = [...profiles.values()].filter(p => p.sum).sort((a, b) => a.sum.div - b.sum.div || b.sum.titles - a.sum.titles || b.sum.w - a.sum.w || a.nick.localeCompare(b.nick));
      const top = arr.slice(0, 20).map((p, i) => ({ rank: i + 1, nick: p.nick, div: p.sum.div, titles: p.sum.titles, team: p.sum.team, me: p.id === c.id }));
      const idx = arr.findIndex(p => p.id === c.id);
      wsSend(c, { t: 'board', top, total: arr.length, me: idx >= 0 ? idx + 1 : 0 }); break;
    }
  }
}
function hello(c, m) {
  const id = String(m.id || ''), key = String(m.key || ''), nick = String(m.nick || '').trim();
  if (!HEX.test(id) || !HEX.test(key)) return wsSend(c, { t: 'err', code: 'bad' });
  if (!NICK.test(nick)) return wsSend(c, { t: 'err', code: 'nick' });
  let p = profiles.get(id);
  if (p) { if (p.kh !== sha(key)) return wsSend(c, { t: 'err', code: 'key' }); }
  const taken = [...profiles.values()].find(x => x.id !== id && x.nick.toLowerCase() === nick.toLowerCase());
  if (taken) return wsSend(c, { t: 'err', code: 'nick' });
  if (!p) { p = { id, kh: sha(key), nick, created: Date.now(), seen: Date.now() }; profiles.set(id, p); }
  p.nick = nick; p.seen = Date.now(); persist(id);
  const old = clients.get(id); if (old && old !== c) { old.id = null; wsClose(old); }
  c.id = id; clients.set(id, c);
  wsSend(c, { t: 'welcome', online: clients.size, you: { nick: p.nick, temp: p.temp || null } });
  broadcastOnline();
}
function tryMatch() {
  const now = Date.now(), list = [...queue.values()];
  for (let i = 0; i < list.length; i++) {
    const a = list[i]; if (!queue.has(a.id)) continue;
    for (let j = i + 1; j < list.length; j++) {
      const b = list[j]; if (!queue.has(b.id)) continue;
      const w = Math.floor((now - Math.min(a.t0, b.t0)) / 3000);
      if (Math.abs(a.div - b.div) <= 2 + w && Math.abs(a.pow - b.pow) <= 8 + 3 * w) { pair(a, b); break; }
    }
  }
  list.forEach(e => { if (queue.has(e.id) && now - e.t0 > 10000) { queue.delete(e.id); wsSend(e.c, { t: 'noopp' }); } });
}
function pair(a, b) {
  queue.delete(a.id); queue.delete(b.id);
  const mid = crypto.randomBytes(6).toString('hex');
  const mt = { mid, p: [{ id: a.id, nick: a.nick, rep: null }, { id: b.id, nick: b.nick, rep: null }], t0: Date.now(), timer: null };
  mt.timer = setTimeout(() => matches.delete(mid), 20 * 60 * 1000); matches.set(mid, mt);
  wsSend(a.c, { t: 'matched', mid, opp: { nick: b.nick, div: b.div, pow: b.pow, team: b.team } });
  wsSend(b.c, { t: 'matched', mid, opp: { nick: a.nick, div: a.div, pow: a.pow, team: a.team } });
}
function verdict(mt) {
  if (!matches.has(mt.mid)) return; matches.delete(mt.mid); clearTimeout(mt.timer);
  const [A, B] = mt.p;
  const out = (x, y) => {
    if (x.rep && !y.rep) return 'W';                 // el rival abandonó
    if (!x.rep) return 'L';
    const gx = x.rep.gf - x.rep.ga, gy = y.rep.gf - y.rep.ga;
    return gx > gy ? 'W' : gx < gy ? 'L' : 'D';
  };
  [[A, B], [B, A]].forEach(([x, y]) => {
    if (!x.rep) return;
    wsSend(clients.get(x.id), { t: 'verdict', mid: mt.mid, outcome: out(x, y), you: x.rep, opp: { nick: y.nick, gf: y.rep ? y.rep.gf : '-', ga: y.rep ? y.rep.ga : '-' } });
  });
}
setInterval(tryMatch, 1000);
setInterval(() => {  // latidos y limpieza de conexiones muertas
  const now = Date.now();
  clients.forEach(c => { if (now - c.last > 70000) wsClose(c); else { try { c.socket.write(frame(9, Buffer.alloc(0))); } catch (e) {} } });
}, 25000);

/* ============ Arranque ============ */
loadGame();
loadProfiles().then(() => {
  const srv = http.createServer(serve);
  srv.on('upgrade', onUpgrade);
  srv.listen(PORT, () => console.log('PRO SOCCER 27 online escuchando en el puerto ' + PORT));
});
