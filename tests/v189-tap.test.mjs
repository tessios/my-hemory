/* Hemory v1.8.9 — 탭(analyser) 상태 기계를 실제 Recorder 로 검증
   ─────────────────────────────────────────────────────────────
   클로드·제미나이 검토가 지적한 두 가지를 회귀 테스트로 고정한다.
     ① 8비트(바이트) rms 0 은 **조용한 방에서도 정상**이다 — float 로 판정해야 오탐이 없다.
     ② 탭이 실제로 죽었으면(모든 float 샘플 0) '확인 중/신호 없음'으로 올라가고,
        소리가 돌아오면 즉시 live 로 복구된다.

   실행: TZ=Asia/Seoul node --test tests/v189-tap.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";

/* ── 가짜 브라우저 ─────────────────────────────────────────── */
let mode = "quiet";           // quiet | loud | zero
let clock = 0;

class FakeTrack extends EventTarget {
  constructor() { super(); this.kind = "audio"; this.readyState = "live"; this.muted = false; this.enabled = true; this.label = "iPhone 마이크"; }
  stop() { this.readyState = "ended"; }
}
class FakeStream {
  constructor() { this.track = new FakeTrack(); }
  getAudioTracks() { return [this.track]; }
  getTracks() { return [this.track]; }
}
class FakeAnalyser {
  constructor(ctx) { this.ctx = ctx; this.fftSize = 512; this.frequencyBinCount = 256; this.smoothingTimeConstant = 0.2; }
  /* float: 조용한 방은 1e-5 수준, 발화는 0.05, 죽은 탭은 정확히 0 */
  getFloatTimeDomainData(buf) {
    const v = mode === "loud" ? 0.05 : mode === "quiet" ? 0.00002 : 0;
    for (let i = 0; i < buf.length; i++) buf[i] = i % 2 ? v : -v;
    if (mode === "zero") for (let i = 0; i < buf.length; i++) buf[i] = 0;
  }
  /* 8비트: 조용한 방(2e-5)은 128 로 반올림된다 — 실제 브라우저와 같은 함정 */
  getByteTimeDomainData(buf) {
    for (let i = 0; i < buf.length; i++) buf[i] = 128;
  }
  connect() {} disconnect() {}
}
class FakeAudioContext {
  constructor() { this.state = "running"; this.destination = { connect() {} }; }
  get currentTime() { clock += 0.25; return clock; }     // 렌더 시계가 흐른다
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createAnalyser() { return new FakeAnalyser(this); }
  createGain() { return { gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {}, disconnect() {} }; }
  createMediaStreamDestination() { return { connect() {}, disconnect() {}, stream: new FakeStream() }; }
  createBuffer() { return {}; }
  createBufferSource() { return { buffer: null, connect() {}, start() {} }; }
  async resume() { this.state = "running"; }
  async close() {}
}
class FakeMediaRecorder {
  static isTypeSupported() { return true; }
  constructor() { this.state = "inactive"; this.ondataavailable = null; this.onstop = null; }
  start() { this.state = "recording"; }
  stop() { this.state = "inactive"; queueMicrotask(() => this.onstop?.()); }
  pause() { this.state = "paused"; }
  resume() { this.state = "recording"; }
}

globalThis.window = { MediaRecorder: FakeMediaRecorder, AudioContext: FakeAudioContext, addEventListener() {}, removeEventListener() {} };
globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
globalThis.MediaRecorder = FakeMediaRecorder;
globalThis.AudioContext = FakeAudioContext;
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    mediaDevices: { async getUserMedia() { return new FakeStream(); } },
    permissions: { query: async () => ({ state: "granted" }) },
    wakeLock: undefined,
  },
});

const { Recorder, releaseMic } = await import("../js/record.js");
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test("조용한 방(바이트 0·float 1e-5)은 '죽음'이 아니다 — 말한 구간은 0 이지만 측정은 살아 있다", async () => {
  mode = "quiet";
  const R = new Recorder();
  let dead = 0;
  R.onSignalDead = () => { dead++; };
  await R.start({ vad: true, keepMic: true });
  await tick(400);
  assert.equal(R.tapState, "live");
  assert.equal(R.speechReady, true, "조용해도 측정은 살아 있어야 한다(00:00 은 정직한 0)");
  assert.equal(R.signalDead, false, "조용한 방을 신호 없음으로 올리면 안 된다");
  assert.equal(dead, 0);
  assert.ok(R.speechSec < 1, `말이 없으면 거의 0 이어야 한다(${R.speechSec})`);
  const out = await R.stop();
  assert.equal(out.vad, true);
  releaseMic();
});

test("탭이 실제로 죽으면(모든 float 0) dead → signalDead, 소리가 돌아오면 즉시 live", async () => {
  mode = "zero";
  const R = new Recorder();
  const notified = [];
  R.onSignalDead = (e) => notified.push(e);
  await R.start({ vad: true, keepMic: true });

  // 4초 가까이 0 이 이어졌다고 가정하고 틱을 돌린다
  R._tapZeroMs = 3900;
  R._levelTick();                              // 200ms 더 → 임계 도달 → 다시 붙이기(checking)
  assert.equal(R.tapState, "checking");
  assert.equal(R.speechReady, false, "판정 전에는 숫자를 보여 주지 않는다");

  R._reviveCheckAt = 0;                        // 판정 시각 도달
  R._levelTick();                              // 아직 0 → dead, 실패 1
  assert.equal(R.tapState, "dead");
  assert.equal(R.speechReady, false);

  R._tapBackoff = 0; R._tapRetryAt = 0;
  R._levelTick();                              // dead 상태에서 재시도 → 다시 붙인다
  assert.equal(R.tapState, "checking");
  R._reviveCheckAt = 0;
  R._levelTick();                              // 또 0 → 실패 2 → signalDead 알림
  assert.equal(R.tapState, "dead");
  assert.equal(R.signalDead, true);
  assert.equal(notified.length, 1);

  // 소리가 돌아오면(마이크 재연결) 즉시 살아난다
  mode = "loud";
  R._levelTick();
  assert.equal(R.tapState, "live");
  assert.equal(R.signalDead, false);
  assert.equal(R.speechReady, true);

  await tick(60);
  assert.ok(R.speechSec > 0, "복구 뒤에는 말한 구간을 다시 센다");
  await R.stop();
  releaseMic();
});

test("마이크가 muted(전화·Siri)면 '중단됨'으로 두고 죽음으로 세지 않는다", async () => {
  mode = "loud";
  const R = new Recorder();
  await R.start({ vad: true, keepMic: true });
  await tick(300);
  R.stream.getAudioTracks()[0].muted = true;
  R._levelTick();
  assert.equal(R.tapState, "interrupted");
  assert.equal(R.speechReady, false);
  R.stream.getAudioTracks()[0].muted = false;
  R._levelTick();
  assert.equal(R.tapState, "live");
  await R.stop();
  releaseMic();
});
