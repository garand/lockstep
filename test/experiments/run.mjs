import { execFileSync } from 'node:child_process';
import { affine } from '../../public/affine-clock.js';
import { clocks, CLOCK_JUMP, draw, END, makeLink, PROFILES, ROUTE_CHANGE, sendAt } from './network.mjs';

const root = new URL('../../', import.meta.url);
const baselineSource = execFileSync('git', ['show', 'f94335d:public/sync.js'], { cwd: root, encoding: 'utf8' });
const importSource = async (source) => (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).ClockSync;
const Baseline = await importSource(baselineSource);
const longer = await importSource(baselineSource.replace('ENVELOPE_MS = 30_000', 'ENVELOPE_MS = 90_000'));
const noDrift = await importSource(baselineSource.replace('>= 30_000', '>= Infinity'));
const lowJump = await importSource(baselineSource.replace('> 40 + rtt', '> 2 + rtt'));

const confirmJump = await importSource(baselineSource.replace(
  /    \/\/ Local clock jumped[\s\S]+?\n    this.samples.push/,
  `    const delta = off - this.offsetAt(t);
    if (this.ready && Math.abs(delta) > 3 + rtt / 2) {
      const previous = this.jumpCandidate;
      const sign = Math.sign(delta);
      if (previous?.sign === sign && Math.abs(c1 - previous.time) <= 3000) {
        this.samples = [];
        this.jumpCandidate = null;
      } else {
        this.jumpCandidate = { time: c1, sign };
        return;
      }
    } else {
      this.jumpCandidate = null;
    }
    this.samples.push`,
));

function causal(window, margin, Base = Baseline, use = () => true) {
  return class extends Base {
    fit() {
      super.fit();
      if (!use(this)) return;
      const estimate = affine(this.samples, margin, window);
      if (!estimate) return;
      const { a, b, tc, bound } = estimate;
      Object.assign(this, { a, b, tc });
      Object.assign(this.stats, { bound, offset: this.offsetAt(this.now()), driftPpm: b * 1e6 });
    }
  };
}

// Baseline stores the midpoint only. Add both endpoints before fit is called.
function withEndpoints(Base) {
  return class extends Base {
    onPong(m, c1) {
      this.endpoints = { c0: m.c, c1 };
      super.onPong(m, c1);
    }

    fit() {
      Object.assign(this.samples.at(-1), this.endpoints);
      super.fit();
    }
  };
}

class Slew extends Baseline {
  fit() {
    const t = this.now();
    const previous = this.ready ? this.serverNow(t) - t : null;
    super.fit();
    this.correction = previous === null || Math.abs(previous - this.offsetAt(t)) > 40 ? 0 : previous - this.offsetAt(t);
    this.correctionStart = t;
  }

  serverNow(t) {
    return super.serverNow(t) + (this.correction ?? 0) * Math.exp(-Math.max(0, t - (this.correctionStart ?? t)) / 2000);
  }
}

const styles = {
  baseline: {},
  'long-window': { Clock: longer },
  'no-drift': { Clock: noDrift },
  'small-jump': { Clock: lowJump },
  'affine-30': { Clock: withEndpoints(causal(30_000, 0.10)) },
  'affine-90': { Clock: withEndpoints(causal(90_000, 0.10)) },
  'affine-0-margin': { Clock: withEndpoints(causal(30_000, 0)) },
  'affine-small-jump': { Clock: withEndpoints(causal(30_000, 0.10, lowJump)) },
  'hybrid': { Clock: withEndpoints(causal(30_000, 0.10, lowJump, (c) => c.stats.minRtt < 0.4 || c.stats.model.startsWith('median'))) },
  'hybrid-tight': { Clock: withEndpoints(causal(30_000, 0.10, lowJump, (c) => c.stats.minRtt < 0.4)) },
  'hybrid-unfitted': { Clock: withEndpoints(causal(30_000, 0.10, lowJump, (c) => !c.b || c.stats.model.startsWith('median'))) },
  'confirmed-jump': { Clock: confirmJump },
  'reburst': { Clock: confirmJump, reburst: true },
  'tight-reburst': { Clock: withEndpoints(causal(30_000, 0.10, confirmJump, (c) => c.stats.minRtt < 0.4 && (!c.b || c.stats.model.startsWith('median')))), reburst: true },
  'hybrid-reburst': { Clock: withEndpoints(causal(30_000, 0.10, confirmJump, (c) => !c.b || c.stats.model.startsWith('median'))), reburst: true },
  'hybrid-confirmed': { Clock: withEndpoints(causal(30_000, 0.10, confirmJump, (c) => !c.b || c.stats.model.startsWith('median'))) },
  'fixed-5hz': { interval: () => 200 },
  adaptive: { interval: (s) => s.bound > 0.8 && s.bound > s.minRtt * 0.65 ? 200 : 500 },
  'worker-ideal': { worker: true },
  slew: { Clock: Slew },
};
const [seedArgument = '24', profileArgument = PROFILES.join(','), variantArgument = Object.keys(styles).join(','), firstSeed = '1', jumpMode = 'jump'] = process.argv.slice(2);
const profiles = profileArgument.split(',');
const names = variantArgument.split(',');
if (names.includes('production')) styles.production = { Clock: (await import('../../public/sync.js')).ClockSync, reburst: true };
const PERIOD = 100;
const MEASUREMENT_TIMES = Array.from({ length: END / PERIOD }, (_, i) => i * PERIOD);
const average = (xs) => xs.reduce((sum, value) => sum + value, 0) / xs.length;
const maximum = (xs) => Math.max(...xs);
const p95 = (xs) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1];

function runClient(profile, style, seed, device) {
  const { exact, stamped, server } = clocks(seed, device, profile, jumpMode !== 'no-jump');
  const worker = style.worker;
  const link = makeLink(seed, device, profile, worker);
  let time = 0;
  const clock = new (style.Clock ?? Baseline)(() => stamped(time));
  const start = Math.floor(draw(seed, device, 0, 17) * 5) * 20;
  let pings = 0;
  let burstLeft = 30;
  let send = sendAt(start, seed, device, profile, worker);
  let plan = start;
  const replies = [];
  const measurements = [];

  for (const t of MEASUREMENT_TIMES) {
    while (Math.min(send, replies[0]?.c1 ?? Infinity) <= t) {
      if (send < (replies[0]?.c1 ?? Infinity)) {
        time = send;
        replies.push(link(time, Math.round(plan / 20)));
        pings++;
        const interval = burstLeft-- > 0 ? 40 : (style.interval?.(clock.stats) ?? 500);
        // Baseline checks the 30 ms burst interval on a 20 ms ticker. A
        // delayed send can bunch callbacks but doesn't advance the next send.
        const next = start + Math.ceil((time + interval - start) / 20) * 20;
        plan = next;
        send = sendAt(next, seed, device, profile, worker);
      } else {
        const { c0, s1, s2, c1 } = replies.shift();
        time = c1;
        const wasReady = clock.ready;
        const reset = clock.onPong({ c: stamped(c0), s1: server(s1), s2: server(s2) }, stamped(c1));
        if (style.reburst && (reset || (wasReady && !clock.ready))) {
          burstLeft = 30;
          plan = start + Math.ceil((time - start) / 20) * 20;
          send = sendAt(plan, seed, device, profile, worker);
        }
      }
    }
    time = t;
    const error = clock.ready ? clock.serverNow(exact(t)) - server(t) : NaN;
    measurements.push({ error, bound: clock.boundAt?.(exact(t)) ?? clock.stats.bound });
  }
  return { measurements, pings };
}

function measure(profile, style, seed) {
  const clients = [0, 1, 2, 3].map((device) => runClient(profile, style, seed, device));
  const series = MEASUREMENT_TIMES.map((t, i) => {
    const samples = clients.map((c) => c.measurements[i]);
    const errors = samples.map((s) => s.error);
    const abs = errors.map(Math.abs);
    return { t, maxAbs: abs.every(Number.isFinite) ? maximum(abs) : Infinity, spread: maximum(errors) - Math.min(...errors), abs, samples };
  });
  const between = (start, end) => series.slice(start / PERIOD, end / PERIOD);
  const steady = between(55_000, CLOCK_JUMP);
  const tail = between(165_000, END);
  const recovery = (start, end) => {
    const rows = between(start, end);
    const good = (r) => r.spread <= 0.5 && r.maxAbs <= 0.5;
    const i = rows.findIndex((r, i) => i + 20 <= rows.length && rows.slice(i, i + 20).every(good));
    return i < 0 ? Infinity : i * PERIOD / 1000;
  };
  const spreads = (rows) => rows.map((r) => r.spread).filter(Number.isFinite);
  return {
    mean: average(spreads(steady)), worst: maximum(spreads(steady)),
    abs: maximum(steady.map((r) => r.maxAbs).filter(Number.isFinite)),
    bound: average(steady.flatMap((r) => r.samples.map((s) => s.bound))),
    breach: 100 * average(steady.flatMap((r) => r.samples.map((s, i) => Number(r.abs[i] > s.bound + 0.0005)))),
    convergence: recovery(0, 30_000), jumpRecovery: recovery(CLOCK_JUMP, ROUTE_CHANGE),
    jumpWorst: maximum(spreads(between(CLOCK_JUMP, CLOCK_JUMP + 5000))),
    routeWorst: maximum(spreads(between(ROUTE_CHANGE, ROUTE_CHANGE + 5000))),
    routeMean: average(spreads(tail)), pings: average(clients.map((c) => c.pings)),
  };
}

const format = (x) => Number.isFinite(x) ? x.toFixed(3) : '—';
console.log('profile variant mean worst maxAbs meanBound breach% startupP95 jumpP95 jumpWorst routeWorst routeMean pings pairedWins meanDelta95');
for (const profile of profiles) {
  let baseline;
  for (const variant of new Set(['baseline', ...names])) {
    const runs = Array.from({ length: Number(seedArgument) }, (_, i) => measure(profile, styles[variant], Number(firstSeed) + i));
    baseline ??= runs;
    const deltas = runs.map((r, i) => r.mean - baseline[i].mean);
    const m = average(deltas);
    const half = deltas.length > 1
      ? 1.96 * Math.sqrt(deltas.reduce((sum, d) => sum + (d - m) ** 2, 0) / (deltas.length * (deltas.length - 1)))
      : 0;
    const get = (key, calc = average) => format(calc(runs.map((r) => r[key])));
    console.log([
      profile, variant, get('mean'), get('worst', maximum), get('abs', maximum), get('bound'), get('breach'),
      get('convergence', p95), get('jumpRecovery', p95), get('jumpWorst', maximum),
      get('routeWorst', maximum), get('routeMean'), get('pings'),
      deltas.filter((d) => d < -0.0005).length + '/' + runs.length, '[' + format(m - half) + ',' + format(m + half) + ']',
    ].join(' '));
  }
}
