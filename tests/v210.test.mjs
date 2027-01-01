/* v2.1.0 — 즉시 미리보기(로컬 0원 · 베타) 회귀 테스트
   ① tinyasr 낱자 토큰 → 문단·문장 변환(공백 규칙·문단 경계·문장 부호)
   ② 모델·WASM 자산이 저장소에 있고 크기·합계가 config 와 맞는다
   ③ 서비스워커: 미리보기 자산 경로는 가로채지 않고, hemory-tinyasr-* 캐시는 앱 업데이트에서 보존
   ④ 앱 UI 훅(설정 토글·상세 버튼)이 남아 있다 — 기본값은 꺼짐(옵트인)
   실행: node --test tests/v210.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { wordsToPreview, fmtMiB, tinySupported } from "../js/tinyasr.js";
import { TINYASR, CONFIG } from "../js/config.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("wordsToPreview: join=false 앞에만 공백, 문단 경계 토큰은 \\n\\n, 문장 부호에서 문장 분리", () => {
  const words = [
    { text: "하", start: 0.0, end: 0.2, join: false },
    { text: "고", start: 0.2, end: 0.4, join: true },
    { text: "싶", start: 0.4, end: 0.6, join: false },
    { text: "어", start: 0.6, end: 0.8, join: true },
    { text: "요.", start: 0.8, end: 1.0, join: true },
    { text: "저", start: 1.2, end: 1.4, join: false },
    { text: "희.", start: 1.4, end: 1.6, join: true },
    { text: "\\n\\n", start: 1.6, end: 1.6, join: true },
    { text: "다", start: 2.0, end: 2.2, join: false },
    { text: "음", start: 2.2, end: 2.4, join: true },
  ];
  const r = wordsToPreview(words);
  assert.equal(r.text, "하고 싶어요. 저희.\n\n다음");
  assert.deepEqual(r.paragraphs, ["하고 싶어요. 저희.", "다음"]);
  assert.equal(r.segments.length, 3);
  assert.deepEqual(r.segments[0], { start: 0, end: 1, text: "하고 싶어요." });
  assert.equal(r.segments[2].text, "다음");
  assert.equal(r.segments[2].start, 2.0);
});

test("wordsToPreview: 빈 입력·줄바꿈 토큰만 있어도 안전", () => {
  assert.deepEqual(wordsToPreview([]), { text: "", paragraphs: [], segments: [] });
  assert.equal(wordsToPreview([{ text: "\\n", start: 0, end: 0, join: true }]).text, "");
});

test("TINYASR 설정: 모델 3종 합계 38.55 MiB, 파일이 저장소에 있고 크기가 맞다", () => {
  const sum = TINYASR.files.reduce((a, f) => a + f.bytes, 0);
  assert.equal(sum, TINYASR.totalBytes);
  assert.equal(fmtMiB(TINYASR.totalBytes), "38.6 MiB");
  for (const f of TINYASR.files) {
    const p = join(root, TINYASR.base, f.name);
    assert.ok(existsSync(p), `모델 파일 없음: ${p}`);
    assert.equal(statSync(p).size, f.bytes, `크기 불일치: ${f.name}`);
  }
  for (const w of TINYASR.wasm) assert.ok(existsSync(join(root, w)), `WASM 없음: ${w}`);
  assert.ok(existsSync(join(root, "wasm/LICENSE-tinyasr.txt")), "Apache-2.0 라이선스 고지 없음");
  assert.ok(existsSync(join(root, "models/tinyasr/NOTICE.md")), "자산 고지 없음");
  assert.equal(TINYASR.license, "Apache-2.0");
  assert.ok(TINYASR.source.includes("dkaraush/tinyasr"));
  assert.ok(existsSync(join(root, TINYASR.worker)), "워커 스크립트 없음");
  assert.ok(TINYASR.maxSec > 0 && TINYASR.beam === 4);
});

test("서비스워커: 미리보기 자산 경로 통과 + hemory-tinyasr-* 캐시 보존 + v2.1.0", () => {
  const sw = readFileSync(join(root, "sw.js"), "utf8");
  assert.ok(sw.includes('url.pathname.includes("/models/tinyasr/")') && sw.includes('url.pathname.includes("/wasm/")'),
    "서비스워커가 미리보기 자산(WASM·모델) 경로를 가로채면 앱 셸 캐시에 중복 저장된다");
  assert.ok(/!k\.startsWith\("hemory-tinyasr-"\)/.test(sw), "activate 정리에서 hemory-tinyasr-* 캐시를 보존해야 한다");
  assert.ok(sw.includes("./js/tinyasr.js") && sw.includes("./js/tinyasr-worker.js"), "SHELL 에 미리보기 모듈이 없다");
  assert.equal(CONFIG.version, "2.1.0");
});

test("앱 UI 훅: 설정 옵트인 토글(기본 꺼짐) · 상세 미리보기 버튼 · 앱 업데이트에서 모델 캐시 보존", () => {
  const app = readFileSync(join(root, "js/app.js"), "utf8");
  assert.ok(app.includes('id="s-tiny-on"') && app.includes("localSettings().tinyPreview === true"), "옵트인 토글이 없다");
  assert.ok(app.includes('id="btn-tiny-preview"') && app.includes("wireTinyPreview"), "상세 미리보기 버튼이 없다");
  assert.ok(app.includes('!k.startsWith("hemory-tinyasr-")'), "앱 업데이트(hardReloadVersion)가 모델 캐시를 지운다");
  assert.ok(app.includes("tinyPreview(blob"), "버튼이 tinyPreview 를 호출하지 않는다");
  // 기본값은 꺼짐 — tinyPreview 를 켜 놓는 기본값이 코드에 없어야 한다
  const util = readFileSync(join(root, "js/util.js"), "utf8");
  assert.ok(!/tinyPreview\s*:\s*true/.test(util + app), "기본값이 켜짐이면 옵트인이 아니다");
  // 로컬 예시 데이터(데모)는 건드리지 않는다
  const demo = JSON.parse(readFileSync(join(root, "demo/demo-transcripts.json"), "utf8"));
  assert.ok(Array.isArray(demo.recordings) && demo.recordings.length > 0);
});

test("tinySupported(): 캐시 없는 환경(노드)에서는 false 로 안전하게 돌려준다", () => {
  assert.equal(typeof tinySupported(), "boolean");
  assert.equal(tinySupported(), false);
});
