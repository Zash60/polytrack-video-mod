/*
 * Vídeo Frame a Frame v1.0.2 — mod PML p/ PolyTrack 0.6.3
 * Gera vídeo (MP4/WebM) de um replay com fps exato (30/60), sem depender
 * da velocidade de renderização: congela o relógio do jogo (rAF +
 * performance.now na main thread e no simulation worker realtime),
 * avança a reprodução (Watch) em passos fixos de 1000/fps ms, captura o
 * canvas a cada passo, compõe overlay (timer/input/velocidade/delta) e
 * codifica com WebCodecs + muxer próprio (sem CDN em runtime).
 * Replay principal + ghost opcional entram como "opponents" na
 * leaderboard (mesmos mixins do replayviewer, bundle web 0.6.3).
 * NUNCA envia nada ao leaderboard (uploads bloqueados abaixo).
 * Áudio real do jogo: tap no AudioContext (master reroteado), contexto
 * suspenso e liberado 1 passo de frame por vez p/ sync exato; trilha
 * AAC (MP4) ou Opus (WebM) via WebCodecs + muxer próprio.
 */
import { PolyMod, MixinType } from "https://cdn.polymodloader.com/pml/PolyModLoader/0.6.3/PolyTypes.js";

// ==PURE START== (lógica pura, testável em node)
const CH = ["up", "right", "down", "left", "reset"];

// replay inflado: 5 canais, count 3B LE + toggles delta 3B LE (1 frame = 1ms)
function decodeReplayBytes(raw) {
  let pos = 0;
  const u24 = () => {
    if (pos + 3 > raw.length) throw new Error("replay truncado");
    const v = raw[pos] | (raw[pos + 1] << 8) | (raw[pos + 2] << 16);
    pos += 3; return v;
  };
  const toggles = [];
  for (let c = 0; c < 5; c++) {
    const n = u24(), arr = [];
    let t = 0;
    for (let i = 0; i < n; i++) { t += u24(); arr.push(t); }
    toggles.push(arr);
  }
  return toggles;
}

// estado dos inputs no instante t (ms): canal ligado se nº de toggles <= t é ímpar
function inputsAt(toggles, t) {
  const out = {};
  for (let c = 0; c < 5; c++) {
    const a = toggles[c];
    let lo = 0, hi = a.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid] <= t) lo = mid + 1; else hi = mid; }
    out[CH[c]] = (lo % 2) === 1;
  }
  return out;
}

function fmtTime(ms) {
  ms = Math.max(0, Math.round(ms));
  const m = Math.floor(ms / 60000), s = Math.floor(ms / 1000) % 60, r = ms % 1000;
  return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0") + "." + String(r).padStart(3, "0");
}
function fmtDelta(ms) {
  const sign = ms < 0 ? "-" : "+";
  return sign + (Math.abs(ms) / 1000).toFixed(3);
}

// buffer de estado do carro (227B fixo, com padding no fim): carId u32,
// frames u24, speedKmh f32, flags, [finishFrames u24], nextCheckpoint u16,
// posição 3×f32, quaternion 4×f32, nº impulsos u8 + impulsos f32[],
// wheelContact presente (flags bits 3-6): 24B cada, suspensão/rodas
// 4×16B, steering f32, controls u8 (up/right/down/left/reset/brakeLight).
// O offset do steering/controls é VARIÁVEL (impulsos/contatos) — não é o
// fim do buffer.
function parseCarStateBuf(buf) {
  const u = new Uint8Array(buf);
  const dv = new DataView(buf);
  const finished = !!(u[11] & 2);
  const base = 14 + (finished ? 3 : 0);
  let o = base + 12 + 16;
  const nImp = u[o];
  o += 1 + 4 * nImp;
  for (let w = 0; w < 4; w++) if (u[11] & (8 << w)) o += 24;
  o += 64;
  return {
    carId: u[0] | (u[1] << 8) | (u[2] << 16) | (u[3] << 24),
    frames: u[4] | (u[5] << 8) | (u[6] << 16),
    speedKmh: dv.getFloat32(7, true),
    finished,
    finishFrames: finished ? (u[12] | (u[13] << 8) | (u[14] << 16)) : null,
    pos: [dv.getFloat32(base, true), dv.getFloat32(base + 4, true), dv.getFloat32(base + 8, true)],
    steering: o + 4 <= u.length ? dv.getFloat32(o, true) : 0,
    controls: o + 4 < u.length ? u[o + 4] : 0,
  };
}

// delta (ms) do principal vs ghost no instante t: procura o instante do
// ghost mais perto da posição do principal (trajetórias a cada 5ms).
// Negativo = principal à frente.
function deltaAt(mainPos, ghostPos, tMs) {
  if (!mainPos || !ghostPos) return null;
  const step = 5;
  const mi = Math.min(mainPos.length / 3 - 1, Math.max(0, Math.round(tMs / step)));
  const mx = mainPos[mi * 3], my = mainPos[mi * 3 + 1], mz = mainPos[mi * 3 + 2];
  if (!isFinite(mx + my + mz)) return null;
  const gMax = ghostPos.length / 3 - 1;
  const center = Math.min(gMax, Math.max(0, Math.round(tMs / step)));
  const win = 400; // ±2000ms
  let best = Infinity, bestI = center;
  for (let i = Math.max(0, center - win); i <= Math.min(gMax, center + win); i++) {
    const dx = ghostPos[i * 3] - mx, dy = ghostPos[i * 3 + 1] - my, dz = ghostPos[i * 3 + 2] - mz;
    const d = dx * dx + dy * dy + dz * dz;
    if (d < best) { best = d; bestI = i; }
  }
  return tMs - bestI * step;
}

// ---------- muxer MP4 mínimo (1 trilha de vídeo, fps constante) ----------
function muxMp4(samples, width, height, fps, avcC, audio) {
  // samples: [{data:Uint8Array, ptsUs, key}] em ordem de decode
  const timescale = fps * 1000, delta = 1000;
  const durUnits = samples.length * delta;
  const durMs = Math.round(samples.length * 1000 / fps);
  const u8 = (...a) => new Uint8Array(a.flat());
  const u16 = (v) => [(v >> 8) & 255, v & 255];
  const u32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  const str = (s) => [...s].map((c) => c.charCodeAt(0));
  const box = (type, ...parts) => {
    const body = concatBytes(parts.map((p) => (p instanceof Uint8Array ? p : u8(p))));
    const out = new Uint8Array(8 + body.length);
    out.set(u32(out.length), 0); out.set(str(type), 4); out.set(body, 8);
    return out;
  };
  const full = (type, version, flags, ...parts) =>
    box(type, u8([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts);
  const matrix = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];
  const ftyp = box("ftyp", str("isom"), u32(512), str("isom"), str("iso2"), str("avc1"), str("mp41"));
  const mdatHeader = 8;
  const firstSampleOffset = ftyp.length + mdatHeader;
  const videoBytes = samples.reduce((n, x) => n + x.data.length, 0);
  const mdat = box("mdat", concatBytes([
    ...samples.map((x) => x.data),
    ...(audio ? audio.samples.map((x) => x.data) : []),
  ]));
  const mvhd = full("mvhd", 0, 0, u32(0), u32(0), u32(1000), u32(durMs),
    u32(0x00010000), u16(0x0100), u16(0), u32(0), u32(0),
    ...matrix.map(u32), u32(0), u32(0), u32(0), u32(0), u32(0), u32(0), u32(audio ? 3 : 2));
  const tkhd = full("tkhd", 0, 7, u32(0), u32(0), u32(1), u32(0), u32(durMs),
    u32(0), u32(0), u16(0), u16(0), u16(0), u16(0), ...matrix.map(u32),
    u32(width << 16), u32(height << 16));
  const mdhd = full("mdhd", 0, 0, u32(0), u32(0), u32(timescale), u32(durUnits), u16(0x55c4), u16(0));
  const hdlr = full("hdlr", 0, 0, u32(0), str("vide"), u32(0), u32(0), u32(0), str("VideoHandler\0"));
  const vmhd = full("vmhd", 0, 1, u16(0), u16(0), u16(0), u16(0));
  const dref = full("dref", 0, 0, u32(1), full("url ", 0, 1));
  const dinf = box("dinf", dref);
  const avc1 = box("avc1",
    u8([0, 0, 0, 0, 0, 0, 0, 1]), u16(0), u16(0), u32(0), u32(0), u32(0),
    u16(width), u16(height), u32(0x00480000), u32(0x00480000), u32(0), u16(1),
    u8(new Array(32).fill(0)), u16(0x0018), u16(0xffff),
    box("avcC", avcC));
  const stsd = full("stsd", 0, 0, u32(1), avc1);
  const stts = full("stts", 0, 0, u32(1), u32(samples.length), u32(delta));
  // ctts só se houver B-frames (pts != dts)
  const frameDurUs = 1e6 / fps;
  const offsets = samples.map((s, i) => Math.round((s.ptsUs - i * frameDurUs) * timescale / 1e6));
  let ctts = null;
  if (offsets.some((o) => o !== 0)) {
    const entries = [];
    for (const o of offsets) {
      if (entries.length && entries[entries.length - 1][1] === o) entries[entries.length - 1][0]++;
      else entries.push([1, o]);
    }
    ctts = full("ctts", 0, 0, u32(entries.length), ...entries.flatMap(([c, o]) => [u32(c), u32(o)]));
  }
  const keys = samples.map((s, i) => (s.key ? i + 1 : 0)).filter(Boolean);
  const stss = full("stss", 0, 0, u32(keys.length), ...keys.map(u32));
  const stsc = full("stsc", 0, 0, u32(1), u32(1), u32(samples.length), u32(1));
  const stsz = full("stsz", 0, 0, u32(0), u32(samples.length), ...samples.map((s) => u32(s.data.length)));
  const stco = full("stco", 0, 0, u32(1), u32(firstSampleOffset));
  const stbl = box("stbl", stsd, stts, ...(ctts ? [ctts] : []), stss, stsc, stsz, stco);
  const minf = box("minf", vmhd, dinf, stbl);
  const mdia = box("mdia", mdhd, hdlr, minf);
  const trak = box("trak", tkhd, mdia);
  let aTrak = null;
  if (audio && audio.samples.length) {
    const sr = audio.sampleRate, ch = audio.channels;
    const aDurMs = Math.round(audio.totalSamples * 1000 / sr);
    const descLen = (n) => { const o = []; let x = n; do { o.unshift(x & 127); x >>= 7; } while (x); for (let i = 0; i < o.length - 1; i++) o[i] |= 128; return o; };
    const descr = (tag, body) => u8([tag, ...descLen(body.length), ...body]);
    const asc = [...audio.description];
    const esdsBody = [
      ...descr(3, [0, 2, 0,
        ...descr(4, [0x40, 0x15, 0, 0, 0, ...u32(128000), ...u32(128000),
          ...descr(5, asc)]),
        ...descr(6, [2])]),
    ];
    const esds = full("esds", 0, 0, u8(esdsBody));
    const mp4a = audio.codec === "sowt"
      ? box("sowt",
          u8([0, 0, 0, 0, 0, 0, 0, 1]), u8(new Array(8).fill(0)),
          u16(ch), u16(16), u16(0), u16(0), u32(sr << 16))
      : box("mp4a",
          u8([0, 0, 0, 0, 0, 0, 0, 1]), u8(new Array(8).fill(0)),
          u16(ch), u16(16), u16(0), u16(0), u32(sr << 16), esds);
    const aStsd = full("stsd", 0, 0, u32(1), mp4a);
    const aStts = full("stts", 0, 0, u32(1), u32(audio.samples.length), u32(audio.frameSamples));
    const aStsc = full("stsc", 0, 0, u32(1), u32(1), u32(audio.samples.length), u32(1));
    const aStsz = full("stsz", 0, 0, u32(0), u32(audio.samples.length),
      ...audio.samples.map((x) => u32(x.data.length)));
    const aStco = full("stco", 0, 0, u32(1), u32(firstSampleOffset + videoBytes));
    const aStbl = box("stbl", aStsd, aStts, aStsc, aStsz, aStco);
    const aMinf = box("minf", full("smhd", 0, 0, u16(0), u16(0)), dinf, aStbl);
    const aMdia = box("mdia",
      full("mdhd", 0, 0, u32(0), u32(0), u32(sr), u32(audio.totalSamples), u16(0x55c4), u16(0)),
      full("hdlr", 0, 0, u32(0), str("soun"), u32(0), u32(0), u32(0), str("SoundHandler\0")),
      aMinf);
    const aTkhd = full("tkhd", 0, 7, u32(0), u32(0), u32(2), u32(0), u32(aDurMs),
      u32(0), u32(0), u16(0), u16(1), u16(0x0100), u16(0), ...matrix.map(u32), u32(0), u32(0));
    aTrak = box("trak", aTkhd, aMdia);
  }
  const moov = box("moov", mvhd, trak, ...(aTrak ? [aTrak] : []));
  return concatBytes([ftyp, mdat, moov]);
}
function concatBytes(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const out = new Uint8Array(n); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---------- muxer WebM mínimo (VP8/VP9, fps constante) ----------
function muxWebm(samples, width, height, fps, codecId, codecPrivate, audio) {
  const enc = new TextEncoder();
  const vint = (v, len) => { // tamanho EBML (sem overflow bitwise)
    if (len == null) { len = 1; while (v >= Math.pow(2, 7 * len) - 1) len++; }
    const out = new Uint8Array(len);
    let x = v;
    for (let i = len - 1; i >= 0; i--) { out[i] = x % 256; x = Math.floor(x / 256); }
    out[0] |= 1 << (8 - len); // bit marcador
    return out;
  };
  const idBytes = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
  const el = (id, data) => concatBytes([idBytes(id), vint(data.length), data]);
  const uintEl = (id, v) => {
    const bytes = [];
    let x = v;
    do { bytes.unshift(x & 255); x = Math.floor(x / 256); } while (x > 0);
    return el(id, new Uint8Array(bytes));
  };
  const float64El = (id, v) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v, false);
    return el(id, b);
  };
  const strEl = (id, s) => el(id, enc.encode(s));
  const header = el("1A45DFA3", concatBytes([
    uintEl("4286", 1), uintEl("42F7", 1), uintEl("42F2", 4), uintEl("42F3", 8),
    strEl("4282", "webm"), uintEl("4287", 2), uintEl("4285", 2),
  ]));
  const durMs = samples.length * 1000 / fps;
  const info = el("1549A966", concatBytes([
    uintEl("2AD7B1", 1000000), strEl("4D80", "vidmod"), strEl("5741", "vidmod"),
    float64El("4489", durMs),
  ]));
  const video = el("E0", concatBytes([
    uintEl("B0", width), uintEl("BA", height),
  ]));
  const trackEntry = el("AE", concatBytes([
    uintEl("D7", 1), uintEl("73C5", 1), uintEl("83", 1), uintEl("B9", 1), uintEl("88", 1),
    strEl("86", codecId),
    ...(codecPrivate && codecPrivate.length ? [el("63A2", codecPrivate)] : []),
    uintEl("23E383", Math.round(1e9 / fps)),
    video,
  ]));
  let audioEntry = null;
  if (audio && audio.samples.length) {
    const audioEl = el("E1", concatBytes([
      float64El("B5", audio.sampleRate), uintEl("9F", audio.channels),
    ]));
    audioEntry = el("AE", concatBytes([
      uintEl("D7", 2), uintEl("73C5", 2), uintEl("83", 2), uintEl("B9", 1), uintEl("88", 1),
      strEl("86", audio.codecId),
      ...(audio.description && audio.description.length ? [el("63A2", audio.description)] : []),
      audioEl,
    ]));
  }
  const tracks = el("1654AE6B", concatBytes([trackEntry, ...(audioEntry ? [audioEntry] : [])]));
  const clusters = [];
  let clusterStart = 0, blocks = [];
  const flushCluster = () => {
    if (!blocks.length) return;
    clusters.push(el("1F43B675", concatBytes([uintEl("E7", clusterStart), ...blocks])));
    blocks = [];
  };
  const allBlocks = samples.map((s) => ({ tMs: Math.round(s.ptsUs / 1000), track: 0x81, key: s.key, data: s.data }));
  if (audio) for (const s of audio.samples)
    allBlocks.push({ tMs: Math.round(s.ptsUs / 1000), track: 0x82, key: true, data: s.data });
  allBlocks.sort((a, b) => a.tMs - b.tMs || a.track - b.track);
  for (const s of allBlocks) {
    const tMs = s.tMs;
    if (tMs - clusterStart >= 4000 && blocks.length) { flushCluster(); clusterStart = tMs; }
    if (!blocks.length) clusterStart = tMs;
    const rel = tMs - clusterStart;
    const head = new Uint8Array([s.track, (rel >> 8) & 255, rel & 255, s.key ? 0x80 : 0x00]);
    blocks.push(el("A3", concatBytes([head, s.data])));
  }
  flushCluster();
  const segmentBody = concatBytes([info, tracks, ...clusters]);
  // Segment com tamanho conhecido (arquivo já está todo em memória)
  const segment = concatBytes([idBytes("18538067"), vint(segmentBody.length, 8), segmentBody]);
  return concatBytes([header, segment]);
}
// ==PURE END==

// ---- browser: zlib / base64url ----
async function streamBytes(bytes, stream) {
  const buf = await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer();
  return new Uint8Array(buf);
}
const inflate = (b) => streamBytes(b, new DecompressionStream("deflate"));
const b64urlToBytes = (s) => {
  s = s.trim().replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const decodeReplay = async (code) => decodeReplayBytes(await inflate(b64urlToBytes(code)));

// Segurança: nada deste mod vai ao leaderboard (bloqueia upload do jogo).
function blockLeaderboardUploads() {
  if (window.__vidmodBlocked) return;
  window.__vidmodBlocked = true;
  const blocked = (m, u) => String(m || "GET").toUpperCase() !== "GET" &&
    /kodub\.com\/.*(leaderboard|verifyRecordings)/i.test(String(u));
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u, ...rest) {
    if (blocked(m, u)) u = "data:text/plain,blocked-by-vidmod";
    return open.call(this, m, u, ...rest);
  };
  const of = window.fetch;
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input?.url;
    const method = init?.method || (typeof input !== "string" ? input?.method : "GET");
    if (blocked(method, url)) return Promise.reject(new Error("upload bloqueado pelo Vídeo Frame a Frame"));
    return of(input, init);
  };
}

// ---- relógio virtual (main thread) ----
// Instalado no init (antes do jogo carregar), passthrough quando não
// está gerando. Ao gerar: rAF enfileira, performance.now/Date.now
// congelam e só avançam nos passos que o mod manda — o loop do jogo
// (three.js setAnimationLoop, dt = timestamp do rAF) anda exatamente
// 1000/fps ms por frame de vídeo, independente do render real.
const realNow = performance.now.bind(performance);
const realDateNow = Date.now.bind(Date);
const realRaf = window.requestAnimationFrame.bind(window);
const realCancelRaf = window.cancelAnimationFrame.bind(window);
const realSetTimeout = window.setTimeout.bind(window);
const sleepReal = (ms) => new Promise((r) => realSetTimeout(r, ms));
const clock = { frozen: false, virtual: 0, queue: [], nextId: 1 };
function installClock() {
  if (window.__vidmodClock) return;
  window.__vidmodClock = true;
  try {
    performance.now = () => (clock.frozen ? clock.virtual : realNow());
  } catch (e) { console.warn("vidmod: performance.now não substituível", e); }
  try {
    Date.now = () => (clock.frozen ? Math.round(clock.virtualDate) : realDateNow());
  } catch (e) { /* best-effort */ }
  window.requestAnimationFrame = (cb) => {
    if (!clock.frozen) return realRaf(cb);
    const id = clock.nextId++;
    clock.queue.push([id, cb]);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    const i = clock.queue.findIndex((q) => q[0] === id);
    if (i >= 0) clock.queue.splice(i, 1);
    else realCancelRaf(id);
  };
  // fallback opt-in: se a captura vier preta (sem preserveDrawingBuffer
  // e captura síncrona falhar), o mod liga esta flag e pede recarregar.
  try {
    if (localStorage.getItem("vidmod_preserve") === "1") {
      const orig = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, attrs) {
        if ((type === "webgl" || type === "webgl2") && this.id === "screen")
          attrs = { ...(attrs || {}), preserveDrawingBuffer: true };
        return orig.call(this, type, attrs);
      };
    }
  } catch (e) { /* best-effort */ }
}
function freezeClock() {
  clock.virtual = realNow();
  clock.virtualDate = realDateNow();
  clock.frozen = true;
}
function flushRaf(advanceMs) {
  clock.virtual += advanceMs;
  clock.virtualDate += advanceMs;
  const q = clock.queue;
  clock.queue = [];
  for (const [, cb] of q) {
    try { cb(clock.virtual); } catch (e) { console.error("vidmod rAF cb", e); }
  }
}
function resumeClock() {
  clock.frozen = false;
  const q = clock.queue;
  clock.queue = [];
  for (const [, cb] of q) realRaf(cb);
}

// ---- simulation worker: captura + relógio virtual no worker ----
// Mesmo truque do TAS+BF (reescreve o blob do sim worker, sem token
// minificado): prepend de um relógio virtual controlável por mensagem
// 998. Só congelamos workers realtime do jogo; o worker de preload do
// ghost (não-realtime) e o nosso worker de medição seguem normais.
const captured = {
  init: null, trackSave: null, mountainVertices: null, mountainOffset: null,
  realtimeWorkers: [], simUrl: null,
};
const ownWorkers = new WeakSet();
const WORKER_SNIPPET = "(()=>{let mode='normal',br=performance.now(),bv=br,rafQ=[],rafId=1;" +
  "const real=performance.now.bind(performance);" +
  "performance.now=()=>mode==='frozen'?bv:bv+(real()-br);" +
  "const realRaf=self.requestAnimationFrame?self.requestAnimationFrame.bind(self):null;" +
  "const realCancel=self.cancelAnimationFrame?self.cancelAnimationFrame.bind(self):null;" +
  "self.requestAnimationFrame=(cb)=>{if(mode==='frozen'){const id=rafId++;rafQ.push([id,cb]);return id;}" +
  "if(realRaf)return realRaf(cb);return setTimeout(()=>cb(performance.now()),16);};" +
  "self.cancelAnimationFrame=(id)=>{rafQ=rafQ.filter(q=>q[0]!==id);if(realCancel)try{realCancel(id)}catch(e){}};" +
  "const lis=(e)=>{const d=e&&e.data;if(!d||d.messageType!==998)return;" +
  "if(d.vidCmd==='freeze'){bv=performance.now();mode='frozen';}" +
  "else if(d.vidCmd==='advance'&&mode==='frozen'){bv+=d.ms;const q=rafQ;rafQ=[];" +
  "for(const[,cb]of q){try{cb(bv)}catch(err){}}}" +
  "else if(d.vidCmd==='resume'){br=real();mode='normal';const q=rafQ;rafQ=[];" +
  "for(const[,cb]of q)self.requestAnimationFrame(cb);}};" +
  "if(typeof addEventListener==='function')addEventListener('message',lis);})();";
const patchedUrlCache = new Map();
function patchedSimUrl(url) {
  try {
    if (typeof url !== "string") return url;
    if (!url.startsWith("blob:") && !url.includes("simulation_worker")) return url;
    if (patchedUrlCache.has(url)) return patchedUrlCache.get(url);
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url, false);
    xhr.send();
    const src = xhr.responseText;
    const looksSim = src && src.length > 10000 &&
      (/onmessage\s*=/.test(src) || src.includes("PolyTrackPhysics"));
    if (!looksSim || src.includes("vidmod-clock")) return url;
    const patched = URL.createObjectURL(new Blob(
      ["/*vidmod-clock*/" + WORKER_SNIPPET + "\n" + src],
      { type: "text/javascript" }));
    patchedUrlCache.set(url, patched);
    return patched;
  } catch (e) {
    console.warn("vidmod: relógio do worker indisponível neste bundle, seguindo sem", e);
    return url;
  }
}
function hookWorkers() {
  if (window.__vidmodWorkerHook) return;
  window.__vidmodWorkerHook = true;
  const OrigWorker = window.Worker;
  window.Worker = function (url, opts) {
    const patched = patchedSimUrl(url);
    const w = new OrigWorker(patched, opts);
    if (typeof url === "string" && (url.includes("simulation_worker") || patched !== url))
      captured.simUrl = patched;
    const origPost = w.postMessage.bind(w);
    w.postMessage = (msg, ...rest) => {
      try {
        if (!ownWorkers.has(w) && msg && typeof msg === "object") {
          if (msg.messageType === 0 && msg.trackParts) {
            captured.init = structuredClone(msg);
            if (msg.isRealtime && !captured.realtimeWorkers.includes(w))
              captured.realtimeWorkers.push(w);
          } else if ((msg.messageType === 3 || msg.messageType === 1) && msg.trackData) {
            captured.trackSave = msg.trackData;
            if (msg.mountainVertices) captured.mountainVertices = structuredClone(msg.mountainVertices);
            if (msg.mountainOffset) captured.mountainOffset = { ...msg.mountainOffset };
          }
        }
      } catch (e) { /* captura é best-effort */ }
      return origPost(msg, ...rest);
    };
    return w;
  };
  window.Worker.prototype = OrigWorker.prototype;
}
function workerCmd(cmd, ms) {
  for (const w of captured.realtimeWorkers) {
    try { w.postMessage({ messageType: 998, vidCmd: cmd, ms }); } catch (e) {}
  }
}

// ---- medição na física (worker próprio não-realtime) ----
// Roda o replay na física real p/ overlay: finish exato, velocidade,
// steering, inputs e trajetória (delta vs ghost). Mesmo protocolo do
// TAS+BF: Init capturado + CreateCar + StartCar(target).
function evalReplay(pml, code, targetFrames) {
  return new Promise((resolve, reject) => {
    if (!captured.init || !captured.trackSave)
      return reject(new Error("sim não capturado — abra a pista no jogo primeiro"));
    let simUrl = null;
    try { simUrl = pml?.getSimURL?.(); } catch (e) { /* usa capturado */ }
    simUrl = simUrl || captured.simUrl;
    if (!simUrl) return reject(new Error("getSimURL indisponível nesta versão do PML"));
    const w = new Worker(simUrl);
    ownWorkers.add(w);
    const carId = 777001;
    const speed = [], steer = [], ctrl = [];
    const pos = new Float32Array(Math.ceil(targetFrames / 5 + 2) * 3).fill(NaN);
    let finish = null, maxSteer = 0, done = false;
    const finish_ = (err) => {
      if (done) return;
      done = true;
      try { w.terminate(); } catch (e) {}
      if (err) reject(err);
      else resolve({ finish, speed, steer, ctrl, pos, maxSteer });
    };
    const timer = realSetTimeout(() => finish_(new Error("medição na física demorou demais")), 60000);
    w.addEventListener("message", (e) => {
      const m = e.data;
      if (!m || m.messageType !== 10 || !m.carStateBuffers) return;
      for (const buf of m.carStateBuffers) {
        const st = parseCarStateBuf(buf);
        if (st.carId !== carId) continue;
        speed[st.frames] = st.speedKmh;
        steer[st.frames] = st.steering;
        ctrl[st.frames] = st.controls;
        if (Math.abs(st.steering) > maxSteer) maxSteer = Math.abs(st.steering);
        if (st.frames % 5 === 0) {
          const i = (st.frames / 5) * 3;
          if (i + 2 < pos.length) { pos[i] = st.pos[0]; pos[i + 1] = st.pos[1]; pos[i + 2] = st.pos[2]; }
        }
        if (st.finished && finish == null) finish = st.finishFrames;
        if (st.frames >= targetFrames) { clearTimeout(timer); finish_(null); return; }
      }
    });
    w.addEventListener("error", (e) => { clearTimeout(timer); finish_(new Error("sim: " + e.message)); });
    const init = structuredClone(captured.init);
    init.isRealtime = false;
    w.postMessage(init);
    w.postMessage({
      messageType: 3, carId, trackData: captured.trackSave, carRecording: code,
      mountainVertices: captured.mountainVertices || new Float32Array(0),
      mountainOffset: captured.mountainOffset || { x: 0, y: 0, z: 0 },
    });
    w.postMessage({ messageType: 5, carId, targetSimulationTimeFrames: targetFrames });
  });
}


// ---- áudio real do jogo: tap no AudioContext ----
// O jogo usa WebAudio (engine/skid/collision/...). Interceptamos a
// criação do AudioContext e todo connect() p/ ctx.destination é
// reroteado p/ um master nosso: master -> muteGain -> destination
// (audível normal) e master -> AudioWorklet tap (captura PCM).
// Na geração o contexto fica SUSPENSO e só é liberado 1 passo de
// frame (1000/fps ms) por frame de vídeo, depois dos parâmetros de
// áudio daquele frame já atualizados pelo rAF virtual: o PCM sai
// sincronizado com o vídeo mesmo gerando mais lento que tempo real,
// e o muteGain silencia os alto-falantes durante a geração.
const audioTap = { ctxs: [], perCtx: new Map(), internal: new WeakSet(),
  capturing: false, chunks: [], ctx: null, startFrame: 0 };
const WORKLET_SRC = "class VidTap extends AudioWorkletProcessor{" +
  "process(inputs){const inp=inputs[0];if(inp&&inp.length){" +
  "const l=inp[0].slice();const r=(inp[1]||inp[0]).slice();" +
  "this.port.postMessage({frame:currentFrame,l,r},[l.buffer,r.buffer]);}return true;}}" +
  "registerProcessor('vidmod-tap',VidTap);";
function ensureAudioMaster(ctx) {
  let rec = audioTap.perCtx.get(ctx);
  if (rec) return rec;
  rec = { ctx, ready: false, error: null };
  audioTap.perCtx.set(ctx, rec);
  try {
    const master = ctx.createGain();
    const mute = ctx.createGain();
    audioTap.internal.add(master); audioTap.internal.add(mute);
    const origConnect = AudioNode.prototype.connect;
    origConnect.call(master, mute);
    origConnect.call(mute, ctx.destination);
    rec.master = master; rec.mute = mute;
    if (!ctx.audioWorklet) throw new Error("sem AudioWorklet");
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: "text/javascript" }));
    ctx.audioWorklet.addModule(url).then(() => {
      const node = new AudioWorkletNode(ctx, "vidmod-tap",
        { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
      const sink = ctx.createGain(); sink.gain.value = 0;
      audioTap.internal.add(node); audioTap.internal.add(sink);
      node.port.onmessage = (e) => {
        if (audioTap.capturing && audioTap.ctx === ctx) audioTap.chunks.push(e.data);
      };
      origConnect.call(master, node);
      origConnect.call(node, sink);
      origConnect.call(sink, ctx.destination);
      rec.worklet = node; rec.ready = true;
    }).catch((e) => { console.warn("vidmod audio worklet, fallback", e);
      scriptProcessorTap(ctx, rec, e); });
  } catch (e) {
    scriptProcessorTap(ctx, rec, e);
  }
  return rec;
}
function scriptProcessorTap(ctx, rec, cause) {
    // fallback sem AudioWorklet (contexto não-seguro/WebView antiga):
    // ScriptProcessorNode como tap (quantum maior, sync por playbackTime)
    try {
      if (!rec.master) throw e;
      const sp = ctx.createScriptProcessor(1024, 2, 2);
      const sink = ctx.createGain(); sink.gain.value = 0;
      audioTap.internal.add(sp); audioTap.internal.add(sink);
      sp.onaudioprocess = (ev) => {
        if (!(audioTap.capturing && audioTap.ctx === ctx)) return;
        const inp = ev.inputBuffer;
        audioTap.chunks.push({
          frame: Math.round(ev.playbackTime * ctx.sampleRate) - inp.length,
          l: inp.getChannelData(0).slice(),
          r: inp.numberOfChannels > 1 ? inp.getChannelData(1).slice()
                                     : inp.getChannelData(0).slice(),
        });
      };
      const origConnect = AudioNode.prototype.connect;
      origConnect.call(rec.master, sp);
      origConnect.call(sp, sink);
      origConnect.call(sink, ctx.destination);
      rec.worklet = sp; rec.ready = true; rec.fallback = "scriptprocessor";
    } catch (e2) { rec.error = e2; console.warn("vidmod audio master", e2); }
}
function installAudioTap() {
  if (window.__vidmodAudio) return;
  window.__vidmodAudio = true;
  const OrigAC = window.AudioContext || window.webkitAudioContext;
  if (!OrigAC) return;
  function WrappedAC(...args) {
    const ctx = new OrigAC(...args);
    audioTap.ctxs.push(ctx);
    ensureAudioMaster(ctx);
    return ctx;
  }
  WrappedAC.prototype = OrigAC.prototype;
  try { window.AudioContext = WrappedAC; } catch (e) {}
  try { if (window.webkitAudioContext) window.webkitAudioContext = WrappedAC; } catch (e) {}
  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest, ...rest) {
    try {
      if (dest && dest.context && !audioTap.ctxs.includes(dest.context))
        audioTap.ctxs.push(dest.context);
      if (dest && dest.context && dest === dest.context.destination &&
          !audioTap.internal.has(this)) {
        const rec = ensureAudioMaster(dest.context);
        if (rec.master) { origConnect.call(this, rec.master, ...rest); return dest; }
      }
    } catch (e) { /* cai p/ connect normal */ }
    return origConnect.call(this, dest, ...rest);
  };
}
// prepara captura: escolhe contexto com tap pronto, silencia saída,
// suspende e marca o frame inicial. null = sem áudio capturável.
const withTimeout = (promise, ms) => Promise.race([
  promise, sleepReal(ms).then(() => { throw new Error("timeout"); })]);
async function startAudioCapture() {
  const ctx = audioTap.ctxs.find((c) => c.state !== "closed" &&
    audioTap.perCtx.get(c)?.ready);
  if (!ctx) return null;
  const rec = audioTap.perCtx.get(ctx);
  try {
    await withTimeout(ctx.resume(), 1500);
    rec.mute.gain.value = 0;
    audioTap.chunks = [];
    audioTap.ctx = ctx;
    audioTap.capturing = true;
    await withTimeout(ctx.suspend(), 1500);
    audioTap.startFrame = Math.round(ctx.currentTime * ctx.sampleRate);
    return rec;
  } catch (e) {
    console.warn("vidmod startAudioCapture", e);
    audioTap.capturing = false;
    try { rec.mute.gain.value = 1; } catch (e2) {}
    return null;
  }
}
async function audioStep(frameMs, targetFrameAbs) {
  const ctx = audioTap.ctx;
  if (!ctx) return;
  try {
    await withTimeout(ctx.resume(), 500);
    // mira o sample absoluto do fim deste frame: overshoot de um passo
    // é compensado no seguinte, sem drift acumulado no vídeo todo
    const target = targetFrameAbs != null
      ? targetFrameAbs
      : Math.round(ctx.currentTime * ctx.sampleRate) + frameMs * ctx.sampleRate / 1000;
    while (ctx.currentTime * ctx.sampleRate < target) await sleepReal(1);
    await withTimeout(ctx.suspend(), 500);
  } catch (e) { /* segue sem travar a geração */ }
}
function stopAudioCapture(totalMs) {
  const ctx = audioTap.ctx;
  audioTap.capturing = false;
  if (!ctx) return null;
  const rec = audioTap.perCtx.get(ctx);
  try { if (rec) rec.mute.gain.value = 1; } catch (e) {}
  ctx.resume().catch(() => {});
  const sr = ctx.sampleRate;
  const total = Math.max(0, Math.round(totalMs * sr / 1000));
  const pcmL = new Float32Array(total), pcmR = new Float32Array(total);
  let peak = 0, placed = 0;
  for (const ch of audioTap.chunks) {
    const off = ch.frame - audioTap.startFrame;
    for (let i = 0; i < ch.l.length; i++) {
      const j = off + i;
      if (j < 0 || j >= total) continue;
      pcmL[j] = ch.l[i]; pcmR[j] = ch.r[i];
      const a = Math.abs(ch.l[i]); if (a > peak) peak = a;
      placed++;
    }
  }
  audioTap.chunks = [];
  audioTap.ctx = null;
  return { pcmL, pcmR, sampleRate: sr, channels: 2, totalSamples: total, peak, placed };
}
// codifica PCM -> AAC (mp4) ou Opus (webm) via WebCodecs
async function encodeAudio(pcm, kind) {
  if (!pcm) return null;
  const pcmFallback = () => {
    // sem WebCodecs de áudio (ou codec recusado): trilha PCM
    // int16 intercalado (sowt no MP4, A_PCM/INT/LIT no WebM)
    const frameSamples = 1024, samples = [];
    for (let off = 0; off < pcm.totalSamples; off += frameSamples) {
      const n = Math.min(frameSamples, pcm.totalSamples - off);
      const data = new Uint8Array(n * 4);
      const dv = new DataView(data.buffer);
      for (let i = 0; i < n; i++) {
        const l = Math.max(-1, Math.min(1, pcm.pcmL[off + i]));
        const r = Math.max(-1, Math.min(1, pcm.pcmR[off + i]));
        dv.setInt16(i * 4, Math.round(l * 32767), true);
        dv.setInt16(i * 4 + 2, Math.round(r * 32767), true);
      }
      samples.push({ data, ptsUs: Math.round(off * 1e6 / pcm.sampleRate) });
    }
    return { samples, description: new Uint8Array(0),
      sampleRate: pcm.sampleRate, channels: 2,
      totalSamples: pcm.totalSamples, frameSamples,
      codecId: kind === "webm" ? "A_PCM/INT/LIT" : null,
      codec: kind === "mp4" ? "sowt" : "pcm" };
  };
  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined")
    return pcmFallback();
  const tries = kind === "mp4"
    ? [{ codec: "mp4a.40.2", extra: { aac: { format: "aac" } } }]
    : [{ codec: "opus", codecId: "A_OPUS", extra: {} }];
  for (const t of tries) {
    const cfg = { codec: t.codec, sampleRate: pcm.sampleRate,
      numberOfChannels: 2, bitrate: 128000, ...t.extra };
    try {
      const sup = await AudioEncoder.isConfigSupported(cfg);
      if (!sup.supported) continue;
      const samples = [];
      let description = null, encError = null;
      const enc = new AudioEncoder({
        output: (chunk, meta) => {
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          samples.push({ data, ptsUs: chunk.timestamp });
          const desc = meta?.decoderConfig?.description;
          if (desc && !description)
            description = desc instanceof Uint8Array ? desc : new Uint8Array(desc);
        },
        error: (e) => { encError = e; },
      });
      enc.configure(sup.config || cfg);
      const frameSamples = 1024;
      for (let off = 0; off < pcm.totalSamples; off += frameSamples) {
        const n = Math.min(frameSamples, pcm.totalSamples - off);
        const data = new Float32Array(n * 2);
        data.set(pcm.pcmL.subarray(off, off + n), 0);
        data.set(pcm.pcmR.subarray(off, off + n), n);
        const ad = new AudioData({
          format: "f32-planar", sampleRate: pcm.sampleRate,
          numberOfFrames: n, numberOfChannels: 2,
          timestamp: Math.round(off * 1e6 / pcm.sampleRate), data,
        });
        enc.encode(ad);
        ad.close();
        while (enc.encodeQueueSize > 16) await sleepReal(2);
      }
      await enc.flush();
      enc.close();
      if (encError || !samples.length) continue;
      samples.sort((a, b) => a.ptsUs - b.ptsUs);
      return { samples, description: description || new Uint8Array(0),
        sampleRate: pcm.sampleRate, channels: 2,
        totalSamples: pcm.totalSamples, frameSamples,
        codecId: t.codecId || null, codec: t.codec };
    } catch (e) { console.warn("vidmod encodeAudio", t.codec, e); }
  }
  return pcmFallback();
}

// ---- encoder: WebCodecs + muxer próprio; fallback MediaRecorder ----
async function makeEncoder(width, height, fps) {
  const bitrate = Math.round(width * height * fps * 0.14); // ~8.7Mbps 720p60, ~19.6 1080p60
  if (typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined") {
    const tries = [
      { codec: "avc1.640028", kind: "mp4", avc: { format: "avc" } },
      { codec: "avc1.42001f", kind: "mp4", avc: { format: "avc" } },
      { codec: "vp8", kind: "webm", codecId: "V_VP8" },
      { codec: "vp09.00.10.08", kind: "webm", codecId: "V_VP9" },
    ];
    for (const t of tries) {
      for (const hw of ["prefer-hardware", "no-preference"]) {
        const cfg = {
          codec: t.codec, width, height, framerate: fps, bitrate,
          hardwareAcceleration: hw, latencyMode: "quality",
          ...(t.avc ? { avc: t.avc } : {}),
        };
        try {
          const sup = await VideoEncoder.isConfigSupported(cfg);
          if (!sup.supported) continue;
          const samples = [];
          let description = null, encError = null;
          const enc = new VideoEncoder({
            output: (chunk, meta) => {
              const data = new Uint8Array(chunk.byteLength);
              chunk.copyTo(data);
              samples.push({ data, ptsUs: chunk.timestamp, key: chunk.type === "key" });
              const desc = meta?.decoderConfig?.description;
              if (desc && !description)
                description = desc instanceof Uint8Array ? desc : new Uint8Array(desc);
            },
            error: (e) => { encError = e; },
          });
          enc.configure(sup.config || cfg);
          return {
            kind: t.kind, codec: t.codec, exact: true,
            get queue() { return enc.encodeQueueSize; },
            encode(canvas, i, keyFrame) {
              if (encError) throw encError;
              const frame = new VideoFrame(canvas, {
                timestamp: Math.round(i * 1e6 / fps),
                duration: Math.round(1e6 / fps),
              });
              enc.encode(frame, { keyFrame });
              frame.close();
            },
            async finish(audio) {
              await enc.flush();
              enc.close();
              if (encError) throw encError;
              samples.sort((a, b) => 0); // mantém ordem de decode
              const bytes = t.kind === "mp4"
                ? muxMp4(samples, width, height, fps, description || new Uint8Array(0),
                    audio && (audio.codec === "mp4a.40.2" || audio.codec === "sowt") ? audio : null)
                : muxWebm(samples, width, height, fps, t.codecId, description,
                    audio && (audio.codec === "opus" || audio.codec === "pcm") ? audio : null);
              return new Blob([bytes], { type: t.kind === "mp4" ? "video/mp4" : "video/webm" });
            },
          };
        } catch (e) { /* tenta próximo codec */ }
      }
    }
  }
  return null; // chamador usa MediaRecorder
}

// ---- overlay (canvas 2D composto sobre o frame do jogo) ----
// Layout medido com measureText e dimensionado p/ o pior caso (km/h de
// 3 dígitos, steer -100%, delta de 2 dígitos de segundo): as caixas têm
// tamanho fixo durante o vídeo (nada desloca quando um dígito aparece)
// e todo texto fica dentro da caixa, com padding em todos os lados.
function drawOverlay(ctx, W, H, st) {
  const k = Math.min(H / 720, W / 1280);
  const pad = 20 * k, margin = 16 * k;
  const mono = (weight, size) =>
    `${weight} ${size * k}px ui-monospace, Menlo, Consolas, monospace`;
  const sans = (weight, size) => `${weight} ${size * k}px system-ui, sans-serif`;
  ctx.save();
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const box = (x, y, w, h) => {
    ctx.fillStyle = "rgba(10,12,16,0.55)";
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 10 * k);
    ctx.fill();
  };
  // timer + delta (inferior esquerdo): linhas de 48k/34k com 12k de
  // padding vertical e 6k entre elas; delta nunca vaza p/ fora da caixa.
  const timerTxt = fmtTime(st.tMs);
  ctx.font = mono(700, 44);
  const timerW = Math.max(
    ctx.measureText("00:00.000").width, ctx.measureText(timerTxt).width);
  let deltaW = 0;
  if (st.deltaMs != null) {
    ctx.font = mono(700, 28);
    deltaW = ctx.measureText("Δ +88.888").width;
  }
  const tw = pad * 2 + Math.max(timerW, deltaW);
  const th = (st.deltaMs != null ? 112 : 72) * k;
  const tx = margin, ty = H - margin - th;
  box(tx, ty, tw, th);
  ctx.fillStyle = st.finished ? "#7ee787" : "#ffffff";
  ctx.font = mono(700, 44);
  ctx.fillText(timerTxt, tx + pad, ty + 36 * k);
  if (st.deltaMs != null) {
    ctx.fillStyle = st.deltaMs < 0 ? "#7ee787" : st.deltaMs > 0 ? "#ff9c9c" : "#cfd6e4";
    ctx.font = mono(700, 28);
    ctx.fillText("Δ " + fmtDelta(st.deltaMs), tx + pad, ty + 83 * k);
  }
  // velocidade + inputs (inferior direito)
  // linha 1 (40k): km/h reservado p/ 3 dígitos + ACCEL/BRAKE;
  // linha 2 (26k): barra de direção + % reservado p/ "-100%".
  const pillW = 92 * k, pillH = 36 * k, pillGap = 10 * k;
  ctx.font = mono(700, 38);
  const speedW = ctx.measureText("308").width;
  ctx.font = sans(600, 19);
  const unitW = ctx.measureText("km/h").width;
  ctx.font = mono(600, 19);
  const steerW = ctx.measureText("-100%").width;
  const bw = pad * 2 + speedW + 8 * k + unitW + 18 * k + pillW * 2 + pillGap;
  const bh = 108 * k, bx = W - margin - bw, by = H - margin - bh;
  box(bx, by, bw, bh);
  const row1Y = by + 34 * k; // centro da linha 1 (14k pad + 40k/2)
  // número alinhado à direita na largura de 3 dígitos: "km/h" não anda
  // nem encosta nos botões quando a velocidade passa de 99 p/ 100+.
  const spd = st.speedKmh != null ? String(Math.round(Math.abs(st.speedKmh))) : "--";
  ctx.fillStyle = "#ffffff";
  ctx.font = mono(700, 38);
  ctx.textAlign = "right";
  ctx.fillText(spd, bx + pad + speedW, row1Y);
  ctx.textAlign = "left";
  ctx.font = sans(600, 19);
  ctx.fillStyle = "#cfd6e4";
  ctx.fillText("km/h", bx + pad + speedW + 8 * k, row1Y);
  // ACCEL / BRAKE
  const pill = (x, label, on, color) => {
    ctx.fillStyle = on ? color : "rgba(255,255,255,0.14)";
    ctx.beginPath(); ctx.roundRect(x, row1Y - pillH / 2, pillW, pillH, 8 * k); ctx.fill();
    ctx.fillStyle = on ? "#10131a" : "#9aa4b5";
    ctx.font = sans(700, 18);
    ctx.textAlign = "center";
    ctx.fillText(label, x + pillW / 2, row1Y);
    ctx.textAlign = "left";
  };
  const pillsX = bx + bw - pad - pillW * 2 - pillGap;
  pill(pillsX, "ACCEL", !!st.inputs.up, "#7ee787");
  pill(pillsX + pillW + pillGap, "BRAKE", !!st.inputs.down, "#ff9c9c");
  // barra de direção + % na mesma linha, % alinhado à direita na
  // largura reservada (não sobrepõe a barra nem os botões em ±100%)
  const row2Y = by + 81 * k; // centro da linha 2 (14+40+14 de respiro + 26/2)
  const sx = bx + pad, sw = bw - pad * 2 - steerW - 14 * k, sh = 16 * k;
  const sy = row2Y - sh / 2;
  ctx.fillStyle = "rgba(255,255,255,0.14)";
  ctx.beginPath(); ctx.roundRect(sx, sy, sw, sh, 6 * k); ctx.fill();
  const pct = Math.max(-1, Math.min(1, st.steerPct || 0));
  ctx.fillStyle = "#58a6ff";
  const cx = sx + sw / 2;
  if (pct !== 0) {
    ctx.beginPath();
    ctx.roundRect(Math.min(cx, cx + pct * sw / 2), sy, Math.abs(pct) * sw / 2, sh, 6 * k);
    ctx.fill();
  }
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(cx - 1.5 * k, sy - 3 * k, 3 * k, sh + 6 * k);
  ctx.font = mono(600, 19);
  ctx.fillStyle = "#cfd6e4";
  ctx.textAlign = "right";
  const steerTxt = (pct > 0 ? "+" : "") + Math.round(pct * 100) + "%";
  ctx.fillText(steerTxt, bx + bw - pad, row2Y);
  ctx.restore();
}

// ---- UI ----
const CSS = `
#vidmod-fab{position:fixed;top:54px;left:6px;z-index:99999;width:40px;height:40px;border-radius:50%;
 border:1.5px solid #fff;background:#111c;color:#fff;font:700 10px system-ui;touch-action:manipulation}
#vidmod{position:fixed;left:0;right:0;bottom:0;z-index:99999;max-height:64vh;overflow:auto;
 background:#14161add;color:#f2f2f2;font:13px system-ui;border-radius:12px 12px 0 0;
 padding:6px 8px calc(8px + env(safe-area-inset-bottom));box-sizing:border-box}
#vidmod *{box-sizing:border-box}
#vidmod button{min-height:34px;padding:4px 10px;border-radius:8px;border:1px solid #555;
 background:#262a33;color:#fff;font-size:13px;touch-action:manipulation}
#vidmod button:active{background:#3a4152}
#vidmod button:disabled{opacity:.45}
#vidmod textarea,#vidmod input,#vidmod select{width:100%;min-height:34px;font-size:13px;border-radius:8px;
 border:1px solid #555;background:#0e1013;color:#fff;padding:6px}
#vidmod .row{display:flex;gap:4px;align-items:center;margin:4px 0}
#vidmod .row>*{flex:1}
#vidmod .muted{color:#aaa;font-size:11px}
#vidmod .err{color:#ff9c9c;white-space:pre-wrap}
#vidmod a.dl{display:block;text-align:center;padding:10px;border-radius:8px;background:#2b6cb0;
 color:#fff;font-weight:700;text-decoration:none;margin:6px 0}
#vidmod button.dl{display:block;width:100%;text-align:center;padding:12px;border-radius:8px;
 background:#2b6cb0;color:#fff;font-weight:700;margin:6px 0;border:0}
#vidmod .saveinfo{margin:6px 0;font-size:12px;color:#ddd;word-break:break-all}
#vidmod #vm-save-status{margin:4px 0;font-size:12px;color:#9fd3a8;white-space:pre-wrap}
#vidmod #vm-save-status.err{color:#ff9c9c}`;

// estilo do ghost (carStyle real de um recording; principal usa o padrão)
const GHOST_STYLE = "AAAAAGc3LGx1Fk9PVF5eXg";

class VidMod extends PolyMod {
  init = (pml) => {
    this.pml = pml;
    this.generating = false;
    this.cancelFlag = false;
    this.selected = new Set(); // códigos já selecionados como opponent
    try { blockLeaderboardUploads(); } catch (e) { console.warn("vidmod block", e); }
    try { installClock(); } catch (e) { console.warn("vidmod clock", e); }
    try { hookWorkers(); } catch (e) { console.warn("vidmod worker hook", e); }
    try { installAudioTap(); } catch (e) { console.warn("vidmod audio tap", e); }
    this.registerMixins(pml);
    const style = document.createElement("style");
    style.textContent = CSS;
    document.head.appendChild(style);
    const fab = document.createElement("button");
    fab.id = "vidmod-fab";
    fab.textContent = "VID";
    fab.title = "Vídeo frame a frame";
    fab.onclick = () => this.toggleSheet();
    document.body.appendChild(fab);
    window.__vidmod = this;
    window.__vidmodReadBlob = async (off, len) => {
      const b = window.__vidmodResult?.blob;
      if (!b) return null;
      const buf = new Uint8Array(await b.slice(off, off + len).arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 8192)
        bin += String.fromCharCode(...buf.subarray(i, i + 8192));
      return btoa(bin);
    };
  };

  // Mixins da leaderboard (mesma ideia do replayviewer), mas SEM token
  // textual fixo: o bundle Android formata o código diferente do web
  // (ex.: "getRecordings(e){" sem espaço, "},500));"), então token
  // literal do web não existe lá (bug v1.0.1 no celular). Em vez disso
  // lemos a fonte real da função em runtime via getFromPolyTrack e
  // usamos a própria assinatura dela ("...(...) {", como estiver
  // escrita) como token de INSERT no início do corpo — funciona com
  // qualquer espaçamento/nome de parâmetro. Variáveis injetadas têm
  // prefixo __vm p/ não colidir com as do replayviewer (list/add/ids)
  // se os dois mods estiverem carregados juntos. Erros são acumulados
  // (não sobrescritos) e nunca quebram o jogo.
  registerMixins(pml) {
    const errors = [];
    const srcOf = (path, prop) => {
      try {
        const o = pml.getFromPolyTrack(path);
        const f = prop ? o?.[prop] : o;
        return typeof f === "function" ? f.toString() : null;
      } catch (e) { return null; }
    };
    // token = assinatura exata da função como está no bundle atual
    const sigToken = (src, isFunc) => {
      if (!src) return null;
      const re = isFunc
        ? /^\s*(?:async\s+)?function\s*[\w$]*\s*\([^)]*\)\s*\{/
        : /^\s*(?:async\s+)?[\w$]+\s*\([^)]*\)\s*\{/;
      const m = src.match(re);
      return m ? m[0] : null;
    };
    const paramOf = (src, fallback) => {
      const m = src?.match(/\(([^)]*)\)/);
      const p = m?.[1]?.split(",")[0]?.trim();
      return /^[\w$]+$/.test(p || "") ? p : fallback;
    };
    const tryTokens = (tokens, register) => {
      let lastErr = null;
      for (const token of tokens) {
        if (!token) continue;
        try { register(token); return; } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error("sem token candidato");
    };

    try {
      const src = srcOf("nl");
      tryTokens([sigToken(src, true), "{"], (token) =>
        pml.registerFuncMixin("nl", {
          type: MixinType.INSERT,
          token,
          func: `
            const __vmList = (0, R.gn)(this, Oo, "f");
            this.replays ??= [];
            const __vmCache = (window.__vidmodEntryCache ??= {});
            const __vmAdd = (code, frames, label, style) => {
              const __vmNow = new Date();
              const __vmId = frames + " " + code + (style ? " " + style : "");
              if (__vmCache[__vmId] && __vmCache[__vmId].isConnected) return __vmCache[__vmId];
              if (!this.replays.includes(__vmId)) this.replays.push(__vmId);
              (0, R.gn)(this, Ro, "m", il).call(this, 1, label || "VID", null,
                new xt.A(+frames), __vmNow,
                style ? Zt.A.deserializeSafe(style) : Zt.A.deserializeSafe(""),
                _o.Y.Pending, !1, __vmId, __vmNow, n);
              const __vmEntry = __vmList.lastChild;
              __vmEntry.querySelectorAll(".position, .verified-state").forEach((e) => e.remove());
              __vmList.prepend(__vmEntry);
              __vmCache[__vmId] = __vmEntry;
              return __vmEntry;
            };
            window.__vidmodLB = { add: __vmAdd, list: __vmList };
          `,
        }));
    } catch (e) {
      errors.push("leaderboard: " + (e.message || e));
      console.warn("vidmod mixin leaderboard falhou", e);
    }
    try {
      const src = srcOf("wf.prototype", "getRecordings");
      const P = paramOf(src, "e");
      tryTokens([sigToken(src, false), "{"], (token) =>
        pml.registerClassMixin("wf.prototype", "getRecordings", {
          type: MixinType.INSERT,
          token,
          func: `
            const __vmIds = ${P}.filter((__vmId) => "string" != typeof __vmId);
            if (__vmIds.length < ${P}.length)
              return (__vmIds.length ? this.getRecordings(__vmIds) : Promise.resolve([])).then((__vmRecs) =>
                ${P}.map((__vmId) => ("string" == typeof __vmId
                  ? { recording: ie.A.deserialize(__vmId.split(" ")[1]), time: new xt.A(+__vmId.split(" ")[0]),
                      carStyle: Zt.A.deserializeSafe(__vmId.split(" ")[2] || "") }
                  : __vmRecs.shift())),
              );
          `,
        }));
    } catch (e) {
      errors.push("recordings: " + (e.message || e));
      console.warn("vidmod mixin recordings falhou", e);
    }
    this.mixinStatus = errors.length ? errors.join(" · ") : "ok";
  }

  toggleSheet() {
    if (this.sheet) { this.sheet.remove(); this.sheet = null; return; }
    const s = document.createElement("div");
    s.id = "vidmod";
    document.body.appendChild(s);
    this.sheet = s;
    this.render();
  }

  esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

  render(msg) {
    if (!this.sheet) return;
    let test = {};
    try { test = JSON.parse(localStorage.getItem("vidmod_test") || "{}"); } catch (e) {}
    if (this.lastCfg) test = { ...test, ...this.lastCfg };
    const lb = !!window.__vidmodLB;
    this.sheet.innerHTML = `
      <div class="row"><b style="flex:1">Vídeo frame a frame</b>
        <button id="vm-close" style="flex:0">✕ Fechar</button></div>
      <div class="muted">Abra a pista no jogo (tela da leaderboard), cole o replay e gere.
        Leaderboard: ${lb ? "✓" : "abra uma pista"} · sim: ${captured.init ? "✓" : "—"}
        ${this.mixinStatus !== "ok" ? "· <span class='err'>mixin: " + this.esc(this.mixinStatus) + "</span>" : ""}
        · com áudio do jogo · nada vai ao leaderboard</div>
      ${msg ? `<div class="err">${this.esc(msg)}</div>` : ""}
      <textarea id="vm-main" rows="3" placeholder="replay code principal (BF)">${this.esc(test.mainCode || "")}</textarea>
      <div class="row">
        <input id="vm-main-time" inputmode="decimal" placeholder="tempo s (ex 20.380)"
          value="${test.mainFrames ? (test.mainFrames / 1000) : ""}">
        <select id="vm-fps"><option ${test.fps === 30 ? "selected" : ""}>30</option>
          <option ${test.fps !== 30 ? "selected" : ""}>60</option></select>
        <select id="vm-res">
          <option value="640x360" ${test.res === "640x360" ? "selected" : ""}>360p</option>
          <option value="960x540" ${test.res === "960x540" ? "selected" : ""}>540p</option>
          <option value="1280x720" ${!test.res || test.res === "1280x720" ? "selected" : ""}>720p</option>
          <option value="1920x1080" ${test.res === "1920x1080" ? "selected" : ""}>1080p</option>
        </select>
      </div>
      <textarea id="vm-ghost" rows="2" placeholder="replay ghost (opcional, ex WR)">${this.esc(test.ghostCode || "")}</textarea>
      <div class="row">
        <input id="vm-ghost-time" inputmode="decimal" placeholder="tempo ghost s"
          value="${test.ghostFrames ? (test.ghostFrames / 1000) : ""}">
      </div>
      <div class="row">
        <button id="vm-gen" ${this.generating ? "disabled" : ""}>▶ Gerar vídeo</button>
        <button id="vm-cancel" ${this.generating ? "" : "disabled"}>■ Cancelar</button>
      </div>
      <div id="vm-status" class="muted">${this.esc(this.statusText || "")}</div>
      <div id="vm-out"></div>`;
    this.sheet.querySelector("#vm-close").onclick = () => this.toggleSheet();
    this.sheet.querySelector("#vm-gen").onclick = () => this.onGenerate(test);
    this.sheet.querySelector("#vm-cancel").onclick = () => { this.cancelFlag = true; };
    // vídeo gerado fica em memória até gerar outro: se fechar/reabrir o
    // painel, os botões de salvar voltam junto (nunca somem)
    if (window.__vidmodResult?.blob) this.showDownload();
  }

  status(text) {
    this.statusText = text;
    const el = this.sheet?.querySelector("#vm-status");
    if (el) el.textContent = text;
    console.log("[vidmod]", text);
  }

  async onGenerate(test) {
    const q = (id) => this.sheet.querySelector(id);
    const cfg = {
      mainCode: q("#vm-main").value.trim(),
      mainFrames: Math.round(parseFloat(q("#vm-main-time").value.replace(",", ".")) * 1000) || null,
      ghostCode: q("#vm-ghost").value.trim() || null,
      ghostFrames: Math.round(parseFloat(q("#vm-ghost-time").value.replace(",", ".")) * 1000) || null,
      fps: parseInt(q("#vm-fps").value, 10) || 60,
      res: q("#vm-res").value,
      startMs: test.startMs || 0,
      durationMs: test.durationMs || null,
    };
    this.lastCfg = {
      mainCode: cfg.mainCode, mainFrames: cfg.mainFrames,
      ghostCode: cfg.ghostCode || "", ghostFrames: cfg.ghostFrames,
      fps: cfg.fps, res: cfg.res,
    };
    if (this.sheet) {
      this.sheet.innerHTML = `
        <div class="row"><b style="flex:1">Gerando vídeo…</b>
          <button id="vm-cancel2" style="flex:0">■ Cancelar</button></div>
        <div id="vm-status" class="muted"></div><div id="vm-out"></div>`;
      this.sheet.querySelector("#vm-cancel2").onclick = () => { this.cancelFlag = true; };
    }
    try {
      await this.generate(cfg);
    } catch (e) {
      console.error("vidmod generate", e);
      this.status("Erro: " + (e.message || e));
    } finally {
      this.generating = false;
      this.render(this.statusText && this.statusText.startsWith("Erro") ? this.statusText : null);
      if (window.__vidmodResult?.blob) this.showDownload();
    }
  }

  // Salvar o vídeo: no WebView/PML do Android, <a download> de blob
  // geralmente não faz NADA (sem erro, sem download — bug v1.0.1).
  // Rotas em cascata, sempre com feedback no painel:
  //  1. navigator.share com File (share sheet: Arquivos/Galeria/WhatsApp)
  //  2. window.open do blob (player/menu do sistema p/ salvar)
  //  3. <a download> clássico (desktop/web)
  // O blob fica em window.__vidmodResult até gerar outro vídeo.
  fmtSize(n) {
    return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB"
      : Math.max(1, Math.round(n / 1024)) + " KB";
  }

  saveStatus(text, isErr) {
    this.saveStatusText = text;
    this.saveStatusErr = !!isErr;
    const el = this.sheet?.querySelector("#vm-save-status");
    if (el) { el.textContent = text; el.classList.toggle("err", !!isErr); }
    console.log("[vidmod] salvar:", text);
  }

  resultUrl() {
    const r = window.__vidmodResult;
    if (!r?.blob) return null;
    if (this._dlBlob !== r.blob) {
      if (this._dlUrl) { try { URL.revokeObjectURL(this._dlUrl); } catch (e) {} }
      this._dlUrl = URL.createObjectURL(r.blob);
      this._dlBlob = r.blob;
    }
    return this._dlUrl;
  }

  showDownload() {
    const r = window.__vidmodResult;
    const out = this.sheet?.querySelector("#vm-out");
    if (!out || !r?.blob) return;
    const size = this.fmtSize(r.blob.size);
    const canShareFiles = (() => {
      try {
        return !!(navigator.canShare && navigator.share &&
          navigator.canShare({ files: [new File([r.blob], r.filename, { type: r.blob.type || "video/mp4" })] }));
      } catch (e) { return false; }
    })();
    out.innerHTML = `
      <div class="saveinfo">🎬 ${this.esc(r.filename)} · ${size} · pronto p/ salvar</div>
      <button id="vm-save-share" class="dl">⬇ Salvar / Compartilhar vídeo (${size})</button>
      <div class="row">
        <button id="vm-save-open">Abrir vídeo</button>
        <button id="vm-save-dl">Baixar direto</button>
      </div>
      <div id="vm-save-status"></div>
      <div class="muted">${canShareFiles
        ? "Toque em Salvar/Compartilhar e escolha Arquivos, Galeria ou outro app."
        : "Compartilhar arquivo não disponível neste aparelho — tente Abrir vídeo ou Baixar direto."}
        O vídeo fica aqui até você gerar outro.</div>`;
    if (this.saveStatusText) this.saveStatus(this.saveStatusText, this.saveStatusErr);
    out.querySelector("#vm-save-share").onclick = () => this.saveShare();
    out.querySelector("#vm-save-open").onclick = () => this.saveOpen();
    out.querySelector("#vm-save-dl").onclick = () => this.saveDownload();
  }

  async saveShare() {
    const r = window.__vidmodResult;
    if (!r?.blob) { this.saveStatus("Nenhum vídeo gerado ainda.", true); return; }
    const size = this.fmtSize(r.blob.size);
    let file = null;
    try { file = new File([r.blob], r.filename, { type: r.blob.type || "video/mp4" }); }
    catch (e) { /* File indisponível: cai p/ próxima rota */ }
    if (file && navigator.share && navigator.canShare?.({ files: [file] })) {
      this.saveStatus(`Abrindo compartilhar (${size})… escolha onde salvar.`);
      try {
        await navigator.share({ files: [file], title: r.filename });
        this.saveStatus(`✓ Vídeo enviado pelo compartilhar (${size}). Se não salvou, toque de novo e escolha Arquivos/Galeria.`);
        this.saveStatusErr = false;
        return;
      } catch (e) {
        if (e?.name === "AbortError") {
          this.saveStatus("Compartilhar cancelado — o vídeo continua aqui, toque de novo p/ salvar.", true);
          this.saveStatusErr = true;
          return; // usuário cancelou: não força outra rota
        }
        this.saveStatus(`Compartilhar falhou (${e?.name || e}) — tentando abrir o vídeo…`, true);
        this.saveStatusErr = true;
      }
    } else {
      this.saveStatus("Compartilhar arquivo não suportado aqui — tentando abrir o vídeo…", true);
      this.saveStatusErr = true;
    }
    if (this.saveOpen(true)) return;
    this.saveDownload(true);
  }

  saveOpen(fromCascade) {
    const r = window.__vidmodResult;
    if (!r?.blob) { this.saveStatus("Nenhum vídeo gerado ainda.", true); return false; }
    const size = this.fmtSize(r.blob.size);
    let win = null;
    try { win = window.open(this.resultUrl(), "_blank"); } catch (e) { win = null; }
    if (win) {
      this.saveStatus(`✓ Vídeo aberto em nova aba (${size}) — salve pelo menu/player. Se não abrir nada, use Salvar/Compartilhar.`);
      this.saveStatusErr = false;
      return true;
    }
    this.saveStatus(fromCascade
      ? "Abrir vídeo foi bloqueado — tentando baixar direto…"
      : "Abrir vídeo foi bloqueado neste aparelho — use Salvar/Compartilhar ou Baixar direto.", true);
    this.saveStatusErr = true;
    return false;
  }

  saveDownload(fromCascade) {
    const r = window.__vidmodResult;
    if (!r?.blob) { this.saveStatus("Nenhum vídeo gerado ainda.", true); return false; }
    const size = this.fmtSize(r.blob.size);
    try {
      const a = document.createElement("a");
      a.href = this.resultUrl();
      a.download = r.filename;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
      this.saveStatus(`Download iniciado: ${r.filename} (${size}). Se nada baixar neste aparelho, use Salvar/Compartilhar.`);
      this.saveStatusErr = false;
      return true;
    } catch (e) {
      this.saveStatus(`Baixar direto falhou (${e?.name || e}) — use Salvar/Compartilhar. O vídeo continua aqui (${size}).`, true);
      this.saveStatusErr = true;
      return false;
    }
  }

  findButton(text) {
    return [...document.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === text && b.getBoundingClientRect().width > 0);
  }

  async generate(cfg) {
    if (this.generating) throw new Error("já gerando");
    if (!cfg.mainCode) throw new Error("cole o replay principal");
    if (!window.__vidmodLB)
      throw new Error("leaderboard não detectada — abra a pista no jogo (tela da leaderboard) e tente de novo" +
        (this.mixinStatus !== "ok" ? " · mixin: " + this.mixinStatus : ""));
    this.generating = true;
    this.cancelFlag = false;
    window.__vidmodResult = null;
    this.saveStatusText = null;
    const [W, H] = cfg.res.split("x").map(Number);
    const fps = cfg.fps;
    const mainToggles = await decodeReplay(cfg.mainCode).catch(() => null);
    if (!mainToggles) throw new Error("replay principal inválido");
    const ghostToggles = cfg.ghostCode ? await decodeReplay(cfg.ghostCode).catch(() => null) : null;
    if (cfg.ghostCode && !ghostToggles) throw new Error("replay ghost inválido");
    // tempos: campo ou medição na física (se sim já capturado)
    if (!cfg.mainFrames && captured.init && captured.trackSave) {
      this.status("Medindo tempo na física…");
      const cap = Math.min(600000, Math.max(...mainToggles.flat(), 0) + 10000);
      const ev = await evalReplay(this.pml, cfg.mainCode, cap);
      if (ev.finish == null) throw new Error("replay não termina nessa pista (pista errada?)");
      cfg.mainFrames = ev.finish;
      this._mainEval = ev;
    }
    if (!cfg.mainFrames)
      throw new Error("informe o tempo do replay (s) — ou abra a pista/Play uma vez p/ capturar o sim e medir sozinho");
    if (cfg.ghostCode && !cfg.ghostFrames) cfg.ghostFrames = cfg.mainFrames + 5000;

    // entradas na leaderboard (ghost primeiro, principal por cima) + selecionar
    const lb = window.__vidmodLB;
    let ghostEntry = null;
    if (cfg.ghostCode) ghostEntry = lb.add(cfg.ghostCode, cfg.ghostFrames, "WR", GHOST_STYLE);
    const mainEntry = lb.add(cfg.mainCode, cfg.mainFrames, "BF", null);
    const select = (entry, code) => {
      if (entry && !this.selected.has(code)) { entry.click(); this.selected.add(code); }
    };
    select(mainEntry, cfg.mainCode);
    select(ghostEntry, cfg.ghostCode);
    await sleepReal(300);

    const watchBtn = this.findButton("Watch");
    if (!watchBtn) throw new Error("botão Watch não encontrado — volte (Back) p/ a tela da leaderboard da pista e gere de lá");

    // congela tudo e entra no Watch: playback só anda nos nossos passos
    freezeClock();
    workerCmd("freeze");
    let encoder = null, recorder = null;
    const tGen0 = realNow();
    try {
      watchBtn.click();
      this.status("Carregando replay no Watch…");
      await this.waitWatchReady();
      // medição p/ overlay (agora o sim já foi capturado com certeza)
      let mainEval = this._mainEval || null, ghostEval = null;
      this._mainEval = null;
      try {
        if (!mainEval) {
          this.status("Medindo principal na física…");
          mainEval = await evalReplay(this.pml, cfg.mainCode, cfg.mainFrames + 2000);
        }
        if (cfg.ghostCode) {
          this.status("Medindo ghost na física…");
          ghostEval = await evalReplay(this.pml, cfg.ghostCode, cfg.ghostFrames + 2000);
        }
      } catch (e) {
        console.warn("vidmod eval overlay falhou, seguindo sem velocidade/delta", e);
        this.status("Sem medição na física (" + (e.message || e) + ") — overlay só com timer/inputs");
      }
      const finishMs = mainEval?.finish ?? cfg.mainFrames;
      const tailMs = Math.round(250);
      let endMs = finishMs + tailMs;
      if (cfg.durationMs) endMs = Math.min(endMs, cfg.startMs + cfg.durationMs);
      const totalFrames = Math.max(1, Math.floor((endMs - cfg.startMs) * fps / 1000) + 1);

      if (cfg.startMs > 0) await this.seekTo(cfg.startMs, finishMs, fps);

      const gameCanvas = document.getElementById("screen");
      if (!gameCanvas) throw new Error("canvas do jogo não encontrado");
      const comp = document.createElement("canvas");
      comp.width = W; comp.height = H;
      const ctx = comp.getContext("2d", { alpha: false });

      encoder = await makeEncoder(W, H, fps);
      let recChunks = null, recMime = null;
      if (!encoder) {
        // fallback MediaRecorder: timestamps são de relógio real, então
        // só sai exato se a geração acompanhar o tempo real (avisamos).
        const stream = comp.captureStream(0);
        const track = stream.getVideoTracks()[0];
        recMime = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"]
          .find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m));
        if (!recMime) throw new Error("sem WebCodecs nem MediaRecorder neste navegador/WebView");
        recChunks = [];
        recorder = new MediaRecorder(stream, { mimeType: recMime, videoBitsPerSecond: Math.round(W * H * fps * 0.14) });
        recorder.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
        recorder.start(250);
        encoder = {
          kind: recMime.includes("mp4") ? "mp4" : "webm", codec: recMime, exact: false, queue: 0,
          encode: () => track.requestFrame(),
          finish: () => new Promise((res) => {
            recorder.onstop = () => res(new Blob(recChunks, { type: recMime.split(";")[0] }));
            recorder.stop();
          }),
        };
        this.status("WebCodecs indisponível — usando MediaRecorder (fps exato só se gerar em tempo real)");
      }

      const frameMs = 1000 / fps;
      let audioRec = null;
      if (encoder.exact) {
        audioRec = await startAudioCapture();
        if (!audioRec) this.status("Áudio do jogo não capturável neste bundle — gerando sem áudio (ctxs=" +
          audioTap.ctxs.length + " estado=" + audioTap.ctxs.map((c) => c.state).join(",") + " ready=" +
          [...audioTap.perCtx.values()].map((r) => r.ready ? (r.fallback || "worklet") : String(r.error).slice(0, 60)).join("|") + ")");
      }
      let blackChecked = false;
      const recT0 = realNow();
      for (let i = 0; i < totalFrames; i++) {
        if (this.cancelFlag) throw new Error("cancelado");
        const tMs = cfg.startMs + i * frameMs;
        if (i > 0) {
          workerCmd("advance", frameMs);
          if (captured.realtimeWorkers.length) await sleepReal(1);
          flushRaf(frameMs);
        } else {
          flushRaf(0);
        }
        // captura síncrona logo após o render (mesma task): funciona
        // mesmo sem preserveDrawingBuffer
        this.composite(ctx, W, H, gameCanvas, tMs, finishMs, mainEval, ghostEval, mainToggles);
        if (!blackChecked) {
          blackChecked = true;
          if (this.isBlack(ctx, W, H)) {
            try { localStorage.setItem("vidmod_preserve", "1"); } catch (e) {}
            throw new Error("captura do canvas veio preta — liguei o modo preserveDrawingBuffer: recarregue o jogo e gere de novo");
          }
        }
        encoder.encode(comp, i, i % (fps * 2) === 0);
        if (audioRec) await audioStep(frameMs,
          audioTap.startFrame + Math.round((i + 1) * frameMs * audioTap.ctx.sampleRate / 1000));
        while (encoder.queue > 8) await sleepReal(2);
        if (!encoder.exact) {
          // MediaRecorder: segura o ritmo p/ aproximar o fps pedido
          const target = recT0 + (i + 1) * frameMs;
          const wait = target - realNow();
          if (wait > 0) await sleepReal(wait);
        }
        if (i % 10 === 0 || i === totalFrames - 1) {
          const el = (realNow() - tGen0) / 1000;
          this.status(`Gerando ${i + 1}/${totalFrames} frames · ${encoder.codec} · ${(el / Math.max(1, i + 1) * 1000).toFixed(0)}ms/frame`);
        }
        await sleepReal(0); // cede p/ encoder/UI
      }
      this.status("Finalizando arquivo…");
      let audioInfo = null, audioEncoded = null;
      if (audioRec) {
        const pcm = stopAudioCapture(totalFrames * frameMs);
        audioRec = null;
        if (pcm) {
          audioInfo = { peak: pcm.peak, placed: pcm.placed,
            totalSamples: pcm.totalSamples, sampleRate: pcm.sampleRate };
          if (pcm.peak > 0.001) {
            this.status("Codificando áudio do jogo…");
            audioEncoded = await encodeAudio(pcm, encoder.kind);
            if (audioEncoded) audioInfo.codec = audioEncoded.codec;
          } else {
            this.status("Áudio capturado veio mudo — vídeo sem trilha de áudio");
          }
        }
      }
      const blob = await encoder.finish(audioEncoded);
      const ext = encoder.kind === "mp4" ? "mp4" : "webm";
      const filename = `polytrack_${fmtTime(finishMs).replace(":", "m").replace(".", "s")}_${fps}fps.${ext}`;
      const genMs = realNow() - tGen0;
      window.__vidmodResult = {
        blob, filename, frames: totalFrames, fps, width: W, height: H,
        finishMs, codec: encoder.codec, exact: encoder.exact,
        msPerFrame: genMs / totalFrames, genMs,
        gameCanvas: [gameCanvas.width, gameCanvas.height], audio: audioInfo,
      };
      this.status(`Pronto: ${totalFrames} frames ${W}x${H}@${fps} (${encoder.codec}${encoder.exact ? ", fps exato" : ", MediaRecorder"}) · ${(genMs / totalFrames).toFixed(0)}ms/frame`);
      this.showDownload();
      return window.__vidmodResult;
    } finally {
      if (audioTap.capturing) { try { stopAudioCapture(0); } catch (e) {} }
      workerCmd("resume");
      resumeClock();
    }
  }

  composite(ctx, W, H, gameCanvas, tMs, finishMs, mainEval, ghostEval, mainToggles) {
    // cover-crop do canvas do jogo p/ 16:9 da saída
    const gw = gameCanvas.width, gh = gameCanvas.height;
    const scale = Math.max(W / gw, H / gh);
    const dw = gw * scale, dh = gh * scale;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(gameCanvas, (W - dw) / 2, (H - dh) / 2, dw, dh);
    const tState = Math.min(tMs, finishMs);
    const ti = Math.round(tState);
    let inputs, speedKmh = null, steerPct = 0;
    let ei = ti;
    if (mainEval) while (ei > 0 && mainEval.ctrl[ei] == null) ei--;
    if (mainEval && mainEval.ctrl[ei] != null) {
      const c = mainEval.ctrl[ei];
      inputs = { up: !!(c & 1), right: !!(c & 2), down: !!(c & 4), left: !!(c & 8), reset: !!(c & 16) };
      speedKmh = mainEval.speed[ei] ?? 0;
      const maxSteer = Math.max(0.15, mainEval.maxSteer || 0.15);
      steerPct = -(mainEval.steer[ei] || 0) / maxSteer; // buffer: + = esquerda
    } else {
      inputs = inputsAt(mainToggles, tState);
      steerPct = (inputs.right ? 1 : 0) - (inputs.left ? 1 : 0);
    }
    let deltaMs = null;
    if (mainEval && ghostEval) {
      deltaMs = tMs >= finishMs && ghostEval.finish != null
        ? finishMs - ghostEval.finish
        : deltaAt(mainEval.pos, ghostEval.pos, tState);
    }
    drawOverlay(ctx, W, H, {
      tMs: Math.min(tMs, finishMs), finished: tMs >= finishMs,
      speedKmh, steerPct, inputs, deltaMs,
    });
  }

  isBlack(ctx, W, H) {
    try {
      const d = ctx.getImageData(0, 0, Math.min(W, 320), Math.min(H, 180)).data;
      for (let i = 0; i < d.length; i += 64)
        if (d[i] > 8 || d[i + 1] > 8 || d[i + 2] > 8) return false;
      return true;
    } catch (e) { return false; }
  }

  async waitWatchReady() {
    const t0 = realNow();
    while (realNow() - t0 < 90000) {
      if (this.cancelFlag) throw new Error("cancelado");
      flushRaf(0);
      const text = document.body.innerText || "";
      const loading = text.match(/Loading replay\s*(\d+)%/);
      const hasTimer = /\d{2}:\d{2}\.\d{3}/.test(text);
      const hasBack = !!this.findButton("Back");
      if (hasTimer && hasBack && (!loading || +loading[1] >= 100)) {
        window.__vidmodDebug = {
          watchButtons: [...document.querySelectorAll("button")]
            .filter((b) => b.getBoundingClientRect().width > 0)
            .map((b) => b.textContent.trim().slice(0, 30)),
          watchInputs: [...document.querySelectorAll("input")]
            .map((i) => ({ type: i.type, min: i.min, max: i.max, value: i.value })),
          capturedSim: !!captured.init, capturedTrack: !!captured.trackSave,
          realtimeWorkers: captured.realtimeWorkers.length,
        };
        // garante que o playback está no início (dt congelado desde o clique)
        flushRaf(0);
        return;
      }
      await sleepReal(200);
    }
    throw new Error("Watch não carregou em 90s");
  }

  async seekTo(startMs, finishMs, fps) {
    // barra de tempo do Watch (div .time-bar-ui .bar, clique = seek)
    try {
      const bar = document.querySelector(".time-bar-ui .bar");
      if (bar && finishMs > 0) {
        const r = bar.getBoundingClientRect();
        if (r.width > 50) {
          const x = r.x + r.width * Math.min(1, startMs / finishMs);
          const y = r.y + r.height / 2;
          for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
            bar.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
          for (let i = 0; i < 5; i++) { flushRaf(0); await sleepReal(50); }
          this.status("Seek p/ " + fmtTime(startMs) + " (aprox.)");
          return;
        }
      }
    } catch (e) { /* cai p/ range/descartar */ }
    const range = [...document.querySelectorAll("input[type=range]")]
      .find((i) => i.getBoundingClientRect().width > 0);
    if (range && finishMs > 0) {
      const min = parseFloat(range.min || 0), max = parseFloat(range.max || 1);
      range.value = String(min + (max - min) * Math.min(1, startMs / finishMs));
      range.dispatchEvent(new Event("input", { bubbles: true }));
      range.dispatchEvent(new Event("change", { bubbles: true }));
      for (let i = 0; i < 5; i++) { flushRaf(0); await sleepReal(50); }
      this.status("Seek p/ " + fmtTime(startMs));
      return;
    }
    // sem seek: avança descartando frames (lento em trecho longo)
    this.status("Avançando até " + fmtTime(startMs) + " (sem seek)…");
    const frameMs = 1000 / fps;
    for (let t = 0; t < startMs; t += frameMs) {
      if (this.cancelFlag) throw new Error("cancelado");
      workerCmd("advance", frameMs);
      flushRaf(frameMs);
      if ((t / frameMs) % 30 === 0) await sleepReal(0);
    }
  }
}

export const polyMod = new VidMod();
