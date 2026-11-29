export const PROFILES = ['clean', 'wifi', 'busy', 'uniform', 'asym', 'wander', 'browser', 'node'];
export const ROUTE_CHANGE = 145_000;
export const CLOCK_JUMP = 95_000;
export const END = 185_000;
const EPOCH = 1_794_758_400_000;

// Deterministic draws keyed by seed, client, send tick, and variable. The same
// prospective send sees the same network conditions in all paired variants.
export function draw(seed, client, tick, channel) {
  let x = Math.imul(seed, 0x9e3779b9) ^ Math.imul(client + 1, 0x27d4eb2d)
    ^ Math.imul(tick, 0x85ebca6b) ^ Math.imul(channel, 0xc2b2ae35);
  x = Math.imul(x ^ (x >>> 16), 0x21f0aaad);
  x = Math.imul(x ^ (x >>> 15), 0x735a2d97);
  return ((x ^ (x >>> 15)) >>> 0) / 2 ** 32;
}

export function clocks(seed, device, profile, jumps = true) {
  const skew = [0, 123456.789, -98765.4321, 7.5][device];
  const drift = [0, 40, -25, 12][device] + (draw(seed, device, 0, 1) - 0.5) * 10;
  const jump = (seed % 2 ? 15 : 80) * [0, 1, -1, 0][device];
  // A smooth frequency excursion, up to ±36 ppm beyond the nominal drift.
  const wander = profile === 'wander' ? 0.36 : 0;
  const phase = draw(seed, device, 0, 8) * 2 * Math.PI;
  const exact = (t) => t + skew + drift * 1e-6 * t
    + wander * (Math.sin(t / 10_000 + phase) - Math.sin(phase))
    + (jumps && t >= CLOCK_JUMP ? jump : 0);
  const quantum = profile === 'browser' ? 2 : 0.1;
  // Coarsen the underlying clock before adding an exact, artificial skew.
  const stamped = profile === 'node' ? exact : (t) => Math.floor((exact(t) - skew) / quantum) * quantum + skew;
  const server = (t) => EPOCH + t;
  return { exact, stamped, server };
}

function mainThread(t, seed, device, profile) {
  if (profile !== 'busy') return t;
  const cycle = Math.floor(t / 221);
  const phase = (t % 221 + 221) % 221;
  const stall = 55 + 75 * draw(seed, device, cycle, 13);
  return t + Math.max(0, stall - phase);
}

export function sendAt(t, seed, device, profile, worker) {
  return worker ? t : mainThread(t, seed, device, profile);
}

export function makeLink(seed, device, profile, worker) {
  let lastUp = -Infinity;
  let lastDown = -Infinity;
  function delay(t, tick, direction) {
    const r = (n) => draw(seed, device, tick, n + direction * 30);
    if (profile === 'uniform') return (t < ROUTE_CHANGE ? 20 : 30) * r(2);
    if (profile === 'clean' || profile === 'node') return 0.06 + 0.07 * r(2) + (t >= ROUTE_CHANGE ? 0.05 : 0);
    const changed = t >= ROUTE_CHANGE;
    const floor = (profile === 'asym'
      ? [0.3, 1.1, 2.5, 4][(device + (direction !== Number(changed) ? 2 : 0)) % 4]
      : 0.23 + 0.05 * device + (changed ? 0.25 : 0));
    const busy = profile === 'busy';
    const burstPeriod = 1700;
    const burst = (t + 131 * device + 33 * direction) % burstPeriod < (busy ? 310 : 100);
    const tail = Math.min(35, -Math.log1p(-r(2)) * (busy ? 2.5 : 0.9) * (changed ? 2 : 1));
    const retry = r(3) < (busy ? 0.09 : 0.025) ? 2 + 18 * r(4) : 0;
    const queue = burst ? 4 + 21 * r(5) : 0;
    const beacon = (t + 23 * device) % 102.4;
    const doze = direction === 1 && (busy || device === 3) && r(6) < (busy ? 0.14 : 0.035);
    return floor + tail + retry + queue + (doze ? 102.4 - beacon : 0);
  }

  return (c0, tick) => {
    const s1 = lastUp = Math.max(lastUp + 0.001, c0 + delay(c0, tick, 0));
    const s2 = s1 + 0.02;
    const arrival = lastDown = Math.max(lastDown + 0.001, s2 + delay(s2, tick, 1));
    const c1 = worker ? arrival : mainThread(arrival, seed, device, profile);
    return { c0, s1, s2, c1 };
  };
}
