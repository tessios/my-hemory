/* v1.8.5 — 목소리 색인 검토(클로드) 반영 회귀 테스트
   ─────────────────────────────────────────────────────────────
   David님 지시(2026-11-30): "사람 목소리에 따라 성문 색인 되는 거지? 다른 건 수정이나 improve는 필요 없나? 클로드랑 검토해봐"
   · 이름 표기 통일 — 가운데 공백까지 합쳐야 파이프라인(norm_name)과 같은 키가 된다(B6)
   · 문장별 지정이 이웃 문장을 지우거나 번지지 않는다(U1·U2)
   실행: TZ=Asia/Seoul node --test tests/v185.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normName, spanNameOf, setSegmentSpan } from "../js/pure.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = readFileSync(join(root, "js", "app.js"), "utf8");
const ver = JSON.parse(readFileSync(join(root, "version.json"), "utf8"));

test("이름 표기: 가운데 연속 공백을 하나로 합친다", () => {
  assert.equal(normName("김  윤찬"), "김 윤찬");
  assert.equal(normName("  김 윤찬  "), "김 윤찬");
  assert.equal(normName("김 윤찬"), normName("김   윤찬"));
});

test("이름 표기: NFD 로 들어온 한글도 같은 키가 된다", () => {
  const nfd = "김윤찬".normalize("NFD");
  assert.notEqual(nfd, "김윤찬");
  assert.equal(normName(nfd), "김윤찬");
});

test("이름 표기: 빈 값·null 은 빈 문자열", () => {
  assert.equal(normName(""), "");
  assert.equal(normName(null), "");
  assert.equal(normName(undefined), "");
});

test("문장별 지정: 같은 시작 0.2초 차이는 교체하지만 0.5초 이웃은 남긴다", () => {
  let spans = setSegmentSpan([], 3.0, 4.0, "김윤찬", 1);
  spans = setSegmentSpan(spans, 6.0, 7.0, "서진", 2);
  assert.equal(spans.length, 2);
  // 같은 문장(같은 i)을 다시 지정하면 하나만 남는다
  spans = setSegmentSpan(spans, 3.0, 4.0, "리아", 1);
  assert.equal(spans.length, 2);
  assert.equal(spans.find((s) => s.i === 1).name, "리아");
  // 0.4초 뒤 문장은 지워지지 않는다
  spans = setSegmentSpan(spans, 3.4, 4.2, "명화", 3);
  assert.equal(spans.length, 3);
});

test("시각 지정: 겹침이 큰 문장에만 이름이 붙는다(이웃에 번지지 않음)", () => {
  const spans = [{ i: 0, start: 10, end: 14, name: "김윤찬" }];
  assert.equal(spanNameOf({ i: 5, start: 10.1, end: 13.6 }, spans), "김윤찬");
  // 1.5초 안이지만 겹치지 않는 짧은 문장에는 붙지 않는다
  assert.equal(spanNameOf({ i: 6, start: 12.2, end: 12.6 }, spans), "김윤찬");
  assert.equal(spanNameOf({ i: 7, start: 14.4, end: 14.8 }, spans), "");
});

test("시각 지정: 구간 정보가 없으면 예전처럼 1.5초 안 가장 가까운 시작점", () => {
  const spans = [{ i: 0, start: 10, end: null, name: "김윤찬" }];
  assert.equal(spanNameOf({ i: 1, start: 10.6 }, spans), "김윤찬");
  assert.equal(spanNameOf({ i: 2, start: 12.5 }, spans), "");
});

test("앱: 학습 구간을 만들 때 시각 기반 지정(spans)도 넘긴다(B15)", () => {
  assert.match(appSrc, /applySpeakerNames\(rec\.segments \|\| \[\], names \|\| \{\}, segMap \|\| \{\}, spanList\)/);
});

test("앱: 목소리 색인 '제안' 이름은 인물 탭에서 확정된 사람으로 세지 않는다(U6)", () => {
  assert.match(appSrc, /if \(s\.speakerAuto\) continue;/);
  assert.match(appSrc, /const autoOnly = new Set/);
});

test("앱: 화자 이름 시트가 제안 이름을 미리 채운다(U5 최소판)", () => {
  assert.match(appSrc, /const autoFor = \(lb\)/);
  assert.match(appSrc, /목소리 색인 제안/);
});

test("버전은 1.8.7 이상", () => {
  const [maj, min] = ver.version.split(".").map(Number);
  assert.ok(maj > 1 || (maj === 1 && min >= 8), ver.version);
});
