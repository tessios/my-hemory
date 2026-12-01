/* Hemory v1.9.3 — 앱을 다녀오면 마이크가 다시 안 살아나고 레드 막대가 남던 문제
   ─────────────────────────────────────────────────────────────
   David님 보고(2026-12-01 11:16~11:17, IMG_7475·IMG_7476):
     "나갔다가 들어오면 마이크연결해도 연결안되고 빨간색 남는거 같음"
   사진: 복귀 → iOS 마이크 허용 창 → Allow → 예약 녹음 재시작("녹음 중 00:02",
   "예약 녹음 중 00:27")인데 레벨 막대가 빨간 점, 문구는 "말한 구간 — · 마이크 신호 없음".

   클로드('김윤찬프로 사용 프로젝트') 검토(2026-12-01 11:23) 결론:
   signalDead 는 '트랙 live·muted 아님'일 때만 오르는 판정이므로, 이때의 0 은 마이크가 아니라
   **분석 그래프(AudioContext)** 쪽이다. iOS 는 복귀 뒤 컨텍스트를 interrupted/suspended 로
   굳히거나 state 는 running 인데 currentTime 이 멈춘 상태를 만든다. 예전 코드는
   (a) 공유 컨텍스트를 closed 전까지 재사용만 하고 새로 만들 길이 없었고,
   (b) 대여 마이크가 새 스트림으로 바뀌어도 녹음기는 옛 스트림을 물고 있었으며,
   (c) 하드 스톱(muted/ended)이면 아무에게도 알리지 않고 return 해 앱이 영영 몰랐다.

   이 파일은 그 세 가지를 고정한다. 실행: node --test tests/v193.test.mjs
*/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = readFileSync(join(root, "js", "app.js"), "utf8");
const recSrc = readFileSync(join(root, "js", "record.js"), "utf8");
const lifeSrc = readFileSync(join(root, "js", "lifecycle.js"), "utf8");
const ver = JSON.parse(readFileSync(join(root, "version.json"), "utf8"));

/* ── 버전 ─────────────────────────────────────────────────── */
test("버전 1.9.3 — version.json·서비스워커·config·index 가 함께 올라간다", () => {
  assert.equal(ver.version, "1.9.3");
  assert.match(readFileSync(join(root, "sw.js"), "utf8"), /hemory-v1\.9\.3/);
  assert.match(readFileSync(join(root, "js", "config.js"), "utf8"), /version:\s*"1\.9\.3"/);
  const html = readFileSync(join(root, "index.html"), "utf8");
  assert.match(html, /app\.js\?v=1\.9\.3/);
  assert.match(html, /app\.css\?v=1\.9\.3/);
});

/* ── 가짜 브라우저 환경 ──────────────────────────────────── */
let gumCalls = 0;
const streams = [];
const recorders = [];

class FakeTrack extends EventTarget {
  constructor() { super(); this.kind = "audio"; this.readyState = "live"; this.muted = false; this.enabled = true; this.label = "iPhone 마이크"; }
  getSettings() { return { sampleRate: 48000 }; }
  stop() { if (this.readyState === "ended") return; this.readyState = "ended"; this.dispatchEvent(new Event("ended")); }
  interrupt() { this.muted = true; this.dispatchEvent(new Event("mute")); }
  restore() { this.muted = false; this.dispatchEvent(new Event("unmute")); }
  end() { if (this.readyState === "ended") return; this.readyState = "ended"; this.dispatchEvent(new Event("ended")); }
}
class FakeStream {
  constructor() { this.track = new FakeTrack(); }
  getAudioTracks() { return [this.track]; }
  getTracks() { return [this.track]; }
}
class FakeAnalyser {
  constructor(ctx) { this.ctx = ctx; this.fftSize = 512; this.frequencyBinCount = 256; this.smoothingTimeConstant = 0.2; }
  connect() {} disconnect() {}
  getFloatTimeDomainData(buf) { const v = this.ctx.noise || 0; for (let i = 0; i < buf.length; i++) buf[i] = i % 2 ? -v : v; }
  getByteTimeDomainData(buf) { for (let i = 0; i < buf.length; i++) buf[i] = 128 + Math.round((this.ctx.noise || 0) * 127) * (i % 2 ? -1 : 1); }
}
class FakeAudioContext {
  constructor() { this.state = "running"; this.currentTime = 0; this.noise = 0.02; this.destination = { connect() {} }; this.closed = false; this.allowResume = true; }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createAnalyser() { return new FakeAnalyser(this); }
  createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
  createMediaStreamDestination() { return { connect() {}, stream: null }; }
  async resume() { if (this.allowResume) this.state = "running"; return undefined; }
  async close() { this.closed = true; this.state = "closed"; }
}
class FakeMediaRecorder {
  static isTypeSupported(t) { return t === "audio/mp4"; }
  constructor(stream) { this.stream = stream; this.state = "inactive"; this.ondataavailable = null; this.onstop = null; recorders.push(this); }
  start() { this.state = "recording"; }
  requestData() { this.ondataavailable?.({ data: new Blob(["chunk"]) }); }
  stop() {
    if (this.state === "inactive") { queueMicrotask(() => this.onstop?.()); return; }
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["tail"]) });
    queueMicrotask(() => this.onstop?.());
  }
}

globalThis.window = {
  MediaRecorder: FakeMediaRecorder,
  AudioContext: FakeAudioContext,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
globalThis.MediaRecorder = FakeMediaRecorder;
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    mediaDevices: {
      async getUserMedia() { gumCalls++; const s = new FakeStream(); streams.push(s); return s; },
    },
    permissions: undefined,
  },
});

const rec = await import("../js/record.js");
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const newStream = () => { const s = new FakeStream(); streams.push(s); return s; };

/* ── ① 스트림 교체는 rotateTo 하나의 원자적 동작 ───────────────────
   새 MediaRecorder 를 새 스트림으로 먼저 시작하고, 옛 녹음기는 그 뒤에 마감한다. */
test("rotateTo — 새 스트림으로 옮기며 옛 파일을 마감하고, 죽음 표시를 지운다", async () => {
  rec.releaseMic();
  const R = new rec.Recorder();
  await R.start({ vad: false, keepMic: true });
  const A = R.stream;
  assert.ok(A);
  const B = newStream();

  /* 이전 상태를 '죽음'으로 만들어 둔다 — 교체 뒤에는 지워져야 한다 */
  R.signalDead = true;
  R._tapFails = 3;
  R.tapState = "dead";

  const nBefore = recorders.length;
  const out = await R.rotateTo(B);
  assert.ok(out && out.blob && out.blob.size > 0, "옛 구간의 오디오를 담아 돌려준다");
  assert.equal(R.stream, B, "녹음기가 새 스트림을 물어야 한다");
  const made = recorders.slice(nBefore);
  assert.ok(made.length >= 1, "새 녹음기를 만든다");
  assert.equal(made[made.length - 1].stream.getAudioTracks()[0], B.getAudioTracks()[0], "새 MediaRecorder 는 새 스트림으로 시작");
  assert.equal(R.signalDead, false, "빨간 막대·'마이크 신호 없음' 표시가 남으면 안 된다");
  assert.equal(R._tapFails, 0);
  assert.notEqual(R.tapState, "dead");
  assert.ok(R.analyser, "탭(analyser)을 새 스트림에 다시 붙인다");
  assert.equal(A.getAudioTracks()[0].readyState, "live", "옛 트랙 정리는 파일 저장 뒤에 앱이 한다");
  await R.stop();
});

test("adoptStream — 새 스트림을 받으면 죽음 표시를 초기화한다", async () => {
  rec.releaseMic();
  const R = new rec.Recorder();
  await R.start({ vad: false, keepMic: true });
  R.signalDead = true; R._tapFails = 2; R.tapState = "dead";
  const B = newStream();
  R.adoptStream(B);
  assert.equal(R.stream, B);
  assert.equal(R.signalDead, false);
  assert.equal(R._tapFails, 0);
  await R.stop();
});

/* ── ② 스트림이 죽으면 앱에 알린다 ───────────────────────────
   예전에는 hardStop/muted 에서 조용히 return 해 앱이 영영 몰랐다. */
test("_levelTick — 녹음기 트랙이 끝나면 onStreamLost 로 앱에 알린다", async () => {
  rec.releaseMic();
  const R = new rec.Recorder();
  await R.start({ vad: false, keepMic: true });
  let lost = null;
  R.onStreamLost = (e) => { lost = e; };
  R.stream.getAudioTracks()[0].end();
  await tick(1900);                      // STREAM_LOST_MS(1.5초) + 감시 틱(200ms)
  assert.ok(lost, "스트림을 잃었다는 알림이 와야 한다");
  assert.equal(lost.reason, "ended");
  assert.equal(R.tapState, "dead");
  await R.stop();
});

/* ── ③ 컨텍스트가 굳으면 '마이크 문제'로 판정하지 않는다 ────────────
   signalDead(마이크 재오픈)로 넘기면 마이크만 버리고 같은 0 을 반복한다. */
test("_levelTick — AudioContext 가 running 이 아니면 마이크 판정 대신 'checking' 으로 둔다", async () => {
  rec.releaseMic();
  const R = new rec.Recorder();
  await R.start({ vad: true, keepMic: true });
  /* 시작 직후 컨텍스트가 굳은 상황(iOS 복귀) */
  R.ctx.state = "suspended";
  R.ctx.allowResume = false;
  R.tapState = "live";
  R._tapFails = 0;
  await tick(2600);
  assert.equal(R.signalDead, false, "컨텍스트 문제를 마이크 신호 없음으로 단정하면 안 된다");
  assert.equal(R._tapFails, 0, "컨텍스트가 굳은 동안 tapFails 를 쌓지 않는다");
  assert.equal(R.tapState, "checking", "측정 대기로 두고 앱의 복구를 기다린다");
  await R.stop();
});

/* ── ④ 굳은 컨텍스트는 새로 만든다 ─────────────────────────── */
test("unlockAudio({force}) — interrupted 컨텍스트를 버리고 새 컨텍스트를 만든다", async () => {
  const before = rec.unlockAudio();
  before.state = "interrupted";
  before.allowResume = false;
  let notified = null;
  const off = rec.onAudioCtxChange((c) => { notified = c; });
  const next = rec.unlockAudio({ force: true });
  off();
  assert.notEqual(next, before, "굳은 컨텍스트를 재사용하면 안 된다");
  assert.notEqual(rec.audioContextIfAny(), before);
  assert.equal(notified, next, "컨텍스트가 바뀌면 알린다");
});

test("rebuildAudioContext — state 가 running 이어도 새로 만들 수 있다(당기지 않는 그래프)", () => {
  const before = rec.unlockAudio();
  assert.equal(before.state, "running");
  const next = rec.rebuildAudioContext();
  assert.notEqual(next, before);
  assert.equal(rec.audioContextIfAny(), next);
});

test("retargetAudio — 새 컨텍스트에 탭을 다시 붙이고 측정 상태를 초기화한다", async () => {
  rec.releaseMic();
  const R = new rec.Recorder();
  await R.start({ vad: true, keepMic: true });
  const old = R.ctx;
  const next = rec.rebuildAudioContext();
  assert.notEqual(next, old);
  assert.equal(R.retargetAudio(), true);
  assert.equal(R.ctx, next, "녹음기가 새 컨텍스트를 쓴다");
  assert.ok(R.analyser);
  assert.equal(R.signalDead, false);
  await R.stop();
});

/* ── ⑤ 앱 배선 (소스 수준) ───────────────────────────────── */
test("앱 — 마이크가 새로 연결되면(onMicChange) 녹음기 스트림을 그 스트림으로 옮긴다", () => {
  const i = appSrc.indexOf("onMicChange((s) =>");
  const body = appSrc.slice(i, i + 900);
  assert.match(body, /syncRecorderStream\("mic-change"\)/);
  assert.match(body, /micStream\(\) !== S\.recorder\.stream/);
});

test("앱 — 복귀 경로와 워치독이 스트림 어긋남·굳은 컨텍스트를 고친다", () => {
  assert.match(appSrc, /async function syncRecorderStream/);
  assert.match(appSrc, /function repairAudio/);
  assert.match(appSrc, /await segRotate\(\{ stream: lease \}\)/);
  assert.match(recSrc, /async rotateTo\(stream\)/);
  assert.match(appSrc, /S\.recorder\.onStreamLost = \(\) => \{ syncRecorderStream\("stream-lost"\)/);
  const w = appSrc.slice(appSrc.indexOf('if (micStatus().live && micStream() && micStream() !== R.stream)'), appSrc.indexOf('if (micStatus().live && micStream() && micStream() !== R.stream)') + 400);
  assert.match(w, /syncRecorderStream\("watch"\)/);
  assert.match(w, /recoverMicStream\("watch"\)/);
});

test("앱 — 복귀 시 오디오 세션 종류를 다시 잡는다(iOS 가 초기화하는 경우)", () => {
  const i = appSrc.indexOf("async function resumeRecordingAfterBackground()");
  const body = appSrc.slice(i, i + 1200);
  assert.match(body, /navigator\.audioSession\.type = "play-and-record"/);
});

test("탭의 마지막 축은 gain(0)→destination — WebKit 이 스트림 목적지만 물린 그래프를 안 당길 수 있다", () => {
  const i = recSrc.indexOf("_buildTap() {");
  const body = recSrc.slice(i, i + 1600);
  const iGain = body.indexOf("createGain()");
  const iStream = body.indexOf("createMediaStreamDestination");
  assert.ok(iGain > 0, "gain(0)→destination 을 기본으로 쓴다");
  assert.ok(iStream > iGain, "스트림 목적지는 폴백으로만");
});

test("문구 — 컨텍스트가 굳었으면 '마이크 신호 없음'이 아니라 '화면을 탭하세요'", async () => {
  const { speechLabel } = await import("../js/lifecycle.js");
  assert.equal(speechLabel({ tapState: "dead", signalDead: true, ctxRunning: false }), "말한 구간 확인 중 · 화면을 탭하세요");
  assert.equal(speechLabel({ tapState: "dead", signalDead: true }), "말한 구간 — · 마이크 신호 없음");
  assert.match(lifeSrc, /ctxRunning = true/);
});

/* ── ⑥ 곁들여: 이전 버전의 회귀 방지 ─────────────────────── */
test("30분 회전(rotate)은 그대로 — 스트림을 바꾸지 않는다", () => {
  const i = recSrc.indexOf("async rotate() {");
  const body = recSrc.slice(i, i + 1800);
  assert.match(body, /_makeRecorder\(this\.recStream\)/);
  assert.doesNotMatch(body, /this\.stream = /);
});
