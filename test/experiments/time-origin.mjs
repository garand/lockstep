// Compare each process's epoch clock with the same host's monotonic clock.
// Keep the narrowest bracket to limit error from scheduling between reads.
import { execFileSync } from 'node:child_process';

const probe = `
  let best;
  for (let i = 0; i < 1000; i++) {
    const a = process.hrtime.bigint();
    const epochMs = performance.timeOrigin + performance.now();
    const b = process.hrtime.bigint();
    if (!best || b - a < best.width) {
      best = { width: b - a, zero: epochMs - Number(a + (b - a) / 2n) / 1e6 };
    }
  }
  console.log(JSON.stringify({ zero: best.zero, bracketNs: Number(best.width) }));
`;

const count = Number(process.argv[2] ?? 50);
const results = Array.from({ length: count }, () => JSON.parse(execFileSync(process.execPath, ['-e', probe])));
const zeros = results.map(({ zero }) => zero);
console.log({
  processes: count,
  maxBracketNs: Math.max(...results.map(({ bracketNs }) => bracketNs)),
  zeroSpreadMs: Math.max(...zeros) - Math.min(...zeros),
});
