// Vote Costume — จอใหญ่แสดง QR + นาฬิกา + ผลโหวต / มือถือสแกนแล้วโหวต
const path = require('path');
const http = require('http');
const os = require('os');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const MAX_CANDIDATES = 50;
const fs = require('fs');

// ----- รายชื่อตั้งต้น (โหลดจากโฟลเดอร์ data ทุกครั้งที่เปิดห้องใหม่ แม้เซิร์ฟเวอร์จะหลับแล้วตื่น) -----
// แก้รายชื่อได้ที่ data/students.txt (บรรทัดละ 1 คน: รหัส หรือ รหัส ชื่อ) และ data/teachers.txt (บรรทัดละ 1 ท่าน)
function readLines(file) {
  try { return fs.readFileSync(path.join(__dirname, 'data', file), 'utf8').split(/\r?\n/).map((x) => x.trim()).filter(Boolean); }
  catch { return []; }
}
const DEFAULT_TEACHERS = [...new Set(readLines('teachers.txt'))];
const DEFAULT_STUDENTS = new Map();
for (const line of readLines('students.txt')) {
  const m = line.match(/(\d{6,12})\D*?([^\d].*)?$/);
  if (m && !DEFAULT_STUDENTS.has(m[1])) DEFAULT_STUDENTS.set(m[1], String(m[2] || '').replace(/^[,;:\-\s]+/, '').trim());
}
console.log(`โหลดรายชื่อตั้งต้น: นิสิต ${DEFAULT_STUDENTS.size} คน · อาจารย์ ${DEFAULT_TEACHERS.length} ท่าน`);

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.set('trust proxy', true);
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

app.get('/', (req, res) => res.redirect('/host'));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));
// ตั้งคุกกี้ประจำเครื่อง (อยู่ได้ 1 ปี) ไว้จำว่าเครื่องนี้เคยโหวตหรือยัง
app.get('/v/:room', (req, res) => {
  if (!/(?:^|;\s*)vid=/.test(req.headers.cookie || '')) {
    const secure = (req.headers['x-forwarded-proto'] || req.protocol) === 'https';
    res.cookie('vid', crypto.randomBytes(12).toString('hex'), { maxAge: 365 * 24 * 3600e3, httpOnly: true, sameSite: 'lax', secure });
  }
  res.sendFile(path.join(__dirname, 'public', 'vote.html'));
});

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
    voters: new Map(),         // socketId -> voterId
    ids: new Map(),            // ตัวระบุเครื่อง (คุกกี้/เครื่อง/ลายนิ้วมือ) -> voterId
    strict: true,              // กันโหวตซ้ำแบบเข้มงวด (ดูรุ่นเครื่อง + เครือข่าย) ใช้ตอนไม่บังคับรหัส
    requireId: true,           // ต้องกรอกรหัสนิสิตก่อนโหวต
    allow: new Map(DEFAULT_STUDENTS), // รหัสนิสิตที่มีสิทธิ์ -> ชื่อ (ว่าง = ใครก็ได้)
    idVotes: new Map(),        // รหัสนิสิต -> หมายเลขที่โหวต
    idTime: new Map(),         // รหัสนิสิต -> เวลาที่โหวต
    teachers: [...DEFAULT_TEACHERS], // รายชื่ออาจารย์
    tVotes: new Map(),         // ชื่ออาจารย์ -> หมายเลขที่โหวต
    tTime: new Map(),          // ชื่ออาจารย์ -> เวลาที่โหวต
    fake: [],                  // คะแนนทดสอบ (สุ่ม) ต่อหมายเลข
    last: Date.now(),
  };
}

function counts(r) {
  const c = new Array(r.names.length).fill(0);
  if (r.requireId) {
    for (const i of r.idVotes.values()) if (i < c.length) c[i]++;
    for (const i of r.tVotes.values()) if (i < c.length) c[i]++;
  } else for (const i of r.votes.values()) if (i < c.length) c[i]++;
  r.fake.forEach((v, i) => { if (i < c.length) c[i] += v; });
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
    fakeTotal: r.fake.reduce((a, b) => a + b, 0),
    strict: r.strict,
    requireId: r.requireId,
    allowCount: r.allow.size,
    teachers: r.teachers,                       // มือถือเห็นแค่ชื่อ ไม่เห็นว่าใครโหวตแล้ว
    allowList: forHost ? [...r.allow].map(([sid, name]) => name ? sid + ' ' + name : sid) : undefined,
    voterList: forHost ? voterList(r) : undefined,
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


// ---------- ระบุตัวเครื่อง ----------
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 20);
function cookieVid(socket) {
  const m = String(socket.handshake.headers.cookie || '').match(/(?:^|;\s*)vid=([a-f0-9]{8,64})/);
  return m ? m[1] : null;
}
function clientIP(socket) {
  const xf = socket.handshake.headers['x-forwarded-for'];
  return String(xf ? xf.split(',')[0] : socket.handshake.address || '').trim();
}
// หา voterId เดิมจากตัวระบุใดก็ได้ ถ้าไม่เจอสร้างใหม่ แล้วผูกตัวระบุทั้งหมดเข้ากับ voterId นั้น
function resolveVoter(r, keys) {
  let id = null;
  for (const k of keys) if (k && r.ids.has(k)) { id = r.ids.get(k); break; }
  if (!id) id = crypto.randomBytes(8).toString('hex');
  for (const k of keys) if (k && !r.ids.has(k)) r.ids.set(k, id);
  return id;
}

const cleanSid = (v) => String(v || '').replace(/\D/g, '');
const cleanName = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 60);

// รายชื่อสำหรับแอดมิน: ใครโหวตแล้ว/ยัง (ไม่บอกว่าเลือกหมายเลขไหน)
function voterList(r) {
  const students = [];
  for (const [sid, name] of r.allow) students.push({ sid, name, voted: r.idVotes.has(sid), at: r.idTime.get(sid) || 0 });
  for (const sid of r.idVotes.keys()) if (!r.allow.has(sid)) students.push({ sid, name: '', voted: true, at: r.idTime.get(sid) || 0, extra: true });
  const teachers = r.teachers.map((name) => ({ name, voted: r.tVotes.has(name), at: r.tTime.get(name) || 0 }));
  return { students, teachers };
}
function checkSid(r, sid) {
  if (!/^\d{6,12}$/.test(sid)) return 'กรอกรหัสนิสิตให้ถูกต้อง (ตัวเลข 6–12 หลัก)';
  if (r.allow.size && !r.allow.has(sid)) return 'รหัสนี้ไม่อยู่ในรายชื่อผู้มีสิทธิ์โหวต';
  if (r.idVotes.has(sid)) return 'รหัสนี้โหวตไปแล้ว (1 รหัสโหวตได้ 1 ครั้ง)';
  return null;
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
    const keys = [];
    const ck = cookieVid(socket);
    if (ck) keys.push('c:' + ck);
    if (p.clientId) keys.push('l:' + String(p.clientId).slice(0, 64));
    if (r.strict && p.fp) keys.push('f:' + sha(String(p.fp).slice(0, 500) + '|' + clientIP(socket)));
    if (!keys.length) keys.push('s:' + socket.id);
    clientId = resolveVoter(r, keys);
    r.voters.set(socket.id, clientId);
    socket.join(code + ':voter');
    socket.join(code + ':me:' + clientId);
    const sid = cleanSid(p.sid);
    const tn = cleanName(p.teacher);
    if (r.requireId) socket.emit('myVote', tn ? (r.tVotes.has(tn) ? r.tVotes.get(tn) : null) : (sid && r.idVotes.has(sid) ? r.idVotes.get(sid) : null));
    else socket.emit('myVote', r.votes.has(clientId) ? r.votes.get(clientId) : null);
    broadcast(r);
  });

  socket.on('checkId', (v, ack) => {
    if (typeof ack !== 'function' || !room) return;
    const sid = cleanSid(v);
    const err = checkSid(room, sid);
    ack(err ? { error: err } : { ok: true });
  });

  socket.on('vote', (payload, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const r = room;
    if (!r || isAdmin) return ack({ error: 'ไม่ได้อยู่ในห้องโหวต' });
    if (r.status !== 'open') return ack({ error: r.status === 'closed' ? 'หมดเวลาโหวตแล้ว' : 'ยังไม่เปิดให้โหวต' });
    const p = payload && typeof payload === 'object' ? payload : { index: payload };
    const i = Number(p.index);
    if (!Number.isInteger(i) || i < 0 || i >= r.names.length) return ack({ error: 'ตัวเลือกไม่ถูกต้อง' });
    if (r.requireId && p.teacher) {
      const tn = cleanName(p.teacher);
      if (!r.teachers.includes(tn)) return ack({ error: 'ไม่พบชื่ออาจารย์ท่านนี้ในรายชื่อ' });
      if (r.tVotes.has(tn)) return ack({ error: 'อาจารย์ท่านนี้โหวตไปแล้ว' });
      r.tVotes.set(tn, i); r.tTime.set(tn, Date.now());
      r.last = Date.now();
      ack({ ok: true, index: i, teacher: tn });
      return broadcast(r);
    }
    if (r.requireId) {
      const sid = cleanSid(p.sid);
      const err = checkSid(r, sid);
      if (err) return ack({ error: err });
      r.idVotes.set(sid, i); r.idTime.set(sid, Date.now());
      r.last = Date.now();
      ack({ ok: true, index: i, sid });
      return broadcast(r);
    }
    if (r.votes.has(clientId)) return ack({ error: 'เครื่องนี้โหวตไปแล้ว (1 เครื่องโหวตได้ 1 ครั้ง)', index: r.votes.get(clientId) });
    r.votes.set(clientId, i);
    r.last = Date.now();
    ack({ ok: true, index: i });
    socket.to(r.code + ':me:' + clientId).emit('myVote', i);   // แท็บ/แอปอื่นของเครื่องเดียวกัน
    broadcast(r);
  });

  // ----- admin -----
  const admin = (fn) => (...args) => { if (room && isAdmin) { room.last = Date.now(); fn(room, ...args); broadcast(room); } };

  socket.on('setup', admin((r, p = {}) => {
    if (typeof p.strict === 'boolean') r.strict = p.strict;
    if (typeof p.requireId === 'boolean') r.requireId = p.requireId;
    if (Array.isArray(p.allow)) {
      // แต่ละบรรทัด: "รหัส" หรือ "รหัส ชื่อ-นามสกุล"
      const m = new Map();
      for (const line of p.allow.slice(0, 5000)) {
        const mm = String(line).match(/(\d{6,12})\D*?([^\d].*)?$/);
        if (mm && !m.has(mm[1])) m.set(mm[1], cleanName(mm[2] || '').replace(/^[,;:\-\s]+/, ''));
      }
      r.allow = m;
      if (r.allow.size) for (const k of [...r.idVotes.keys()]) if (!r.allow.has(k)) { r.idVotes.delete(k); r.idTime.delete(k); }  // รหัสนอกรายชื่อไม่นับ
    }
    if (Array.isArray(p.teachers)) {
      r.teachers = [...new Set(p.teachers.map(cleanName).filter(Boolean))].slice(0, 200);
      for (const k of [...r.tVotes.keys()]) if (!r.teachers.includes(k)) { r.tVotes.delete(k); r.tTime.delete(k); }
    }
    if (typeof p.title === 'string') r.title = p.title.trim().slice(0, 80) || 'โหวต';
    if (Array.isArray(p.names)) {
      const n = Math.max(1, Math.min(MAX_CANDIDATES, p.names.length));
      r.names = Array.from({ length: n }, (_, i) => String(p.names[i] || '').trim().slice(0, 40) || `คนที่ ${i + 1}`);
      for (const [k, v] of r.votes) if (v >= n) r.votes.delete(k);
      for (const [k, v] of r.idVotes) if (v >= n) r.idVotes.delete(k);
      for (const [k, v] of r.tVotes) if (v >= n) r.tVotes.delete(k);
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
  socket.on('resetVotes', admin((r) => { r.votes.clear(); r.idVotes.clear(); r.idTime.clear(); r.tVotes.clear(); r.tTime.clear(); r.fake = []; io.to(r.code + ':voter').emit('myVote', null); }));
  socket.on('resetAll', admin((r) => {
    clearTimer(r); r.votes.clear(); r.idVotes.clear(); r.idTime.clear(); r.tVotes.clear(); r.tTime.clear(); r.fake = []; r.status = 'idle'; r.remaining = r.duration; r.endsAt = 0; r.showResults = false;
    io.to(r.code + ':voter').emit('myVote', null);
  }));
  // ----- คะแนนทดสอบ -----
  socket.on('fakeVotes', admin((r, n) => {
    n = Math.max(1, Math.min(1000, Math.round(Number(n) || 30)));
    const k = r.names.length;
    const w = Array.from({ length: k }, () => Math.random() ** 2);   // ให้บางคนคะแนนนำ บางคนน้อย
    const sum = w.reduce((a, b) => a + b, 0) || 1;
    while (r.fake.length < k) r.fake.push(0);
    for (let j = 0; j < n; j++) {
      let x = Math.random() * sum, i = 0;
      while (i < k - 1 && (x -= w[i]) > 0) i++;
      r.fake[i]++;
    }
  }));
  socket.on('clearFake', admin((r) => { r.fake = []; }));
  socket.on('restoreLists', admin((r) => {
    r.allow = new Map(DEFAULT_STUDENTS); r.teachers = [...DEFAULT_TEACHERS];
    for (const k of [...r.idVotes.keys()]) if (r.allow.size && !r.allow.has(k)) r.idVotes.delete(k);
    for (const k of [...r.tVotes.keys()]) if (!r.teachers.includes(k)) r.tVotes.delete(k);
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
