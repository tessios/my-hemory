/* v1.8.8 — 회의 녹음 화자 과분할 정리 회귀 테스트
   ─────────────────────────────────────────────────────────────
   David님 지시(2026-11-30): "v1.8.8 1순위 — 회의 화자 과분할 정리(화자 84명 → 핵심 k명)"
   · 카드 하단은 화자 수와 함께 '미확인 N문장'을 보여 준다(조각을 미확인으로 두기 때문에)
   · 라벨 없는 문장(speaker === "")은 '화자 미확인' 한 줄로 모인다
   실행: TZ=Asia/Seoul node --test tests/v188.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { speakerSummary, speakerRows, applySpeakerNames, UNKNOWN_SPEAKER } from "../js/pure.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = readFileSync(join(root, "js", "app.js"), "utf8");
const ver = JSON.parse(readFileSync(join(root, "version.json"), "utf8"));

test("버전 — version.json·서비스워커·config 가 함께 올라간다", () => {
  // v1.8.9 이후: 특정 버전을 고정하면 다음 배포에서 이 테스트가 깨지므로,
  //   세 파일이 '같은 버전'을 가리키는지를 본다(올릴 때 하나라도 빠지면 실패).
  assert.match(ver.version, /^\d+\.\d+\.\d+$/);
  const sw = readFileSync(join(root, "sw.js"), "utf8");
  assert.ok(sw.includes(`hemory-v${ver.version}`), sw.match(/hemory-v[\d.]+/)?.[0]);
  const cfg = readFileSync(join(root, "js", "config.js"), "utf8");
  assert.match(cfg, new RegExp(`version:\\s*"${ver.version.replace(/\./g, "\\.")}"`));
});

test("카드 하단: 화자 2명 + 미확인 문장 수", () => {
  const segs = [{ speaker: "김윤찬" }, { speaker: "김윤찬" }, { speaker: "화자 2" }, { speaker: "" }, { speaker: "" }];
  assert.equal(speakerSummary(["김윤찬", "화자 2"], segs), "화자 2명 · 김윤찬 · 화자 2 · 미확인 2문장");
});

test("카드 하단: 미확인이 없으면 문장 수를 붙이지 않는다", () => {
  assert.equal(speakerSummary(["화자 1"], [{ speaker: "화자 1" }, { speaker: "화자 1" }]), "화자 1명 · 화자 1");
});

test("카드 하단: 화자를 하나도 못 남기면 미확인만 보여 준다", () => {
  assert.equal(speakerSummary([], [{ speaker: "" }, { speaker: "" }, { speaker: "" }]), "화자 미확인 · 문장 3개");
  assert.equal(speakerSummary([], []), "");
});

test("카드 하단: 화자가 4명을 넘으면 '외 N명'", () => {
  const segs = [{ speaker: "" }];
  assert.equal(speakerSummary(["a", "b", "c", "d", "e"], segs), "화자 5명 · a · b · c 외 2명 · 미확인 1문장");
});

test("화자 목록: 라벨 없는 문장은 '화자 미확인' 행으로 모인다", () => {
  const segs = [{ speaker: "화자 1" }, { speaker: "" }, { speaker: "" }];
  const rows = speakerRows(segs, [], {});
  const unknown = rows.find((r) => r.label === "");
  assert.ok(unknown, "미확인 행이 있어야 한다");
  assert.equal(unknown.count, 2);
});

test("화자 목록: 미확인 행에 이름을 붙이면 그 문장들이 그 이름으로 보인다", () => {
  const segs = [{ speaker: "화자 1" }, { speaker: "" }];
  const out = applySpeakerNames(segs, { [UNKNOWN_SPEAKER]: "김윤찬" }, {}, null, null);
  assert.equal(out.segments[1].speaker, "김윤찬");
  assert.equal(out.segments[0].speaker, "화자 1");
});

test("카드 하단은 파이프라인이 준 speakers/segments 만 본다(추가 계산 없음)", () => {
  assert.match(appSrc, /function blockFoot\(rec\)[\s\S]{0,220}speakerSummary\(rec\.speakers \|\| \[\], rec\.segments \|\| \[\]\)/);
});
