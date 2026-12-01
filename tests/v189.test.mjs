/* Hemory v1.8.9 — 예약 녹음의 실시간 그래프·말한 구간·30분 자동 분할
   ─────────────────────────────────────────────────────────────
   David님 지시(2026-11-30, IMG_7436):
     ① 예약 녹음 중 목소리를 따라 움직이는 실시간 그래프
     ② 예약 녹음에서 '말한 구간'이 00:00 에 고정되는 버그
     ③ [종료] 없이 30분 간격 자동 분할·드라이브 업로드
   클로드(김윤찬프로 사용 프로젝트)·제미나이 검토를 반영한 판정 로직을 고정한다.

   실행: TZ=Asia/Seoul node --test tests/v189.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tapNext, tapLive, speechLabel, TAP_DEAD_MS, TAP_CHECK_MS } from "../js/lifecycle.js";
import { segmentDue, SEGMENT_SEC } from "../js/pure.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = readFileSync(join(root, "js", "app.js"), "utf8");
const recSrc = readFileSync(join(root, "js", "record.js"), "utf8");
const ver = JSON.parse(readFileSync(join(root, "version.json"), "utf8"));

test("버전 1.9.0 — version.json·서비스워커·config·index 가 함께 올라간다", () => {
  assert.equal(ver.version, "1.9.4");
  assert.match(readFileSync(join(root, "sw.js"), "utf8"), /hemory-v1\.9\.4/);
  assert.match(readFileSync(join(root, "js", "config.js"), "utf8"), /version:\s*"1\.9\.4"/);
  const html = readFileSync(join(root, "index.html"), "utf8");
  assert.match(html, /app\.js\?v=1\.9\.4/);
  assert.match(html, /app\.css\?v=1\.9\.4/);
});

/* ── ① 탭 판정(tapNext) — '정확히 0' 만 죽음으로 본다 ─────────────────
   클로드 P0-1: getByteTimeDomainData(8비트)는 조용한 방에서도 0 이 된다.
   그래서 판정은 float 샘플로 하고, 바이트 0 을 죽음으로 쓰면 안 된다. */
test("tapNext — 정상(소리 있음)은 계속 live", () => {
  assert.equal(tapNext({ phase: "live", zero: false, zeroMs: 99999 }), "live");
  assert.equal(tapLive("live"), true);
});

test("tapNext — live 에서 4초 넘게 정확히 0 이면 다시 붙인다(checking)", () => {
  assert.equal(tapNext({ phase: "live", zero: true, zeroMs: 0 }), "live");
  assert.equal(tapNext({ phase: "live", zero: true, zeroMs: TAP_DEAD_MS - 200 }), "live");
  assert.equal(tapNext({ phase: "live", zero: true, zeroMs: TAP_DEAD_MS }), "checking");
});

test("tapNext — 새로 붙인 직후에는 판정하지 않는다(렌더 퀀텀 대기)", () => {
  assert.equal(tapNext({ phase: "checking", zero: true, sinceCheckMs: 0 }), "checking");
  assert.equal(tapNext({ phase: "checking", zero: true, sinceCheckMs: TAP_CHECK_MS - 1 }), "checking");
  assert.equal(tapNext({ phase: "checking", zero: true, sinceCheckMs: TAP_CHECK_MS }), "dead");
  assert.equal(tapNext({ phase: "checking", zero: false, sinceCheckMs: TAP_CHECK_MS }), "live");
});

test("tapNext — dead 라도 소리가 들어오면 즉시 live(복구)", () => {
  assert.equal(tapNext({ phase: "dead", zero: true }), "dead");
  assert.equal(tapNext({ phase: "dead", zero: false }), "live");
});

/* ── ② 화면 문구 — 00:00 을 단정하지 않는다 ───────────────── */
test("speechLabel — 측정이 살아 있을 때만 숫자를 적는다", () => {
  assert.equal(speechLabel({ ready: true, tapState: "live", speechSec: 65 }), "말한 구간 1:05");
  assert.equal(
    speechLabel({ ready: true, tapState: "live", speechSec: 12, speechFromSec: 40 }),
    "말한 구간 0:12 (측정 0:40부터)",
  );
});

test("speechLabel — 죽었으면 '확인 중', 스트림 무음이면 '신호 없음', 통화 중이면 '중단됨'", () => {
  assert.equal(speechLabel({ ready: true, tapState: "dead" }), "말한 구간 확인 중 · 화면을 탭하세요");
  assert.equal(speechLabel({ ready: false, tapState: "live" }), "말한 구간 확인 중");
  assert.equal(speechLabel({ tapState: "dead", signalDead: true }), "말한 구간 — · 마이크 신호 없음");
  assert.equal(speechLabel({ tapState: "interrupted" }), "말한 구간 — · 마이크 중단됨(전화·Siri)");
});

/* ── ③ 30분 자동 분할 ───────────────────────────────────── */
test("segmentDue — 30분이 지나면 회전, 안 지났으면 그대로", () => {
  const t0 = 1_796_000_000_000;
  assert.equal(segmentDue(t0, t0 + 29 * 60 * 1000, SEGMENT_SEC), false);
  assert.equal(segmentDue(t0, t0 + 30 * 60 * 1000, SEGMENT_SEC), true);
  // JS 가 잠들어 1시간이 지난 뒤 복귀한 경우 — 즉시 회전해야 한다
  assert.equal(segmentDue(t0, t0 + 67 * 60 * 1000, SEGMENT_SEC), true);
});

test("회전은 앱 안에서 한 번에 하나 — 동시 호출이 같은 파일을 두 번 만들지 않는다", () => {
  assert.match(appSrc, /if \(S\.seg\.rotating\) return S\.seg\.rotating;/);
  assert.match(appSrc, /S\.seg\.rotating = task;/);
});

test("복귀 — 마이크가 살아 있을 때만 회전한다(v1.7.0 자동 마이크 보존)", () => {
  const fn = appSrc.slice(appSrc.indexOf("async function resumeRecordingAfterBackground()"));
  const body = fn.slice(0, fn.indexOf("\n}", 0) + 2);
  const iLive = body.indexOf("micStatus().live");
  const iRotate = body.indexOf("await rotateIfDue()");
  assert.ok(iLive >= 0 && iRotate > iLive, "회전이 마이크 확인 뒤에 와야 한다");
  assert.match(body, /resumeMicAfterBackground\(\)/);
  assert.match(body, /rescueRecording\("resume"\)/);
  assert.doesNotMatch(appSrc, /R\.ctxRunning = R\.ctx\?\.state === "running"/);
  /* v1.9.3: 대여가 살아 있어도 스트림이 바뀌었으면 옮긴다 — '나갔다 오면 마이크 연결해도 빨간불' */
  assert.match(body, /syncRecorderStream\("resume"/);
  assert.match(body, /micStream\(\) !== R\.stream/);
});

test("마이크 복구 — 새 스트림은 원자적으로 회전하며 옮기고, 옛 트랙은 마지막에 정리", () => {
  const i = appSrc.indexOf("async function recoverMicStream");
  const body = appSrc.slice(i, i + 3400);
  const iOpen = body.indexOf("await reopenMic()");
  const iRotate = body.indexOf("await segRotate({ stream: r.stream })");
  const iStop = body.indexOf("stopTracks(prev)");
  assert.ok(iOpen > 0 && iRotate > iOpen && iStop > iRotate, "열기 → 교체(회전) → 옛 트랙 정리 순서");
  /* v1.9.3: 대여가 살아 있으면 getUserMedia 를 다시 부르지 않고 그 스트림을 쓴다 */
  assert.match(body, /const lease = micStatus\(\)\.live \? micStream\(\) : null/);
  assert.ok(body.indexOf("await segRotate({ stream: lease })") < iOpen, "대여 채택이 새로 열기보다 먼저");
  assert.match(recSrc, /return \{ \.\.\.r, old: old && old !== mic\.stream \? old : null \}/);
  /* v1.9.3: 녹음기를 새 스트림으로 옮기는 일은 rotateTo 하나의 원자적 동작이다 */
  assert.match(recSrc, /async rotateTo\(stream\)/);
});

test("탭 복구 — 다시 붙인 직후에 동기로 재지 않고, 실패해도 ctxRunning 을 강제로 내리지 않는다", () => {
  const i = recSrc.indexOf("_reopenTap(reason = \"\")");
  const body = recSrc.slice(i, i + 700);
  assert.doesNotMatch(body, /_rms\(\)|_measure\(\)/);
  const i2 = recSrc.indexOf("_levelTick() {");
  /* v1.9.4: ctxStalled 분기(stall 추적·재무장)가 늘어 창을 넓혔다 — 검사 의도는 그대로다 */
  const body2 = recSrc.slice(i2, i2 + 4600);
  assert.match(body2, /tapState === "checking"/);
  assert.match(body2, /_reviveCheckAt/);
  assert.match(recSrc, /wakeFromGesture\(\)/);
});

test("측정은 float 우선 — 8비트 양자화로 조용한 방을 '죽음'으로 오판하지 않는다", () => {
  assert.match(recSrc, /getFloatTimeDomainData/);
  // float 경로에서 '샘플 하나라도 0 이 아니면 zero=false' 로 판정한다
  assert.match(recSrc, /if \(v !== 0\) zero = false;/);
  // float 를 먼저 시도하고, 없을 때만 바이트로 물러난다
  const fn = recSrc.slice(recSrc.indexOf("_measure() {"));
  const iFloat = fn.indexOf("getFloatTimeDomainData");
  const iByte = fn.indexOf("getByteTimeDomainData");
  assert.ok(iFloat > 0 && iByte > iFloat, "float 경로가 바이트 폴백보다 앞에 온다");
});

test("실시간 그래프 — 예약 배너·상단 바에 실제 레벨 막대, dB 매핑, 화면 볼 때만", () => {
  const html = readFileSync(join(root, "index.html"), "utf8");
  assert.match(html, /class="lp-wave" id="lp-wave"/);
  assert.match(appSrc, /id="ab-wave"/);
  assert.match(appSrc, /function paintLiveWave\(\)/);
  assert.match(recSrc, /meterLevel\(\)/);
  assert.match(recSrc, /20 \* Math\.log10\(rms\)/);
  const css = readFileSync(join(root, "app.css"), "utf8");
  assert.match(css, /\.ab-wave\{/);
  assert.match(css, /\.ab-wave\[data-s="dead"\]/);
  assert.match(css, /\.lp-wave\[data-s="live"\]/);
  // 녹음 중이 아니면 그리지 않는다
  assert.match(appSrc, /if \(!on && \(pill\?\.dataset\.s === "off"/);
});

test("말한 구간은 예약 바에서 speechLabel 하나로 만든다(00:00 하드코딩 회귀 방지)", () => {
  assert.match(appSrc, /speechLabel\(\{/);
  assert.doesNotMatch(appSrc, /말한 구간 \$\{ready \? fmtClock\(speech\) : "확인 중"\}/);
  assert.match(recSrc, /if \(this\.tapState !== "live"\) return;/);
});
