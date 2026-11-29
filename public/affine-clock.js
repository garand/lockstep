// Clip a polygon of affine clock models with one inequality per timestamp.
function clip(polygon, dt, limit, sign) {
  const result = [];
  for (let i = 0; i < polygon.length; i++) {
    const from = polygon[i];
    const to = polygon[(i + 1) % polygon.length];
    const x = sign * (from.a + from.b * dt - limit);
    const y = sign * (to.a + to.b * dt - limit);
    if (x <= 0) result.push(from);
    if ((x <= 0) !== (y <= 0)) {
      const f = x / (x - y);
      result.push({ a: from.a + f * (to.a - from.a), b: from.b + f * (to.b - from.b) });
    }
  }
  return result;
}

// With an affine mapping f, causality requires f(c0) <= s1 and f(c1) >= s2.
// Centre the feasible projection at receipt, then bisect rates at that offset.
export function affine(samples, precision, window) {
  const tc = samples.at(-1).c1;
  const latest = samples.at(-1);
  const rate = 150e-6;
  const lo = latest.lo - precision;
  const hi = latest.hi + precision + rate * (tc - latest.c0);
  let polygon = [{ a: lo, b: -rate }, { a: lo, b: rate }, { a: hi, b: rate }, { a: hi, b: -rate }];
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i];
    if (s.c1 < tc - window) break;
    polygon = clip(polygon, s.c0 - tc, s.hi + precision, 1);
    polygon = clip(polygon, s.c1 - tc, s.lo - precision, -1);
    if (!polygon.length) return null;
  }

  const lower = Math.min(...polygon.map((p) => p.a));
  const upper = Math.max(...polygon.map((p) => p.a));
  const a = (lower + upper) / 2;
  const rates = [];
  for (const [i, from] of polygon.entries()) {
    const to = polygon[(i + 1) % polygon.length];
    if ((from.a <= a && to.a > a) || (to.a <= a && from.a > a)) {
      rates.push(from.b + (to.b - from.b) * ((a - from.a) / (to.a - from.a)));
    } else if (from.a === a) {
      rates.push(from.b);
    }
  }
  if (!rates.length) return null;
  const b = (Math.min(...rates) + Math.max(...rates)) / 2;
  const bound = (upper - lower) / 2 + 500 * Math.max(...polygon.map((p) => Math.abs(p.b - b)));
  return { a, b, tc, bound };
}
