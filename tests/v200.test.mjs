/* Hemory v2.0.0 — 녹음 위치(geolocation → sidecar → 📍 배지) · 화자·주제별 메인 유형(type) 자동 분류
   ─────────────────────────────────────────────────────────────────────────────
   2026-12-28 David님 요청: "Hemory 위치도 기록해줘 / 그리고 화자나 주제에 따라 메인 주재도 변경해줘 지금은 work이 기본인데"
   ① 위치: 녹음 시작 시 navigator.geolocation(best-effort, 설정 토글 기본 ON, 거부·타임아웃은 조용히 스킵)
      → 드라이브 `_inbox` 의 오디오 옆 `<base>.loc.json` sidecar → 파이프라인이 Nominatim 으로 place_name 을 채워
      기록 JSON 의 location:{lat,lng,accuracy_m,place_name,source} 에 저장 → 카드·상세에 `📍 송도동` 배지(좌표 비노출, 탭 시 지도).
   ② 유형: TYPES 에 family 추가 + 규칙 분류(classifyType / Python classify_type) 로 work 기본값 탈피.
      화자 이름이 새로 확정되면(성문 매칭·앱 이름 저장) 유형 재평가, 수동 변경은 type_locked 로 고정.

   실행: node --test tests/v200.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const rd = (p) => readFileSync(join(root, p), "utf8");
const appSrc = rd("js/app.js");
const pureSrc = rd("js/pure.js");
const ver = JSON.parse(rd("version.json"));

const {
  CATEGORY_WORD, classifyType, reclassifyRecord, normalizeLocation, placeLabelOf, mapUrlFor,
} = await import("../js/pure.js");
const { TYPES: CFG_TYPES } = await import("../js/config.js");

const RULES = { familySpeakers: ["가족A", "가족B"], workSpeakers: ["직장A", "직장B"] };

/* ── 버전 ─────────────────────────────────────────────────── */
test("버전 2.0.0 — version.json·서비스워커·config·index 가 함께 올라간다", () => {
  assert.equal(ver.version, "2.0.0");
  assert.match(rd("sw.js"), /hemory-v2\.0\.0/);
  assert.match(rd("js/config.js"), /version:\s*"2\.0\.0"/);
  assert.match(rd("index.html"), /app\.js\?v=2\.0\.0/);
  assert.match(rd("index.html"), /app\.css\?v=2\.0\.0/);
});

test("TYPES 에 family(가족) 가 있고 라벨·워터마크가 있다", () => {
  assert.deepEqual(Object.keys(CFG_TYPES), ["meeting", "work", "family", "meal", "daily", "study", "etc"]);
  assert.equal(CFG_TYPES.family.label, "가족");
  assert.equal(CFG_TYPES.family.short, "가족");
  assert.equal(CATEGORY_WORD.family, "FAMILY");
});

/* ── 유형 자동 분류 ───────────────────────────────────────── */
test("classifyType — 가족 키워드(가족·여행·아이·학교·학원)가 우세하면 family", () => {
  const r = classifyType({ segments: [{ start: 0, end: 4, text: "주말에 가족 여행 가자. 아이 학교 끝나고 학원 다녀와서 숙제하고." }], rules: RULES });
  assert.equal(r.type, "family");
});

test("classifyType — 가족 화자 비중이 높으면(말소리 35% 이상) family 우선", () => {
  const segs = [
    { start: 0, end: 5, speaker: "화자 1", text: "오늘 저녁 뭐 먹을까" },
    { start: 5, end: 10, speaker: "화자 1", text: "그거 통화로 알아봤어" },
    { start: 10, end: 15, speaker: "화자 2", text: "잘 모르겠어 다시 해" },
  ];
  const r = classifyType({ segments: segs, speakerNames: { "화자 1": "가족A", "화자 2": "가족B" }, rules: RULES });
  assert.equal(r.type, "family");
  assert.ok(r.familyShare >= 0.9);
});

test("classifyType — 성이 붙은 이름(김하늘)도 가족 화자 명단의 이름(하늘)과 같은 사람으로 본다", () => {
  const segs = [
    { start: 0, end: 5, speaker: "화자 1", text: "오늘 그냥 쉬자" },
    { start: 5, end: 9, speaker: "화자 1", text: "내일 다시 하자" },
  ];
  const r = classifyType({ segments: segs, speakerNames: { "화자 1": "김하늘" }, rules: { familySpeakers: ["하늘"] } });
  assert.equal(r.type, "family");
});

test("classifyType — 목소리 색인 자동 이름(autoNames)으로도 family 를 잡는다", () => {
  const segs = [
    { start: 0, end: 5, speaker: "화자 1", text: "오늘 조금 바빠" },
    { start: 5, end: 9, speaker: "화자 1", text: "내일 다시 얘기하자" },
  ];
  const r = classifyType({ segments: segs, autoNames: { "화자 1": { name: "가족A", score: 0.7 } }, rules: RULES });
  assert.equal(r.type, "family");
});

test("classifyType — 다수 화자 + 회의/안건/결재/일정/검토/아젠다 → meeting", () => {
  const segs = [
    { start: 0, end: 4, speaker: "화자 1", text: "이번 주 회의 안건은 결재 일정 검토입니다." },
    { start: 4, end: 8, speaker: "화자 2", text: "담당 기한 정해서 결정 사항 공유드릴게요." },
    { start: 8, end: 12, speaker: "화자 3", text: "아젠다 순서대로 하나씩 논의합시다." },
  ];
  const r = classifyType({ segments: segs, rules: RULES });
  assert.equal(r.type, "meeting");
  assert.ok(r.speakerCount >= 3);
});

test("classifyType — 품질/WPS/API 510/용접/도면/현장 → work", () => {
  const r = classifyType({
    segments: [{ start: 0, end: 5, speaker: "화자 1", text: "WPS 용접 절차서와 API 510 품질 검사 도면을 현장에서 확인했습니다." }],
    rules: RULES,
  });
  assert.equal(r.type, "work");
});

test("classifyType — 직장 화자 비중이 높으면 work", () => {
  const segs = [
    { start: 0, end: 5, speaker: "화자 1", text: "오늘 오전에 확인한 자료 보냈어" },
    { start: 5, end: 10, speaker: "화자 2", text: "네 확인했습니다 다음에 다시 얘기해요" },
  ];
  const r = classifyType({ segments: segs, speakerNames: { "화자 1": "직장A", "화자 2": "직장B" }, rules: RULES });
  assert.equal(r.type, "work");
});

test("classifyType — 식사/카페/맛집/메뉴 → meal, 공부/강의/자격증 → study, 개인 일정 → daily", () => {
  assert.equal(classifyType({ segments: [{ start: 0, end: 4, text: "오늘 점심 카페에서 메뉴 보고 맛집 예약하자." }] }).type, "meal");
  assert.equal(classifyType({ segments: [{ start: 0, end: 4, text: "자격증 시험 공부 강의 교재 복습해야 해." }] }).type, "study");
  assert.equal(classifyType({ segments: [{ start: 0, end: 4, text: "오늘 날씨 좋네 산책할까 약속 잡자." }] }).type, "daily");
});

test("classifyType — 절대 work 를 기본값으로 쓰지 않는다(근거 없으면 daily, 텍스트 없으면 etc)", () => {
  const r = classifyType({ segments: [{ start: 0, end: 4, speaker: "화자 1", text: "어 그래 알았어 그냥 응" }], llmType: "work" });
  assert.notEqual(r.type, "work");
  assert.equal(r.type, "daily");
  assert.equal(classifyType({ segments: [], summary: {}, llmType: "work" }).type, "etc");
});

test("reclassifyRecord — typeLocked(true) 녹음은 규칙이 달라도 유지한다", () => {
  const rec = {
    type: "meal", typeLocked: true,
    segments: [{ start: 0, end: 5, speaker: "화자 1", text: "WPS 용접 품질 검사 도면" }],
    summary: {},
  };
  assert.equal(reclassifyRecord(rec, RULES), "meal");
  const free = { ...rec, typeLocked: false };
  assert.equal(reclassifyRecord(free, RULES), "work");
});

test("reclassifyRecord — 화자 이름이 붙으면 유형이 바뀐다(예: family)", () => {
  const rec = {
    type: "daily", typeLocked: false,
    segments: [
      { start: 0, end: 5, speaker: "화자 1", text: "오늘 조금 바빠" },
      { start: 5, end: 9, speaker: "화자 1", text: "내일 다시 얘기하자" },
    ],
    speakerNames: { "화자 1": "가족A" }, summary: {},
  };
  assert.equal(reclassifyRecord(rec, RULES), "family");
});

/* ── 위치 helper ───────────────────────────────────────────── */
test("normalizeLocation — 정상 좌표·장소명, 0/0·잘못된 값은 버린다", () => {
  const loc = normalizeLocation({ lat: 37.4118, lng: 126.6115, accuracy_m: 12, place_name: " 송도동 ", source: "pwa" });
  assert.equal(loc.lat, 37.4118);
  assert.equal(loc.place_name, "송도동");
  assert.equal(loc.accuracy_m, 12);
  assert.equal(normalizeLocation({ lat: 0, lng: 0 }), null);
  assert.equal(normalizeLocation(null), null);
  assert.equal(normalizeLocation({ lat: 95, lng: 126.6 }), null, "범위 밖 좌표는 장소명도 없으면 버린다");
  assert.equal(normalizeLocation({ place_name: "송도동" }).lat, null, "장소명만 있어도 허용");
});

test("placeLabelOf / mapUrlFor — 장소명 배지, 좌표 숫자는 노출하지 않고 지도 링크만", () => {
  assert.equal(placeLabelOf({ lat: 37.4118, lng: 126.6115, place_name: "송도동" }), "송도동");
  assert.equal(placeLabelOf({ lat: 37.4118, lng: 126.6115 }), "위치");
  assert.equal(placeLabelOf(null), "");
  assert.match(mapUrlFor({ lat: 37.4118, lng: 126.6115, place_name: "송도동" }), /google\.com\/maps\/search\/\?api=1&query=37\.41180,126\.61150/);
  assert.match(mapUrlFor({ place_name: "송도동" }), /query=%EC%86%A1%EB%8F%84%EB%8F%99/);
  assert.equal(mapUrlFor(null), "");
});

/* ── 소스 계약(정적) ───────────────────────────────────────── */
test("위치 수집 — getCurrentPosition best-effort, 실패·타임아웃은 조용히null, 설정 토글 기본 ON", () => {
  assert.match(appSrc, /navigator\.geolocation/);
  assert.match(appSrc, /getCurrentPosition\(/);
  assert.match(appSrc, /timeout:\s*8000/);
  assert.match(appSrc, /maximumAge:\s*120000/);
  assert.match(appSrc, /enableHighAccuracy:\s*false/);
  assert.match(appSrc, /function locationPref\(\) \{ return localSettings\(\)\.location !== false; \}/);
  // 실패 콜백·타임아웃 모두 finish(null) → 녹음 시작/저장을 막지 않는다
  assert.match(appSrc, /\(\) => finish\(null\),\s*\{ enableHighAccuracy/);
  assert.match(appSrc, /setTimeout\(\(\) => finish\(null\), 8500\)/);
});

test("위치 기록 훅 — 녹음 시작(startSegTimer)과 30분 회전(segRotate)에서 잡고, 저장 시 대기(최대 2.5초)", () => {
  const segTimer = appSrc.slice(appSrc.indexOf("function startSegTimer("), appSrc.indexOf("function stopSegTimer("));
  assert.match(segTimer, /captureLocationForSegment\(\)/);
  assert.match(appSrc, /async function segmentLocation\(\)/);
  assert.match(appSrc, /Promise\.race\(\[S\.geo\.pending, sleep\(2500\)\]\)/);
  const rotate = appSrc.slice(appSrc.indexOf("async function segRotate("), appSrc.indexOf("/* 녹음 결과에 무음 판정을 붙여 저장 */"));
  assert.match(rotate, /captureLocationForSegment\(\)/, "회전 뒤 다음 구간도 위치를 새로 잡는다");
  assert.match(rotate, /loc: segLoc/);
});

test("위치 sidecar — `_inbox` 에 `<base>.loc.json` 을 올리고, 실패하면 재시도 큐에 남긴다", () => {
  const fast = appSrc.slice(appSrc.indexOf("async function saveRecordingFast("), appSrc.indexOf("/* 대기 중 업로드 재시도 (v1.7)"));
  assert.match(fast, /async function uploadLocationSidecar|uploadLocationSidecar\(base, parent, location\)/);
  assert.match(fast, /\.loc\.json/);
  assert.match(fast, /loc: location/);
  assert.match(fast, /let locOk = true;[\s\S]*if \(locOk\) await store\.pendingDel\(fileName\)/);
  const flush = appSrc.slice(appSrc.indexOf("async function flushPending("), appSrc.indexOf("function openQueueSheet("));
  assert.match(flush, /uploadLocationSidecar\(String\(cur\.name\)\.replace/);
  assert.match(appSrc, /async function uploadLocationSidecar\(base, parent, loc\)/);
  // 복구본(오래된 parts)에는 현재 위치를 붙이지 않는다
  assert.match(appSrc, /sid: "", loc: null,/);
});

test("위치 UI — 타임라인 카드 📍 배지, 상세 배지·지도 링크, 없으면 숨김", () => {
  assert.match(appSrc, /class="blk-loc" title="녹음 위치">📍/);
  assert.match(appSrc, /class="loc-badge"/);
  assert.match(appSrc, /class="loc-link"/);
  assert.match(appSrc, /placeLabelOf\(r\.location\)/);
  assert.match(appSrc, /mapUrlFor\(rec\.location\)/);
  assert.match(appSrc, /location: normalizeLocation\(data\.location\)/);
  assert.match(rd("app.css"), /\.blk-loc\{/);
  assert.match(rd("app.css"), /\.tag\.family\{/);
});

test("위치 설정 토글 — 설정 화면 스위치 + localStorage 저장", () => {
  assert.match(appSrc, /id="s-loc-on"/);
  assert.match(appSrc, /saveSettings\(\{ location: next \}\)/);
});

test("유형 수동 변경 — 상세 시트 칩 + type_locked 저장 + 복구 대기열", () => {
  assert.match(appSrc, /class="chips type-picks"/);
  assert.match(appSrc, /data-type="\$\{k\}"/);
  assert.match(appSrc, /async function setRecordType\(rec, type, \{ locked = true, reclassified = false \} = \{\}\)/);
  assert.match(appSrc, /data\.type_locked = true/);
  assert.match(appSrc, /delete data\.type_locked/);
  assert.match(appSrc, /flushTypeChanges\(\)\.catch/);
  assert.match(appSrc, /typeLocked: data\.type_locked === true/);
  assert.match(appSrc, /id="btn-type-unlock"/);
});

test("화자 확정 → 유형 자동 재분류 연결(앱 renameSpeaker·pushSpeakerNames, 맥 learn_from_assignments)", () => {
  const rename = appSrc.slice(appSrc.indexOf("async function renameSpeaker("), appSrc.indexOf("async function fetchAudioBlob("));
  assert.match(rename, /reclassifyRecord\(rec, localSettings\(\)\.typeRules \|\| \{\}\)/);
  assert.match(rename, /!rec\.typeLocked/);
  const push = appSrc.slice(appSrc.indexOf("async function pushSpeakerNames("), appSrc.indexOf("function readTypePending("));
  assert.match(push, /data\.type_locked !== true/);
  assert.match(push, /reclassifyRecord\(/);
  const voice = rd("pipeline/hemory_voice.py");
  assert.match(voice, /reclassify_record_dict\(data, cfg, apply=True\)/);
});

test("개인 분류 규칙 동기화 — 맥이 `_state/type_rules.json` 을 올리고 앱이 받아 기기 설정(typeRules)에 저장", () => {
  const pipeline = rd("pipeline/hemory_pipeline.py");
  assert.match(pipeline, /def save_type_rules_status\(be, cfg: dict\) -> bool:/);
  assert.match(pipeline, /"type_rules\.json"/);
  assert.match(pipeline, /save_type_rules_status\(make_backend\(cfg\), cfg\)/);
  assert.match(appSrc, /drive\.stateText\("type_rules\.json"\)/);
  assert.match(appSrc, /saveSettings\(\{ typeRules: nextTr \}\)/);
});

test("공개 저장소에 가족 실명이 없다 — 규칙은 로컬 config(type_rules)로만 주입", () => {
  const pipeline = rd("pipeline/hemory_pipeline.py");
  const dry = rd("pipeline/reclassify_dry_run.py");
  // 기본값(코드·예제 설정)은 비어 있어야 한다 — 실제 화자 명단은 로컬 config.json 의 type_rules 로만 준다
  assert.match(pipeline, /"family_speakers": \[\],/);
  assert.match(pipeline, /TYPE_RULE_DEFAULTS/);
  assert.match(rd("pipeline/hemory_config.example.json"), /"family_speakers": \[\]/);
  assert.match(pureSrc, /familySpeakers: \[\], workSpeakers: \[\],/);
  // 공개 저장소의 규칙 코드에는 개인 이름을 직접 박지 않는다(테스트 픽스처는 익명)
  for (const src of [pipeline, dry, pureSrc, appSrc, rd("js/config.js")]) {
    assert.ok(!/family_speakers":\s*\["/.test(src), "코드 기본값에 가족 화자 이름이 박혀 있으면 안 된다");
  }
  assert.ok(!appSrc.includes('family: "명'), "가족 화자 기본값은 비어 있다");
});
