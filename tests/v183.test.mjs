/* v1.8.3 — 문장(세그먼트)별 화자 지정 회귀 테스트
   ─────────────────────────────────────────────────────────────
   David님 지시(2026-11-29): "화자가 한명이 아니면 각각 붙일수 있게 구분해줘".
   · 라벨(화자 1) 전체 바꾸기와 별개로, 전사 본문의 한 문장만 다른 화자로 지정할 수 있어야 한다.
   · 다자 대화를 diarization 없이 녹음해 '화자 미확인'으로 묶여도 문장마다 나눠 붙일 수 있어야 한다.
   · 결과는 타임라인 카드·전사·인물 탭·드라이브 JSON(segment_speakers)에 같이 남아야 한다.
   실행: TZ=Asia/Seoul node --test tests/v183.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applySpeakerNames, segmentNameOf, setSegmentSpeaker, speakerRows, UNKNOWN_SPEAKER,
  spanNameOf, setSegmentSpan, autoNameOf,
} from "../js/pure.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = readFileSync(join(root, "js", "app.js"), "utf8");
const cssSrc = readFileSync(join(root, "app.css"), "utf8");
const ver = JSON.parse(readFileSync(join(root, "version.json"), "utf8"));

const segs = [
  { i: 0, start: 0, speaker: "화자 1", text: "회의 시작하겠습니다" },
  { i: 1, start: 6, speaker: "화자 2", text: "네 자료 공유했습니다" },
  { i: 2, start: 14, speaker: "화자 1", text: "확인해 보겠습니다" },
];

test("문장별 지정이 라벨 이름보다 우선한다", () => {
  const names = { "화자 1": "김윤찬" };
  const mapped = applySpeakerNames(segs, names, { "2": "김명화" });
  assert.equal(mapped.segments[0].speaker, "김윤찬", "라벨 이름은 그대로 적용");
  assert.equal(mapped.segments[2].speaker, "김명화", "그 문장만 다른 화자로 지정");
  assert.equal(mapped.segments[2].speakerLabel, "화자 1", "원래 라벨은 보존");
  assert.equal(mapped.segments[2].speakerPinned, true);
  assert.deepEqual(mapped.speakers, ["김윤찬", "화자 2", "김명화"], "카드에 세 이름이 모두 나온다");
});

test("'화자 미확인' 녹음도 문장마다 다른 사람을 붙일 수 있다", () => {
  const bare = [
    { i: 0, start: 0, speaker: "", text: "오늘 점심 어때요" },
    { i: 1, start: 4, speaker: "", text: "좋죠 회사 앞으로" },
    { i: 2, start: 9, speaker: "", text: "제가 예약할게요" },
  ];
  const mapped = applySpeakerNames(bare, {}, { "0": "김윤찬", "1": "김명화", "2": "김윤찬" });
  assert.deepEqual(mapped.segments.map((s) => s.speaker), ["김윤찬", "김명화", "김윤찬"]);
  assert.deepEqual(mapped.speakers, ["김윤찬", "김명화"], "카드에 화자 2명");
});

test("문장 지정이 없으면 '*' (녹음 전체 한 사람) 로 떨어진다", () => {
  const bare = [{ i: 0, speaker: "", text: "a" }, { i: 1, speaker: "", text: "b" }];
  const mapped = applySpeakerNames(bare, { [UNKNOWN_SPEAKER]: "김윤찬" }, { "1": "김명화" });
  assert.equal(mapped.segments[0].speaker, "김윤찬");
  assert.equal(mapped.segments[1].speaker, "김명화", "문장 지정 > 전체 지정");
});

test("문장 지정 키는 문자열 i 로도 숫자로도 찾는다(JSON 은 문자열 키)", () => {
  assert.equal(segmentNameOf({ i: 3 }, { "3": "김윤찬" }), "김윤찬");
  assert.equal(segmentNameOf({ i: 3 }, { 3: "김윤찬" }), "김윤찬");
  assert.equal(segmentNameOf({ i: 3 }, {}), "");
});

test("문장 지정을 해제하면 라벨 이름으로 돌아간다", () => {
  const names = { "화자 1": "김윤찬" };
  const pin = setSegmentSpeaker({}, 2, "김명화");
  assert.deepEqual(pin, { "2": "김명화" });
  const cleared = setSegmentSpeaker(pin, 2, "");
  assert.deepEqual(cleared, {});
  assert.equal(applySpeakerNames(segs, names, cleared).segments[2].speaker, "김윤찬");
});

test("두 번 적용해도 결과가 같다(멱등) — applyNamesToRecord 를 반복 호출해도 안전", () => {
  const names = { "화자 1": "김윤찬" };
  const segMap = { "1": "김명화" };
  const once = applySpeakerNames(segs, names, segMap);
  const twice = applySpeakerNames(once.segments, names, segMap);
  assert.deepEqual(twice.segments.map((s) => s.speaker), once.segments.map((s) => s.speaker));
  assert.deepEqual(twice.speakers, once.speakers);
});

test("라벨 요약 행은 문장 지정과 별개로 유지된다(전체 바꾸기 근거)", () => {
  const rows = speakerRows(segs, ["화자 1", "화자 2"], { "화자 1": "김윤찬" });
  assert.deepEqual(rows.map((r) => [r.label, r.name, r.count]), [["화자 1", "김윤찬", 2], ["화자 2", "", 1]]);
});

test("재전사로 문장 번호가 밀려도 시작 시각으로 이름을 되찾는다(라벨 안정성)", () => {
  // 사용자가 12초 문장(화자 2)에 '김명화'를 붙였다 → spans 에 기록
  const spans = setSegmentSpan([], 12, 18, "김명화", 1);
  assert.deepEqual(spans, [{ i: 1, start: 12, end: 18, name: "김명화" }]);
  // 다시 전사돼 i 가 0에서 2로 밀린 경우: segMap 의 '1' 은 없지만 시작 시각이 같다
  const reseg = [{ i: 0, start: 0, speaker: "화자 1", text: "a" },
                 { i: 1, start: 12, speaker: "화자 3", text: "개선권고 7건입니다" },
                 { i: 2, start: 25, speaker: "화자 1", text: "c" }];
  const mapped = applySpeakerNames(reseg, {}, {}, spans);
  assert.equal(mapped.segments[1].speaker, "김명화", "시작 시각으로 되찾아야 한다");
  assert.equal(mapped.segments[0].speaker, "화자 1");
  assert.equal(spanNameOf({ start: 30 }, spans), "", "1.5초 넘게 떨어지면 붙이지 않는다");
  const cleared = setSegmentSpan(spans, 12, 18, "", 1);
  assert.deepEqual(cleared, [], "지정 해제 시 시각 항목도 지운다");
});

test("목소리 색인의 자동 이름은 '제안'으로만 붙고 학습에 들어가지 않는다", () => {
  const auto = { "화자 2": { name: "김명화", score: 0.71 } };
  const mapped = applySpeakerNames(segs, { "화자 1": "김윤찬" }, {}, null, auto);
  assert.equal(mapped.segments[1].speaker, "김명화", "사용자 이름이 없는 라벨에만 제안을 붙인다");
  assert.equal(mapped.segments[1].speakerAuto, true);
  assert.equal(mapped.segments[0].speaker, "김윤찬");
  assert.equal(mapped.segments[0].speakerAuto, false, "사용자가 붙인 이름은 자동이 아니다");
  // 사용자가 직접 붙이면 제안을 덮어쓴다
  const over = applySpeakerNames(segs, {}, { "1": "박서진" }, null, auto);
  assert.equal(over.segments[1].speaker, "박서진");
  assert.equal(over.segments[1].speakerAuto, false);
  assert.equal(autoNameOf("화자 9", auto), "");
});

test("UI: 전사 배지가 탭 가능하고 '이 문장만 / 전체' 두 모드가 있다", () => {
  assert.match(appSrc, /class="tr-sp tr-spk/);
  assert.match(appSrc, /openSpeakerNameSheet\(rec, el\.dataset\.label \|\| "", \{/);
  assert.match(appSrc, /title: perSeg \? "이 문장의 화자" : "화자 이름"/);
  assert.match(appSrc, /이 문장에 붙이기/);
  assert.match(appSrc, /문장 \$\{count\}개 전부 바꾸기/);
  assert.match(cssSrc, /\.tr-spk\{/, "배지 스타일");
  assert.match(cssSrc, /\.spk-mode\{/);
});

test("문장별 지정이 드라이브 JSON 에 저장되고 동기화 때 재전송된다", () => {
  assert.match(appSrc, /data\.segment_speakers = segMap;/);
  assert.match(appSrc, /data\.segment_speakers_updated_at = updatedAt;/);
  assert.match(appSrc, /const remoteSegs = data && typeof data\.segment_speakers === "object"/);
  assert.match(appSrc, /sameSegs = JSON\.stringify\(rec\.segmentSpeakers \|\| \{\}\)/);
  assert.match(appSrc, /async function renameSpeaker\(rec, label, name, segIndex = null\)/);
  assert.match(appSrc, /store\.putRecords\(\[rec\]\)/, "기기에도 남긴다");
});

test("버전은 세 파일(version.json·서비스워커·config)이 같은 값을 가리킨다", () => {
  // 특정 버전 번호를 고정하면 다음 배포(예: 1.10.0)에서 깨진다 — '함께 올라갔는지'만 본다.
  const sw = readFileSync(join(root, "sw.js"), "utf8");
  assert.ok(sw.includes(`hemory-v${ver.version}`));
  const cfg = readFileSync(join(root, "js", "config.js"), "utf8");
  assert.match(cfg, new RegExp(`version:\\s*"${ver.version.replace(/\./g, "\\.")}"`));
});
