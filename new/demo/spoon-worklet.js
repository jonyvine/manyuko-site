// THE SPOON - browser version of the plugin's sound engine (a straight port of SpoonEngine.h + processBlock).
// It only ever changes volume: one gain per sample, the same for every channel.

const RELEASE_NOTES = [0.0625, 0.125, 1 / 6, 0.25, 0.375, 1 / 3, 0.5, 0.75, 2 / 3, 1, 1.5, 2];
const GRIDS = [0, 2, 1, 0.5, 0.25, 0.125, 0.0625, 2 / 3, 1 / 3, 1 / 6, 1 / 12, 1.5, 0.75, 0.375];
const RATES = [2, 1, 0.5, 0.25, 0.125, 0.0625, 2 / 3, 1 / 3, 1 / 6, 1 / 12, 3, 1.5, 0.75, 0.375];
// A newer Auto stretch cuts what it covers (same as the plugin).
function overlay(list, r) {
  const out = [], A = r.start, B = r.start + r.len;
  for (const o of list) {
    const oa = o.start, ob = o.start + o.len;
    if (ob <= A || oa >= B) { out.push(o); continue; }
    if (oa >= A && ob <= B) continue;
    if (oa < A && ob > B) { out.push({ start: oa, len: A - oa, rate: o.rate }); out.push({ start: B, len: ob - B, rate: o.rate }); continue; }
    if (oa < A) out.push({ start: oa, len: A - oa, rate: o.rate }); else out.push({ start: B, len: ob - B, rate: o.rate });
  }
  out.push(r); out.sort((x, y) => x.start - y.start); return out.slice(0, 512);
}
function blendText(m) { const ks = [...m.keys()].sort((a, b) => a - b); let out = "", i = 0; while (i < ks.length) { let j = i; const vs = []; while (j < ks.length && (j === i || ks[j] === ks[j - 1] + 1)) { vs.push(m.get(ks[j]).toFixed(3)); j++; } out += ks[i] + ":" + vs.join(",") + ";"; i = j; } return out; }
const MAX_TAPS = 4096;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function releaseNoteIndex(knobMs) {
  const n = Math.log(knobMs / 30) / Math.log(50);
  return clamp(Math.round(n * (RELEASE_NOTES.length - 1)), 0, RELEASE_NOTES.length - 1);
}
const pumpShape = x => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
function blendedRate(base, b) {
  if (b > 0) return base * Math.pow(0.0625 / base, b);
  if (b < 0) return base * Math.pow(2 / base, -b);
  return base;
}
function lockStart(beat, grid, bpm) {
  if (grid <= 0) return beat;
  const prev = Math.floor(beat / grid) * grid;
  return (beat - prev) < grid * 0.5 ? prev : prev + grid;   // nearest grid line
}
const lockLength = (held, grid) => (grid > 0 ? Math.max(grid, Math.round(held / grid) * grid) : Math.max(0.02, held));

class Envelope {
  constructor(sr) { this.sr = sr; this.s = { floor: 0.15, attack: 0.007, release: 0.25, pump: false }; this.reset(); this.set(this.s); }
  reset() { this.gain = 1; this.down = false; this.downSamples = 0; this.autoHold = 0; this.releasing = false; this.relStart = 1; this.relPos = 0; }
  coef(sec) { return Math.exp(-1 / (Math.max(0.0005, sec) * this.sr)); }
  set(s) {
    this.s = s;
    this.attackCoef = this.coef(s.attack);
    this.releaseCoef = this.coef(Math.max(0.005, s.release / 4));
    this.releaseLen = Math.max(1, s.release * this.sr);
    this.minHold = Math.max(1, Math.round(s.attack * 4 * this.sr));
  }
  hit(attack, hold) { this.autoAttackCoef = this.coef(attack); this.autoHold = Math.max(1, Math.round(Math.max(attack * 4, hold) * this.sr)); }
  next(held) {
    const floor = clamp(this.s.floor, 0.0001, 1);
    if (held && !this.down) { this.down = true; this.downSamples = 0; }
    const tapActive = held || (this.down && this.downSamples < this.minHold);
    if (tapActive || this.autoHold > 0) {
      const a = tapActive ? this.attackCoef : this.autoAttackCoef;
      this.gain = floor + (this.gain - floor) * a;
      if (tapActive) this.downSamples++;
      if (this.autoHold > 0) this.autoHold--;
      this.releasing = false;
      if (!held && this.downSamples >= this.minHold) this.down = false;
      return this.gain;
    }
    this.down = false;
    if (!this.releasing) { this.releasing = true; this.relStart = this.gain; this.relPos = 0; }
    if (this.s.pump) {
      this.gain = this.relStart + (1 - this.relStart) * pumpShape(this.relPos / this.releaseLen);
      if (this.relPos < this.releaseLen) this.relPos += 1;
    } else {
      this.gain = 1 + (this.gain - 1) * this.releaseCoef;
    }
    return this.gain;
  }
}

class SpoonProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.env = new Envelope(sampleRate);
    this.p = { howLong: 250, longUnit: 0, howDeep: 0.85, howSoft: 7, grid: 3, autoScoop: 0, autoRate: 1, speedBlender: 0, mode: 0, spoon: 0 };
    this.taps = [[], []];          // [pattern, song]: {start, len} in quarter notes
    this.autos = [[], []];         // recorded Auto stretches: {start, len, rate}
    this.blend = [new Map(), new Map()];   // Speed blender moves: step (1/32 beat) -> value
    this.autoWasActive = false; this.autoPrevRate = -1; this.autoWasBlending = false;
    this.recAuto = null; this.blendWriting = false; this.blendLast = -1; this.pend = null;
    this.poff = 0;                 // Pattern: the bar where its loop starts
    this.screenHeld = false; this.midiDown = 0; this.recording = false;
    this.tr = { playing: false, at: 0, ap: 0, bpm: 120 };
    this.wasPlaying = false; this.wasAutoOn = false; this.expected = 0; this.nextAuto = 0; this.lastAuto = -1e9;
    this.prevLive = false; this.prevTap = false; this.liveLocked = false; this.liveStart = 0; this.liveEnd = 0; this.recIndex = -1; this.recMode = 0; this.recStartAbs = 0;
    this.recVersion = 0; this.sentVersion = 0; this.level = 0; this.blocks = 0;
    this.port.onmessage = e => this.onMsg(e.data);
  }
  onMsg(m) {
    if (m.type === "param") this.p[m.id] = m.v;
    else if (m.type === "params") Object.assign(this.p, m.p);
    else if (m.type === "tap") this.screenHeld = !!m.on;
    else if (m.type === "midi") this.midiDown = m.on ? this.midiDown + 1 : Math.max(0, this.midiDown - 1);
    else if (m.type === "midiReset") this.midiDown = 0;
    else if (m.type === "rec") this.recording = !!m.on;
    else if (m.type === "transport") this.tr = m.tr;
    else if (m.type === "setAutos") { this.autos[m.mode] = m.autos.slice(0, 512); }
    else if (m.type === "setBlend") { this.blend[m.mode] = new Map(m.blend); this.blendWriting = false; }
    else if (m.type === "setTaps") { this.taps[m.mode] = m.taps.slice(0, MAX_TAPS); this.recIndex = -1; if (typeof m.poff === "number") this.poff = m.poff; }
  }
  process(inputs, outputs) {
    const input = inputs[0], output = outputs[0];
    const n = output[0] ? output[0].length : 128;
    const p = this.p, tr = this.tr, sr = sampleRate;
    const bpm = Math.max(20, tr.bpm);
    const ppq = tr.ap + (currentTime - tr.at) * bpm / 60;
    const playing = tr.playing && ppq >= 0;
    const loop = 16;

    // input level, for the lane's picture
    let sum = 0, cnt = 0;
    for (const ch of input) for (let i = 0; i < ch.length; i++) { sum += ch[i] * ch[i]; cnt++; }
    this.level = this.level * 0.7 + Math.sqrt(sum / Math.max(1, cnt)) * 0.3;

    const softSec = p.howSoft / 1000;
    const release = p.longUnit < 0.5 ? p.howLong / 1000 : RELEASE_NOTES[releaseNoteIndex(p.howLong)] * 60 / bpm;
    this.env.set({ floor: 1 - p.howDeep, attack: softSec, release, pump: p.longUnit >= 0.5 });

    const liveAuto = p.autoScoop >= 0.5, paramRate = clamp(Math.round(p.autoRate), 0, RATES.length - 1);
    const liveBlend = p.speedBlender || 0, userBlending = Math.abs(liveBlend) > 0.001;
    const bps = bpm / 60 / sr;
    const jumped = !this.wasPlaying || Math.abs(ppq - this.expected) > bps * 4 + 1e-6;
    this.wasPlaying = playing; this.expected = ppq + n * bps;

    const mode = p.mode >= 0.5 ? 1 : 0;
    const grid = GRIDS[clamp(Math.round(p.grid), 0, GRIDS.length - 1)];
    const taps = this.taps[mode];
    const cands = [];
    if (playing) {
      const p0 = ppq, p1 = ppq + n * bps;
      let a = (p0 - this.poff) % loop; if (a < 0) a += loop;
      const offset = p0 - a;
      for (const t of taps) {
        if (mode === 1) { if (t.start < p1 && t.start + t.len > p0) cands.push(t); }
        else for (let k = -1; k <= 1; k++) { const s0 = offset + t.start + k * loop; if (s0 < p1 && s0 + t.len > p0) cands.push({ start: s0, len: t.len }); }
      }
    }
    const canRecord = playing && this.recording;
    const lanePos = beat => mode === 1 ? beat : ((((beat - this.poff) % loop) + loop) % loop);
    const autos = this.autos[mode], bt = this.blend[mode];
    const regs = [];
    if (playing) {
      const p0 = ppq, p1 = ppq + n * bps;
      let a = (p0 - this.poff) % loop; if (a < 0) a += loop;
      const offset = p0 - a;
      for (const r of autos) {
        if (mode === 1) { if (r.start < p1 && r.start + r.len > p0) regs.push([r.start, r.start + r.len, r.rate]); }
        else for (let k = -1; k <= 1; k++) { const s0 = offset + r.start + k * loop; if (s0 < p1 && s0 + r.len > p0) regs.push([s0, s0 + Math.min(r.len, loop), r.rate]); }
      }
    }
    let blendNow = liveBlend;
    if (playing && !userBlending) { const v = bt.get(Math.floor(lanePos(ppq) * 32 + 1e-9)); if (v !== undefined) blendNow = v; }
    // record the Speed blender
    if (canRecord && userBlending) {
      const i1 = Math.floor((ppq + n * bps) * 32);
      const i0 = this.blendWriting && this.blendLast >= 0 && i1 - this.blendLast < 64 ? this.blendLast + 1 : Math.floor(ppq * 32);
      for (let i = i0; i <= i1; i++) { let idx = Math.floor(lanePos(i / 32 + 1e-9) * 32 + 1e-9); if (mode === 0) idx = ((idx % (loop * 32)) + loop * 32) % (loop * 32); bt.set(idx, Math.round(liveBlend * 1000) / 1000); }
      this.blendLast = i1; this.blendWriting = true; this.recVersion++;
    } else if (this.blendWriting) {
      if (canRecord) bt.set(Math.floor(lanePos(ppq) * 32 + 1e-9), 0);
      this.blendWriting = false; this.blendLast = -1; this.recVersion++;
    }
    // record Auto stretches
    {
      const g = grid;
      const close = endBeat => {
        const R = this.recAuto; const len = Math.max(g > 0 ? g : 0.05, g > 0 ? lockLength(endBeat - R.startAbs, g) : endBeat - R.startAbs);
        const r = { rate: R.rate, start: R.mode === 1 ? R.startAbs : ((((R.startAbs - this.poff) % loop) + loop) % loop), len: R.mode === 1 ? len : Math.min(len, loop) };
        this.autos[R.mode] = overlay(this.autos[R.mode], r);
        this.recAuto = null; this.pend = null; this.recVersion++;
      };
      if (this.recAuto && (!liveAuto || !canRecord || this.recAuto.mode !== mode || paramRate !== this.recAuto.rate))
        close(playing ? ppq : this.recAuto.startAbs + (this.pend ? this.pend.len : 0));
      if (!this.recAuto && canRecord && liveAuto) {
        const st = g > 0 ? lockStart(ppq, g, bpm) : ppq;
        if (mode === 0 && taps.length === 0 && autos.length === 0) { const bar = loop / 4; this.poff = Math.floor(st / bar + 1e-9) * bar; }
        this.recAuto = { startAbs: st, rate: paramRate, mode };
      }
      if (this.recAuto) {
        let st = this.recAuto.startAbs; if (this.recAuto.mode === 0) { st = (st - this.poff) % loop; if (st < 0) st += loop; }
        this.pend = { start: st, len: Math.max(0, ppq - this.recAuto.startAbs), rate: this.recAuto.rate, mode: this.recAuto.mode };
      }
    }
    if (this.recIndex >= 0 && (!playing || this.recMode !== mode)) { this.recIndex = -1; this.recVersion++; }

    for (let i = 0; i < n; i++) {
      const beatNow = ppq + i * bps;
      {
        let rr = -1; for (const r of regs) if (beatNow >= r[0] && beatNow < r[1]) { rr = r[2]; break; }
        const active = playing && (liveAuto || rr >= 0);
        if (active) {
          const rateIdx = (liveAuto && (canRecord || rr < 0)) ? paramRate : rr;
          const effRate = blendedRate(RATES[rateIdx], blendNow);
          const blending = Math.abs(blendNow) > 0.001, released = this.autoWasBlending && !blending;
          this.autoWasBlending = blending;
          if (!this.autoWasActive || rateIdx !== this.autoPrevRate || released || (i === 0 && jumped)) { this.nextAuto = Math.ceil(beatNow / effRate - 1e-9) * effRate; this.lastAuto = this.nextAuto - effRate; }
          else { const want = Math.max(beatNow, this.lastAuto + effRate); if (want < this.nextAuto) this.nextAuto = want; }
          if (beatNow >= this.nextAuto - 1e-9) { this.env.hit(Math.min(softSec, effRate * 60 / bpm / 10), effRate * 60 / bpm * 0.5); this.lastAuto = this.nextAuto; this.nextAuto += effRate; }
          this.autoPrevRate = rateIdx;
        }
        this.autoWasActive = active;
      }
      const tapNow = this.screenHeld || this.midiDown > 0;
      const live = tapNow || p.spoon >= 0.5;
      // live taps follow the Grid while playing (Free or stopped = right away)
      if (tapNow && !this.prevTap) { this.liveLocked = playing && grid > 0; if (this.liveLocked) { this.liveStart = lockStart(beatNow, grid, bpm); this.liveEnd = 1e18; } }
      if (!tapNow && this.prevTap && this.liveLocked) this.liveEnd = this.liveStart + lockLength(Math.max(0, beatNow - this.liveStart), grid);
      if (this.liveLocked && (!playing || beatNow >= this.liveEnd)) this.liveLocked = false;
      this.prevTap = tapNow;
      const liveTapHeld = this.liveLocked ? (beatNow >= this.liveStart && beatNow < this.liveEnd) : tapNow;

      if (live && !this.prevLive && canRecord && taps.length < MAX_TAPS) {
        this.recStartAbs = lockStart(beatNow, grid, bpm);
        let start = this.recStartAbs;
        if (mode === 0) {
          if (taps.length === 0 && autos.length === 0) { const bar = loop / 4; this.poff = Math.floor(this.recStartAbs / bar + 1e-9) * bar; }
          start = (start - this.poff) % loop; if (start < 0) start += loop;
        }
        taps.push({ start, len: grid > 0 ? grid : 0.05 });
        this.recIndex = taps.length - 1; this.recMode = mode; this.recVersion++;
      }
      if (!live && this.recIndex >= 0 && this.recIndex < taps.length) {
        taps[this.recIndex].len = lockLength(beatNow - this.recStartAbs, grid);
        this.recIndex = -1; this.recVersion++;
      }
      this.prevLive = live;

      let tapHeld = false;
      for (const c of cands) if (beatNow >= c.start && beatNow < c.start + c.len) { tapHeld = true; break; }
      const g = this.env.next(liveTapHeld || p.spoon >= 0.5 || tapHeld);
      for (let ch = 0; ch < output.length; ch++) {
        const src = input[ch] || input[0];
        output[ch][i] = src ? src[i] * g : 0;
      }
    }

    if (++this.blocks % 5 === 0) {
      const msg = { type: "tick", g: this.env.gain, ppq, playing, level: this.level, poff: this.poff, rec: this.recording, pend: this.pend };
      if (this.recVersion !== this.sentVersion) {
        this.sentVersion = this.recVersion;
        const flat = l => { const o = []; for (const t of l) o.push(t.start, t.len); return o; };
        const flatA = l => { const o = []; for (const r of l) o.push(r.start, r.len, r.rate); return o; };
        msg.taps = { pattern: flat(this.taps[0]), song: flat(this.taps[1]), autosPattern: flatA(this.autos[0]), autosSong: flatA(this.autos[1]), blendPattern: blendText(this.blend[0]), blendSong: blendText(this.blend[1]) };
      }
      this.port.postMessage(msg);
    }
    return true;
  }
}
registerProcessor("the-spoon", SpoonProcessor);
