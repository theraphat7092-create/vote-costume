// Vote Costume — จอใหญ่แสดง QR + นาฬิกา + ผลโหวต / มือถือสแกนแล้วโหวต
const path = require('path');
const http = require('http');
const os = require('os');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const MAX_CANDIDATES = 50;

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.set('trust proxy', true);
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

app.get('/', (req, res) => res.redirect('/host'));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));
app.get('/v/:room', (req, res) => res.sendFile(path.join(__dirname, 'public', 'vote.html')));

function lanIP() {
  for (const list of Object.values(os.networkInterfaces()))
    for (const n of list || []) if (n.family === 'IPv4' && !n.internal) return n.address;
  return 'localhost';
}
function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  let host = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:|$)/i.test(host)) host = `${lanIP()}:${PORT}`;
  return `${proto}://${host}`;
}
const cleanRoom = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

app.get('/api/qr', async (req, res) => {
  const room = cleanRoom(req.query.room);
  if (!room) return res.status(400).json({ error: 'no room' });
  const url = `${baseUrl(req)}/v/${room}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  res.json({ url, svg });
});

// ---------- rooms ----------
const rooms = new Map();
const defaultNames = (n) => Array.from({ length: n }, (_, i) => `คนที่ ${i + 1}`);

function newRoom(code, adminKey) {
  return {
    code, adminKey,
    title: 'โหวตชุดคริสต์มาสยอดเยี่ยม',
    names: defaultNames(10),
    votes: new Map(),          // clientId -> index
    status: 'idle',            // idle | open | paused | closed
    duration: 180,             // วินาที (0 = ไม่จับเวลา)
    remaining: 180,            // วินาทีที่เหลือ (ใช้ตอน idle/paused)
    endsAt: 0,                 // เวลาหมด (ms) ตอน open
    showResults: false,
    timer: null,
    voters: new Map(),         // socketId -> clientId
    last: Date.now(),
  };
}

function counts(r) {
  const c = new Array(r.names.length).fill(0);
  for (const i of r.votes.values()) if (i < c.length) c[i]++;
  return c;
}

function stateOf(r, forHost) {
  const c = counts(r);
  return {
    title: r.title,
    names: r.names,
    status: r.status,
    duration: r.duration,
    remaining: r.status === 'open' && r.endsAt ? Math.max(0, (r.endsAt - Date.now()) / 1000) : r.remaining,
    endsAt: r.endsAt,
    serverNow: Date.now(),
    showResults: r.showResults,
    totalVotes: c.reduce((a, b) => a + b, 0),
    online: new Set(r.voters.values()).size,
    counts: forHost || r.showResults ? c : null,
  };
}

function broadcast(r) {
  io.to(r.code + ':host').emit('state', stateOf(r, true));
  io.to(r.code + ':voter').emit('state', stateOf(r, false));
}

function clearTimer(r) { if (r.timer) { clearTimeout(r.timer); r.timer = null; } }

function openVoting(r) {
  clearTimer(r);
  r.status = 'open';
  if (r.duration > 0) {
    const secs = r.remaining > 0 ? r.remaining : r.duration;
    r.endsAt = Date.now() + secs * 1000;
    r.timer = setTimeout(() => closeVoting(r), secs * 1000);
  } else {
    r.endsAt = 0;
  }
}

function closeVoting(r) {
  clearTimer(r);
  r.status = 'closed';
  r.remaining = 0;
  r.endsAt = 0;
  broadcast(r);
}

io.on('connection', (socket) => {
  let room = null, isAdmin = false, clientId = socket.id;

  socket.on('hostJoin', (p = {}) => {
    const code = cleanRoom(p.room);
    const key = String(p.adminKey || '').slice(0, 64);
    if (!code || !key) return;
    let r = rooms.get(code);
    if (!r) { r = newRoom(code, key); rooms.set(code, r); }
    room = r; r.last = Date.now();
    isAdmin = r.adminKey === key;
    socket.join(code + ':host');
    socket.emit('admin', isAdmin);
    socket.emit('state', stateOf(r, true));
  });

  socket.on('voterJoin', (p = {}) => {
    const code = cleanRoom(p.room);
    const r = rooms.get(code);
    if (!r) return socket.emit('noroom');
    room = r; r.last = Date.now();
    clientId = String(p.clientId || socket.id).slice(0, 64);
    r.voters.set(socket.id, clientId);
    socket.join(code + ':voter');
    socket.emit('myVote', r.votes.has(clientId) ? r.votes.get(clientId) : null);
    broadcast(r);
  });

  socket.on('vote', (index, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const r = room;
    if (!r || isAdmin) return ack({ error: 'ไม่ได้อยู่ในห้องโหวต' });
    if (r.status !== 'open') return ack({ error: r.status === 'closed' ? 'หมดเวลาโหวตแล้ว' : 'ยังไม่เปิดให้โหวต' });
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= r.names.length) return ack({ error: 'ตัวเลือกไม่ถูกต้อง' });
    r.votes.set(clientId, i);
    r.last = Date.now();
    ack({ ok: true, index: i });
    broadcast(r);
  });

  // ----- admin -----
  const admin = (fn) => (...args) => { if (room && isAdmin) { room.last = Date.now(); fn(room, ...args); broadcast(room); } };

  socket.on('setup', admin((r, p = {}) => {
    if (typeof p.title === 'string') r.title = p.title.trim().slice(0, 80) || 'โหวต';
    if (Array.isArray(p.names)) {
      const n = Math.max(1, Math.min(MAX_CANDIDATES, p.names.length));
      r.names = Array.from({ length: n }, (_, i) => String(p.names[i] || '').trim().slice(0, 40) || `คนที่ ${i + 1}`);
      for (const [k, v] of r.votes) if (v >= n) r.votes.delete(k);
    }
    if (p.duration !== undefined) {
      r.duration = Math.max(0, Math.min(24 * 3600, Math.round(Number(p.duration) || 0)));
      r.remaining = r.duration;
      if (r.status === 'open') openVoting(r);          // กำลังโหวตอยู่: เริ่มนับเวลาใหม่ทันที
      else if (r.status === 'paused') r.status = 'idle';
    }
  }));
  socket.on('start', admin((r) => {
    if (r.status === 'open') return;
    if (r.status === 'closed' || r.status === 'idle') r.remaining = r.duration;
    openVoting(r);
  }));
  socket.on('pause', admin((r) => {
    if (r.status !== 'open') return;
    clearTimer(r);
    r.remaining = r.endsAt ? Math.max(0, (r.endsAt - Date.now()) / 1000) : 0;
    r.endsAt = 0;
    r.status = 'paused';
  }));
  socket.on('stop', admin((r) => { if (r.status === 'open' || r.status === 'paused') { clearTimer(r); r.status = 'closed'; r.remaining = 0; r.endsAt = 0; } }));
  socket.on('addTime', admin((r, sec) => {
    const s = Math.max(-3600, Math.min(3600, Number(sec) || 0));
    if (r.status === 'open' && r.endsAt) {
      const left = Math.max(1, (r.endsAt - Date.now()) / 1000 + s);
      clearTimer(r); r.remaining = left; r.endsAt = 0; openVoting(r);
    } else if (r.status !== 'open') {
      r.remaining = Math.max(0, r.remaining + s);
    }
  }));
  socket.on('resetVotes', admin((r) => { r.votes.clear(); io.to(r.code + ':voter').emit('myVote', null); }));
  socket.on('resetAll', admin((r) => {
    clearTimer(r); r.votes.clear(); r.status = 'idle'; r.remaining = r.duration; r.endsAt = 0; r.showResults = false;
    io.to(r.code + ':voter').emit('myVote', null);
  }));
  socket.on('showResults', admin((r, v) => { r.showResults = !!v; }));

  socket.on('disconnect', () => {
    if (!room) return;
    if (room.voters.delete(socket.id)) broadcast(room);
  });
});

setInterval(() => {
  for (const [k, r] of rooms)
    if (Date.now() - r.last > 24 * 3600e3) { clearTimer(r); rooms.delete(k); }
}, 3600e3).unref();

server.listen(PORT, () => {
  console.log('\n🗳️  ระบบโหวตพร้อมแล้ว');
  console.log(`   จอใหญ่ (เครื่องนี้):  http://localhost:${PORT}/host`);
  console.log(`   จอใหญ่ (ในวง Wi-Fi):  http://${lanIP()}:${PORT}/host\n`);
});
