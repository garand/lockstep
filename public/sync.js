// Clock synchronisation against the server.
//
// Every ping/pong exchange (client send c0, server receive s1, server send s2,
// client receive c1) proves two hard facts about the true offset θ, because
// network delays can never be negative:
//
//     s2 - c1  <=  θ  <=  s1 - c0
//
// Intersecting those intervals across many exchanges converges on θ from both
// sides independently: the single fastest uplink packet sets the upper bound
// and the single fastest downlink packet sets the lower bound, even if they
// came from different exchanges. Timestamp precision and clock rate limit
// how much those observations constrain the clock at a later instant.
//
// Crystal oscillators drift (typically 1–50 ppm), so over longer windows the
// offset is modelled as a line; the drift is fitted from the cleanest samples
// and removed before intersecting. If the intervals ever stop overlapping
// (clock jump, bad drift estimate) it falls back to the fastest-round-trip
// median, NTP style.
//
// serverTime = localTime + offsetAt(localTime)

import { affine } from './affine-clock.js';

const WINDOW_MS = 120_000;
const ENVELOPE_MS = 30_000; // once drift is modelled
const ENVELOPE_NO_DRIFT_MS = 8_000; // before: keeps unmodelled drift smear < 0.4 ms
const MAX_SAMPLES = 400;
const BUCKET_MS = 8_000;
const MAX_DRIFT = 150e-6; // 150 ppm — far beyond any sane crystal
const JUMP_MARGIN_MS = 3;
const JUMP_CONFIRM_MS = 3000;
const STAMP_MARGIN_MS = 0.1;
// Below this RTT, ordinary crystal drift over one bucket can exceed the
// whole interval and make the constant-offset bucket intersection empty.
const TIGHT_RTT_MS = BUCKET_MS * 50e-6;

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export class ClockSync {
  constructor(now) {
    this.now = now;
    this.samples = [];
    this.a = 0; // offset at tc
    this.b = 0; // drift (ms per ms)
    this.tc = 0;
    this.ready = false;
    this.jumpCandidate = null;
    this.stats = { minRtt: NaN, spread: NaN, samples: 0, driftPpm: 0, offset: 0, model: '—' };
  }

  makePing() {
    return { t: 'ping', c: this.now() };
  }

  /** @param m pong {c, s1, s2}; @param c1 local receive time, stamped before parsing */
  onPong(m, c1 = this.now()) {
    const rtt = c1 - m.c - (m.s2 - m.s1);
    if (!(rtt >= 0) || rtt > 3000) return false;
    const off = (m.s1 - m.c + (m.s2 - c1)) / 2;
    const t = (m.c + c1) / 2;

    // A large gap between the prediction and the whole new interval is
    // evidence of a clock step. Wait for a second interval on the same side.
    const delta = off - this.offsetAt(t);
    let restarted = false;
    if (this.ready && Math.abs(delta) > JUMP_MARGIN_MS + rtt / 2) {
      const sign = Math.sign(delta);
      if (this.jumpCandidate?.sign !== sign || Math.abs(c1 - this.jumpCandidate.time) > JUMP_CONFIRM_MS) {
        this.jumpCandidate = { time: c1, sign };
        return false;
      }
      this.reset();
      restarted = true;
    }
    this.jumpCandidate = null;

    this.samples.push({ t, off, rtt, lo: m.s2 - c1, hi: m.s1 - m.c, c0: m.c, c1 });
    while (this.samples.length > MAX_SAMPLES || (this.samples.length && this.samples[0].t < t - WINDOW_MS)) {
      this.samples.shift();
    }
    this.fit();
    return restarted;
  }

  fit() {
    const n = this.samples.length;
    if (!n) return;
    const sorted = [...this.samples].sort((x, y) => x.rtt - y.rtt);
    const k = n < 6 ? n : Math.max(5, Math.ceil(n * 0.3));
    const best = sorted.slice(0, k);

    let tc = this.samples[n - 1].t;
    let a = median(best.map((s) => s.off));
    let b = 0, model;

    // Drift: bucket the window, intersect each bucket's intervals (tight even
    // on a noisy network), then fit a weighted line through bucket centres.
    const buckets = new Map();
    for (const s of this.samples) {
      const key = Math.floor(s.t / BUCKET_MS);
      let bk = buckets.get(key);
      if (!bk) buckets.set(key, (bk = { L: -Infinity, U: Infinity, tSum: 0, n: 0 }));
      bk.L = Math.max(bk.L, s.lo);
      bk.U = Math.min(bk.U, s.hi);
      bk.tSum += s.t;
      bk.n++;
    }
    const pts = [];
    for (const bk of buckets.values()) {
      if (bk.n >= 4 && bk.L <= bk.U) {
        const half = (bk.U - bk.L) / 2;
        pts.push({ t: bk.tSum / bk.n, m: (bk.L + bk.U) / 2, w: 1 / (half + 0.05) ** 2 });
      }
    }
    if (pts.length >= 3 && pts.at(-1).t - pts[0].t >= 30_000) {
      let W = 0, Tm = 0, Mm = 0;
      for (const p of pts) {
        W += p.w;
        Tm += p.w * p.t;
        Mm += p.w * p.m;
      }
      Tm /= W;
      Mm /= W;
      let num = 0, den = 0;
      for (const p of pts) {
        num += p.w * (p.t - Tm) * (p.m - Mm);
        den += p.w * (p.t - Tm) ** 2;
      }
      b = den > 0 ? Math.max(-MAX_DRIFT, Math.min(MAX_DRIFT, num / den)) : 0;
      if (b === 0) b = Number.MIN_VALUE; // "modelled, and it's zero"
      a = Mm + b * (tc - Tm);
    }

    // Interval intersection over the recent window, in the drift-free frame.
    const tLast = this.samples[n - 1].t;
    let L = -Infinity, U = Infinity;
    for (const s of this.samples) {
      if (s.t < tLast - (b ? ENVELOPE_MS : ENVELOPE_NO_DRIFT_MS)) continue;
      const d = b * (s.t - tc);
      if (s.lo - d > L) L = s.lo - d;
      if (s.hi - d < U) U = s.hi - d;
    }
    if (L <= U) {
      a = (L + U) / 2;
      model = b ? 'bounds + drift' : 'bounds';
    } else {
      model = b ? 'median + drift' : 'median';
    }

    if (n >= 5 && sorted[0].rtt < TIGHT_RTT_MS && (!b || L > U)) {
      const fit = affine(this.samples, STAMP_MARGIN_MS, ENVELOPE_MS);
      if (fit) {
        ({ a, b, tc } = fit);
        model = 'causal bounds + drift';
      }
    }

    this.a = a;
    this.b = b;
    this.tc = tc;
    this.ready = n >= 5;

    // Bound the error of the estimate we actually chose. A median need not
    // be anywhere near the midpoint of the minimum-RTT exchange.
    const latest = this.samples[n - 1];
    this.boundTime = latest.c1;
    let lower = -Infinity, upper = Infinity;
    for (const s of this.samples) {
      if (s.c1 < latest.c1 - ENVELOPE_NO_DRIFT_MS) continue;
      lower = Math.max(lower, s.lo - STAMP_MARGIN_MS - MAX_DRIFT * Math.abs(latest.c1 - s.c1));
      upper = Math.min(upper, s.hi + STAMP_MARGIN_MS + MAX_DRIFT * Math.abs(latest.c1 - s.c0));
    }
    if (lower > upper) {
      lower = latest.lo - STAMP_MARGIN_MS;
      upper = latest.hi + STAMP_MARGIN_MS + MAX_DRIFT * (latest.c1 - latest.c0);
    }
    const estimate = this.offsetAt(latest.c1);
    this.stats = {
      bound: Math.max(Math.abs(estimate - lower), Math.abs(estimate - upper)),
      minRtt: sorted[0].rtt,
      spread: median(best.map((s) => Math.abs(s.off - (a + b * (s.t - tc))))),
      samples: n,
      driftPpm: b * 1e6,
      offset: this.offsetAt(this.now()),
      model,
    };
  }

  offsetAt(t) {
    return this.a + this.b * (t - this.tc);
  }

  serverNow(local = this.now()) {
    return local + this.offsetAt(local);
  }

  boundAt(local = this.now()) {
    if (!this.ready) return NaN;
    return this.stats.bound + (MAX_DRIFT + Math.abs(this.b)) * Math.abs(local - this.boundTime);
  }

  toLocal(server) {
    return this.tc + ((server - this.a) - this.tc) / (1 + this.b);
  }

  reset() {
    this.samples = [];
    this.ready = false;
    this.jumpCandidate = null;
  }
}
