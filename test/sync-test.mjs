// End-to-end check of clock sync + tempo map against a real server process.
//
// Spawns the server (optionally with simulated network jitter), connects
// several clients whose clocks are deliberately wrong by large amounts, and
// measures how closely each one recovers true server time. Because client and
// server run on the same machine, true offset is known: performance.timeOrigin
// + performance.now() reads the same system clock in both processes.
//
//   node test/sync-test.mjs [jitterMs=20] [seconds=12] [pingMs=250] [--compare]

import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import { ClockSync } from '../public/sync.js';
import { eventsBetween, firstBeatAtOrAfter } from '../public/timeline.js';

const JITTER = Number(process.argv[2] ?? 20);
const SECONDS = Number(process.argv[3] ?? 12);
const PORT = 18000 + Math.floor(Math.random() * 1000);
const SKEWS = [0, 123456.789, -98765.4321, 7.5];
// Simulated crystal drift per client, in ppm (real devices: roughly ±50).
const DRIFTS = [0, 40, -25, 12];
const T0 = performance.now();
const PING_MS = Number(process.argv[4] ?? 250);
const trueNow = () => performance.timeOrigin + performance.now();
let Baseline;
if (process.argv.includes('--compare')) {
  const source = execFileSync('git', ['show', 'f94335d:public/sync.js'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
  });
  ({ ClockSync: Baseline } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64')));
}

const server = spawn(process.execPath, ['server.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', SIM_JITTER_MS: String(JITTER) },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((r) => server.stdout.once('data', r));

let failures = 0;
const check = (ok, msg) => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${msg}`);
  if (!ok) failures++;
};

function makeClient(skew, i) {
  return new Promise((resolve) => {
    const drift = DRIFTS[i] * 1e-6;
    const localAt = (t) => t + skew + (t - performance.timeOrigin - T0) * drift;
    const now = () => localAt(trueNow());
    const sync = new ClockSync(now);
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?room=test&id=c${skew}`);
    const c = { skew, sync, ws, state: null, states: [], localAt, baseline: Baseline && new Baseline(now) };
    ws.on('message', (data) => {
      const recv = now();
      const m = JSON.parse(data);
      if (m.t === 'pong') {
        sync.onPong(m, recv);
        c.baseline?.onPong(m, recv);
      }
      if (m.t === 'state') {
        c.state = m;
        c.states.push(m);
      }
    });
    ws.on('open', () => {
      c.timer = setInterval(() => ws.send(JSON.stringify(sync.makePing())), PING_MS);
      resolve(c);
    });
  });
}

console.log(`\nClock sync: ${SKEWS.length} clients, drift ${DRIFTS.join('/')} ppm, simulated jitter 0–${JITTER} ms each way, ${SECONDS}s\n`);
const clients = await Promise.all(SKEWS.map((s, i) => makeClient(s, i)));
const paired = { baseline: [], sync: [] };
const measureFrom = trueNow() + Math.max(0, SECONDS * 1000 - 40000);
const compareTimer = Baseline && setInterval(() => {
  const t = trueNow();
  if (t < measureFrom || clients.some((c) => !c.sync.ready || !c.baseline.ready)) return;
  for (const [key, rows] of Object.entries(paired)) {
    const errors = clients.map((c) => c[key].serverNow(c.localAt(t)) - t);
    rows.push(Math.max(...errors) - Math.min(...errors));
  }
}, 100);
await new Promise((r) => setTimeout(r, SECONDS * 1000));
if (compareTimer) {
  clearInterval(compareTimer);
  for (const [key, rows] of Object.entries(paired)) {
    if (!rows.length) continue;
    const mean = rows.reduce((sum, value) => sum + value, 0) / rows.length;
    console.log(`  ${key}: ${rows.length} paired observations, mean ${mean.toFixed(3)} ms, worst ${Math.max(...rows).toFixed(3)} ms`);
  }
}

const errors = [];
const bounds = [];
for (const c of clients) {
  // Estimated server time vs. true server time at the same instant.
  const time = trueNow();
  const local = c.localAt(time);
  const err = c.sync.serverNow(local) - time;
  errors.push(err);
  const s = c.sync.stats;
  const bound = c.sync.boundAt(local);
  bounds.push(bound);
  console.log(
    `  client skew ${String(c.skew).padStart(12)} ms → error ${err.toFixed(3).padStart(7)} ms` +
      `   (bound ±${bound.toFixed(2)}, best RTT ${s.minRtt.toFixed(2)} ms, drift ${s.driftPpm.toFixed(1)} ppm, ${s.model})`,
  );
}
const worstPair = Math.max(...errors) - Math.min(...errors);
const limit = JITTER ? 1.5 : 0.3;
check(errors.every((e) => Math.abs(e) < limit), `every client within ±${limit} ms of server time`);
check(errors.every((e, i) => Math.abs(e) <= bounds[i]), 'every error is inside its reported bound');
check(worstPair < limit, `worst device-to-device disagreement ${worstPair.toFixed(3)} ms`);

console.log('\nTempo map\n');
const [a, b] = clients;
const waitState = (pred) =>
  new Promise((r) => {
    const t = setInterval(() => pred(a.state) && pred(b.state) && (clearInterval(t), r()), 5);
  });

a.ws.send(JSON.stringify({ t: 'set', bpm: 100, bpb: 4 }));
await waitState((s) => s.bpm === 100);
a.ws.send(JSON.stringify({ t: 'start' }));
await waitState((s) => s.running);
check(JSON.stringify(a.state.segments) === JSON.stringify(b.state.segments), 'both clients received identical tempo maps');
const t0 = a.state.segments[0].time;
check(t0 > trueNow(), 'first beat is scheduled in the future (count-in lead)');

await new Promise((r) => setTimeout(r, 1500));
const before = eventsBetween(a.state.segments, t0, t0 + 10000, 1);
a.ws.send(JSON.stringify({ t: 'set', bpm: 150 }));
const sentAt = trueNow();
await waitState((s) => s.bpm === 150);
const segs = a.state.segments;
const change = segs[segs.length - 1];
check(change.time >= sentAt + 300, `tempo change lands ${(change.time - sentAt).toFixed(0)} ms after request (lead for slow clients)`);
const onOldGrid = before.some((e) => Math.abs(e.time - change.time) < 1e-6 && e.beat === change.beat);
check(onOldGrid, 'tempo change starts exactly on a beat of the old grid (no glitch)');
const after = eventsBetween(segs, change.time, change.time + 2000, 1);
check(Math.abs(after[1].time - after[0].time - 400) < 1e-6, 'beats after the change are 400 ms apart (150 BPM)');
const nb = firstBeatAtOrAfter(segs, change.time - 1);
check(nb.beat === change.beat, 'beat numbering continues through the change');

a.ws.send(JSON.stringify({ t: 'lock' }));
await waitState((s) => s.lockOwner);
b.ws.send(JSON.stringify({ t: 'set', bpm: 60 }));
await new Promise((r) => setTimeout(r, 300));
check(a.state.bpm === 150, 'locked room ignores tempo changes from non-leaders');
a.ws.send(JSON.stringify({ t: 'stop' }));
await waitState((s) => !s.running);
check(a.state.stopAt != null, 'stop publishes a stop time');

for (const c of clients) {
  clearInterval(c.timer);
  c.ws.close();
}
server.kill();
console.log(failures ? `\n${failures} check(s) failed\n` : '\nAll checks passed\n');
process.exit(failures ? 1 : 0);
