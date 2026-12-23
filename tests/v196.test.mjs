/* Hemory v1.9.6 — 파이프라인: iCloud Drive 임시 우체통(hemory) 수거 + 긴 녹음 30분 자동 분할
   ─────────────────────────────────────────────────────────────
   · iCloud Drive `hemory` 폴더(단축어) → Drive `_inbox` 업로드 → id·크기·md5 이중 검증 → 통과한 임시본만 삭제
   · 31분(1860초) 초과 통파일 → 1800초 조각(YYYYMMDD-HHMMSS_memo_partN.m4a)으로 분할, 조각마다 시작 시각 정확
   이 파일은 v1.9.6 의 계약을 고정한다. 실행: node --test tests/v196.test.mjs
*/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const rd = (p) => readFileSync(join(root, p), "utf8");

test("버전 1.9.6 — version.json·서비스워커·config·index 가 함께 올라간다", () => {
  const ver = JSON.parse(rd("version.json"));
  assert.equal(ver.version, "1.9.9");
  assert.match(rd("sw.js"), /hemory-v1\.9\.9/);
  assert.match(rd("js/config.js"), /version:\s*"1\.9\.9"/);
  assert.match(rd("index.html"), /app\.js\?v=1\.9\.9/);
  assert.match(rd("index.html"), /app\.css\?v=1\.9\.9/);
});

test("iCloud 우체통 모듈 — 플레이스홀더·안정성·이중검증·삭제 가드가 있다", () => {
  assert.ok(existsSync(join(root, "pipeline/hemory_icloud.py")));
  const src = rd("pipeline/hemory_icloud.py");
  assert.match(src, /brctl/i, "\.icloud 플레이스홀더 → brctl download");
  assert.match(src, /def _verified/);
  assert.match(src, /md5Checksum|md5/i);
  assert.match(src, /delete_after_verify/);
  assert.match(src, /def _inside_dirs/);
  assert.doesNotMatch(src, /prune/i, "365일 자동 정리(prune) 호출이 남아 있으면 안 된다");
});

test("30분 분할 모듈 — 1800초 조각·1860초 임계·5초 끝자투리 보존", () => {
  assert.ok(existsSync(join(root, "pipeline/hemory_split.py")));
  const src = rd("pipeline/hemory_split.py");
  assert.match(src, /SPLIT_PART_SEC\s*=\s*1800/);
  assert.match(src, /SPLIT_THRESHOLD_SEC\s*=\s*1860/);
  assert.match(src, /SPLIT_MIN_TAIL_SEC\s*=\s*5/);
  assert.match(src, /_memo_part\{index\}|memo_part/);
  assert.match(src, /-c:a[\s\S]{0,40}copy|"copy"/);
  assert.match(src, /-c:a", "aac"/);
});

test("파이프라인 연결 — 수거·분할 훅과 기존 기능(mlx auto·voiceprint_status·parse_stamp) 유지", () => {
  const src = rd("pipeline/hemory_pipeline.py");
  assert.match(src, /pickup_once/);
  assert.match(src, /try_split_item/);
  assert.match(src, /_apply_voice/);
  assert.match(src, /voiceprint_status/);
  assert.match(src, /whisper_backend/);
  assert.match(src, /def parse_stamp/);
  assert.match(src, /icloud/);
  assert.doesNotMatch(src, /_run_prune/, "자동 정리 호출 금지");
  const sh = rd("pipeline/run-hemory.sh");
  assert.doesNotMatch(sh, /hemory_prune/);
});

test("문서 정합성 — README·mac-pipeline 안내에 v1.9.6 iCloud 우체통·30분 분할이 있다", () => {
  assert.match(rd("README.md"), /v1\.9\.6/);
  const doc = rd("docs/mac-pipeline.md");
  assert.match(doc, /hemory_icloud|iCloud Drive.*hemory|`hemory`/);
  assert.match(doc, /30분.*분할|1800초/);
  assert.doesNotMatch(rd("docs/mac-pipeline.md"), /@icloud\.com/, "공개 문서에 iCloud 계정 이메일을 남기지 않는다");
});
