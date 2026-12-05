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
