/* Hemory v2.1.0 — TinyASR 단일 스레드 WASM 워커 (classic worker, 의존성 0)
   tinyasr C API(wasm)만 부른다: tinyasr_alloc/load/set_para/file_new/file_push/file_next/file_finish/file_free.
   · 단일 스레드 빌드(tinyasr.wasm / tinyasr-relaxed.wasm) — WebAssembly.Memory 는 이 워커 안에서만 산다.
   · 모델은 init 때 한 번 올려 두고 재사용한다. 오디오·전사문은 워커 밖으로 나가지 않는다(페이지 안에서만 이동).
   · 라이선스: TinyASR © dkaraush — Apache-2.0 (https://github.com/dkaraush/tinyasr) */
"use strict";
let X = null;            // wasm exports
let modelPtr = 0;        // tinyasr_models*
let ready = false;

const mem = () => new Uint8Array(X.memory.buffer);
const str = (p) => { if (!p) return null; const m = mem(); let e = p; while (m[e]) e++; return new TextDecoder().decode(m.slice(p, e)); };
const put = (bytes) => { const p = X.tinyasr_alloc(bytes.length); mem().set(bytes, p); return [p, bytes.length]; };
const free = ([p, n]) => { X.tinyasr_dealloc(p, n); };

self.onmessage = (ev) => {
  const m = ev.data || {};
  try {
    if (m.type === "init") {
      const t0 = performance.now();
      X = new WebAssembly.Instance(new WebAssembly.Module(m.wasm), { env: { now: () => performance.now() / 1000 } }).exports;
      const a = put(new Uint8Array(m.model));
      const v = put(new Uint8Array(m.vad));
      const err = X.tinyasr_alloc(256);
      mem()[err] = 0;
      const mp = X.tinyasr_load(a[0], a[1], v[0], v[1], err, 256);
      free(a); free(v);
      const e = str(err); X.tinyasr_dealloc(err, 256);
      if (!mp) throw new Error(e || "한국어 모델을 불러오지 못했습니다");
      if (m.para) {
        const pb = put(new Uint8Array(m.para));
        const pe = X.tinyasr_alloc(256); mem()[pe] = 0;
        X.tinyasr_set_para(mp, pb[0], pb[1], pe, 256);
        free(pb); X.tinyasr_dealloc(pe, 256);
      }
      modelPtr = mp; ready = true;
      self.postMessage({ type: "ready", ms: Math.round(performance.now() - t0) });
      return;
    }
    if (m.type === "transcribe") {
      if (!ready) throw new Error("로컬 엔진이 아직 준비되지 않았습니다");
      const t0 = performance.now();
      const lang = put(new TextEncoder().encode((m.lang || "ko") + "\0"));
      const err = X.tinyasr_alloc(512); mem()[err] = 0;
      const f = X.tinyasr_file_new(modelPtr, lang[0], m.beam || 4, err, 512);
      const e = str(err); free(lang); X.tinyasr_dealloc(err, 512);
      if (!f) throw new Error(e || "인식을 시작하지 못했습니다");
      const x = m.x, totalSec = x.length / 16000;
      const words = [];
      const drain = () => {
        for (let r; (r = X.tinyasr_file_next(f));) {
          try { const arr = JSON.parse(str(r)); if (Array.isArray(arr)) for (const w of arr) words.push(w); } catch {}
        }
      };
      let lastPost = 0;
      for (let off = 0; off < x.length; off += 80000) {          // 5초 청크
        const ch = x.subarray(off, Math.min(off + 80000, x.length));
        const p = X.tinyasr_alloc(ch.length * 4);
        new Float32Array(X.memory.buffer, p, ch.length).set(ch);
        X.tinyasr_file_push(f, p, ch.length);
        X.tinyasr_dealloc(p, ch.length * 4);
        drain();
        if (performance.now() - lastPost > 400) {
          lastPost = performance.now();
          self.postMessage({ type: "progress", id: m.id, pos: X.tinyasr_file_position(f), totalSec });
        }
      }
      X.tinyasr_file_finish(f);
      drain();
      let pos = 0;
      try { pos = X.tinyasr_file_position(f); } catch {}
      self.postMessage({ type: "progress", id: m.id, pos: totalSec, totalSec });
      X.tinyasr_file_free(f);
      const sec = (performance.now() - t0) / 1000;
      self.postMessage({ type: "result", id: m.id, words, sec, rtf: totalSec > 0 ? sec / totalSec : 0, pos });
      return;
    }
  } catch (err) {
    self.postMessage({ type: "error", id: m.id, text: String((err && err.message) || err) });
  }
};
