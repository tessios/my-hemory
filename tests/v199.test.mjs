/* Hemory v1.9.9 — 마이크 오탐 경고 · 복구 승격 루프 수정
   ─────────────────────────────────────────────────────────────
   2026-12-23 David님 실기 캡처(IMG_7949, iPhone 예약 녹음):
     상단 마이크 연결됨 · '예약 녹음 중 08:30~18:00 · 00:08 · 말한 구간 0:02'
     · 파형 막대가 그려지는 같은 화면에 토스트
     "마이크 소리가 들어오지 않습니다 · 마이크 구멍이 막혔는지 확인하세요"

   ① 오탐 토스트: record.js `_levelTick` 이 `rms <= 0.0022`(≈ -53 dBFS) 가 3초 이어지면
      onSignalAlert 를 불렀다. 화면 막대 높이로 역산한 rms ≈ 0.0017(≈ -55 dBFS) 인
      조용한 방 바닥 잡음에서도 울렸고, 파형은 -60dB 바닥 매핑 때문에 2~7px 막대가
      그려졌다(레벨 0.05~0.15). 같은 코드의 대기 미터(meterVerdict)는 rms ≤ 0.004 를
      '조용함(정상)'으로 본다.
      → lifecycle.js `signalAlertDue`: 사실상 디지털 무음(≤ 0.0005 ≈ -66 dBFS) 이
        8초 이상 이어지고, 이번 구간에서 말소리 수준(0.006) 신호를 한 번도 못 본 경우에만.
   ② 복구 승격 막힘: `recoverMicStream` ③ 은 `repairAudio({force:true})` 가 true 를 주면
      '오디오 컨텍스트 재생성'으로 종료했는데, repairAudio 첫 분기(running + ctxClockOk)가
      force 여도 먼저 걸려 rebuildTap 만 하고 true 를 돌려줬다. 트랙은 live·컨텍스트는
      건강한데 분석값이 정확히 0 인 스트림(살아 있는데 무음)에서는 rebuildTap 만 반복하고
      reopenMic() 으로 승격하지 못했다.
      → 컨텍스트가 건강(state running + ctxClockOk true)하면 ③ 을 건너뛰고 ④ reopenMic().

   실행: node --test tests/v199.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const rd = (p) => readFileSync(join(root, p), "utf8");
const appSrc = rd("js/app.js");
const recSrc = rd("js/record.js");
const ver = JSON.parse(rd("version.json"));

const {
  signalAlertDue, SIGNAL_SILENT_RMS, SIGNAL_ALERT_MS, SIGNAL_SPEECH_RMS,
} = await import("../js/lifecycle.js");

/* ── 버전 ─────────────────────────────────────────────────── */
test("버전 1.9.9 — version.json·서비스워커·config·index 가 함께 올라간다", () => {
  assert.equal(ver.version, "1.9.9");
  assert.match(rd("sw.js"), /hemory-v1\.9\.9/);
  assert.match(rd("js/config.js"), /version:\s*"1\.9\.9"/);
  assert.match(rd("index.html"), /app\.js\?v=1\.9\.9/);
  assert.match(rd("index.html"), /app\.css\?v=1\.9\.9/);
});

/* ── ① 오탐 토스트 조건 ─────────────────────────────────────── */
test("signalAlertDue — 문턱은 조용한 방 바닥 잡음(≈0.0017)보다 충분히 낮고, 8초 이상만", () => {
  assert.ok(SIGNAL_SILENT_RMS <= 0.0005, `SIGNAL_SILENT_RMS=${SIGNAL_SILENT_RMS}`);
  assert.ok(SIGNAL_ALERT_MS >= 6000, `SIGNAL_ALERT_MS=${SIGNAL_ALERT_MS}`);
  assert.equal(SIGNAL_SPEECH_RMS, 0.006, "말소리 문턱은 _vadTick 과 같은 값이어야 한다");
});

test("signalAlertDue — 캡처 당시 같은 조용한 방 잡음(0.0017)은 경고하지 않는다", () => {
  /* 캡처의 파형 막대(높이 ~7px/18px)로 역산한 레벨 0.10 → dB -55.5 → rms ≈ 0.0017 */
  assert.equal(signalAlertDue({ rms: 0.0017, noSignalMs: 60000, maxRms: 0.02, alerted: false }), false);
  /* 말을 한 번도 안 했어도 방 잡음이 0.0005 를 넘으면 무입력 누적 자체가 멈춘다 */
  assert.ok(0.0017 > SIGNAL_SILENT_RMS);
});

test("signalAlertDue — 디지털 무음이 8초 이상, 말소리를 한 번도 못 본 구간에서만 경고", () => {
  assert.equal(signalAlertDue({ rms: 0.0002, noSignalMs: 6000, maxRms: 0.0002, alerted: false }), false);
  assert.equal(signalAlertDue({ rms: 0.0002, noSignalMs: 8000, maxRms: 0.0002, alerted: false }), true);
  assert.equal(signalAlertDue({ rms: 0, noSignalMs: 8000, maxRms: 0, alerted: false }), true);
  /* 무음이어도 이번 구간에서 말소리 수준(maxRms ≥ 0.006)을 봤으면 마이크는 살아 있다 */
  assert.equal(signalAlertDue({ rms: 0.0001, noSignalMs: 20000, maxRms: 0.02, alerted: false }), false);
  /* 한 번 알렸으면 같은 구간에서 다시 울리지 않는다 */
  assert.equal(signalAlertDue({ rms: 0, noSignalMs: 60000, maxRms: 0, alerted: true }), false);
  /* 현재 값이 문턱 위면 무조건 아니다 */
  assert.equal(signalAlertDue({ rms: 0.002, noSignalMs: 60000, maxRms: 0, alerted: false }), false);
});

test("record.js — _levelTick 이 signalAlertDue·SIGNAL_SILENT_RMS 를 쓴다(옛 0.0022/3000ms 상수 제거)", () => {
  assert.match(recSrc, /import \{[^}]*signalAlertDue[^}]*SIGNAL_SILENT_RMS[^}]*\} from "\.\/lifecycle\.js"/);
  const i = recSrc.indexOf("const rms = m.rms || 0;");
  const block = recSrc.slice(i, i + 1400);
  assert.match(block, /rms <= SIGNAL_SILENT_RMS/);
  assert.match(block, /signalAlertDue\(\{ rms, noSignalMs: this\.noSignalMs, maxRms: this\.maxRms, alerted: this\._sigAlerted \}\)/);
  assert.doesNotMatch(block, /rms <= 0\.0022/);
  assert.doesNotMatch(block, /noSignalMs >= 3000/);
  /* onSignalAlert 배선과 앱 토스트 문구는 그대로 남는다(진짜 무입력 때는 같은 안내) */
  assert.match(appSrc, /마이크 소리가 들어오지 않습니다 · 마이크 구멍이 막혔는지 확인하세요/);
});

/* ── ② 복구 승격 루프 ───────────────────────────────────────── */
test("recoverMicStream — 컨텍스트가 건강하면 ③(repairAudio)을 건너뛰고 ④ reopenMic 으로 간다", () => {
  const start = appSrc.indexOf("async function recoverMicStream");
  const end = appSrc.indexOf("async function stopAutoRecording", start);
  const fn = appSrc.slice(start, end);
  assert.match(fn, /const ctxHealthy = R\.ctx\?\.state === "running" && R\.ctxClockOk\?\.\(\) === true;/);
  assert.match(fn, /if \(lease && !ctxHealthy && repairAudio\(\{ gesture, force: true \}\)\)/);
  assert.match(fn, /const r = await reopenMic\(\);/);
  /* 순서: ③ 뒤에 ④ reopenMic 이 있어야 승격이 가능하다 */
  assert.ok(fn.indexOf("ctxHealthy") < fn.indexOf("await reopenMic()"));
});

test("repairAudio 의 건강한 컨텍스트 빠른 반환은 유지된다(v1.9.3/v1.9.4 계약)", () => {
  const i = appSrc.indexOf("function repairAudio");
  const block = appSrc.slice(i, i + 1600);
  assert.match(block, /if \(cur\?\.state === "running" && clockOk && !force\) \{/);
  assert.match(block, /else if \(R\.tapState !== "live"\) R\.rebuildTap\?\.\(\);/);
  assert.match(block, /return true;/);
});

/* ── agy 교차검수(P0/P1) 반영분 계약 ───────────────────────────── */
test("v199 P0 — 굳음 해제 유예는 첫 틱에만(_stallReleased): checking 영구 교착 방지", () => {
  assert.match(recSrc, /this\._stallReleased = false;/);
  assert.match(recSrc, /if \(this\._stallSince\) \{\s*if \(!this\._stallReleased\) \{\s*this\._stallReleased = true;/);
  /* 굳음이 시작될 때마다 한 번 더 유예할 수 있게 false 로 돌린다 */
  assert.match(recSrc, /if \(!this\._stallSince\) \{ this\._stallSince = now; this\._stallLabeled = false; \}\s*this\._stallReleased = false;/);
});

test("v199 P0 — repairAudio 는 force 를 무시하지 않는다(force= 컨텍스트 재생성)", () => {
  const i = appSrc.indexOf("function repairAudio");
  const block = appSrc.slice(i, i + 1600);
  assert.match(block, /if \(cur\?\.state === "running" && clockOk && !force\) \{/);
});

test("v199 P0 — wakeRecorderAudio: 제스처 이벤트 통합·한 탭 1회·signalDead 선캡처", () => {
  const i = appSrc.indexOf("const wakeRecorderAudio");
  const block = appSrc.slice(i, i + 1400);
  assert.match(block, /if \(now - _wakeAt < 350\) return;/);
  assert.match(block, /const wasDead = !!R\.signalDead;/);
  assert.match(block, /if \(wasDead \|\| R\.signalDead\) recoverMicStream\("gesture", \{ gesture: true \}\)/);
  assert.match(appSrc, /\["pointerup", "touchend", "click", "keydown"\]\.forEach\(\(ev\) =>\s*document\.addEventListener\(ev, wakeRecorderAudio/);
  assert.doesNotMatch(appSrc, /document\.addEventListener\("touchstart", wakeRecorderAudio/);
  /* 새 컨텍스트를 받으면 시계 기준을 다시 잡는다(같은 탭 두 번째 호출의 중복 재생성 방지) */
  assert.match(recSrc, /this\._lastCt = -1; this\._clockStallMs = 0; this\._ctMovedAt = Date\.now\(\);/);
});

test("v199 P1 — 센서 권한 창 뒤 NotAllowedError 를 권한 차단으로 단정하지 않는다", () => {
  assert.match(appSrc, /S\.mic\.denied = r\.reason === "denied" && \(await micPermissionState\(\)\) === "denied";/);
  /* 오토리텐드 재시도는 iOS 제스처 이벤트로 기다린다 */
  const i = appSrc.indexOf("function armGestureRetry");
  const block = appSrc.slice(i, i + 800);
  assert.match(block, /const events = \["pointerup", "touchend", "click", "keydown"\];/);
  assert.doesNotMatch(block, /addEventListener\("pointerdown", retry/);
});

test("v199 P1 — 한 번의 탭이 이어서 녹음을 두 번 시작하지 않는다(busy·_resStarting)", () => {
  const i = appSrc.indexOf("function armResumeGesture");
  const block = appSrc.slice(i, i + 900);
  assert.match(block, /let busy = false;/);
  assert.match(block, /if \(busy\) return;/);
  assert.match(block, /finally \{ busy = false; \}/);
  assert.match(appSrc, /let _resStarting = false;/);
  assert.match(appSrc, /S\.mode !== "live" \|\| S\.res\.on \|\| _resStarting \|\| !recorderIdle\(\)/);
  assert.match(appSrc, /if \(S\.face\.active \|\| S\.face\.starting\) return false;/);
  assert.match(appSrc, /S\.face\.starting = true;/);
});

test("v199 P1 — 회전 중 종료: stopFace/stopResumed 는 rotating 을 기다리고 rotate 는 상태를 재확인", () => {
  const a = appSrc.indexOf("async function stopFaceRecording");
  const b = appSrc.indexOf("async function stopResumedRecording");
  assert.match(appSrc.slice(a, a + 1200), /if \(S\.seg\.rotating\) \{ try \{ await S\.seg\.rotating; \} catch \{\} \}/);
  assert.match(appSrc.slice(b, b + 800), /if \(S\.seg\.rotating\) \{ try \{ await S\.seg\.rotating; \} catch \{\} \}/);
  const r = recSrc.indexOf("async rotate() {");
  const rb = recSrc.slice(r, r + 2400);
  assert.match(rb, /if \(this\.state !== "recording" \|\| !this\.recStream\) return null;/);
});

test("v199 P2 — 대기 레벨 미터는 공유 컨텍스트가 새로 만들어지면 다시 붙는다", () => {
  assert.match(recSrc, /const ctxNow = audioContextIfAny\(\);\s*if \(meter\.track !== t \|\| !meter\.analyser \|\| meter\.ctx !== ctxNow\) attachMeter\(t\);/);
  /* unsupported 센서에서 제스처 대기 리스너가 좀비로 남지 않는다 */
  assert.match(appSrc, /flip\.perm === "unsupported" \|\| !faceDownPref\(\)\) detach\(\);/);
  assert.match(appSrc, /flip\.granted \|\| flip\.perm === "denied" \|\| flip\.perm === "unsupported";/);
});
