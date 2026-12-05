// MARMARA PULSE — AFAD canlı deprem akışı. Bağımlılık yok. Node 18+ gerekir.
// Çalıştır: node server.js  ->  http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const POLL_MS = 10000; // AFAD'ı kaç ms'de bir sorgula
const AFAD = 'https://deprem.afad.gov.tr/apiv2/event/filter';

const quakes = new Map(); // eventID -> deprem
const clients = new Set();
let status = { ok: false, lastOk: null, error: 'Henüz bağlanılmadı' };


// --- Sensör modu: şarjdaki cihazlardan gelen sarsıntı tetiklemeleri ---
const NEED = +process.env.MIN_DEVICES || 3; // uyarı için gereken farklı cihaz (IP) sayısı
const RADIUS = 50, WINDOW = 15000;          // km ve ms
const triggers = []; let lastWarn = 0;
const dist = (a, b) => { const r = x => x * Math.PI / 180, dl = r(b.lat - a.lat), dn = r(b.lon - a.lon);
  const h = Math.sin(dl / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dn / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
function onTrigger(t) {
  const now = Date.now(); triggers.push(t);
  while (triggers.length && now - triggers[0].t > WINDOW) triggers.shift();
  const ips = new Set(triggers.filter(x => dist(x, t) <= RADIUS).map(x => x.ip)); // aynı IP tek sayılır
  broadcast('sensor', { devices: ips.size, need: NEED });
  if (ips.size >= NEED && now - lastWarn > 60000) { lastWarn = now; broadcast('warn', { devices: ips.size, lat: t.lat, lon: t.lon }); }
}

// --- Ana ekrana eklenebilir uygulama (PWA): simge ve manifest sunucuda üretilir ---
const zlib = require('zlib');
const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const t = Buffer.from(type), len = Buffer.alloc(4), cs = Buffer.alloc(4);
  len.writeUInt32BE(data.length); cs.writeUInt32BE(crc(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, cs]);
}
function makeIcon(size) {
  const bg = [11, 15, 25], green = [16, 185, 129], row = size * 4 + 1, raw = Buffer.alloc(row * size), c = size / 2;
  const a = (d, r, w) => Math.min(1, Math.max(0, 0.5 - (Math.abs(d - r) - w / 2) * size)); // kenar yumuşatma
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const d = Math.hypot(x + .5 - c, y + .5 - c) / size;
    const al = Math.max(Math.min(1, Math.max(0, 0.5 - (d - 0.09) * size)), a(d, 0.19, 0.035), a(d, 0.29, 0.03) * 0.45);
    const o = y * row + 1 + x * 4;
    for (let i = 0; i < 3; i++) raw[o + i] = Math.round(bg[i] + (green[i] - bg[i]) * al);
    raw[o + 3] = 255;
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const ICONS = { '/icon-192.png': makeIcon(192), '/icon-512.png': makeIcon(512) };
const MANIFEST = JSON.stringify({
  name: 'MARMARA PULSE', short_name: 'Pulse', start_url: '/', display: 'standalone',
  background_color: '#0b0f19', theme_color: '#0b0f19',
  icons: Object.keys(ICONS).map(src => ({ src, sizes: src.includes('192') ? '192x192' : '512x512', type: 'image/png', purpose: 'any maskable' })),
});

// --- Anadolu sekansları: 1999'dan bugüne M6+ depremler (USGS açık kataloğu) + 30 günlük artçı sayısı ---
const HIST = { at: 0, data: null, busy: null };
function loadHistory() {
  if (HIST.data && Date.now() - HIST.at < 6 * 3600e3) return Promise.resolve(HIST.data);
  if (HIST.busy) return HIST.busy;
  HIST.busy = (async () => {
    const U = 'https://earthquake.usgs.gov/fdsnws/event/1/', f = ms => new Date(ms).toISOString().slice(0, 19);
    const box = 'minlatitude=35.5&maxlatitude=42.5&minlongitude=25.5&maxlongitude=45';
    const r = await fetch(`${U}query?format=geojson&starttime=1999-01-01&minmagnitude=6&orderby=time&${box}`, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('USGS HTTP ' + r.status);
    const ev = (await r.json()).features.map(x => ({ id: x.id, time: new Date(x.properties.time).toISOString(), mag: x.properties.mag,
      place: x.properties.place, lat: x.geometry.coordinates[1], lon: x.geometry.coordinates[0], depth: x.geometry.coordinates[2] }));
    await Promise.all(ev.filter(e => e.mag >= 6.5).slice(0, 25).map(async e => {
      const t = Date.parse(e.time);
      try {
        const c = await fetch(`${U}count?starttime=${f(t + 60000)}&endtime=${f(t + 30 * 864e5)}&latitude=${e.lat}&longitude=${e.lon}&maxradiuskm=100&minmagnitude=4`, { signal: AbortSignal.timeout(15000) });
        if (c.ok) e.after = parseInt(await c.text(), 10);
      } catch {}
    }));
    HIST.data = ev; HIST.at = Date.now(); return ev;
  })().finally(() => { HIST.busy = null; });
  return HIST.busy;
}

const fmt = d => d.toISOString().slice(0, 19);
const send = (res, type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
const broadcast = (type, data) => clients.forEach(c => send(c, type, data));

function normalize(e) {
  return {
    id: String(e.eventID),
    time: new Date(e.date + 'Z').toISOString(), // AFAD UTC döndürür
    lat: +e.latitude, lon: +e.longitude, depth: +e.depth, mag: +e.magnitude,
    place: [e.location, e.province].filter(Boolean).join(' · ') || 'Bilinmiyor',
  };
}

async function poll() {
  try {
    const now = new Date();
    const url = `${AFAD}?start=${fmt(new Date(now - 24 * 3600e3))}&end=${fmt(new Date(+now + 3600e3))}&orderby=timedesc&limit=500`;
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('AFAD HTTP ' + r.status);
    const list = (await r.json()).map(normalize);
    const first = quakes.size === 0;
    const fresh = list.filter(q => !quakes.has(q.id)).reverse(); // eskiden yeniye
    fresh.forEach(q => quakes.set(q.id, q));
    const cutoff = Date.now() - 24 * 3600e3; // 24 saatten eskileri temizle
    for (const [id, q] of quakes) if (Date.parse(q.time) < cutoff) quakes.delete(id);
    status = { ok: true, lastOk: Date.now(), error: null };
    if (!first) fresh.forEach(q => broadcast('quake', q));
  } catch (err) {
    status = { ...status, ok: false, error: err.message };
  }
  broadcast('status', status);
}

const server = http.createServer((req, res) => {
  if (req.url === '/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    send(res, 'snapshot', [...quakes.values()].sort((a, b) => b.time.localeCompare(a.time)));
    send(res, 'status', status);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (req.method === 'POST' && req.url === '/trigger') {
    let b = ''; req.on('data', c => { b += c; if (b.length > 1024) req.destroy(); });
    req.on('end', () => {
      try {
        const j = JSON.parse(b), lat = +j.lat, lon = +j.lon;
        if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw 0;
        const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim();
        onTrigger({ t: Date.now(), lat, lon, ip }); res.writeHead(204); res.end();
      } catch { res.writeHead(400); res.end(); }
    });
    return;
  }
  if (ICONS[req.url]) { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }); return res.end(ICONS[req.url]); }
  if (req.url === '/manifest.json') { res.writeHead(200, { 'Content-Type': 'application/manifest+json' }); return res.end(MANIFEST); }
  if (req.url === '/history') {
    loadHistory().then(d => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); })
      .catch(err => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: err.message })); });
    return;
  }
  if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
  if (req.url === '/sw.js') {
    return fs.readFile(path.join(__dirname, 'sw.js'), (err, js) => {
      if (err) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'application/javascript', 'Service-Worker-Allowed': '/' });
      res.end(js);
    });
  }
  fs.readFile(path.join(__dirname, 'index.html'), (err, html) => {
    if (err) { res.writeHead(500); return res.end('index.html bulunamadı'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
});

server.listen(PORT, () => console.log(`MARMARA PULSE: http://localhost:${PORT}`));
poll();
setInterval(poll, POLL_MS);
setInterval(() => clients.forEach(c => c.write(': ping\n\n')), 15000); // bağlantıyı canlı tut
