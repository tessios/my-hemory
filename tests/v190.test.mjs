/* Hemory v1.9.0 — 화자 대표 목소리 미리듣기 · 예약 배너 겹침 수정
   ─────────────────────────────────────────────────────────────
   David님 지시(2026-11-30):
     ① 녹음 안에서 화자를 한꺼번에 바꾸려면 화자를 클릭했을 때 목소리가 나와야 한다
        — 대표 문장을 듣고 정할 수 있게
     ② 예약 배너가 '이 문장의 화자' 시트 위로 뚫고 나와 입력칸을 가린다(IMG_7442)
   실행: node --test tests/v190.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { representativeSegments, speakerAssignmentsOf, applySpeakerNames } from "../js/pure.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = readFileSync(join(root, "js", "app.js"), "utf8");
const cssSrc = readFileSync(join(root, "app.css"), "utf8");
const pureSrc = readFileSync(join(root, "js", "pure.js"), "utf8");
const ver = JSON.parse(readFileSync(join(root, "version.json"), "utf8"));

/* ── ① 대표 문장 고르기 ─────────────────────────────────── */
const segs = [
  { i: 0, start: 0.0, end: 0.7, text: "음", speakerLabel: "화자 1" },                       // 너무 짧다
  { i: 1, start: 2.0, end: 2.4, text: "어…", speakerLabel: "화자 2" },                       // 너무 짧다
  { i: 2, start: 5.0, end: 12.5, text: "이번 주에 현장 품질 점검 일정을 다시 확인해 주세요.", speakerLabel: "화자 1" },
  { i: 3, start: 20.0, end: 33.0, text: "용접 절차서 개정본이 오늘 오후에 도착한다고 합니다.", speakerLabel: "화자 1" },
  { i: 4, start: 40.0, end: 44.0, text: "네 알겠습니다.", speakerLabel: "화자 1" },
  { i: 5, start: 50.0, end: 51.0, text: "", speakerLabel: "화자 1" },                       // 빈 문장
  { i: 6, start: 60.0, end: 64.0, text: "이번 주에 현장 품질 점검 일정을 다시 확인해 주세요.", speakerLabel: "화자 1" }, // 중복
];

test("대표 문장 — 그 화자의 문장만, 최대 3개", () => {
  const reps = representativeSegments(segs, { label: "화자 1", limit: 3 });
  assert.equal(reps.length, 3);
  assert.ok(reps.every((r) => r.start !== 0 && r.start !== 2.4)); // 0.7초·다른 화자 제외
  assert.ok(reps.every((r) => r.text.trim().length > 0));
});

test("대표 문장 — 너무 짧은 문장은 뒤로 밀린다", () => {
  const reps = representativeSegments(segs, { label: "화자 1", limit: 3 });
  assert.notEqual(reps[0].start, 0, "0.7초 '음'이 대표가 되면 안 된다");
  assert.ok(reps[0].text.length > 5);
});

test("대표 문장 — 듣기 좋은 길이(2~20초)를 우선한다", () => {
  const reps = representativeSegments(segs, { label: "화자 1", limit: 3 });
  // 12.5초·13초 문장이 앞쪽, 4초 '네 알겠습니다'가 마지막
  const starts = reps.map((r) => r.start);
  assert.ok(starts.includes(5) && starts.includes(20));
});

test("대표 문장 — start 오름차순으로 돌려준다(목록이 시간 순)", () => {
  const reps = representativeSegments(segs, { label: "화자 1", limit: 3 });
  const sorted = [...reps].sort((a, b) => a.start - b.start);
  assert.deepEqual(reps.map((r) => r.start), sorted.map((r) => r.start));
});

test("대표 문장 — 같은 말은 한 번만", () => {
  const reps = representativeSegments(segs, { label: "화자 1", limit: 3 });
  const texts = reps.map((r) => r.text);
  assert.equal(new Set(texts).size, texts.length);
});

test("대표 문장 — 라벨이 없으면(화자 미확인) 그 문장들만", () => {
  const rows = [
    { i: 0, start: 1, end: 6, text: "누가 말했는지 모르는 문장입니다", speakerLabel: "" },
    { i: 1, start: 8, end: 13, text: "화자 1의 문장입니다", speakerLabel: "화자 1" },
  ];
  const reps = representativeSegments(rows, { label: "", limit: 3 });
  assert.equal(reps.length, 1);
  assert.equal(reps[0].start, 1);
});

test("대표 문장 — end 가 없으면 다음 문장 시작까지만 재생 구간으로", () => {
  const rows = [
    { i: 0, start: 10, text: "끝 시각이 없는 문장입니다", speakerLabel: "화자 1" },
    { i: 1, start: 18, end: 22, text: "다음 문장입니다", speakerLabel: "화자 1" },
  ];
  const reps = representativeSegments(rows, { label: "화자 1", limit: 3 });
  const first = reps.find((r) => r.start === 10);
  assert.ok(first);
  assert.equal(first.end, 18);
});

test("대표 문장 — 문장이 없으면 빈 배열", () => {
  assert.deepEqual(representativeSegments([], { label: "화자 1" }), []);
  assert.deepEqual(representativeSegments([{ start: 0, end: 3, text: "x", speakerLabel: "화자 2" }], { label: "화자 1" }), []);
});

test("대표 문장 — 한 문장만 다른 이름으로 지정된 문장은 그 라벨 대표에서 뺀다", () => {
  const rows = [
    { i: 0, start: 0, end: 5, text: "라벨 화자 1의 문장입니다", speakerLabel: "화자 1", speaker: "김윤찬" },
    { i: 1, start: 6, end: 11, text: "이 문장만 다른 사람이라고 지정했습니다", speakerLabel: "화자 1", speaker: "나동하", speakerPinned: true },
  ];
  const reps = representativeSegments(rows, { label: "화자 1", name: "김윤찬", limit: 3 });
  assert.equal(reps.length, 1);
  assert.equal(reps[0].start, 0);
});

test("대표 문장 — 같은 이름으로 지정된 문장은 남긴다", () => {
  const rows = [
    { i: 0, start: 0, end: 5, text: "라벨 화자 1의 문장입니다", speakerLabel: "화자 1", speaker: "김윤찬" },
    { i: 1, start: 6, end: 11, text: "이 문장도 같은 사람입니다", speakerLabel: "화자 1", speaker: "김윤찬", speakerPinned: true },
  ];
  assert.equal(representativeSegments(rows, { label: "화자 1", name: "김윤찬" }).length, 2);
});

/* ── ② 자동 매칭 학습 재료 — 라벨 단위·문장 단위 둘 다 ───────── */
const baseSegs = [
  { i: 0, start: 0, end: 3, speakerLabel: "화자 1", text: "첫 문장" },
  { i: 1, start: 3, end: 6, speakerLabel: "화자 1", text: "둘째 문장" },
  { i: 2, start: 6, end: 9, speakerLabel: "화자 2", text: "다른 화자" },
  { i: 3, start: 9, end: 12, speakerLabel: "화자 2", text: "다른 화자 둘" },
];

test("학습 재료 — 화자(라벨) 단위로 이름을 붙이면 그 화자의 모든 문장이 들어간다", () => {
  const mapped = applySpeakerNames(baseSegs, { "화자 1": "김윤찬" }).segments;
  const a = speakerAssignmentsOf(mapped);
  assert.equal(a.length, 2);
  assert.ok(a.every((x) => x.name === "김윤찬"));
  assert.deepEqual(a.map((x) => x.i), [0, 1]);
});

test("학습 재료 — 문장 하나만 지정해도 그 문장이 들어간다", () => {
  const mapped = applySpeakerNames(baseSegs, {}, { 2: "나동하" }).segments;
  const a = speakerAssignmentsOf(mapped);
  assert.equal(a.length, 1);
  assert.equal(a[0].name, "나동하");
  assert.equal(a[0].i, 2);
});

test("학습 재료 — 목소리 색인이 자동으로 붙인 이름은 다시 학습하지 않는다", () => {
  const mapped = applySpeakerNames(baseSegs, {}, {}, null, { "화자 1": { name: "김윤찬", score: 0.7 } }).segments;
  assert.equal(speakerAssignmentsOf(mapped).length, 0);
});

test("학습 재료 — 끝 시각이 없으면 다음 문장 시작까지", () => {
  const mapped = applySpeakerNames([
    { i: 0, start: 0, speakerLabel: "화자 1", text: "a" },
    { i: 1, start: 7, end: 9, speakerLabel: "화자 1", text: "b" },
  ], { "화자 1": "김서진" }).segments;
  const a = speakerAssignmentsOf(mapped);
  assert.equal(a[0].end, 7);
});

/* ── ③ 앱 연결 — 화자 클릭·▶·시트 닫기 ───────────────────── */
test("앱 — 화자 목록에 ▶ 미리듣기 버튼이 붙는다", () => {
  assert.match(appSrc, /class="spk-play"[^>]*data-vp-play=/);
  assert.match(appSrc, /playLabelPreview\(rec, b\.dataset\.vpPlay/);
});

test("앱 — '이 녹음의 화자' 칩을 누르면 그 화자의 대표 문장이 재생된다", () => {
  assert.match(appSrc, /#spk-labels \.chip/);
  assert.match(appSrc, /voicePreviewHTML\(rec, b\.dataset\.l/);
  assert.match(appSrc, /playVoicePreview\(rec, \{ start: Number\(first\.dataset\.vpStart\)/);
});

test("앱 — 이름 시트에 대표 문장 텍스트와 ▶ 목록이 들어간다", () => {
  assert.match(appSrc, /id="spk-voice"/);
  assert.match(appSrc, /class="vr-row"/);
  assert.match(appSrc, /representativeSegments\(rec\.segments \|\| \[\], \{ label: label \?\? ""/);
});

test("앱 — 시트를 닫으면 미리듣기도 멈춘다(iOS 소리 잔류 방지)", () => {
  const close = appSrc.slice(appSrc.indexOf("function closeSheet("));
  assert.match(close.slice(0, 400), /stopVoicePreview\(\)/);
});

test("앱 — iOS 제스처: Blob 을 받기 전에 같은 클릭에서 오디오를 깨워 둔다", () => {
  /* v1.9.2: Web Audio 컨텍스트를 다운로드·디코딩보다 먼저, 탭 처리 안에서 만든다 */
  const at = appSrc.indexOf("async function playVoicePreview(rec, seg");
  assert.ok(at > 0);
  const fn = appSrc.slice(at);
  const ctxAt = fn.indexOf("ctx = vpContext()");
  const loadAt = fn.indexOf("await vpGetBuffer(rec, ctx)");
  assert.ok(ctxAt > 0 && loadAt > ctxAt, "컨텍스트를 먼저 깨워야 한다");
  assert.match(fn, /vpWake\(ctx\)/);
  assert.match(fn, /primeVoiceAudio\(vpEl\(\)\)/);
});

test("앱 — 구간 재생은 Web Audio 샘플 위치, 폴백도 metadata 없이는 틀지 않는다", () => {
  assert.match(appSrc, /src\.start\(0, w\.at, w\.dur\)/);
  assert.match(appSrc, /src\.connect\(ctx\.destination\)/);
  assert.match(appSrc, /const metaOk = await waitAudioMeta\(a\)/);
  assert.match(pureSrc, /const limit = total \? Math\.min\(total, start \+ maxSec\)/);
});

test("앱 — 녹음 중에는 미리듣기를 막는다(마이크 되들임·VAD 오염)", () => {
  assert.match(appSrc, /S\.recorder\.state !== "idle"\) \{\n    toast\("녹음 중에는 미리듣기를 할 수 없습니다/);
});

test("앱 — 미리듣기는 같은 버튼을 다시 누르면 정지(토글)", () => {
  assert.match(appSrc, /const wasPlaying = sameSeg && sounding/);
  assert.match(appSrc, /if \(wasPlaying\) \{ vpSleep\(\); return; \}/);
});

/* ── ③ 예약 배너가 시트를 가리지 않는다 ───────────────────── */
function zOf(selector) {
  const at = cssSrc.indexOf("\n" + selector + "{");
  assert.ok(at >= 0, selector + " 규칙이 있어야 한다");
  const block = cssSrc.slice(at, cssSrc.indexOf("}", at));
  const m = block.match(/z-index:\s*(\d+)/);
  assert.ok(m, selector + " 에 z-index 가 있어야 한다");
  return Number(m[1]);
}

test("CSS — 떠 있는 바(예약 배너 등)는 시트·배경보다 아래 층", () => {
  const sheet = zOf(".sheet");
  const backdrop = zOf(".sheet-backdrop");
  assert.ok(sheet <= 40 && backdrop < sheet);
  for (const sel of [".auto-bar", ".conn-bar", ".del-bar", ".flip-chip"]) {
    assert.ok(zOf(sel) < backdrop, `${sel} (${zOf(sel)}) 는 배경(${backdrop}) 아래여야 한다`);
  }
  assert.ok(zOf(".auto-bar") > zOf(".tabbar"), "예약 배너는 탭바 위에는 있어야 한다");
});

test("CSS — 시트가 열려 있는 동안 떠 있는 바를 함께 숨긴다(짧은 시트 위로 삐져나옴 방지)", () => {
  assert.match(cssSrc, /body\.sheet-open \.auto-bar/);
  assert.match(cssSrc, /body\.sheet-open \.conn-bar/);
  assert.match(cssSrc, /body\.sheet-open \.flip-chip/);
  assert.match(appSrc, /function syncSheetOpen\(\)/);
  assert.match(appSrc, /classList\.toggle\("sheet-open"/);
});

test("앱 — 학습 재료를 pure 함수로 만들어 라벨/문장 지정이 같은 모양으로 드라이브에 남는다", () => {
  assert.match(appSrc, /data\.speaker_assignments = speakerAssignmentsOf\(mappedSegs\)/);
});

test("앱 — 화면이 가려지면(잠금·앱 전환) 미리듣기를 멈춘다", () => {
  /* v1.9.2: 조건 없이 멈추고 바로 재운다(로딩 중 잠금도 재생되지 않게) */
  assert.match(appSrc, /stopVoicePreview\(\);\s+\/\/ 화면 잠금·앱 전환/);
  assert.match(appSrc, /vpSleep\(true\);\s+\/\/ 오디오 하드웨어·세션도 바로/);
});

test("앱 — 같은 파일을 연달아 누를 때 다운로드가 겹치지 않는다", () => {
  assert.match(appSrc, /let _vpLoading = null;/);
  assert.match(appSrc, /if \(_vpLoading && _vpLoading\.fileId === rec\.audioId\) return _vpLoading\.promise;/);
});

/* ── ④ 버전 ─────────────────────────────────────────────── */
test("버전 1.9.0 — version.json·config 가 일치", () => {
  assert.equal(ver.version, "1.9.3");
  assert.match(readFileSync(join(root, "js", "config.js"), "utf8"), /version:\s*"1\.9\.3"/);
});
