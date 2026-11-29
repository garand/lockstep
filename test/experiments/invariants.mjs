import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { ClockSync } from '../../public/sync.js';

function packet(offset, up, down, c = 100, processing = 1) {
  const s1 = c + offset + up;
  const s2 = s1 + processing;
  return { c, s1, s2, c1: s2 + down - offset };
}

for (const c of [100, 500, 999]) {
  // Offset +2 ms, uplink -2 ms and downlink +2 ms give the same transcript.
  assert.deepEqual(packet(5, 4, 1, c), packet(7, 2, 3, c));
}
console.log('Two offsets 2 ms apart produce identical ping/pong timestamps.');

const source = execFileSync('git', ['show', 'f94335d:public/sync.js'], {
  cwd: new URL('../../', import.meta.url), encoding: 'utf8',
});
const { ClockSync: Baseline } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const old = new Baseline(() => 8000);

// Eight old packets are centred ~10 ms off, then a cheap packet excludes that
// epoch. A fallback median is unrelated to the half-RTT of the cheapest ping.
for (let i = 0; i < 8; i++) {
  const { c1, ...p } = packet(10, 0.1, 0.1, 1000 + 500 * i);
  old.onPong(p, c1);
}
const { c1, ...p } = packet(0, 0.025, 0.025, 8000);
old.onPong(p, c1);
assert.equal(old.stats.model, 'median');
assert.ok(Math.abs(old.serverNow(8000) - 8000) > old.stats.bound + 9);
console.log('Baseline fallback after the jump: error %d ms for a ±%d ms bound.', old.offsetAt(8000), old.stats.bound);

const sync = new ClockSync(() => 8000);
for (let i = 0; i < 8; i++) {
  const { c1, ...p } = packet(10, 0.1, 0.1, 1000 + 500 * i);
  sync.onPong(p, c1);
}
assert.equal(sync.onPong(p, c1), false);
const afterJump = packet(0, 0.05, 0.05, 8500);
assert.equal(sync.onPong(afterJump, afterJump.c1), true);
assert.equal(sync.ready, false);
assert.equal(sync.samples.length, 1);

const smallStep = new ClockSync(() => 8000);
for (let i = 0; i < 8; i++) {
  const oldPacket = packet(1, 0.1, 0.1, 1000 + 500 * i);
  smallStep.onPong(oldPacket, oldPacket.c1);
}
smallStep.onPong(p, c1);
assert.ok(smallStep.boundAt(c1) >= Math.abs(smallStep.offsetAt(c1)));
assert.ok(smallStep.boundAt(c1 + 500) > smallStep.boundAt(c1));

const drift = Object.assign(sync, { a: 1_794_758_400_000, b: 150e-6, tc: 100 });
const target = drift.serverNow(200_000);
Object.assign(old, { a: drift.a, b: drift.b, tc: drift.tc });
assert.ok(Math.abs(old.toLocal(target) - 200_000) > 0.004);
assert.ok(Math.abs(drift.toLocal(target) - 200_000) < 0.0003);

let now = 0;
const clean = new ClockSync(() => now);
const oldClean = new Baseline(() => now);
const rate = 45e-6;
for (let c = 100; c < 92_000; c += 500) {
  const s1 = c * (1 + rate) + 0.07;
  const s2 = s1 + 0.02;
  now = (s2 + 0.07) / (1 + rate);
  for (const model of [clean, oldClean]) model.onPong({ c, s1, s2 }, now);
}
const truth = now * (1 + rate);
assert.ok(Math.abs(oldClean.serverNow() - truth) > 0.5);
assert.ok(Math.abs(clean.serverNow() - truth) < 0.10);
assert.equal(clean.stats.model, 'causal bounds + drift');
console.log('Tight-link estimate: %d ms baseline, %d ms causal.',
  oldClean.serverNow() - truth, clean.serverNow() - truth);
