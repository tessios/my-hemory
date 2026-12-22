/* Hemory v1.9.7 — 설정 화면 '탭 한 번으로 연결 · 센서 + 마이크' 버튼 중복 ID 수정
   ─────────────────────────────────────────────────────────────
   · 센서 권한 상태 <span> 과 연결 <button> 이 같은 id="s-flip-perm" 을 쓰고 있었다.
     $(" #s-flip-perm ") 가 먼저 나오는 span 을 잡아 click 핸들러가 버튼이 아닌 span 에
     붙어 버튼이 동작하지 않았고, paintFlipReadout 도 span 만 갱신하고 있었다.
   · 상태 span 을 id="s-flip-perm-state" 로 분리하고, 버튼은 id="s-flip-perm" 을 유지해
     armFlipPermission/armMicGesture 터치 가드와 기존 테스트 계약을 보존한다.
   이 파일은 v1.9.7 의 계약을 고정한다. 실행: node --test tests/v197.test.mjs
*/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const rd = (p) => readFileSync(join(root, p), "utf8");
const appSrc = rd("js/app.js");
const indexSrc = rd("index.html");

const settingsStart = appSrc.indexOf("async function renderSettings(");
const settingsEnd = appSrc.indexOf("/* ────────────────────────────────── 아이폰 단축어 가이드", settingsStart);
const settingsSrc = appSrc.slice(settingsStart, settingsEnd);

test("버전 1.9.7 — version.json·서비스워커·config·index 가 함께 올라간다", () => {
  const ver = JSON.parse(rd("version.json"));
  assert.equal(ver.version, "1.9.8");
  assert.match(rd("sw.js"), /hemory-v1\.9\.8/);
  assert.match(rd("js/config.js"), /version:\s*"1\.9\.8"/);
  assert.match(indexSrc, /app\.js\?v=1\.9\.8/);
  assert.match(indexSrc, /app\.css\?v=1\.9\.8/);
});

test("renderSettings — id=\"s-flip-perm\" 은 <button> 에 고유하게 하나만, 상태 표시는 s-flip-perm-state", () => {
  assert.ok(settingsStart > 0 && settingsEnd > settingsStart, "renderSettings 본문을 찾지 못함");
  const permIds = settingsSrc.match(/id="s-flip-perm"/g) || [];
  assert.equal(permIds.length, 1, `id="s-flip-perm" 은 정확히 1개여야 한다: ${permIds.length}개`);
  assert.match(
    settingsSrc,
    /<button[^>]*\bid="s-flip-perm"[^>]*>탭 한 번으로 연결 · 센서 \+ 마이크<\/button>/,
    "id=\"s-flip-perm\" 은 연결 버튼에 붙어 있어야 한다"
  );
  assert.doesNotMatch(settingsSrc, /<span[^>]*\bid="s-flip-perm"/, "상태 span 이 버튼과 같은 id 를 쓰면 안 된다");
  assert.match(
    settingsSrc,
    /<span class="v" id="s-flip-perm-state">/,
    "센서 권한 상태 표시 span 은 고유 id s-flip-perm-state 를 써야 한다"
  );
});

test("renderSettings — 설정 화면 HTML 전체에 중복 id 가 없다", () => {
  /* 템플릿 안에 백틱이 중첩돼 있어 렌더 함수 전체에서 id="..." 리터럴을 모은다.
     렌더 함수 안의 나머지 코드는 $("#id") 선택자만 쓰므로 id="..." 는 전부 화면 HTML 이다. */
  const ids = [...settingsSrc.matchAll(/\bid="([^"$]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length > 20, `설정 화면 id 가 너무 적게 잡혔습니다: ${ids.length}`);
  assert.ok(ids.includes("s-flip-perm"));
  assert.ok(ids.includes("s-flip-perm-state"));
  const dups = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  assert.deepEqual(dups, [], `설정 화면에 중복 id 가 있습니다: ${dups.join(", ")}`);
});

test("paintFlipReadout — 센서 권한 상태는 #s-flip-perm-state 를 읽어 갱신한다", () => {
  const start = appSrc.indexOf("function paintFlipReadout(");
  const end = appSrc.indexOf("\n}", start);
  assert.ok(start > 0 && end > start);
  const fn = appSrc.slice(start, end);
  assert.match(fn, /\$\("#s-flip-perm-state", body\)/);
  assert.doesNotMatch(fn, /\$\("#s-flip-perm"/, "paintFlipReadout 이 버튼(#s-flip-perm)의 글자를 덮어쓰면 안 된다");
});

test("클릭 핸들러 — #s-flip-perm 버튼이 connectAllInGesture({ forceMotion: true }) 를 부르고 토스트를 띄운다", () => {
  assert.match(
    appSrc,
    /\$\("#s-flip-perm"\)\?\.addEventListener\("click", async \(\) => \{[\s\S]{0,500}?connectAllInGesture\(\{ forceMotion: true \}\)/,
    "#s-flip-perm 버튼 클릭 핸들러가 connectAllInGesture({ forceMotion: true }) 를 호출해야 한다"
  );
  assert.match(
    appSrc,
    /\$\("#s-flip-perm"\)\?\.addEventListener\("click", async \(\) => \{[\s\S]{0,1400}?toast\(/
  );
});

test("터치 가드 호환 — armFlipPermission·armMicGesture 는 #s-flip-perm 버튼 클릭을 제외한다", () => {
  const guards = appSrc.match(/#s-flip-on, #s-flip-perm, #rec-face, #s-flip-test, #flip-chip, #s-flip-mic-btn/g) || [];
  assert.equal(guards.length, 2, "두 터치 리스너의 제외 가드가 #s-flip-perm 버튼을 계속 가리켜야 한다");
});
