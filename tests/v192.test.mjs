/* Hemory v1.9.2 — 화자 미리듣기 구간 재생 엔진 교체(Web Audio) + 이동 위치 정확도
   ─────────────────────────────────────────────────────────────
   David님 지시(2026-11-30, IMG_7443·IMG_7444):
     "화자 버튼은 생겼는데 다른 화자가 아니라 다 같은 화자의 같은 부분 목소리만 나와.
      2번째 사진에서도 플레이 누르면 그 부분이 아니라 다른 한 화자의 목소리 같은 부분이 플레이 됨."
   → iOS Safari/PWA 의 <audio>+Blob URL seek 무시(항상 0초) 문제를 Web Audio 로 우회했다.
   실행: node --test tests/v192.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { previewWindow, previewRateFor } from "../js/pure.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = readFileSync(join(root, "js", "app.js"), "utf8");
const pureSrc = readFileSync(join(root, "js", "pure.js"), "utf8");
const ver = JSON.parse(readFileSync(join(root, "version.json"), "utf8"));

/* ── 버전 ─────────────────────────────────────────────────── */
test("버전 1.9.2 — version.json·서비스워커·config·index 가 함께 올라간다", () => {
  assert.equal(ver.version, "1.9.2");
  assert.match(readFileSync(join(root, "sw.js"), "utf8"), /hemory-v1\.9\.2/);
  assert.match(readFileSync(join(root, "js", "config.js"), "utf8"), /version:\s*"1\.9\.2"/);
  const html = readFileSync(join(root, "index.html"), "utf8");
  assert.match(html, /app\.js\?v=1\.9\.2/);
  assert.match(html, /app\.css\?v=1\.9\.2/);
});

/* ── 구간 계산(previewWindow) ───────────────────────────────
   IMG_7444 의 화자 2 대표 문장: 00:15(15.77–19.85), 00:19(19.85–24.45), 00:27(27.69–32.14) */
const S3 = { start: 15.77, end: 19.85 };
const S4 = { start: 19.85, end: 24.45 };
const S6 = { start: 27.69, end: 32.14 };

test("previewWindow — 문장 시작 0.2초 앞에서 시작한다(첫 음절이 잘리지 않게)", () => {
  const w = previewWindow(S3, { duration: 506 });
  assert.ok(Math.abs(w.at - 15.57) < 0.001, `at=${w.at}`);
  assert.ok(Math.abs(w.dur - 4.28) < 0.001, `dur=${w.dur}`);
});

test("previewWindow — 화자·문장이 다르면 시작 위치도 다르다(같은 곳이 나오던 버그의 회귀)", () => {
  const a = previewWindow(S3, { duration: 506 });
  const b = previewWindow(S4, { duration: 506 });
  const c = previewWindow(S6, { duration: 506 });
  const starts = [a.at, b.at, c.at];
  assert.deepEqual(starts, [...starts].sort((x, y) => x - y));
  assert.ok(b.at - a.at > 4 && c.at - b.at > 7, JSON.stringify(starts));
});

test("previewWindow — 첫 문장(00:00)은 0초부터, 음수로 내려가지 않는다", () => {
  const w = previewWindow({ start: 0, end: 6.48 }, { duration: 506 });
  assert.equal(w.at, 0);
  assert.ok(w.dur > 6 && w.dur <= 12);
});

test("previewWindow — 너무 긴 문장은 12초까지만, 짧은 문장도 최소 0.5초는 난다", () => {
  const long = previewWindow({ start: 60, end: 120 }, { duration: 506 });
  assert.ok(long.dur <= 12.0001, `long dur=${long.dur}`);
  const tiny = previewWindow({ start: 30, end: 30.2 }, { duration: 506 });
  assert.ok(tiny.dur >= 0.5, `tiny dur=${tiny.dur}`);
});

test("previewWindow — end 가 없으면 최소 5초 구간으로 본다", () => {
  const w = previewWindow({ start: 100 }, { duration: 506 });
  assert.ok(w.end >= 105 - 0.001, `end=${w.end}`);
  assert.ok(w.dur >= 5);
});

test("previewWindow — 파일 길이를 넘어가지 않는다(마지막 문장)", () => {
  const w = previewWindow({ start: 505, end: 505.78 }, { duration: 506 });
  assert.ok(w.at <= 505.7 && w.at >= 504.8, `at=${w.at}`);
  assert.ok(w.at + w.dur <= 506 + 0.0001, `${w.at}+${w.dur}`);
  const edge = previewWindow({ start: 505.95, end: 506 }, { duration: 506 });
  assert.ok(edge.at <= 505.7, `at=${edge.at}`);
  assert.ok(edge.dur >= 0.5);
});

test("previewWindow — 길이를 모르면(0·NaN) 시작 위치만 앞당기고 12초 상한은 그대로", () => {
  for (const duration of [null, 0, NaN, undefined]) {
    const w = previewWindow(S6, { duration });
    assert.ok(Math.abs(w.at - 27.49) < 0.001);
    assert.ok(w.dur <= 12.0001 && w.dur > 4);
  }
});

/* ── 디코딩 표본율(previewRateFor) — 메모리 예산 ─────────────── */
test("previewRateFor — 8분 기록은 22kHz 이상, 30분 기록은 8kHz 로 떨어진다", () => {
  assert.ok(previewRateFor(506) >= 22050, String(previewRateFor(506)));
  assert.ok(previewRateFor(1800) <= 12000, String(previewRateFor(1800)));
});

test("previewRateFor — 길이를 모르면 30분으로 보수적으로 본다(48kHz 전체 디코딩 금지)", () => {
  for (const v of [undefined, null, 0, NaN, -1, "abc"]) {
    assert.ok(previewRateFor(v) <= 12000, String(v));
  }
});

test("previewRateFor — 모노 기준 예산을 지키고, 상한(maxRate)을 넘지 않는다", () => {
  const budget = 96 * 1024 * 1024;
  for (const d of [30, 60, 300, 506, 900, 1800]) {
    const r = previewRateFor(d);
    const bytes = d * r * 4;                       // 모노 × Float32
    assert.ok(bytes <= budget * 1.25, `${d}초 ${r}Hz → ${Math.round(bytes / 1048576)}MB`);
    assert.ok(r >= 8000 && r <= 48000, `rate=${r}`);
  }
  assert.ok(previewRateFor(506, 96 * 1024 * 1024, 1, 24000) <= 24000);
  assert.ok(previewRateFor(60, 96 * 1024 * 1024, 1, 16000) <= 16000);
  assert.ok(previewRateFor(60, 96 * 1024 * 1024, 2) <= previewRateFor(60, 96 * 1024 * 1024, 1));
});

/* ── 앱 — 재생 엔진이 실제로 그렇게 배선돼 있는지 ───────────────── */
test("앱 — 구간 재생은 <audio> seek 가 아니라 Web Audio 의 샘플 위치를 쓴다", () => {
  assert.match(appSrc, /vpDecodeBuffer\(off \|\| liveCtx, ab\)/);
  assert.match(appSrc, /createBufferSource\(\)/);
  assert.match(appSrc, /src\.start\(0, w\.at, w\.dur\)/);
  assert.match(appSrc, /src\.connect\(ctx\.destination\)/);
  // v1.9.1 의 <audio> currentTime seek 헬퍼는 사라져야 한다(iOS 에서 무시되던 경로)
  assert.ok(!appSrc.includes("function seekAudio("), "seekAudio 가 남아 있다");
});

test("앱 — 디코딩은 오프라인 컨텍스트(1채널·예산 표본율)로 하고 재생 컨텍스트는 하나만 둔다", () => {
  assert.match(appSrc, /new OAC\(\{ numberOfChannels: 1, length: Math\.max\(1, rate\), sampleRate: rate \}\)/);
  assert.match(appSrc, /const rate = previewRateFor\(vpEstSec\(rec\), 96 \* 1024 \* 1024, 1, 24000\)/);
  assert.match(appSrc, /function vpToMono\(buf, ctx\)/);
  const ctxFn = appSrc.slice(appSrc.indexOf("function vpContext()"), appSrc.indexOf("function vpContext()") + 400);
  assert.ok(!ctxFn.includes("sampleRate:"), "재생 컨텍스트는 기기 기본 표본율이어야 한다");
});

test("앱 — 시작 위치·길이는 pure.previewWindow 한 곳에서 계산한다", () => {
  assert.match(pureSrc, /export function previewWindow\(/);
  assert.match(appSrc, /previewWindow\(seg, \{ duration: buffer\.duration \}\)/);
  assert.match(appSrc, /previewWindow\(seg, \{ duration: isFinite\(a\.duration\)/);
});

test("앱 — 디코딩은 한 파일만 들고, 시트를 닫거나 앱을 떠나면 놓는다(메모리)", () => {
  assert.match(appSrc, /if \(!immediate\) vpReleaseBuffer\(\)/);
  assert.match(appSrc, /vpReleaseBuffer\(\);\s+\/\/ 떠날 때/);
  assert.match(appSrc, /_vpDecoding/);
});

test("앱 — 디코딩이 일부만 되면(전사 끝보다 짧으면) 틀지 않고 <audio> 로 넘어간다", () => {
  assert.match(appSrc, /if \(lastEnd > buf\.duration \+ 1\) \{/);
  assert.match(appSrc, /디코딩 길이 부족/);
});

test("앱 — 무음 스위치에서도 들리게 오디오 세션을 재생 모드로(끝나면 원복)", () => {
  assert.match(appSrc, /navigator\.audioSession\.type = on \? "playback" : "auto"/);
  const fn = appSrc.slice(appSrc.indexOf("async function playVoicePreview("));
  assert.ok(fn.indexOf("vpAudioSession(true)") > 0);
  assert.match(appSrc, /function vpSleep\(now = false\)/);
  assert.match(appSrc, /c\.suspend\(\)\.catch/);
  /* 마이크를 들고 있는 동안(keepMic)에는 세션을 건드리지 않는다 */
  assert.match(appSrc, /function vpMicBusy\(\)/);
  assert.match(appSrc, /if \(vpMicBusy\(\)\) \{ vpLog/);
});

test("앱 — iOS 'interrupted' 도 깨운다(running 이어도 resume, suspend 경쟁 방지)", () => {
  assert.match(appSrc, /clearTimeout\(_vpSuspendT\); _vpSuspendT = null;/);
  assert.match(appSrc, /try \{ p = ctx\.resume\(\); \} catch \{\}/);
  assert.match(appSrc, /if \(!\(await woke\) && !\(await vpWake\(ctx\)\)\)/);
  assert.match(appSrc, /if \(e\?\.vpFatal\) throw e;/);
  /* suspend 는 2.5초 늦게 (연달아 누를 때 경쟁 방지) */
  assert.match(appSrc, /_vpSuspendT = setTimeout\(go, 2500\)/);
});

test("앱 — 녹음 시작 전에는 미리듣기 엔진을 완전히 내린다(파형·자동 마이크 회귀 방지)", () => {
  assert.match(appSrc, /function vpShutdown\(\)/);
  const starts = appSrc.split("S.recorder.start(").length - 1;
  assert.equal(appSrc.split("vpShutdown();").length - 1, starts, "모든 녹음 시작 지점에 vpShutdown 이 있어야 한다");
});

test("앱 — 디코딩이 안 되면 <audio> 폴백: 재생을 먼저 시작하고 위치를 옮긴 뒤 실제 흐름을 확인한다", () => {
  const at = appSrc.indexOf("async function playVoicePreviewElement(");
  assert.ok(at > 0);
  const fn = appSrc.slice(at, at + 3500);
  const playAt = fn.indexOf("await a.play()");
  const seekAt = fn.indexOf("a.currentTime = Math.max(0, at)");
  assert.ok(playAt > 0 && seekAt > playAt, "재생 → 위치 이동 순서여야 한다");
  assert.match(fn, /a\.muted = true/);
  assert.match(fn, /const landed = await vpConfirmPosition\(a, Math\.max\(0, at\)\)/);
});

test("앱 — 메인 재생기 문장 탭도 재생 후 위치를 한 번 더 확인한다(iOS seek 무시 대비)", () => {
  const fn = appSrc.slice(appSrc.indexOf("const seek = (t) => {"), appSrc.indexOf("const seek = (t) => {") + 900);
  assert.match(fn, /const recheck = \(\) => setTimeout/);
  assert.match(fn, /if \(!audio\.seeking && Math\.abs\(audio\.currentTime - at\) > 1\.2\) apply\(\)/);
  assert.match(fn, /Promise\.resolve\(playNow\(\)\)\.then\(recheck, \(\) => \{\}\)/);
});

test("앱 — 실기 진단: 설정의 버전 글씨 5번으로 미리듣기 로그를 켠다", () => {
  assert.match(appSrc, /if \(\+\+_vpTaps < 5\) return;/);
  assert.match(appSrc, /function vpDebugToggle\(\)/);
  assert.match(appSrc, /vpLog\(`WA \$\{w\.at\.toFixed\(2\)\}s\+\$\{w\.dur\.toFixed\(1\)\}/);
});

test("앱 — 미리듣기 중 메인 재생은 멈추고, 녹음 중에는 막는다", () => {
  assert.match(appSrc, /S\.player\?\.audio\?\.pause\(\);/);
  assert.match(appSrc, /녹음 중에는 미리듣기를 할 수 없습니다/);
});
