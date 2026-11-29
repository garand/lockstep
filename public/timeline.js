// Shared (server + browser) beat timeline math.
//
// A room's tempo map is a list of segments. Each segment starts exactly on a
// beat of the previous one, so beat indices are continuous across tempo
// changes. Every beat time is computed multiplicatively from its segment's
// anchor (never by accumulating periods), so every device derives the exact
// same floating-point time for the same beat.
//
//   segment = { beat, time, period, bpb, barBeat }
//     beat     index of the first beat in this segment
//     time     server time (ms) of that beat
//     period   ms per beat
//     bpb      beats per bar
//     barBeat  a beat index that is a downbeat (bar position reference)

const EPS = 1e-9;

export function segmentIndexAt(segments, t) {
  let i = 0;
  for (let k = 1; k < segments.length; k++) {
    if (segments[k].time <= t) i = k;
    else break;
  }
  return i;
}

function beatTime(seg, beat) {
  return seg.time + (beat - seg.beat) * seg.period;
}

/** First beat whose time is >= t. */
export function firstBeatAtOrAfter(segments, t) {
  const i = segmentIndexAt(segments, t);
  const seg = segments[i];
  const k = Math.max(0, Math.ceil((t - seg.time) / seg.period - EPS));
  const beat = seg.beat + k;
  const next = segments[i + 1];
  if (next && beat >= next.beat) return { beat: next.beat, time: next.time, seg: next, i: i + 1 };
  return { beat, time: beatTime(seg, beat), seg, i };
}

/** Last beat whose time is <= t, or null if t precedes the first beat. */
export function beatAtOrBefore(segments, t) {
  if (!segments.length || t < segments[0].time) return null;
  const i = segmentIndexAt(segments, t);
  const seg = segments[i];
  const k = Math.max(0, Math.floor((t - seg.time) / seg.period + EPS));
  const beat = seg.beat + k;
  return { beat, time: beatTime(seg, beat), seg, i };
}

function nextBeat(segments, b) {
  const next = segments[b.i + 1];
  const beat = b.beat + 1;
  if (next && beat >= next.beat) return { beat: next.beat, time: next.time, seg: next, i: b.i + 1 };
  return { beat, time: beatTime(b.seg, beat), seg: b.seg, i: b.i };
}

export function beatInBar(seg, beat) {
  return (((beat - seg.barBeat) % seg.bpb) + seg.bpb) % seg.bpb;
}

/**
 * All click events with t0 <= time < min(t1, stopAt).
 * `sub` subdivides each beat into equal parts (1 = quarter notes only).
 */
export function eventsBetween(segments, t0, t1, sub = 1, stopAt = Infinity) {
  const out = [];
  if (!segments.length) return out;
  const end = Math.min(t1, stopAt);
  if (end <= t0) return out;
  let b = beatAtOrBefore(segments, t0) || firstBeatAtOrAfter(segments, t0);
  for (let guard = 0; guard < 10000; guard++) {
    if (b.time >= end) break;
    const step = b.seg.period / sub;
    for (let j = 0; j < sub; j++) {
      const time = b.time + j * step;
      if (time >= end) break;
      if (time >= t0) {
        out.push({ time, beat: b.beat, sub: j, beatInBar: beatInBar(b.seg, b.beat), bpb: b.seg.bpb });
      }
    }
    b = nextBeat(segments, b);
  }
  return out;
}
