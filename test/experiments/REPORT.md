# Lockstep clock synchronization experiments

Baseline `f94335d`. Test environment Node 24.22.1 on macOS. All code and results are on `sync-experiments`.

## Results to adopt

1. **Confirm clock steps and restart the ping burst** (`a73a6e8`). On the held-out ordinary-Wi-Fi profile, 95th-percentile recovery to within 0.5 ms fell from beyond the 50 s observation window to **1.0 s**. On loaded Wi-Fi it fell to **4.7 s**. During candidate testing on loaded Wi-Fi, confirmation alone recovered in 8.5 s at p95, versus 2.8 s with the burst. Two disjoint observations on the same side of the prediction trigger recovery. The first is held aside while awaiting confirmation. The burst adds about 14 pings per client over the 185 s run when two of four clients step. With no jump, the loaded profile averaged 0.24 extra pings per client in the held-out runs. A bad existing prediction can also cause a restart. The instantaneous jump remains visible until fresh data arrives.
2. **Use a causal affine fit when tight samples invalidate or prevent the bucket fit** (`e7b7f25`). Tight-link steady mean spread fell from **2.168 to 0.021 ms** with a 0.1 ms client clock, and from **2.182 to 0.010 ms** with full client precision. All 24 held-out pairs improved in each profile. The simulated failure happens when drift across an 8 s bucket exceeds the width of its timestamp intervals. The fallback fits rate and offset together using the actual send and receive times. It runs only with a minimum RTT below 0.4 ms when the existing fit has no rate or its recent intersection is empty. Retaining the original fit on ordinary and loaded Wi-Fi avoids the steady regressions of always using the affine fit. The polygon fit adds work on qualifying links. The commit also uses the exact inverse of an affine clock in `toLocal`.
3. **Report uncertainty around the estimate actually used** (`e0b8b87`). This changes the diagnostic, rather than the selected playback time. It accounts for timestamp precision, an assumed maximum 150 ppm clock rate error, distance from the feasible interval, and time since the last observation. The fraction of steady estimates outside the reported interval fell from 40.64% to 0% on the wander profile and from 2.14% to 0% under uniform jitter. The bounds are wider on some paths. With 2 ms browser quantization the 0.1 ms allowance still undercovers, so the UI labels it an estimate.

## Reproduce

Run from the repository root with `sync-experiments` checked out. No added dependencies.

```sh
node test/experiments/time-origin.mjs 50
node test/experiments/invariants.mjs
node test/experiments/run.mjs 24 clean,wifi,busy,uniform,asym,wander,browser,node baseline,small-jump,confirmed-jump,reburst,hybrid-reburst,long-window,no-drift,affine-30,affine-90,affine-0-margin,fixed-5hz,adaptive,worker-ideal,slew 201
node test/experiments/run.mjs 24 clean,wifi,busy,uniform,asym,wander,browser,node tight-reburst 201
node test/experiments/run.mjs 24 clean,wifi,busy,uniform,asym,wander,browser,node production 301
node test/experiments/run.mjs 24 clean,wifi,busy,asym,wander,browser,uniform,node production 401 no-jump
npm test
node test/sync-test.mjs 0 90 500 --compare
node test/sync-test.mjs 20 12 250 --compare
```

The simulator feeds the original `ClockSync` loaded from git and the candidate the same virtual clock, link settings and random draws for shared send times. Sampling uses virtual time with no OS timers. Each seed runs four skewed clients for 185 s, with nominal rates from −25 to +40 ppm and another ±5 ppm of seeded variation. It models the 20 ms ticker, 30 startup burst intervals of 40 ms on that ticker, and the ordinary 500 ms steady interval. Packet delivery uses a FIFO in each direction. The jump run applies opposite ±15 or ±80 ms steps to two clients at 95 s. The route changes at 145 s. The isolated route run has no clock jump.

- **Tight link** uses 0.06–0.13 ms per direction and a 0.05 ms floor increase. **Full-precision tight link** uses the same path without quantizing client timestamps.
- **Wi-Fi** adds a fixed per-device floor, exponential queueing, occasional retries, periodic congestion, and occasional downlink waits to the next beacon. The route change increases the floor by 0.25 ms and doubles the mean of the exponential tail. **Loaded Wi-Fi** increases the rates and durations of these events and adds recurring 55–130 ms client main-thread stalls. The worker ideal removes these stalls from both send and receive dispatch while leaving the network model in place.
- **Asymmetry** uses different directional floors by device, with directions reversed at the route change. **Wander** adds smooth, seed-dependent oscillator rate variation of up to ±36 ppm over the Wi-Fi profile. **Coarse browser** uses 2 ms timestamp flooring over Wi-Fi. The other browser-like profiles use 0.1 ms flooring. **Uniform** reproduces independent uniform 0–20 ms one-way jitter, increasing to 30 ms.

These are controlled stress profiles. Their queueing, retries and power-save mechanisms are supported by Wi-Fi research. The parameter values are hypotheses. The runs do not replay a measured Wi-Fi trace, exercise a browser worker stack, or include higher-layer stalls such as a browser freezing an entire page. The separate WebSocket integration harness samples both models on identical real loopback traffic when given `--compare`. The 50-process host probe found 0.007–0.012 ms of epoch-to-monotonic origin spread in two runs, with the widest retained bracket 166 ns. The probe measures host clock-origin alignment independently of transport and event dispatch. [Study of Wi-Fi queueing and retries](https://www.usenix.org/conference/nsdi26/presentation/shen-yibin), [study of Wi-Fi power saving and TCP](https://groups.csail.mit.edu/cag/pub/scale/papers/wireless_psm-winet05.pdf), [High Resolution Time specification](https://www.w3.org/TR/hr-time-3/).

## Localhost checks

The paired 90 s clean WebSocket run measured 0.083 ms mean and 0.117 ms worst spread over 394 observations in both estimators. An earlier baseline-only 90 s run ended at 0.031 ms spread. Both runs had usable drift fits on the real path. The paired 12 s jittered run measured 1.571 ms mean and 3.913 ms worst over 106 observations in both estimators, including startup without the browser's burst, and passed the suite's final-snapshot check at 0.372 ms. A separate jittered run ended at 1.594 ms and missed the unchanged 1.5 ms final-snapshot threshold. The final npm test rerun passed at 0.422 ms. The random live jitter harness has no reproducible seed. The virtual-time matrix uses the seeded profiles above.

## Held-out clock results

All spreads and errors are in milliseconds. Spread is max minus min across the four clients at the same true instant. Mean and worst are over 55–95 s across 24 seeds, sampled at 100 ms. Max absolute error and mean reported bound are separate aggregates. The breach rate compares each device's absolute error to its own contemporaneous bound with 0.0005 ms of numerical tolerance. Startup and jump are p95 seconds until 20 consecutive observations have both spread and max absolute error at or below 0.5 ms. A dash means the target was not reached in enough runs to establish that p95 in the 30 s startup or 50 s recovery window. Isolated route reports worst spread during its first 5 s and mean spread during 165–185 s, using the separate 24-seed run. The paired intervals in [results.txt](results.txt) are approximate normal 95% intervals over seed-level mean differences.

| Profile | Mean / worst spread | Max error / mean bound | Breaches | Startup p95 | Jump p95 | Isolated route peak / late mean |
|---|---:|---:|---:|---:|---:|---:|
| Tight link | 2.168 / 4.249 → 0.021 / 0.061 | 2.581 / 0.186 → 0.096 / 0.256 | 34.33% → 0% | 0.3 → 0.3 | — → 1.0 | 5.954 / 2.841 → 0.048 / 0.022 |
| Full-precision tight link | 2.182 / 4.231 → 0.010 / 0.033 | 2.658 / 0.221 → 0.026 / 0.249 | 33.21% → 0% | 0.3 → 0.3 | — → 1.0 | 4.547 / 1.983 → 0.023 / 0.011 |
| Wi-Fi | 0.051 / 0.168 → 0.051 / 0.168 | 0.160 / 0.543 → 0.160 / 0.845 | 0% → 0% | 0.3 → 0.3 | — → 1.0 | 0.092 / 0.088 → 0.092 / 0.088 |
| Loaded Wi-Fi | 0.141 / 0.961 → 0.142 / 0.961 | 0.692 / 0.605 → 0.692 / 1.306 | 0% → 0% | 1.2 → 1.2 | — → 4.7 | 0.349 / 0.215 → 0.349 / 0.215 |
| Uniform jitter | 0.563 / 1.798 → 0.570 / 1.798 | 1.364 / 0.565 → 1.364 / 2.400 | 2.14% → 0% | — → — | — → — | 1.180 / 0.677 → 1.180 / 0.677 |
| Asymmetry | 2.903 / 3.009 → 2.903 / 3.009 | 1.608 / 2.215 → 1.608 / 2.515 | 0% → 0% | — → — | — → — | 2.938 / 2.504 → 2.938 / 2.504 |
| Wander | 0.613 / 1.191 → 0.613 / 1.191 | 0.683 / 0.357 → 0.683 / 1.021 | 40.64% → 0% | 0.3 → 0.3 | — → 9.5 | 0.936 / 0.699 → 0.936 / 0.699 |
| Coarse browser | 1.068 / 3.000 → 1.068 / 3.000 | 3.228 / 0.846 → 3.228 / 1.119 | 54.26% → 51.52% | — → — | — → — | 1.629 / 0.813 → 1.629 / 0.813 |

The worst instantaneous spread across the ±80 ms steps remained near 160 ms. Recovery time measures the improvement. When uniform jitter and asymmetry did not reach the 0.5 ms target, late spread after the jump and route change still fell from 2.667 to 0.739 ms and from 3.858 to 3.029 ms, respectively. Coarse browser timing also missed the 0.5 ms target, with late spread falling from 2.611 to 0.887 ms.

## Experiments to leave out of the default

The complete per-variant matrix in [results.txt](results.txt) includes convergence, error and bound, jump and route behavior, ping counts, and paired statistics. Selected comparisons below use seeds 201–224. Spreads are mean / worst in ms.

| Variant | Baseline → variant | Decision |
|---|---|---|
| Steady 5 Hz | Loaded Wi-Fi 0.143 / 0.415 → 0.073 / 0.222. Ordinary Wi-Fi 0.050 / 0.141 → 0.034 / 0.097. Uniform 0.544 / 1.862 → 0.259 / 0.783. | Real simulated win on three profiles, with 23/24 loaded and uniform seeds improving. It used 859 rather than 376 pings per loaded client, and worsened coarse-clock mean spread from 1.186 to 1.348 ms. Keep it in the harness as a traffic trade-off. |
| Adaptive 5 Hz from the reported uncertainty | Loaded Wi-Fi 0.143 / 0.415 → 0.130 / 0.383, with 12/24 wins and a paired mean difference interval of [−0.030, +0.004] ms. | Inconclusive. This trigger misses some slow-converging periods and increases traffic. |
| Idealized Worker-owned socket | Loaded Wi-Fi 0.143 / 0.415 → 0.124 / 0.413. Startup p95 1.7 → 0.9 s. Route-change peak 4.042 → 5.225 ms in the run with jumps. | The steady paired interval [−0.041, +0.004] ms overlaps zero. This isolates dispatch stalls as a possible startup benefit. A real Worker port needs browser measurements. |
| Longer fitted envelope, 30 → 90 s | Wi-Fi 0.050 / 0.141 → 0.066 / 0.194. Loaded Wi-Fi 0.143 / 0.415 → 0.163 / 0.427. | The older constraints hurt on both profiles. Under uniform jitter the post-jump route peak grew from 34.793 to 64.407 ms. |
| Disable drift fit | Wi-Fi 0.050 / 0.141 → 0.276 / 0.572. Loaded Wi-Fi 0.143 / 0.415 → 0.442 / 2.080. | Reject globally. It can help during oscillator wander at the cost of more error with steady drift. |
| Always fit affine, 30 s or 90 s | Wi-Fi 0.050 / 0.141 → 0.142 / 0.479 or 0.084 / 0.280. Loaded Wi-Fi 0.143 / 0.415 → 0.402 / 1.147 or 0.213 / 0.624. | The wider window improves the affine variant's steady accuracy at the cost of hanging on to pre-jump data. The selective fallback preserves the tight-link win. |
| Remove timestamp allowance from affine fit | The tight profile breached its affine estimate in 59.15% of observations versus 0% with a 0.1 ms allowance. Mean spread fell only from 0.033 to 0.026 ms. | An apparently sharper estimate can be misleading with quantized clocks. |
| Single-observation jump reset | Loaded Wi-Fi jump p95 fell to 8.5 s. Uniform's first route-window peak was 34.793 ms with this trigger, versus 1.834 ms with confirmation and 1.462 ms with confirmation plus a burst. | Use confirmation and a burst. |
| 2 s exponential slew | Loaded Wi-Fi 0.143 / 0.415 → 0.145 / 0.396, startup p95 1.7 → 6.1 s. Uniform 0.544 / 1.862 → 0.552 / 1.933. | A small reduction in one peak did not offset worse startup and steady error. |

Protocol and server stamping changes, packet-pair probing, and changes to Web Audio clock filtering were outside this measurement set. Server TCP_NODELAY is already enabled. A rendered-audio tap measures sample scheduling relative to the chosen clock map. The experiments provide no new measurement of hardware output, output-latency estimates, or audible alignment across devices. [Web Audio timing specification](https://www.w3.org/TR/webaudio/).

## Correctness observations

- **Asymmetric floors are unidentifiable from timestamps alone.** For fixed offset `θ = server − client`, observations constrain `s1 − c0 = θ + up` and `c1 − s2 = down − θ`. Adding `δ` to the offset, subtracting it from uplink delay, and adding it to downlink delay preserves the complete transcript as long as both delays are nonnegative. The invariant probe checks identical transcripts at offsets of 5 and 7 ms for directional delays of (4, 1) and (2, 3) ms. Separate shifts per client can also preserve every server-observed transcript while changing pairwise disagreement. Extra probes can narrow the feasible interval when queues clear. Resolving a persistent directional floor requires more information or an assumption about that floor. [RFC 5905 timestamp equations](https://datatracker.ietf.org/doc/html/rfc5905#section-8), [clock synchronization lower bound](https://groups.csail.mit.edu/tds/papers/Lynch/ic84.pdf).
- **The fallback could exceed its advertised bound by orders of magnitude.** The regression probe reproduces a 10 ms error with a claimed ±0.025 ms bound. The median of several historical offsets can be far from the minimum-RTT exchange. Even the intersected mode assumed a residual drift of only 8 ppm after a fit, which the wander profile falsifies.
- **The old inverse applied one approximation step.** At 150 ppm and a 199.9 s extrapolation it missed by about 0.0045 ms. The exact inverse round-tripped within 0.0003 ms of epoch timestamp precision in the probe. For an ordinary 200 ms scheduling horizon, the approximation alone would contribute about 0.000005 ms at that rate.
- **Stop delivery can miss a scheduled click.** The server publishes a stop time 60 ms out, while clients hand off up to 200 ms of audio. If a stop arrives 100 ms after publication, an already scheduled click at +70 ms can render after the cutoff and before the client sees the state. This is a deadline limitation. Changing the stop lead would trade response time for consistency and was not tested here.
