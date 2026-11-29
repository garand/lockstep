import { ClockSync } from './sync.js';
import { beatAtOrBefore, eventsBetween } from './timeline.js';

/* ================================================================ setup */

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const ROOM = (params.get('room') || 'main').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32) || 'main';
// Testing aid: ?skew=12345 pretends this device's clock is off by that many ms.
const SKEW = Number(params.get('skew')) || 0;
const localNow = () => performance.now() + SKEW;

const LOOKAHEAD_S = 0.2; // how far ahead audio is handed to the audio thread
const MIN_LEAD_S = 0.004; // never schedule closer to "now" than this
const RESCHEDULE_GUARD_S = 0.02; // on changes, keep anything due sooner than this
const BURST_PINGS = 30;
const BURST_INTERVAL_MS = 30;
const STEADY_INTERVAL_MS = 500;

const CLIENT_ID = (() => {
  const make = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    let id = localStorage.getItem('lockstep:id');
    if (!id) localStorage.setItem('lockstep:id', (id = make()));
    return id;
  } catch {
    return make();
  }
})();

const prefs = Object.assign(
  { volume: 0.85, sound: false, voice: 'click', sub: 1, latency: 0, flash: false },
  (() => {
    try {
      return JSON.parse(localStorage.getItem('lockstep:prefs')) || {};
    } catch {
      return {};
    }
  })(),
);
prefs.sound = false; // audio always needs a fresh gesture
const savePrefs = () => {
  try {
    localStorage.setItem('lockstep:prefs', JSON.stringify(prefs));
  } catch {}
};

/* ========================================================== clock sync */

const sync = new ClockSync(localNow);
let ws = null;
let state = null;
let connected = false;
let retry = 0;
let burstLeft = 0;
let nextPingAt = 0;

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?room=${encodeURIComponent(ROOM)}&id=${CLIENT_ID}`);
  ws.onopen = () => {
    connected = true;
    retry = 0;
    startBurst();
    renderStatus();
  };
  ws.onmessage = (e) => {
    const recv = localNow(); // stamp before any parsing work
    const m = JSON.parse(e.data);
    if (m.t === 'pong') {
      if (sync.onPong(m, recv)) startBurst();
    }
    else if (m.t === 'state') applyState(m);
    else if (m.t === 'error') toast(m.message);
  };
  ws.onclose = () => {
    connected = false;
    renderStatus();
    setTimeout(connect, Math.min(5000, 250 * 2 ** retry++));
  };
}

function startBurst() {
  burstLeft = BURST_PINGS;
  nextPingAt = 0;
}

function pingTick() {
  if (!connected || ws.readyState !== 1) return;
  const t = performance.now();
  if (t < nextPingAt) return;
  ws.send(JSON.stringify(sync.makePing()));
  nextPingAt = t + (burstLeft-- > 0 ? BURST_INTERVAL_MS : STEADY_INTERVAL_MS);
}

/* =============================================================== audio */

const VOICES = {
  click: {
    accent: { freq: 2100, decay: 0.012, gain: 1 },
    beat: { freq: 1500, decay: 0.011, gain: 0.8 },
    sub: { freq: 1100, decay: 0.008, gain: 0.42 },
  },
  wood: {
    accent: { freq: 1250, decay: 0.03, gain: 1, noise: 0.35, partial: 2.76 },
    beat: { freq: 880, decay: 0.028, gain: 0.85, noise: 0.35, partial: 2.76 },
    sub: { freq: 700, decay: 0.02, gain: 0.45, noise: 0.35, partial: 2.76 },
  },
  beep: {
    accent: { freq: 1760, decay: 0.07, gain: 0.5, square: true },
    beat: { freq: 880, decay: 0.07, gain: 0.45, square: true },
    sub: { freq: 660, decay: 0.04, gain: 0.25, square: true },
  },
};

function renderVoice(ctx, { freq, decay, gain, noise = 0, partial = 0, square = false }) {
  const sr = ctx.sampleRate;
  const len = Math.ceil(sr * Math.min(0.25, decay * 7));
  const buf = ctx.createBuffer(1, len, sr);
  const d = buf.getChannelData(0);
  const attack = 0.0004 * sr; // sub-millisecond attack: a sharp, precisely placed onset
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const env = Math.exp(-t / decay) * Math.min(1, i / attack);
    let s = Math.sin(2 * Math.PI * freq * t);
    if (square) s = Math.tanh(s * 4) * 0.8;
    if (partial) s = 0.75 * s + 0.25 * Math.sin(2 * Math.PI * freq * partial * t) * Math.exp(-t / (decay * 0.4));
    if (noise) s = s * (1 - noise) + noise * (Math.random() * 2 - 1) * Math.exp(-t / 0.003);
    d[i] = s * env * gain * 0.9;
  }
  return buf;
}

const audio = {
  ctx: null,
  master: null,
  buffers: null,
  ready: false,
  mapSamples: [],
  mapping: 0, // perfTime at which ctx time 0 is heard: heard(perf) = ctx*1000 + mapping
  method: '—',
  outLatencyMs: NaN,
  nodes: new Set(),

  async start() {
    if (this.ctx) {
      await this.ctx.resume();
      return;
    }
    try {
      if (navigator.audioSession) navigator.audioSession.type = 'playback'; // iOS: ignore the silent switch
    } catch {}
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC({ latencyHint: 'interactive' });
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = prefs.volume;
    this.master.connect(ctx.destination);
    // Unlock on iOS by starting a silent buffer inside the gesture.
    const s = ctx.createBufferSource();
    s.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    s.connect(ctx.destination);
    s.start(0);
    this.buffers = {};
    for (const [name, v] of Object.entries(VOICES)) {
      this.buffers[name] = { accent: renderVoice(ctx, v.accent), beat: renderVoice(ctx, v.beat), sub: renderVoice(ctx, v.sub) };
    }
    ctx.onstatechange = () => {
      renderSound();
      if (ctx.state === 'running') rescheduleFuture();
    };
    await ctx.resume();
    this.ready = true;
  },

  running() {
    return this.ready && this.ctx.state === 'running';
  },

  // Track how the audio hardware clock maps onto performance.now(). The two
  // drift apart over time, so this is re-measured continuously.
  sampleClock() {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const now = performance.now();
    const raw = now - ctx.currentTime * 1000;
    const fallback = raw + ((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000;
    let m = fallback;
    let method = 'currentTime + latency';
    const ts = ctx.getOutputTimestamp?.();
    if (ts && ts.performanceTime > 0 && ts.contextTime > 0) {
      const mm = ts.performanceTime - ts.contextTime * 1000;
      if (Math.abs(mm - fallback) < 500) {
        m = mm;
        method = 'output timestamp';
      }
    }
    if (method !== this.method) this.mapSamples = [];
    this.method = method;
    this.mapSamples.push(m);
    if (this.mapSamples.length > 48) this.mapSamples.shift();
    // currentTime advances in render-quantum steps, so its samples are a
    // sawtooth whose minimum is the true edge; output timestamps are
    // interpolated, so a median rejects their jitter.
    const xs = [...this.mapSamples].sort((a, b) => a - b);
    this.mapping = method === 'output timestamp' ? xs[xs.length >> 1] : xs[0];
    this.outLatencyMs = this.mapping - raw;
  },

  serverToCtx(ts) {
    return (sync.toLocal(ts) - SKEW - this.mapping - prefs.latency) / 1000;
  },

  ctxToServer(c) {
    return sync.serverNow(c * 1000 + this.mapping + prefs.latency + SKEW);
  },

  schedule(ev) {
    const when = this.serverToCtx(ev.time);
    if (when < this.ctx.currentTime + 0.001) return; // too late to be on time: skip, never play late
    const kind = ev.sub > 0 ? 'sub' : ev.beatInBar === 0 && ev.bpb > 1 ? 'accent' : 'beat';
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffers[prefs.voice][kind];
    src.connect(this.master);
    src.start(when);
    const rec = { src, t: ev.time };
    this.nodes.add(rec);
    src.onended = () => {
      this.nodes.delete(rec);
      src.disconnect();
    };
  },

  cancelFrom(serverT) {
    for (const rec of this.nodes) {
      if (rec.t >= serverT) {
        try {
          rec.src.stop();
        } catch {}
        this.nodes.delete(rec);
      }
    }
  },

  setVolume(v) {
    if (this.master) this.master.gain.setTargetAtTime(prefs.sound ? v : 0, this.ctx.currentTime, 0.015);
  },
};

/* =========================================================== scheduler */

let scheduledUntil = -Infinity; // server time up to which audio has been handed off

function schedulerTick() {
  audio.sampleClock();
  if (!audio.running() || !state || !sync.ready) return;
  const ct = audio.ctx.currentTime;
  const lo = audio.ctxToServer(ct + MIN_LEAD_S);
  const hi = audio.ctxToServer(ct + LOOKAHEAD_S);
  const from = Math.max(scheduledUntil, lo);
  if (hi <= from) return;
  const stopAt = state.running ? Infinity : state.stopAt ?? -Infinity;
  if (state.segments.length && stopAt > from) {
    for (const ev of eventsBetween(state.segments, from, hi, prefs.sub, stopAt)) audio.schedule(ev);
  }
  scheduledUntil = hi;
}

/** Drop audio not yet due and rebuild it from the current tempo map. */
function rescheduleFuture() {
  if (!audio.running() || !sync.ready) {
    scheduledUntil = -Infinity;
    return;
  }
  const cut = audio.ctxToServer(audio.ctx.currentTime + RESCHEDULE_GUARD_S);
  audio.cancelFrom(cut);
  if (state && !state.running && state.stopAt != null) audio.cancelFrom(state.stopAt);
  scheduledUntil = Math.min(scheduledUntil, cut);
  schedulerTick();
}

// A worker timer keeps ticking when the tab is in the background, where
// main-thread timers get throttled to once a second or worse.
const ticker = new Worker(
  URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 20);'], { type: 'text/javascript' })),
);
ticker.onmessage = () => {
  pingTick();
  schedulerTick();
};

/* ============================================================== state */

function applyState(m) {
  const firstSync = !state;
  state = m;
  if (pendingBpm != null && (m.bpm === pendingBpm || performance.now() - pendingAt > 1500)) pendingBpm = null;
  rescheduleFuture();
  renderControls();
  lastBeat = null; // repaint the beat display against the new map
  lastPhase = '';
  if (firstSync) renderStatus();
}

function sendCmd(msg) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(msg));
}

const isLeader = () => state?.lockOwner === CLIENT_ID;
const canControl = () => !!state && (!state.lockOwner || isLeader());

/* =============================================================== visuals */

const el = {
  stage: $('#stage'),
  ring: $('#ring'),
  beatNum: $('#beatNum'),
  barNum: $('#barNum'),
  dots: $('#dots'),
  flash: $('#flash'),
  clock: $('#clock'),
  details: $('#syncDetails'),
};

let lastBeat = null;
let lastPhase = '';
let dotCount = 0;
let frameDt = 16.7;
let lastFrameTs = 0;

function renderDots(bpb, active = -1, accent = false) {
  if (bpb !== dotCount) {
    dotCount = bpb;
    el.dots.replaceChildren(
      ...Array.from({ length: bpb }, (_, i) => {
        const d = document.createElement('i');
        d.className = 'dot' + (i === 0 && bpb > 1 ? ' down' : '');
        return d;
      }),
    );
  }
  [...el.dots.children].forEach((d, i) => d.classList.toggle('on', i === active));
  el.stage.dataset.accent = accent ? 'down' : 'beat';
}

function frame(ts) {
  requestAnimationFrame(frame);
  if (lastFrameTs) frameDt += (Math.min(50, ts - lastFrameTs) - frameDt) * 0.1;
  lastFrameTs = ts;

  if (!state || !sync.ready) return;
  // Frames reach the glass about one refresh after rAF fires; lead by that.
  const sNow = sync.serverNow(performance.now() + SKEW) + frameDt;

  if (el.details.open) el.clock.textContent = fmtClock(sync.serverNow());

  const segs = state.segments;
  const stopped = !segs.length || (!state.running && (state.stopAt == null || sNow >= state.stopAt));
  const b = stopped ? null : beatAtOrBefore(segs, sNow);
  const phase = stopped ? 'idle' : b ? 'live' : 'countin';

  if (phase !== lastPhase) {
    lastPhase = phase;
    el.stage.classList.toggle('live', phase === 'live');
    if (phase !== 'live') {
      lastBeat = null;
      el.beatNum.textContent = phase === 'countin' ? '·' : '–';
      el.barNum.textContent = phase === 'countin' ? 'Get ready' : 'Ready';
      el.ring.style.opacity = 0;
      el.flash.style.opacity = 0;
      renderDots(state.bpb, -1, false);
    }
  }
  if (phase !== 'live') return;

  const seg = b.seg;
  const inBar = (((b.beat - seg.barBeat) % seg.bpb) + seg.bpb) % seg.bpb;
  if (b.beat !== lastBeat) {
    lastBeat = b.beat;
    const accent = inBar === 0 && seg.bpb > 1;
    el.beatNum.textContent = inBar + 1;
    el.barNum.textContent = `Bar ${Math.floor((b.beat - seg.barBeat) / seg.bpb) + 1}`;
    renderDots(seg.bpb, inBar, accent);
  }
  const elapsed = sNow - b.time;
  const decay = Math.min(seg.period * 0.55, 220);
  const p = Math.max(0, 1 - elapsed / decay);
  const pulse = p * p;
  el.ring.style.opacity = pulse.toFixed(3);
  el.flash.style.opacity = prefs.flash ? (pulse * (inBar === 0 ? 0.5 : 0.32)).toFixed(3) : 0;
}

function fmtClock(t) {
  const d = new Date(t);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/* ============================================================ controls */

const ui = {
  play: $('#playBtn'),
  playLabel: $('#playLabel'),
  lockNote: $('#lockNote'),
  bpmInput: $('#bpmInput'),
  bpmRange: $('#bpmRange'),
  bpmUp: $('#bpmUp'),
  bpmDown: $('#bpmDown'),
  tap: $('#tapBtn'),
  bpb: $('#bpb'),
  bpbUp: $('#bpbUp'),
  bpbDown: $('#bpbDown'),
  lock: $('#lockBtn'),
  listeners: $('#listenerCount'),
  joinCount: $('#joinCount'),
};

let editingBpm = false;
let pendingBpm = null;
let pendingAt = 0;

const fmtBpm = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

function setRangeFill(input) {
  const f = ((input.value - input.min) / (input.max - input.min)) * 100;
  input.style.setProperty('--fill', `${f}%`);
}

function renderControls() {
  if (!state) return;
  const ctl = canControl();
  const bpm = pendingBpm ?? state.bpm;
  if (!editingBpm) ui.bpmInput.value = fmtBpm(bpm);
  if (document.activeElement !== ui.bpmRange) ui.bpmRange.value = Math.round(bpm);
  setRangeFill(ui.bpmRange);
  ui.bpb.textContent = state.bpb;

  ui.play.classList.toggle('running', state.running);
  ui.playLabel.textContent = state.running ? 'Stop' : 'Start';
  ui.play.setAttribute('aria-label', state.running ? 'Stop metronome' : 'Start metronome');

  for (const c of [ui.play, ui.bpmInput, ui.bpmRange, ui.bpmUp, ui.bpmDown, ui.tap, ui.bpbUp, ui.bpbDown]) c.disabled = !ctl;

  ui.listeners.textContent = state.listeners;
  ui.joinCount.textContent = `${state.listeners} ${state.listeners === 1 ? 'device' : 'devices'} connected`;

  if (isLeader()) {
    ui.lock.textContent = 'Unlock controls';
    ui.lock.dataset.mine = 'true';
    ui.lock.disabled = false;
    ui.lockNote.hidden = false;
    ui.lockNote.textContent = 'You are leading — other devices can only listen.';
  } else if (state.lockOwner) {
    ui.lock.textContent = 'Locked by leader';
    ui.lock.dataset.mine = 'false';
    ui.lock.disabled = true;
    ui.lockNote.hidden = false;
    ui.lockNote.textContent = 'The leader has locked the controls.';
  } else {
    ui.lock.textContent = 'Lock controls';
    ui.lock.dataset.mine = 'false';
    ui.lock.disabled = false;
    ui.lockNote.hidden = true;
  }
}

let bpmSendTimer = null;
let lastBpmSend = 0;
function setBpm(v, immediate = false) {
  if (!canControl()) return;
  v = Math.min(400, Math.max(20, Math.round(v * 10) / 10));
  if (!Number.isFinite(v)) return;
  pendingBpm = v;
  pendingAt = performance.now();
  renderControls();
  const flush = () => {
    lastBpmSend = performance.now();
    sendCmd({ t: 'set', bpm: v });
  };
  clearTimeout(bpmSendTimer);
  const since = performance.now() - lastBpmSend;
  if (immediate || since > 150) flush();
  else bpmSendTimer = setTimeout(flush, 150 - since);
}

ui.play.addEventListener('click', () => sendCmd({ t: state?.running ? 'stop' : 'start' }));

ui.bpmRange.addEventListener('input', () => {
  setRangeFill(ui.bpmRange);
  setBpm(Number(ui.bpmRange.value));
});
ui.bpmRange.addEventListener('change', () => setBpm(Number(ui.bpmRange.value), true));

ui.bpmInput.addEventListener('focus', () => {
  editingBpm = true;
  ui.bpmInput.select();
});
ui.bpmInput.addEventListener('blur', () => {
  editingBpm = false;
  const v = parseFloat(ui.bpmInput.value);
  if (Number.isFinite(v)) setBpm(v, true);
  else renderControls();
});
ui.bpmInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') ui.bpmInput.blur();
  if (e.key === 'Escape') {
    ui.bpmInput.value = fmtBpm(state?.bpm ?? 120);
    ui.bpmInput.blur();
  }
});

function holdRepeat(btn, fn) {
  let t1, t2;
  const stop = () => {
    clearTimeout(t1);
    clearInterval(t2);
  };
  btn.addEventListener('pointerdown', (e) => {
    if (btn.disabled) return;
    e.preventDefault();
    fn(e);
    t1 = setTimeout(() => (t2 = setInterval(() => fn(e), 70)), 380);
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) btn.addEventListener(ev, stop);
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fn(e);
    }
  });
}
const curBpm = () => pendingBpm ?? state?.bpm ?? 120;
holdRepeat(ui.bpmUp, (e) => setBpm(Math.floor(curBpm()) + (e.shiftKey ? 5 : 1)));
holdRepeat(ui.bpmDown, (e) => setBpm(Math.ceil(curBpm()) - (e.shiftKey ? 5 : 1)));

ui.bpbUp.addEventListener('click', () => state && sendCmd({ t: 'set', bpb: Math.min(16, state.bpb + 1) }));
ui.bpbDown.addEventListener('click', () => state && sendCmd({ t: 'set', bpb: Math.max(1, state.bpb - 1) }));

let taps = [];
function tap() {
  if (!canControl()) return;
  const t = performance.now();
  if (taps.length && t - taps[taps.length - 1] > 2000) taps = [];
  taps.push(t);
  if (taps.length > 6) taps.shift();
  if (taps.length >= 2) {
    const avg = (taps[taps.length - 1] - taps[0]) / (taps.length - 1);
    setBpm(Math.round(60000 / avg), true);
  }
  ui.tap.animate([{ transform: 'scale(0.94)' }, { transform: 'scale(1)' }], { duration: 160, easing: 'ease-out' });
}
ui.tap.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  tap();
});
ui.tap.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    tap();
  }
});

ui.lock.addEventListener('click', () => sendCmd({ t: isLeader() ? 'unlock' : 'lock' }));

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, button, summary') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!$('#join').classList.contains('gone')) return;
  if (e.code === 'Space') {
    e.preventDefault();
    if (canControl()) ui.play.click();
  } else if (e.key === 't' || e.key === 'T') tap();
  else if (e.key === 'ArrowUp' || e.key === 'ArrowRight') setBpm(Math.floor(curBpm()) + (e.shiftKey ? 5 : 1));
  else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') setBpm(Math.ceil(curBpm()) - (e.shiftKey ? 5 : 1));
});

/* ------------------------------------------------------- device prefs */

const soundBtn = $('#soundBtn');
const volume = $('#volume');
const flashBtn = $('#flashBtn');

function renderSound() {
  const on = prefs.sound && audio.running();
  soundBtn.setAttribute('aria-pressed', String(on));
  $('#soundLabel').textContent = on ? 'Sound on' : audio.ctx?.state === 'suspended' && prefs.sound ? 'Tap to resume' : 'Sound off';
}

async function enableSound() {
  prefs.sound = true;
  try {
    await audio.start();
  } catch (err) {
    prefs.sound = false;
    toast('Audio is not available in this browser.');
  }
  audio.setVolume(prefs.volume);
  rescheduleFuture();
  renderSound();
  requestWakeLock();
}

soundBtn.addEventListener('click', async () => {
  if (prefs.sound && audio.running()) {
    prefs.sound = false;
    audio.setVolume(prefs.volume);
    renderSound();
  } else {
    await enableSound();
  }
});

volume.value = prefs.volume;
setRangeFill(volume);
volume.addEventListener('input', () => {
  prefs.volume = Number(volume.value);
  setRangeFill(volume);
  audio.setVolume(prefs.volume);
  savePrefs();
});

function bindSeg(root, key, parse = (v) => v) {
  const btns = [...root.querySelectorAll('button')];
  const render = () => btns.forEach((b) => b.setAttribute('aria-checked', String(parse(b.dataset.v) === prefs[key])));
  btns.forEach((b) =>
    b.addEventListener('click', () => {
      prefs[key] = parse(b.dataset.v);
      savePrefs();
      render();
      rescheduleFuture();
    }),
  );
  render();
}
bindSeg($('#voiceSeg'), 'voice');
bindSeg($('#subSeg'), 'sub', Number);

const renderFlash = () => flashBtn.setAttribute('aria-checked', String(prefs.flash));
flashBtn.addEventListener('click', () => {
  prefs.flash = !prefs.flash;
  savePrefs();
  renderFlash();
});
renderFlash();

const latOut = $('#latency');
const renderLatency = () => (latOut.textContent = `${prefs.latency > 0 ? '+' : ''}${prefs.latency} ms`);
document.querySelectorAll('[data-lat]').forEach((b) =>
  b.addEventListener('click', () => {
    prefs.latency = Math.max(-100, Math.min(500, prefs.latency + Number(b.dataset.lat)));
    savePrefs();
    renderLatency();
    rescheduleFuture();
  }),
);
renderLatency();

/* --------------------------------------------------------------- share */

$('#roomInput').value = ROOM;
$('#roomForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const r = $('#roomInput').value.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
  if (r && r !== ROOM) location.search = `?room=${r}`;
});
$('#newRoomBtn').addEventListener('click', () => {
  const words = ['amber', 'brisk', 'cedar', 'delta', 'ember', 'fable', 'gamma', 'harbor', 'indigo', 'jade', 'koi', 'lumen', 'mosaic', 'nova', 'onyx', 'pulse'];
  const r = `${words[(Math.random() * words.length) | 0]}-${((Math.random() * 900) | 0) + 100}`;
  location.search = `?room=${r}`;
});

async function setupShare() {
  let base = location.origin;
  if (/^(localhost|127\.|\[?::1\]?)/.test(location.hostname)) {
    try {
      const info = await (await fetch('/api/info')).json();
      if (info.lan?.length) base = `${location.protocol}//${info.lan[0]}:${location.port || info.port}`;
    } catch {}
  }
  const url = `${base}/?room=${ROOM}`;
  $('#shareUrl').textContent = url.replace(/^https?:\/\//, '');
  $('#shareUrl').title = url;
  $('#qr').src = `/qr.svg?data=${encodeURIComponent(url)}`;
  $('#qrLink').href = url;
  $('#copyBtn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied');
    } catch {
      const r = document.createRange();
      r.selectNodeContents($('#shareUrl'));
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      toast('Press ⌘C / Ctrl+C to copy');
    }
  });
}

/* ------------------------------------------------------------- status */

function fmtMs(v, digits = 2) {
  if (!Number.isFinite(v)) return '–';
  return `${v.toFixed(digits)} ms`;
}

function renderStatus() {
  const chip = $('#syncChip');
  const text = $('#syncText');
  const st = sync.stats;
  const bound = sync.boundAt();
  let level = 'wait';
  let label = 'Connecting';
  if (connected && !sync.ready) label = 'Syncing';
  else if (connected && sync.ready) {
    level = bound < 3 ? 'ok' : bound < 10 ? 'warn' : 'bad';
    label = `In sync ±${bound < 1 ? bound.toFixed(2) : bound.toFixed(1)} ms`;
  } else if (state) label = 'Reconnecting';
  chip.dataset.level = level;
  text.textContent = label;

  if (!el.details.open) return;
  // Offset relative to this device's own wall clock, which is what a human cares about.
  const off = sync.offsetAt(localNow()) - performance.timeOrigin;
  $('#stOffset').textContent = !sync.ready ? '–' : Math.abs(off) >= 1000 ? `${(off / 1000).toFixed(3)} s` : fmtMs(off, 3);
  $('#stRtt').textContent = fmtMs(st.minRtt);
  $('#stBound').textContent = Number.isFinite(bound) ? `±${bound.toFixed(2)} ms` : '–';
  $('#stSpread').textContent = fmtMs(st.spread, 3);
  $('#stDrift').textContent = sync.ready ? `${st.driftPpm.toFixed(1)} ppm` : '–';
  $('#stModel').textContent = sync.ready ? `${st.model} · ${st.samples}` : '–';
  $('#stAudio').textContent = audio.running() ? `${audio.method} · ${audio.ctx.sampleRate / 1000} kHz` : 'not started';
  $('#stOut').textContent = audio.running() ? fmtMs(audio.outLatencyMs, 1) : '–';
}
setInterval(renderStatus, 250);
$('#syncChip').addEventListener('click', () => {
  el.details.open = true;
  el.details.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

/* ---------------------------------------------------- lifecycle stuff */

let wakeLock = null;
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible' && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    }
  } catch {}
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    startBurst(); // the local clock may have paused while hidden
    requestWakeLock();
    if (prefs.sound && audio.ctx?.state === 'suspended') audio.ctx.resume().catch(() => {});
  }
});

/* --------------------------------------------------------------- join */

const join = $('#join');
$('#joinRoom').textContent = ROOM;
$('#joinSound').addEventListener('click', async () => {
  join.classList.add('gone');
  await enableSound();
});
$('#joinSilent').addEventListener('click', () => {
  join.classList.add('gone');
  requestWakeLock();
});

/* --------------------------------------------------------------- go */

document.title = ROOM === 'main' ? 'Lockstep' : `Lockstep · ${ROOM}`;
renderDots(4);
renderSound();
setupShare();
connect();
requestAnimationFrame(frame);

// Expose internals for debugging / automated checks.
window.lockstep = { sync, audio, get state() { return state; }, prefs };
