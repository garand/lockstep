# Lockstep

A shared metronome for a room full of devices. Everyone opens the same link and
hears and sees the same beat at the same instant.

```bash
npm install
npm start            # → http://localhost:4321  (PORT=xxxx to change)
```

Open the page, then have everyone else scan the QR code. It shows your LAN
address, so phones on the same Wi-Fi can join. Use `?room=name` for separate
rooms. Anyone can control a room unless someone hits **Lock controls**.

## How it stays in sync

1. **One clock.** The server is the only time authority. It never streams
   beats. It publishes a *tempo map* whose beats sit at absolute server times.
   Every device works out each beat time from that map with the same
   arithmetic, so they all get identical numbers.
2. **Clock sync with hard bounds** (`public/sync.js`). Each ping/pong proves
   `s2 − c1 ≤ offset ≤ s1 − c0`, because network delay can't be negative.
   Intersecting those intervals over many pings converges from both sides at
   once. The fastest uplink packet and the fastest downlink packet each tighten
   one side. Crystal drift between devices is measured and corrected.
   The UI estimates the clock error using the ping/pong timing constraints,
   a 150 ppm rate limit and a 0.1 ms timestamp allowance. A clock jump or
   coarser browser timestamps can exceed that estimate.
3. **Audio-hardware scheduling.** Clicks are handed to the Web Audio thread
   ~200 ms ahead, at exact sample positions. The page maps server time onto
   the sound card's own clock with `AudioContext.getOutputTimestamp()`, which
   includes the device's output latency, and re-measures that mapping
   continuously. A click that would be late is skipped, never played late.
4. **Changes land in the future.** A tempo or meter change takes effect on
   the first beat at least 400 ms out, so every device hears about it before it
   happens. Start has an 800 ms lead-in.

## Measured

* `npm test` runs a real server and four clients with clocks off by up to
  ±123 s, drifting at up to 40 ppm, over simulated 0–20 ms random jitter in
  each direction. Device-to-device disagreement: about 0.06 ms on a clean link,
  under 1 ms with the heavy jitter. Every client's error stays inside its
  reported bound.
* In Chrome, the actual rendered audio was captured at sample level in two
  tabs, one with a 54 s fake clock skew. Every click landed 0.03–0.06 ms from
  the shared grid.

## The one thing software can't see

Delay added *after* the browser, mostly **Bluetooth** speakers and headphones
(often 100–250 ms), is usually invisible to the browser. For those devices,
open **Sync details → Extra output delay** and nudge it until the click merges
with a device that uses wired or built-in speakers. The setting is saved per
device.

`test/experiments/` holds a virtual-time network simulator that compares
clock-sync variants side by side over many seeds (tight links, Wi-Fi, loaded
Wi-Fi, uneven paths, oscillator wander, coarse browser timers). See
[`test/experiments/REPORT.md`](test/experiments/REPORT.md) for the results.

Testing aids: `?skew=12345` fakes a wrong device clock, and
`SIM_JITTER_MS=20 npm start` adds random network delay.
