/* Hemory v1.9.5 — 예약 배너가 '말한 구간 확인 중' 에서 34분 동안 굳던 문제
   ─────────────────────────────────────────────────────────────
   David님 보고(2026-12-01 13:21, IMG_7477):
     "말한구간 확인이 계속 뜨는데 오류 수정해주면서 improve할거 클로드랑 찾아봐"
   사진: 예약 녹음 08:30~18:00 · 34:44 · "말한 구간 확인 중" 고정, 레벨 막대는 초록(빨강 아님),
         시간은 계속 흐름. 타임라인에는 11:03(4초)·11:15(4초) 같은 짧은 카드가 일반 카드 높이로 쌓임.

   클로드('김윤찬프로 사용 프로젝트', 2026-12-01 13:35~) 판정:
   문구가 이 상태로 남는 조합은 tapState='checking' + ctxRunning=false + vad=false 이고,
   가장 유력한 경로는 **state 는 running 인데 currentTime 이 멈춘** AudioContext 다.
   v1.9.3 의 repairAudio 는 state 만 보고 '성공'으로 판정해 rebuildTap 만 했고(탭 경로도 같은 분기),
   실패 상한은 하루 단위로 걸렸고, 새 컨텍스트는 동기 판정으로 상한을 태웠고,
   _startCtxWatch 는 '시도했다'는 이유로 한 번 만에 꺼졌다 → 34분 동안 아무 것도 못 고쳤다.

   이 파일은 v1.9.5 의 계약을 고정한다. 실행: node --test tests/v194.test.mjs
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
const cssSrc = readFileSync(join(root, "app.css"), "utf8");
const ver = JSON.parse(readFileSync(join(root, "version.json"), "utf8"));

/* ── 버전 ─────────────────────────────────────────────────── */
test("버전 1.9.5 — version.json·서비스워커·config·index 가 함께 올라간다", () => {
  assert.equal(ver.version, "1.9.9");
  assert.match(readFileSync(join(root, "sw.js"), "utf8"), /hemory-v1\.9\.9/);
  assert.match(readFileSync(join(root, "js", "config.js"), "utf8"), /version:\s*"1\.9\.9"/);
  const html = readFileSync(join(root, "index.html"), "utf8");
  assert.match(html, /app\.js\?v=1\.9\.9/);
  assert.match(html, /app\.css\?v=1\.9\.9/);
});

/* ── 가짜 브라우저 환경 (v193 과 같은 방식) ─────────────────── */
let gumCalls = 0;
const streams = [];
const recorders = [];

class FakeTrack extends EventTarget {
  constructor() { super(); this.kind = "audio"; this.readyState = "live"; this.muted = false; this.enabled = true; this.label = "iPhone 마이크"; }
  getSettings() { return { sampleRate: 48000 }; }
  stop() { if (this.readyState === "ended") return; this.readyState = "ended"; this.dispatchEvent(new Event("ended")); }
  end() { this.stop(); }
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
  constructor() {
    this.state = "running";
    this.noise = 0.02;
    this.destination = { connect() {} };
    this.closed = false;
    this.allowResume = true;
    /* v1.9.5 핵심: state 는 running 인데 currentTime 이 멈추는 상태를 만든다(frozen) */
    this.frozen = false;
    this._t0 = Date.now();
    this._ct = 0;
  }
  get currentTime() { return this.frozen ? this._ct : (Date.now() - this._t0) / 1000; }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createAnalyser() { return new FakeAnalyser(this); }
  createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
  createMediaStreamDestination() { return { connect() {}, stream: null }; }
  createBuffer() { return {}; }
  createBufferSource() { return { buffer: null, connect() {}, disconnect() {}, start() {}, onended: null }; }
  async resume() { if (this.allowResume && !this.frozen) this.state = "running"; return undefined; }
  async close() { this.closed = true; this.state = "closed"; }
}
class FakeMediaRecorder {
  static isTypeSupported(t) { return t === "audio/mp4"; }
  constructor(stream) { this.stream = stream; this.state = "inactive"; this.ondataavailable = null; this.onstop = null; recorders.push(this); }
  start() { this.state = "recording"; }
  pause() { this.state = "paused"; }
  resume() { this.state = "recording"; }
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
    mediaDevices: { async getUserMedia() { gumCalls++; const s = new FakeStream(); streams.push(s); return s; } },
    permissions: undefined,
  },
});

const rec = await import("../js/record.js");
const { speechLabel, STALL_LABEL_SEC } = await import("../js/lifecycle.js");
const { silentVerdict, timelineFlow, FLOW } = await import("../js/pure.js");
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
/* 앞 테스트가 공유 AudioContext 를 굳혀 두었을 수 있다 — 각 테스트는 정상 상태에서 시작한다 */
function resetCtx() {
  const c = rec.audioContextIfAny();
  if (!c) return;
  c.state = "running";
  c.allowResume = true;
  c.frozen = false;
  c.noise = 0.02;
}

/* ── ① 문구: 측정이 오래 멈추면 '측정 멈춤 · 탭하면 재개' ────────────
   12/01 13:21 화면은 signalDead=false 라 '화면을 탭하세요' 가 붙지 않은 채
   '말한 구간 확인 중' 만 34분 떠 있었다 — 무엇을 하면 되는지 알 수 없었다. */
test("speechLabel — 측정 멈춤이 길면 할 일을 적는다(조용한 '확인 중' 금지)", () => {
  assert.equal(STALL_LABEL_SEC, 6);
  assert.equal(speechLabel({ ready: false, tapState: "live", stalledSec: 0 }), "말한 구간 확인 중");
  assert.equal(speechLabel({ ready: false, tapState: "checking", stalledSec: 3 }), "말한 구간 확인 중");
  assert.equal(
    speechLabel({ ready: false, tapState: "checking", stalledSec: 7 }),
    "측정 멈춤 · 탭하면 재개",
  );
  assert.equal(
    speechLabel({ ready: false, tapState: "live", stalledSec: 7 }),
    "측정 멈춤 · 탭하면 재개",
  );
  /* 죽은 탭·중단·신호 없음 안내가 더 구체적이면 그쪽이 먼저다 */
  assert.equal(speechLabel({ ready: false, tapState: "dead", stalledSec: 30 }), "말한 구간 확인 중 · 화면을 탭하세요");
  assert.equal(speechLabel({ tapState: "interrupted", stalledSec: 30 }), "말한 구간 — · 마이크 중단됨(전화·Siri)");
  /* 측정이 살아 있으면 숫자 */
  assert.equal(speechLabel({ ready: true, tapState: "live", speechSec: 65, stalledSec: 30 }), "말한 구간 1:05");
});

/* ── ② 시계가 멈춘 컨텍스트(=34분 고착의 경로)에서 자가 복구 ────────── */
test("_levelTick — state=running·시계 멈춤이면 stall 로 적고, 시계가 돌면 스스로 live 로 돌아온다", async () => {
  resetCtx();
  rec.releaseMic();
  const R = new rec.Recorder();
  await R.start({ vad: true, keepMic: true });
  await tick(400);
  assert.equal(R.tapState, "live", "정상 시작은 live");
  assert.equal(R.speechReady, true);

  const reports = [];
  R.onCtxStalled = (e) => reports.push(e);

  /* iOS 사례: state 는 running 인데 currentTime 이 멈춘다 */
  R.ctx.frozen = true;
  await tick(2400);
  assert.equal(R.ctxClockOk(), false, "시계가 멈추면 '정상'이 아니다");
  assert.equal(R.tapState, "checking", "측정 대기로 내려간다");
  assert.equal(R.ctxRunning, false);
  assert.equal(R.signalDead, false, "마이크가 죽은 것으로 단정하면 안 된다(빨간 막대 금지)");
  assert.ok(R._ctxWatch, "_startCtxWatch 가 살아 있어야 한다(예전엔 한 번 시도하고 꺼졌다)");

  /* 오래 멈춰 있으면 문구가 바뀌고 앱에 (컨텍스트만) 복구를 요청한다 */
  R._stallSince = Date.now() - 9000;
  R._lastLiveAt = Date.now() - 9000;
  await tick(260);
  assert.ok(R.stalledSec >= 8, `stalledSec(${R.stalledSec})`);
  assert.ok(reports.length >= 1, "onCtxStalled 로 앱에 알린다");
  assert.ok(reports[0].clockFrozen, "시계 정지임을 함께 알린다");
  assert.equal(
    speechLabel({ ready: R.speechReady, tapState: R.tapState, signalDead: R.signalDead, stalledSec: R.stalledSec }),
    "측정 멈춤 · 탭하면 재개",
  );

  /* 시계가 다시 돈다 → 첫 틱 오판 없이 live 로 복귀하고 계수가 재개된다 */
  R._stallSince = Date.now() - 9000;
  R._lastLiveAt = Date.now() - 9000;
  R.ctx.frozen = false;
  await tick(1600);
  assert.equal(R.tapState, "live", "시계가 돌면 스스로 live 로 돌아온다");
  assert.equal(R.vad, true, "계수(VAD)도 되살아난다");
  assert.equal(R.speechReady, true);
  assert.equal(R.stalledSec, 0, "복구되면 멈춤 표시가 사라진다");
  assert.equal(R.signalDead, false);
  assert.equal(R._tapFails, 0, "stall 이 풀린 첫 틱을 dead 로 오판하지 않는다");
  await R.stop();
});

/* ── ③ 측정이 오래 멈춰도 마이크(스트림)는 건드리지 않는다 ───────────── */
test("_levelTick — 컨텍스트가 굳어도 마이크 재오픈(dead/signalDead)으로 승격하지 않는다", async () => {
  resetCtx();
  rec.releaseMic();
  const R = new rec.Recorder();
  await R.start({ vad: true, keepMic: true });
  await tick(300);
  R.ctx.state = "suspended";
  R.ctx.allowResume = false;
  await tick(3000);
  assert.equal(R.tapState, "checking");
  assert.equal(R.signalDead, false);
  assert.equal(R._tapFails, 0, "컨텍스트 문제로 tapFails 를 쌓지 않는다(v1.9.3 계약 유지)");
  assert.ok(R.stalledSec >= 1, "멈춤 시간은 따로 센다");
  await R.stop();
});

/* ── ④ 앱: repairAudio 가 '시계'까지 보고, 복귀마다 상한을 다시 연다 ──── */
test("repairAudio — state=running 이어도 시계가 멈췄으면 성공으로 치지 않는다", () => {
  const body = appSrc.slice(appSrc.indexOf("function repairAudio("), appSrc.indexOf("async function resumeAfterBackground()"));
  assert.match(body, /const clockOk = R\.ctx === cur \? R\.ctxClockOk\?\.\(\) !== false : true;/);
  assert.match(body, /if \(cur\?\.state === "running" && clockOk && !force\)/, "시계까지 봐야 성공 분기(v1.9.9: force 면 재생성으로)");
  assert.match(body, /const frozen = cur\?\.state === "running";/, "running 인데 멈춘 경우는 resume 으로 안 풀린다");
  assert.match(body, /_resumeTriedCtx !== cur/, "제스처 없이는 resume 을 먼저, 재생성은 다음 회차에");
  assert.match(body, /_rebuildPendingUntil/, "touchstart+pointerdown 중복 재생성 방지");
  assert.match(body, /setTimeout\(\(\) => \{[\s\S]{0,400}REBUILD_JUDGE_MS\);/, "새 컨텍스트는 비동기로 판정(상한 소진 방지)");
  assert.match(body, /ctxBuilt\+\+/);
  /* 복귀마다 상한·resume 기록을 새로 연다 */
  const resume = appSrc.slice(appSrc.indexOf("async function resumeAfterBackground()"));
  assert.match(resume.slice(0, 600), /_audioRepairFails = 0;/);
  assert.match(resume.slice(0, 600), /_resumeTriedCtx = null;/);
});

test("repairAudio — 무음 버퍼 kick 은 제스처·새 컨텍스트·resume 직후에만", () => {
  assert.match(appSrc, /function kickSilent\(ctx\) \{[\s\S]{0,200}if \(!ctx \|\| ctx\.state !== "running"\) return;/);
  assert.match(appSrc, /kickSilent\(next\)/, "새 컨텍스트 직후");
  assert.match(appSrc, /cur\.resume\?\.\(\)\.then\(\(\) => kickSilent\(cur\)\)/, "resume 이 풀린 직후");
  assert.match(appSrc, /kickSilent\(audioContextIfAny\(\)\)/, "제스처 동기 구간");
  /* 200ms 틱(_levelTick) 안에서는 부르지 않는다 — 노드만 늘어난다 */
  const tickBody = recSrc.slice(recSrc.indexOf("_levelTick() {"), recSrc.indexOf("_streamTrack() {"));
  assert.doesNotMatch(tickBody, /createBufferSource|kickSilent/);
});

test("앱 — 측정 멈춤 신고(onCtxStalled)는 컨텍스트만 다루고 마이크는 건드리지 않는다", () => {
  const i = appSrc.indexOf("S.recorder.onCtxStalled = () => {");
  const body = appSrc.slice(i, i + 420);
  assert.ok(i > 0);
  assert.match(body, /repairAudio\(\{ force: true \}\)/);
  assert.match(body, /renderAutoBar\(\)/);
  assert.doesNotMatch(body, /recoverMicStream|reopenMic|syncRecorderStream/, "제스처 없는 마이크 재오픈 금지(v1.9.3)");
  assert.match(appSrc, /window\.__hemoryDiag = \(\) => \(/, "실기 진단 한 줄");
  assert.match(recSrc, /diag\(\) \{/, "recorder.diag");
});

/* ── ⑤ 측정 커버리지: 반쯤 멈춘 구간을 '무음'으로 단정하지 않는다 ────── */
test("rotateTo/stop — speechCoverage 를 함께 돌려주고, 커버리지가 낮으면 '무음' 판정을 쓰지 않는다", async () => {
  resetCtx();
  rec.releaseMic();
  const R = new rec.Recorder();
  await R.start({ vad: true, keepMic: true });
  await tick(1600);
  const out = await R.stop();
  assert.equal(typeof out.speechCoverage, "number");
  assert.equal(typeof out.speechMeasuredSec, "number");
  assert.ok(out.speechCoverage > 0.5, `정상 녹음의 커버리지(${out.speechCoverage})`);
  assert.equal(out.speechSec != null, true, "정상 구간은 숫자로 저장한다");

  /* 커버리지가 낮으면 speechSec 숫자로 '무음'을 말하지 않는다 */
  assert.deepEqual(
    silentVerdict({ maxRms: 0.03, durationSec: 60, speechSec: 0, vad: true, coverage: 0.2 }),
    { silent: false, reason: "ok" },
  );
  /* 커버리지가 충분하면 기존 규칙 그대로 */
  assert.equal(silentVerdict({ maxRms: 0.03, durationSec: 60, speechSec: 0, vad: true, coverage: 1 }).reason, "no_speech");
  assert.equal(silentVerdict({ maxRms: 0.03, durationSec: 60, speechSec: 12, vad: true, coverage: 1 }).silent, false);
  /* 측정을 아예 못 했으면 '모름'(무음 아님) */
  assert.equal(silentVerdict({ maxRms: null, durationSec: 60, speechSec: null, vad: false }).reason, "unknown");
});

test("maxRms — 0 이 아닌 샘플을 한 번도 못 봤으면 null(무음 단정 금지)", () => {
  assert.match(recSrc, /this\._signalSeen = true;/);
  assert.match(recSrc, /const maxRms = this\._signalSeen \? this\.maxRms : null;/);
});

/* ── ⑥ 화면: 4초짜리 짧은 카드는 한 줄, 배너는 마지막 카드를 가리지 않는다 ── */
test("timelineFlow — compact 카드는 최소 높이 대신 한 줄 높이", () => {
  const t0 = 11 * 60;
  const res = timelineFlow([
    { id: "a", startMin: t0, durationSec: 4, compact: true },
    { id: "b", startMin: t0 + 20, durationSec: 400 },
  ]);
  const [a, b] = res.blocks;
  assert.equal(a.height, FLOW.compactHeight);
  assert.equal(b.height, Math.round(400 / 60 * FLOW.pxPerMin) > FLOW.minHeight ? Math.round(400 / 60 * FLOW.pxPerMin) : FLOW.minHeight);
  assert.ok(a.height < b.height);
  /* compact 를 주지 않으면 기존과 같다(회귀 방지) */
  const plain = timelineFlow([{ id: "c", startMin: t0, durationSec: 4 }]);
  assert.equal(plain.blocks[0].height, FLOW.minHeight);
});

test("앱 — 15초 미만·1문장 카드는 축약 표시(data-compact)", () => {
  assert.match(appSrc, /function shortMemo\(rec\) \{/);
  assert.match(appSrc, /dur > 0 && dur < 15 && segs <= 1/);
  assert.match(appSrc, /compact: shortMemo\(r\)/);
  assert.match(appSrc, /data-compact="\$\{b\.compact \? 1 : 0\}"/);
  assert.match(cssSrc, /\.blk\[data-compact="1"\]/);
});

test("예약 배너가 마지막 카드를 가리지 않게 아래 여백을 늘린다", () => {
  assert.match(appSrc, /document\.body\.classList\.toggle\("autobar-on", mode === "rec"\)/);
  assert.match(appSrc, /document\.body\.classList\.remove\("autobar-on"\)/);
  assert.match(cssSrc, /body\.autobar-on \.screen\{padding-bottom:calc\(166px \+ var\(--sb\)\)\}/);
});

test("배너·녹음 시트 배지 모두 stalledSec 을 넘긴다", () => {
  assert.match(appSrc, /stalledSec: S\.recorder\.stalledSec \|\| 0/);
  assert.match(appSrc, /R\.stalledSec \|\| 0\) >= 6/);
  assert.match(recSrc, /get stalledSec\(\) \{/);
});

/* ── ⑦ 컨텍스트 교체 뒤 currentTime 기준점을 다시 잡는다 ─────────────── */
test("_levelTick — 컨텍스트가 바뀌면 시계 기준을 다시 잡는다(새 ctx 의 currentTime 은 0 부터)", () => {
  assert.match(recSrc, /if \(this\.ctx !== this\._ctOwner\) \{ this\._ctOwner = this\.ctx; this\._lastCt = -1; this\._ctMovedAt = now; \}/);
  assert.match(recSrc, /ctxClockOk\(\) \{[\s\S]{0,260}return undefined;/, "판단 불가(낡은 기록)는 undefined");
});
