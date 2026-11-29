// Lockstep — shared metronome server.
//
// The server is the single time authority. It never streams beats; it only
// (1) answers clock-sync pings with high-resolution timestamps and
// (2) publishes a tempo map whose beats are anchored to absolute server time.
// Each client converts that map into its own audio hardware clock.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import { firstBeatAtOrAfter } from './public/timeline.js';

const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));
const PORT = Number(process.env.PORT) || 4321;
const HOST = process.env.HOST || '0.0.0.0';
// Testing aid: adds random one-way delay (0..N ms) in each direction.
const SIM_JITTER_MS = Number(process.env.SIM_JITTER_MS) || 0;

const START_LEAD_MS = 800; // first beat lands this far after "Start"
const CHANGE_LEAD_MS = 400; // tempo/meter changes take effect on the first beat after this
const STOP_LEAD_MS = 60;
const LOCK_GRACE_MS = 20_000;
const MIN_BPM = 20;
const MAX_BPM = 400;
const MAX_BPB = 16;

// Monotonic, sub-millisecond, roughly wall-clock aligned.
const now = () => performance.timeOrigin + performance.now();

/* ---------------------------------------------------------------- rooms */

const rooms = new Map();

function getRoom(name) {
  let room = rooms.get(name);
  if (!room) {
    room = {
      name,
      clients: new Set(),
      rev: 0,
      bpm: 120,
      bpb: 4,
      running: false,
      segments: [],
      stopAt: null,
      lockOwner: null,
      lockTimer: null,
      reapTimer: null,
    };
    rooms.set(name, room);
  }
  clearTimeout(room.reapTimer);
  return room;
}

function snapshot(room) {
  return {
    t: 'state',
    rev: room.rev,
    bpm: room.bpm,
    bpb: room.bpb,
    running: room.running,
    segments: room.segments,
    stopAt: room.stopAt,
    lockOwner: room.lockOwner,
    listeners: room.clients.size,
  };
}

function broadcast(room) {
  room.rev++;
  const msg = JSON.stringify(snapshot(room));
  for (const c of room.clients) send(c.ws, msg);
}

function send(ws, data) {
  if (ws.readyState !== ws.OPEN) return;
  if (SIM_JITTER_MS) setTimeout(() => ws.readyState === ws.OPEN && ws.send(data), Math.random() * SIM_JITTER_MS);
  else ws.send(data);
}

function pruneSegments(room, t) {
  while (room.segments.length > 1 && room.segments[1].time <= t - 2000) room.segments.shift();
}

function start(room) {
  if (room.running) return false;
  const period = 60000 / room.bpm;
  room.segments = [{ beat: 0, time: now() + START_LEAD_MS, period, bpb: room.bpb, barBeat: 0 }];
  room.running = true;
  room.stopAt = null;
  return true;
}

function stop(room) {
  if (!room.running) return false;
  room.running = false;
  room.stopAt = now() + STOP_LEAD_MS;
  return true;
}

function setTempo(room, { bpm, bpb }) {
  const nextBpm = bpm == null ? room.bpm : clamp(Math.round(Number(bpm) * 10) / 10, MIN_BPM, MAX_BPM);
  const nextBpb = bpb == null ? room.bpb : clamp(Math.round(Number(bpb)), 1, MAX_BPB);
  if (!Number.isFinite(nextBpm) || !Number.isFinite(nextBpb)) return false;
  if (nextBpm === room.bpm && nextBpb === room.bpb) return false;
  const meterChanged = nextBpb !== room.bpb;
  room.bpm = nextBpm;
  room.bpb = nextBpb;
  if (!room.running) return true;

  // Splice a new segment in at the first beat far enough in the future that
  // every client hears about it before it happens. Beats before it are
  // unchanged, so nobody's already-scheduled audio is invalidated.
  const t = now();
  const at = firstBeatAtOrAfter(room.segments, t + CHANGE_LEAD_MS);
  const prev = at.seg;
  room.segments = room.segments.filter((s) => s.beat < at.beat);
  room.segments.push({
    beat: at.beat,
    time: at.time,
    period: 60000 / nextBpm,
    bpb: nextBpb,
    barBeat: meterChanged ? at.beat : prev.barBeat,
  });
  pruneSegments(room, t);
  return true;
}

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

function canControl(room, id) {
  return !room.lockOwner || room.lockOwner === id;
}

/* ----------------------------------------------------------------- http */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    if (/^(bridge|vmnet|vboxnet|docker|veth|utun|awdl|llw)/.test(name)) continue; // virtual adapters
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/api/info') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ lan: lanAddresses(), port: PORT }));
    return;
  }

  if (url.pathname === '/qr.svg') {
    const data = (url.searchParams.get('data') || '').slice(0, 512);
    try {
      const svg = await QRCode.toString(data || 'lockstep', {
        type: 'svg',
        margin: 0,
        errorCorrectionLevel: 'M',
        color: { dark: '#0b0d10', light: '#00000000' },
      });
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=3600' });
      res.end(svg);
    } catch {
      res.writeHead(400).end();
    }
    return;
  }

  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = normalize(join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR) || file.includes(`${sep}..`)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
  }
});

/* ------------------------------------------------------------ websocket */

const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: false });

wss.on('connection', (ws, req) => {
  ws._socket?.setNoDelay(true);
  const url = new URL(req.url, 'http://x');
  const roomName = (url.searchParams.get('room') || 'main').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32) || 'main';
  const id = (url.searchParams.get('id') || '').slice(0, 64) || Math.random().toString(36).slice(2);
  const room = getRoom(roomName);
  const client = { ws, id };
  room.clients.add(client);

  if (room.lockOwner === id) clearTimeout(room.lockTimer);
  broadcast(room);

  const handle = (raw, s1) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.t === 'ping') {
      // s1 = receive time, s2 = transmit time. Stamped as tightly as possible.
      const reply = { t: 'pong', c: msg.c, s1, s2: 0 };
      reply.s2 = now();
      send(ws, JSON.stringify(reply));
      return;
    }

    let changed = false;
    switch (msg.t) {
      case 'start':
      case 'stop':
      case 'set':
        if (!canControl(room, id)) {
          send(ws, JSON.stringify({ t: 'error', message: 'Controls are locked by the leader.' }));
          return;
        }
        if (msg.t === 'start') changed = start(room);
        else if (msg.t === 'stop') changed = stop(room);
        else changed = setTempo(room, msg);
        break;
      case 'lock':
        if (!room.lockOwner) {
          room.lockOwner = id;
          changed = true;
        }
        break;
      case 'unlock':
        if (room.lockOwner === id) {
          room.lockOwner = null;
          changed = true;
        }
        break;
    }
    if (changed) broadcast(room);
  };

  ws.on('message', (raw) => {
    if (SIM_JITTER_MS) setTimeout(() => handle(raw, now()), Math.random() * SIM_JITTER_MS);
    else handle(raw, now());
  });

  ws.on('close', () => {
    room.clients.delete(client);
    if (room.lockOwner === id && ![...room.clients].some((c) => c.id === id)) {
      clearTimeout(room.lockTimer);
      room.lockTimer = setTimeout(() => {
        if (room.lockOwner === id && ![...room.clients].some((c) => c.id === id)) {
          room.lockOwner = null;
          broadcast(room);
        }
      }, LOCK_GRACE_MS);
    }
    if (room.clients.size === 0) {
      room.reapTimer = setTimeout(() => room.clients.size === 0 && rooms.delete(room.name), 30 * 60_000);
    } else {
      broadcast(room);
    }
  });
});

server.listen(PORT, HOST, () => {
  const lines = [`\n  Lockstep metronome running\n`, `    Local:   http://localhost:${PORT}`];
  for (const ip of lanAddresses()) lines.push(`    Network: http://${ip}:${PORT}`);
  if (SIM_JITTER_MS) lines.push(`\n    (simulating up to ${SIM_JITTER_MS} ms random network delay each way)`);
  console.log(lines.join('\n') + '\n');
});
