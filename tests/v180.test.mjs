/* v1.8.0 — 복구 날짜 · 화자 이름 · 예약 자동저장/미저장 배너 회귀 테스트
   ─────────────────────────────────────────────────────────────
   실사용(2026-11-29 스크린샷)에서 나온 세 가지를 고정한다.
     ① [복구]를 누른 녹음이 오늘로 들어가던 문제 — 파일 이름 스탬프가 '저장 시점'이었다.
     ② 화자 이름을 붙일 수 없던 문제 — 라벨(화자 1/2)에 이름을 매핑해 보여 준다.
     ③ 미저장 배너가 오래된 녹음을 계속 보여 주고, 복구하면 사본이 올라가던 문제 —
        저장 시점에 parts 를 정리하고, 이미 저장된 기록과 지문이 맞으면 자동 정리한다.
   Drive 에서 실제로 확인한 값(8,259,444B ≈ 17:12분 녹음, 스탬프 1143)을 그대로 쓴다.
   실행: TZ=Asia/Seoul node --test tests/v180.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  recordingBase, fileStamp, sessionTag, sessionStartMs,
  matchedRecordForGroup, openPartGroups, approxSecFromBytes,
  groupPartsByTag, partTag, recTagName, baseHasSession,
  speakerRows, applySpeakerNames, setSpeakerName, replaceSpeakerRefs, speakerNameOf, UNKNOWN_SPEAKER,
} from "../js/pure.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = readFileSync(join(root, "js", "app.js"), "utf8");
const cssSrc = readFileSync(join(root, "app.css"), "utf8");
const storeSrc = readFileSync(join(root, "js", "store.js"), "utf8");
const driveSrc = readFileSync(join(root, "js", "drive.js"), "utf8");
const readme = readFileSync(join(root, "README.md"), "utf8");

const KST = "Asia/Seoul";
const isoKst = (y, mo, d, h, mi, s = 0) =>
  new Date(Date.UTC(y, mo - 1, d, h - 9, mi, s)).toISOString();   // KST → Z

/* ── ① 복구 날짜: 파일 이름은 '녹음 시작 시각' ─────────────────────── */

test("파일 이름 스탬프는 녹음 시작 시각이다 (복구해도 오늘로 가지 않는다)", () => {
  const base = recordingBase({ startedAt: isoKst(2026, 11, 26, 11, 26), type: "work", tag: "abc123" });
  assert.equal(base, "20261126-1126_work_abc123");
  // 예전에는 저장 시점(11/29)이 찍혀 파이프라인이 오늘 기록으로 만들었다
  assert.ok(!base.startsWith(fileStamp(new Date())), "저장 시점이 아니라 녹음 시작 시각이어야 한다");
});

test("자정·월 경계: 10/31 23:50 에 시작한 녹음은 10월로 들어간다", () => {
  const base = recordingBase({ startedAt: isoKst(2026, 10, 31, 23, 50), type: "work", tag: "aaaaaa" });
  assert.equal(base, "20261031-2350_work_aaaaaa");
  assert.ok(base.startsWith("20261031"), "시작한 달의 폴더로 가야 한다(파이프라인 month_folder)");
});

test("Z 표기 ISO 도 로컬(KST) 시각으로 스탬프된다", () => {
  assert.equal(fileStamp(new Date("2026-11-26T02:26:00Z")), "20261126-1126");
});

test("같은 세션은 언제 저장해도 같은 이름 — 중복 사본을 막는다", () => {
  const startedAt = isoKst(2026, 11, 26, 11, 26);
  const a = recordingBase({ startedAt, type: "work", tag: "abc123" });
  const b = recordingBase({ startedAt, type: "work", tag: "abc123" });
  assert.equal(a, b);
  assert.notEqual(a, recordingBase({ startedAt, type: "work", tag: "abc124" }));
});

test("세션 id(s<ms base36>) ↔ 태그·시작 시각", () => {
  const ms = Date.parse(isoKst(2026, 11, 26, 11, 26));
  const sid = "s" + ms.toString(36);
  assert.equal(sessionStartMs(sid), ms, "세션 id 에서 시작 시각을 되찾을 수 있다");
  assert.match(sessionTag(sid), /^[0-9a-z]{6}$/);
  assert.equal(sessionTag(sid), sessionTag(sid), "같은 세션은 같은 태그");
  assert.notEqual(sessionTag(sid), sessionTag("s" + (ms + 1).toString(36)));
  assert.equal(sessionTag(""), "");
  assert.equal(sessionStartMs("s1"), 0);
});

test("저장 경로가 시작 시각 기반 이름을 쓴다 (소스 확인)", () => {
  assert.match(appSrc, /const base = recordingBase\(\{ startedAt: startedIso, type, tag \}\);/);
  assert.match(appSrc, /recordingBase\(\{ startedAt: startDate\.toISOString\(\), type, tag: uid\(6\) \}\)/);
  assert.ok(!/const base = `\$\{stamp\(\)\}_/.test(appSrc), "저장 시점 스탬프가 남아 있으면 안 된다");
});

/* ── ③ 중복 판정: 이미 저장된 녹음인가 ────────────────────────────── */

const BYTES_17MIN = 8259444;                 // 20261126-1143_work_cn9mfh.m4a (Drive 실측)
const group = {
  key: "s1abc", bytes: BYTES_17MIN, type: "work", at: Date.parse(isoKst(2026, 11, 26, 11, 26)),
  parts: [{ id: "s1abc:01:00001", at: Date.parse(isoKst(2026, 11, 26, 11, 26)) }],
};
const legacyRec = {
  id: "x", base: "20261126-1143_work_cn9mfh", demo: false,
  started_at: isoKst(2026, 11, 26, 11, 43), duration_sec: 1010, type: "work",
};

test("17:12 녹음 — 정지 시점으로 찍힌 기존 기록도 중복으로 잡힌다", () => {
  assert.equal(approxSecFromBytes(BYTES_17MIN), 1032);
  const hit = matchedRecordForGroup(group, [legacyRec]);
  assert.equal(hit, legacyRec, "스탬프 11:43 = 시작 11:26 + 17:12 → 같은 녹음");
});

test("시작 시각만 보는 규칙(±10분)이었다면 놓쳤을 케이스다", () => {
  const onlyStart = Math.abs(Date.parse(legacyRec.started_at) - group.at) <= 10 * 60 * 1000;
  assert.equal(onlyStart, false, "17분 차이라 시작 시각 비교로는 못 잡는다");
});

test("길이가 다르면 중복이 아니다", () => {
  const other = { ...legacyRec, duration_sec: 900 };            // 132초 차이
  assert.equal(matchedRecordForGroup(group, [other]), null);
});

test("type 이 다르면 중복이 아니다", () => {
  const other = { ...legacyRec, type: "meeting" };
  assert.equal(matchedRecordForGroup({ ...group, type: "work" }, [other]), null);
});

test("연속 녹음(A 끝 = B 시작)을 같은 녹음으로 오인하지 않는다", () => {
  const prev = { ...legacyRec, started_at: isoKst(2026, 11, 26, 11, 43), duration_sec: 17 * 60 };
  const next = {   // 바로 뒤에 시작한 30분 기록
    ...legacyRec, base: "20261126-1143_work_zzzzzz",
    started_at: isoKst(2026, 11, 26, 11, 43), duration_sec: 1800,
  };
  assert.equal(matchedRecordForGroup(group, [prev, next])?.duration_sec, 17 * 60, "길이가 맞는 기록만 고른다");
});

test("길이를 모르는 기록은 판정하지 않는다(자동 폐기 금지)", () => {
  assert.equal(matchedRecordForGroup(group, [{ ...legacyRec, duration_sec: 0 }]), null);
  assert.equal(matchedRecordForGroup(group, [{ ...legacyRec, started_at: "" }]), null);
});

test("새 방식(세션 태그가 이름에 있는) 기록은 태그로 바로 잡는다", () => {
  const sid = "s" + Date.parse(isoKst(2026, 11, 29, 10, 0)).toString(36);
  const tag = sessionTag(sid);
  const rec = { base: `20261129-1000_work_${tag}`, started_at: isoKst(2026, 11, 29, 10, 0), duration_sec: 0, type: "work" };
  const g = { key: sid, bytes: 800000, at: Date.parse(isoKst(2026, 11, 29, 10, 0)), parts: [] };
  assert.equal(matchedRecordForGroup(g, [rec], { sidTag: tag }), rec, "길이를 몰라도 태그가 같으면 같은 녹음");
});

test("회전 태그 이름은 저장·복구가 같은 규칙을 쓴다 (findByName 중복 방지)", () => {
  const sid = "s" + Date.parse(isoKst(2026, 11, 26, 11, 26)).toString(36);
  const name = recTagName(sid, 2);
  assert.equal(name, sessionTag(sid) + "r02");
  assert.equal(recTagName(sid, 10), sessionTag(sid) + "r10", "두 자리로 채워 사전순이 회전 순서와 맞는다");
  assert.equal(recTagName("", 1), "", "세션이 없으면 이름 태그도 없다");
  assert.ok(baseHasSession(`20261126-1126_work_${name}`, sessionTag(sid)));
  assert.ok(baseHasSession(`20261126-1126_work_${sessionTag(sid)}`, sessionTag(sid)), "구형(태그 없음) 이름도 같은 세션");
  assert.equal(baseHasSession("20261126-1126_work_aaaaaa", sessionTag(sid)), false);
});

test("복구는 중복을 먼저 확인한다 (소스 확인)", () => {
  assert.match(appSrc, /const dup = matchedRecordForGroup/);
  assert.match(appSrc, /return \{ duplicate: true, rec: dup, saved: \[\] \};/);
});

/* ── ③ 배너 후보·회전 태그 ──────────────────────────────────────── */

const groups = [
  { key: "s3", at: 300, bytes: 5000, parts: [] },
  { key: "s2", at: 200, bytes: 100, parts: [] },        // 너무 작음
  { key: "s1", at: 100, bytes: 9000, parts: [] },       // 저장 마커 있음
  { key: "s0", at: 50, bytes: 4000, parts: [] },
];

test("배너 후보: 진행 중·저장 완료·빈 그룹은 뺀다", () => {
  const out = openPartGroups(groups, { currentKey: "s3", savedKeys: ["s1"], minBytes: 2000 });
  assert.deepEqual(out.map((g) => g.key), ["s0"]);
});

test("배너 후보는 최신 한 건 + '외 N건' 순서다", () => {
  const out = openPartGroups(groups, { currentKey: "", savedKeys: ["s1"], minBytes: 2000 });
  assert.deepEqual(out.map((g) => g.key), ["s3", "s0"]);
  assert.equal(out.length - 1, 1, "외 1건");
});

test("회전 태그: 청크가 덮어써지지 않고 회전 순서대로 모인다", () => {
  const parts = [
    { id: "s1:r02:00001", at: 2 }, { id: "s1:r01:00002", at: 1 },
    { id: "s1:r10:00001", at: 3 }, { id: "s1:r01:00001", at: 0 },
  ];
  const byTag = groupPartsByTag(parts);
  assert.deepEqual(byTag.map(([t]) => t), ["r01", "r02", "r10"], "사전순 = 회전 순서");
  assert.equal(byTag[0][1].length, 2, "같은 회전의 청크는 모두 남는다(예전엔 index 충돌로 덮어씀)");
  assert.equal(partTag("s1:r02:00001"), "r02");
  assert.equal(partTag("s1:00001"), "01", "구형 2단 id 는 단일 구간(태그 01)로 본다 — 인덱스를 태그로 오해하면 복구가 수백 개 파일로 쪼개진다");
});

test("회전 구간 복구는 태그별로 따로 저장한다 (m4a 헤더 보존)", () => {
  assert.match(appSrc, /const chunks = groupPartsByRecorder\(g\);/);
  assert.match(appSrc, /many \? `\$\{title\} \(복구 \$\{i \+ 1\}\/\$\{chunks\.length\}\)` : `\$\{title\} \(복구\)`/);
});

/* ── ③ 저장·업로드 경로 (소스 확인) ─────────────────────────────── */

test("저장 시점에 parts 를 같은 트랜잭션으로 정리한다", () => {
  assert.match(storeSrc, /async commitPending\(item, sid = "", \{ keepTag = 0 \} = \{\}\) \{/);
  assert.match(storeSrc, /transaction\(\["pending", "parts", "kv"\], "readwrite"\)/);
  assert.match(appSrc, /await store\.commitPending\(\{ id: fileName/);
  assert.match(appSrc, /keepTag: S\.recorder\.state === "recording" \? S\.recorder\._recTag : 0/);
});

test("업로드가 실패해도 임시 적립은 '미저장'으로 남기지 않는다", () => {
  assert.match(appSrc, /function settleLocalSession\(\)/);
  assert.match(appSrc, /if \(S\.lastSave\?\.durable\) \{ endLocalSession\(\); return true; \}/);
  const catches = appSrc.match(/settleLocalSession\(\);/g) || [];
  assert.ok(catches.length >= 5, `저장 catch 경로마다 정리해야 한다(현재 ${catches.length}곳)`);
});

test("업로드는 한 번에 하나(Web Lock) + 이름 중복 확인", () => {
  assert.match(appSrc, /locks\.request\("hemory-upload", async \(lock\)/);
  assert.match(appSrc, /if \(started\) throw e;/, "잠금 콜백 오류로 업로드를 다시 실행하면 안 된다");
  assert.match(appSrc, /const dup = await drive\.findByName\(fileName\)/);
  assert.match(appSrc, /const found = await drive\.findByName\(cur\.name\)/,
    "재전송도 항상 이름으로 먼저 확인한다(응답을 못 받았지만 실제로 올라간 경우의 중복 방지)");
  assert.match(driveSrc, /async findByName\(name, parentId = null\)/);
  assert.match(appSrc, /if \(cur\) await store\.pendingPut\(\{ \.\.\.cur, attempts: \(cur\.attempts \|\| 0\) \+ 1/,
    "업로드 실패 항목은 폐기하지 않고 횟수만 올린다");
});

test("이미 저장된 옛 그룹은 시작할 때·동기화 뒤에 조용히 정리한다", () => {
  assert.match(appSrc, /const RECOVERY_DUP_AGE_MS = 10 \* 60 \* 1000;/);
  assert.match(appSrc, /이미 저장된 녹음 \$\{dupKeys\.size\}건의 임시 데이터를 정리했습니다/);
  assert.match(appSrc, /typed|checkLocalRecovery/);
  const calls = appSrc.match(/checkLocalRecovery\(\)\.catch/g) || [];
  assert.ok(calls.length >= 3, "시작·동기화 뒤·처리 뒤에서 다시 확인한다");
});

test("예약 종료는 저장·임시버퍼 정리가 끝난 뒤 종료 상태를 푼다", () => {
  assert.match(appSrc, /S\.auto\.stopping = false;\n  \}\n\}/);
  assert.match(appSrc, /if \(_rescueBusy \|\| S\.auto\.stopping\) return;/);
});

/* ── ② 화자 이름 ────────────────────────────────────────────── */

const segs = [
  { i: 0, start: 0, speaker: "화자 1", text: "안녕하세요" },
  { i: 1, start: 2, speaker: "화자 2", text: "네 반갑습니다" },
  { i: 2, start: 4, speaker: "화자 1", text: "회의 시작하겠습니다" },
];

test("화자 이름을 붙이면 전사·목록에 이름으로 보인다", () => {
  const names = { "화자 1": "김윤찬", "화자 2": "김명화" };
  const rows = speakerRows(segs, ["화자 1", "화자 2"], names);
  assert.deepEqual(rows.map((r) => [r.label, r.name, r.count]), [["화자 1", "김윤찬", 2], ["화자 2", "김명화", 1]]);
  const mapped = applySpeakerNames(segs, names);
  assert.deepEqual(mapped.speakers, ["김윤찬", "김명화"]);
  assert.equal(mapped.segments[0].speaker, "김윤찬");
  assert.equal(mapped.segments[0].speakerLabel, "화자 1", "원래 라벨은 남아 다시 바꿀 수 있다");
});

test("이름을 지우면 원래 라벨로 돌아간다", () => {
  const names = setSpeakerName({ "화자 1": "김윤찬" }, "화자 1", "");
  assert.deepEqual(names, {});
  const mapped = applySpeakerNames(segs, names);
  assert.equal(mapped.segments[0].speaker, "화자 1");
});

test("이름은 NFC 로 정규화해 같은 사람이 둘로 갈리지 않는다", () => {
  const nfd = "\u1100\u1175\u11B7";            // '김' 자모 분리 표기
  const names = setSpeakerName({}, "화자 1", nfd);
  assert.equal(names["화자 1"], nfd.normalize("NFC"));
  assert.equal(speakerNameOf("화자 1", names), "김".normalize("NFC"));
});

test("화자 미확인 기록은 '*' 키로 '녹음 전체 한 사람'을 지정한다", () => {
  const bare = [{ i: 0, start: 0, speaker: "", text: "혼자 하는 메모" }, { i: 1, start: 3, speaker: "", text: "두 번째 문장" }];
  const rows = speakerRows(bare, [], {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, "");
  assert.equal(rows[0].count, 2);
  // 이름은 "*" 키에 저장되므로 행도 "*" 로 조회해야 화면에 이름이 보인다(클로드 지적)
  assert.equal(speakerRows(bare, [], { [UNKNOWN_SPEAKER]: "김윤찬" })[0].name, "김윤찬");
  const mapped = applySpeakerNames(bare, { [UNKNOWN_SPEAKER]: "김윤찬" });
  assert.deepEqual(mapped.speakers, ["김윤찬"]);
  assert.equal(mapped.segments[1].speaker, "김윤찬");
});

test("두 라벨을 같은 이름으로 매핑하면 한 사람으로 합쳐진다", () => {
  const mapped = applySpeakerNames(segs, { "화자 1": "김윤찬", "화자 2": "김윤찬" });
  assert.deepEqual(mapped.speakers, ["김윤찬"]);
});

test("매핑은 두 번 적용해도 결과가 같다(멱등)", () => {
  const names = { "화자 1": "김윤찬" };
  const once = applySpeakerNames(segs, names);
  const twice = applySpeakerNames(once.segments, names);
  assert.deepEqual(twice.segments.map((s) => s.speaker), once.segments.map((s) => s.speaker));
  assert.deepEqual(twice.speakers, once.speakers);
});

test("요약 속 '화자 1' 도 이름으로 바뀌지만 '화자 10' 은 건드리지 않는다", () => {
  const names = { "화자 1": "김윤찬" };
  assert.equal(replaceSpeakerRefs("화자 1이 정리하기로 했습니다", names), "김윤찬이 정리하기로 했습니다");
  assert.equal(replaceSpeakerRefs("화자 10이 확인", names), "화자 10이 확인");
  assert.equal(replaceSpeakerRefs("아무 말", {}), "아무 말");
});

test("화자 이름은 화면·기기·드라이브 JSON 에 함께 남는다 (소스 확인)", () => {
  assert.match(appSrc, /function openSpeakerNameSheet/);
  assert.match(appSrc, /async function renameSpeaker/);
  assert.match(appSrc, /data\.speaker_names = next;/);
  assert.match(appSrc, /data\.speaker_names_updated_at = updatedAt;/);
  assert.match(appSrc, /await drive\.updateText\(rec\.fileId/);
  assert.match(appSrc, /store\.speakerNamesSet/);
  assert.match(appSrc, /class="spk-row"/);
  assert.match(cssSrc, /\.spk-row\{/);
  assert.match(cssSrc, /\.spk-edit\{/);
});

test("인물 탭은 이름 붙인 화자만 모은다('화자 1' 을 사람으로 세지 않는다)", () => {
  assert.match(appSrc, /const generic = \(n\) => \/\^화자\\s\*\\d\*\$\//);
});

test("기기 이름 표는 Drive 보다 최신일 때만 우선한다", () => {
  assert.match(appSrc, /if \(local && \(!remote \|\| localAt >= remoteAt\)\) return \{ \.\.\.local \};/);
  assert.match(appSrc, /delete S\.spkNames\[base\];/);
});

test("365일 자동 삭제는 꺼져 있다 (2026-11-29 사용자 지시)", () => {
  const cfg = readFileSync(join(root, "js", "config.js"), "utf8");
  assert.ok(!/retentionDays/.test(cfg), "앱 설정에 보관 기간이 남아 있으면 안 된다");
  assert.ok(!/지나면 자동 정리/.test(appSrc), "설정 화면에 자동 정리 문구가 남아 있으면 안 된다");
  assert.match(appSrc, /자동 삭제<\/span><span class="v">없음/);
  const pipe = readFileSync(join(root, "pipeline", "hemory_pipeline.py"), "utf8");
  assert.ok(!/_run_prune|PRUNE_INTERVAL_SEC/.test(pipe), "파이프라인이 정리를 자동 실행하면 안 된다");
  assert.match(pipe, /"retention_days": 0/);
  const sh = readFileSync(join(root, "pipeline", "run-hemory.sh"), "utf8");
  assert.ok(!/hemory_prune/.test(sh), "실행 스크립트가 prune 을 부르면 안 된다");
});

test("README·버전 표기", () => {
  assert.match(readme, /\*\*v1\.8\.0\*\*/);
});
