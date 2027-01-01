/* Hemory v2.1.0 — 즉시 미리보기(로컬 0원 · 베타): 브라우저 안 TinyASR 한국어 WASM(단일 스레드)
   ─────────────────────────────────────────────────────────────────────────────
   · 하는 일: 녹음 하나의 오디오를 이 기기(WebAssembly)에서 곧바로 초안 전사한다.
     드라이브에 올리거나 전사 JSON을 바꾸지 않고, 오디오는 어디로도 보내지 않는다.
     네트워크로 나가는 것은 같은 출처의 정적 파일(wasm 2종 + 모델 gz 3종, 합계 38.55 MiB)뿐이고
     사용자가 미리보기 버튼을 처음 누를 때 한 번만 내려받아 CacheStorage("hemory-tinyasr-v1")에 둔다.
   · 왜 단일 스레드인가: GitHub Pages 는 COOP/COEP 헤더를 못 보내 crossOriginIsolated=false
     → SharedArrayBuffer 가 없어 멀티스레드 wasm(-mt)이 못 돈다. 그래서 단일 스레드 tinyasr.wasm
     (relaxed SIMD 를 지원하면 tinyasr-relaxed.wasm)만 쓴다.
   · 한계(2027-01-01 실녹음 s1~s3 재검증): 조용한 다화자 녹음에서 beam=4 파일 모드가 말 구간을
     크게 누락한다(s1 41% · s2 87%, s3 26%). 맑은 낭독·회의 일부는 쓸 만하다. 그래서 '미리보기(초안)'이며
     저장하지 않는다 — 최종 전사는 맥 파이프라인(mlx-whisper medium)이 한다.
   · 라이선스: TinyASR © dkaraush — Apache-2.0 (https://github.com/dkaraush/tinyasr, 커밋 388ffb2)
     고지 전문: wasm/LICENSE-tinyasr.txt · models/tinyasr/NOTICE.md */
import { TINYASR } from "./config.js";

const MB = 1024 * 1024;
export const fmtMiB = (bytes) => `${(Number(bytes || 0) / MB).toFixed(1)} MiB`;
/* 자산 경로는 앱 루트 기준(js/ 의 부모) — demo/tinyasr-lab.html 같은 하위 페이지에서도 같은 자산을 찾는다 */
const APP_BASE = new URL("../", import.meta.url);
const assetUrl = (p) => new URL(p, APP_BASE).href;
const modelKey = (f) => assetUrl(TINYASR.base + f.name);

/* ── 순수 함수: tinyasr 낱자 토큰 → 문단/문장 (노드·브라우저 공용, 테스트 대상) ── */
/* 문단 경계 토큰: CLI JSON 은 "\\n\\n"(역슬래시+n) 으로, 라이브러리 토큰은 실제 줄바꿈으로 올 수 있다 */
export function isParagraphToken(t) {
  const s = String(t == null ? "" : t);
  if (!s.trim()) return false;
  const norm = s.replace(/\\n/g, "\n").replace(/[ \t]/g, "");
  return /^\n+$/.test(norm);
}

export function wordsToPreview(words) {
  const paras = [];
  const segs = [];
  let cur = "", segTxt = "", segStart = null, segEnd = null;
  const flushSeg = () => {
    if (segTxt.trim()) segs.push({ start: segStart ?? 0, end: segEnd ?? 0, text: segTxt.trim() });
    segTxt = ""; segStart = null; segEnd = null;
  };
  for (const w of words || []) {
    const raw = String((w && w.text) || "");
    if (isParagraphToken(raw)) {                               // 문단 경계 토큰
      if (cur.trim()) paras.push(cur.trim());
      cur = ""; flushSeg();
      continue;
    }
    const t = raw.replace(/\u2581/g, " ");
    if (cur && !w.join) cur += " ";
    cur += t;
    if (segTxt && !w.join) segTxt += " ";
    segTxt += t;
    const st = Number(w.start), en = Number(w.end);
    if (Number.isFinite(st)) segStart = segStart == null ? st : Math.min(segStart, st);
    if (Number.isFinite(en)) segEnd = segEnd == null ? en : Math.max(segEnd, en);
    if (/[.?!"”’]$/.test(segTxt.trim())) flushSeg();
  }
  if (cur.trim()) paras.push(cur.trim());
  flushSeg();
  return { text: paras.join("\n\n"), paragraphs: paras, segments: segs };
}

/* ── WASM·모델 자산 ──────────────────────────────────────────────────────── */
const hasCaches = () => typeof caches !== "undefined" && typeof caches.open === "function";

export function tinySupported() {
  return typeof WebAssembly === "object" && typeof Worker === "function" && hasCaches()
    && typeof DecompressionStream === "function";
}

/* 캐시·다운로드 현황: { supported, cached(0~3), bytes, total, ready } */
export async function tinyModelStatus() {
  const out = { supported: tinySupported(), cached: 0, bytes: 0, total: TINYASR.totalBytes, ready: false };
  if (!out.supported) return out;
  try {
    const c = await caches.open(TINYASR.cacheName);
    for (const f of TINYASR.files) {
      const hit = await c.match(modelKey(f));
      if (hit) { out.cached++; out.bytes += Number(hit.headers.get("x-hemory-bytes")) || f.bytes; }
    }
    out.ready = out.cached === TINYASR.files.length;
  } catch {}
  return out;
}

export async function tinyClearModelCache() {
  if (!hasCaches()) return false;
  try { return await caches.delete(TINYASR.cacheName); } catch { return false; }
}

async function gunzip(buf) {
  const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;
  return await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

async function fetchModel(f, onProgress) {
  const c = await caches.open(TINYASR.cacheName);
  const key = modelKey(f);
  const hit = await c.match(key);
  if (hit) { onProgress?.(f.bytes, f.bytes); return await hit.arrayBuffer(); }
  const url = key;
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length")) || f.bytes;
  const parts = [];
  let got = 0;
  if (res.body && res.body.getReader) {
    const rd = res.body.getReader();
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      parts.push(value); got += value.length; onProgress?.(got, total);
    }
  } else {
    const ab = await res.arrayBuffer(); parts.push(ab); got = ab.byteLength; onProgress?.(got, total);
  }
  const raw = new Blob(parts);
  // 다음에는 다시 받지 않게 기기에 캐시(앱 셸 캐시와 분리된 이름 — 서비스워커 정리에서도 보존)
  try { await c.put(key, new Response(raw, { headers: { "Content-Type": "application/octet-stream", "x-hemory-bytes": String(got) } })); } catch {}
  return await raw.arrayBuffer();
}

async function loadWasm(onStatus) {
  let lastErr = null;
  for (const path of TINYASR.wasm) {
    try {
      onStatus?.(`로컬 엔진 불러오는 중… (${path.split("/").pop()})`);
      const r = await fetch(assetUrl(path), { cache: "no-cache" });
      if (!r.ok) { lastErr = new Error(`${path}: HTTP ${r.status}`); continue; }
      const buf = await r.arrayBuffer();
      if (path.includes("relaxed") && !WebAssembly.validate(buf)) continue;   // relaxed SIMD 미지원 기기 → 기본 빌드
      return { path, buf };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("TinyASR WASM 파일을 불러오지 못했습니다");
}

/* ── 오디오 디코딩: 어떤 컨테이너든 16 kHz 모노 Float32 로 (기기 안에서만) ── */
export async function decodeTo16k(blob, maxSec = TINYASR.maxSec) {
  const ab = await blob.arrayBuffer();
  let buf = null;
  try { buf = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(ab); } catch { buf = null; }
  if (!buf) {
    const AC = window.AudioContext || window.webkitAudioContext;
    const tmp = new AC();
    try { buf = await tmp.decodeAudioData(ab); } finally { try { await tmp.close(); } catch {} }
  }
  let x;
  if (buf.sampleRate === 16000) {
    x = new Float32Array(buf.length);
    const n = buf.numberOfChannels || 1;
    for (let ch = 0; ch < n; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < d.length; i++) x[i] += d[i] / n;
    }
  } else {
    const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(buf.duration * 16000)), 16000);
    const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
    x = (await off.startRendering()).getChannelData(0).slice();
  }
  const totalSec = x.length / 16000;
  let truncated = false;
  if (maxSec && x.length > maxSec * 16000) { x = x.slice(0, maxSec * 16000); truncated = true; }
  return { x, totalSec, usedSec: x.length / 16000, truncated };
}

/* ── 엔진 워커(1개 유지) ────────────────────────────────────────────────── */
const st = { worker: null, ready: null, seq: 0, wait: new Map(), booted: false };

function ensureWorker() {
  if (st.worker) return st.worker;
  const w = new Worker(new URL("./tinyasr-worker.js", import.meta.url), { name: "hemory-tinyasr" });
  w.onmessage = (ev) => {
    const m = ev.data || {};
    if (m.type === "ready") { st.booted = true; st.wait.get("init")?.resolve(m); st.wait.delete("init"); return; }
    if (m.type === "error") {
      const key = m.id != null && st.wait.has(m.id) ? m.id : (st.wait.has("init") ? "init" : null);
      if (key != null) { st.wait.get(key)?.reject(new Error(m.text || "로컬 엔진 오류")); st.wait.delete(key); }
      return;
    }
    const p = st.wait.get(m.id);
    if (p) p.onmsg(m);
  };
  w.onerror = (e) => {
    const err = new Error("로컬 엔진 워커 오류: " + (e.message || e.type || "error"));
    for (const [, p] of st.wait) p.reject(err);
    st.wait.clear(); st.worker = null; st.ready = null; st.booted = false;
  };
  st.worker = w;
  return w;
}

async function bootEngine(onStatus, onProgress) {
  if (st.ready) return st.ready;
  st.ready = (async () => {
    const w = ensureWorker();
    const wasm = await loadWasm(onStatus);
    const bufs = {};
    let doneBytes = 0;
    const allCached = (await tinyModelStatus()).cached === TINYASR.files.length;
    for (let i = 0; i < TINYASR.files.length; i++) {
      const f = TINYASR.files[i];
      const label = allCached ? "캐시에서 불러오는 중" : "처음 한 번만 내려받는 중";
      onStatus?.(`${label} · ${f.label} (${i + 1}/3)`);
      const gz = await fetchModel(f, (got, total) => onProgress?.(doneBytes + Math.min(got, f.bytes), TINYASR.totalBytes, f.label));
      doneBytes += f.bytes;
      bufs[f.key] = await gunzip(gz);
      onProgress?.(doneBytes, TINYASR.totalBytes, f.label);
    }
    onStatus?.("로컬 엔진 준비 중…");
    const p = new Promise((resolve, reject) => st.wait.set("init", { resolve, reject, onmsg: () => {} }));
    w.postMessage({ type: "init", wasm: wasm.buf, lang: TINYASR.lang, model: bufs.ko, vad: bufs.vad, para: bufs.para },
      [wasm.buf, bufs.ko, bufs.vad, bufs.para]);
    return await p;
  })();
  try { return await st.ready; } catch (e) { st.ready = null; st.booted = false; try { st.worker?.terminate(); } catch {} st.worker = null; throw e; }
}

export function tinyReset() {
  try { st.worker?.terminate(); } catch {}
  st.worker = null; st.ready = null; st.booted = false; st.wait.clear();
}

/* ── 미리보기 실행 ────────────────────────────────────────────────────────
   blob: 오디오(또는 오디오가 든 mp4). 반환 { text, paragraphs, segments, meta } — 저장하지 않는다. */
export async function tinyPreview(blob, { onStatus = () => {}, onProgress = () => {} } = {}) {
  if (!tinySupported()) {
    throw new Error("이 브라우저에서는 로컬 미리보기를 쓸 수 없습니다 (WebAssembly · DecompressionStream · CacheStorage 필요 · iOS 16.4+ Safari)");
  }
  onStatus?.("오디오 준비 중…");
  const dec = await decodeTo16k(blob, TINYASR.maxSec);
  await bootEngine(onStatus, onProgress);
  onStatus?.(`기기에서 인식 중… (앞 ${(dec.usedSec >= 60 ? `${Math.floor(dec.usedSec / 60)}분 ${Math.round(dec.usedSec % 60)}초` : `${Math.round(dec.usedSec)}초`)}, beam ${TINYASR.beam})`);
  const id = ++st.seq;
  const w = ensureWorker();
  const res = await new Promise((resolve, reject) => {
    st.wait.set(id, {
      resolve, reject,
      onmsg: (m) => {
        if (m.type === "progress") {
          const frac = m.totalSec > 0 ? Math.min(1, (m.pos || 0) / m.totalSec) : 0;
          onProgress?.(frac, 1, "인식");
          if (m.pos != null) onStatus?.(`기기에서 인식 중… ${Math.round(frac * 100)}%`);
        } else if (m.type === "result") { st.wait.delete(id); resolve(m); }
      },
    });
    w.postMessage({ type: "transcribe", id, x: dec.x, beam: TINYASR.beam, lang: TINYASR.lang }, [dec.x.buffer]);
  });
  const pv = wordsToPreview(res.words || []);
  return {
    ...pv,
    meta: {
      audioSec: Math.round(dec.totalSec * 10) / 10, usedSec: Math.round(dec.usedSec * 10) / 10, truncated: dec.truncated,
      sec: Math.round((res.sec || 0) * 10) / 10, rtf: res.rtf || null, speedup: res.rtf ? Math.round((1 / res.rtf) * 10) / 10 : null,
      chars: pv.text.replace(/\s/g, "").length, sentences: pv.segments.length, beam: TINYASR.beam, lang: TINYASR.lang,
      engine: "tinyasr-wasm", local: true,
    },
  };
}

export const TINY_LICENSE = { name: "TinyASR", license: TINYASR.license, source: TINYASR.source };
