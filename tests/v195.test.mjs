/* Hemory v1.9.5 — 4대 개선
   ─────────────────────────────────────────────────────────────
   ① 1탭 통합 연결(센서 + 마이크 + 오디오 언락) · 상단 칩 단일 상태
   ② 진짜 노터치·화면 꺼짐 녹음(동작 버튼/뒷면 탭 → 음성 메모 → _inbox 저장) 가이드
   ③ 맥 전사 속도 설정(whisper mps 실측 후 안전 적용)
   ④ 목소리 색인 표본 부족 현황(인물·설정 UI, 한 번 더 지정하면 끝)
   실행: node --test tests/v195.test.mjs */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = readFileSync(join(root, "js", "app.js"), "utf8");
const cssSrc = readFileSync(join(root, "app.css"), "utf8");
const indexHtml = readFileSync(join(root, "index.html"), "utf8");
const driveSrc = readFileSync(join(root, "js", "drive.js"), "utf8");
const pipeSrc = readFileSync(join(root, "pipeline", "hemory_pipeline.py"), "utf8");
const voiceSrc = readFileSync(join(root, "pipeline", "hemory_voice.py"), "utf8");
const ver = JSON.parse(readFileSync(join(root, "version.json"), "utf8"));

const { faceChipStatus } = await import("../js/lifecycle.js");
const { voiceStatusView, voiceNeedText, voiceProgressText, VOICE_STATUS_CRITERIA } = await import("../js/pure.js");

test("버전 1.9.5 — version.json·서비스워커·config·index 가 함께 올라간다", () => {
  assert.equal(ver.version, "1.9.5");
  assert.match(readFileSync(join(root, "sw.js"), "utf8"), /hemory-v1\.9\.5/);
  assert.match(readFileSync(join(root, "js", "config.js"), "utf8"), /version:\s*"1\.9\.5"/);
  assert.match(indexHtml, /app\.js\?v=1\.9\.5/);
  assert.match(indexHtml, /app\.css\?v=1\.9\.5/);
});

/* ── ① 1탭 통합 연결 ─────────────────────────────────────────── */
test("faceChipStatus — 센서·마이크를 2단계 문구로 쪼개지 않고 한 줄로 적는다", () => {
  const both = faceChipStatus({ facePref: true, flipState: "need-tap", flipPerm: "unknown", micLive: false });
  assert.equal(both.key, "need-tap");
  assert.equal(both.needsTap, true);
  assert.equal(both.label, "탭 한 번으로 연결");
  assert.doesNotMatch(both.label, /센서|마이크/);

  const ready = faceChipStatus({ facePref: true, flipState: "ready", flipPerm: "granted", micLive: true });
  assert.equal(ready.key, "ready");
  assert.match(ready.label, /준비됨/);
  assert.equal(ready.needsTap, false);

  const micLost = faceChipStatus({ facePref: true, flipState: "ready", flipPerm: "granted", micLive: false, everAllowed: true });
  assert.equal(micLost.key, "need-tap");
  assert.equal(micLost.needsTap, true);
  assert.equal(micLost.label, "탭 한 번으로 다시 연결");

  const active = faceChipStatus({ facePref: true, flipState: "active", micLive: true });
  assert.equal(active.key, "active");
  assert.match(active.label, /녹음 중/);
});

test("앱 — 첫 탭 하나에서 센서 권한 → 마이크·오디오를 같은 흐름으로 연결한다", () => {
  assert.match(appSrc, /async function connectAllInGesture/);
  const block = appSrc.slice(appSrc.indexOf("async function connectAllInGesture"), appSrc.indexOf("function armMicGesture"));
  assert.match(block, /unlockAudio\(\)/);
  assert.match(block, /flip\.requestPermission\(\)/);
  assert.match(block, /ensureMicStandby\(\{ gesture: true \}\)/);
  assert.match(appSrc, /armFlipPermission[\s\S]*?connectAllInGesture\(\{ announce: true \}\)/);
  assert.match(appSrc, /#flip-chip[\s\S]{0,700}connectAllInGesture\(\{ announce: true \}\)/);
  /* 예전 2단계 문구·prewarm 흐름이 되살아나지 않는다 */
  assert.doesNotMatch(appSrc, /탭해서 센서 연결/);
  assert.doesNotMatch(appSrc, /탭해서 마이크 연결/);
  assert.match(appSrc, /faceChipStatus\(/);
});

test("v1.9.3/v1.9.4 계약(rotateTo·ctxClockOk·repairAudio)은 그대로 남는다", () => {
  assert.match(appSrc, /ctxClockOk/);
  assert.match(appSrc, /function repairAudio/);
  const recSrc = readFileSync(join(root, "js", "record.js"), "utf8");
  assert.match(recSrc, /async rotateTo\(/);
});

/* ── ② 화면 꺼짐 녹음 · 단축어 가이드 ─────────────────────────── */
test("단축어 가이드 — 동작 버튼/뒷면 탭 → 음성 메모 → _inbox 자동 저장 안내", () => {
  const i = appSrc.indexOf("async function openShortcutGuide");
  assert.ok(i > 0);
  const block = appSrc.slice(i, appSrc.indexOf("function openSetupSheet"));
  for (const s of ["화면 꺼짐", "동작 버튼", "뒷면 탭", "새 음성 메모 녹음", "음성 녹음 찾기", "파일 저장", "자동화", "닫힐 때", "guide-open-inbox", "guide-copy", "단계 복사"]) {
    assert.ok(block.includes(s), `가이드에 '${s}'가 있어야 한다`);
  }
  assert.match(block, /drive\.inboxUrl\(\)/);
  assert.match(block, /navigator\.clipboard/);
  assert.match(cssSrc, /\.guide-copy\{/);
  assert.match(cssSrc, /\.guide-main\{/);
});

test("파이프라인 — iOS 음성 메모 m4a 파일명·메타데이터 시각과 인박스 보완", () => {
  assert.match(pipeSrc, /def audio_recorded_at/);
  assert.match(pipeSrc, /Audio Recording|at\[ _-\]\*/);
  assert.match(pipeSrc, /audio_metadata/);
  assert.match(pipeSrc, /inbox_end_minus_duration/);
  assert.match(pipeSrc, /started_at_source/);
  /* ③ 전사: mlx-whisper 우선 + faster-whisper CPU int8 안전 폴백 */
  assert.match(pipeSrc, /def transcribe_mlx/);
  assert.match(pipeSrc, /def whisper_backend/);
  assert.match(pipeSrc, /whisper_backend.*auto/);
  assert.match(pipeSrc, /mlx-whisper 실패[\s\S]{0,120}faster-whisper\(CPU\) 로 폴백/);
  assert.match(pipeSrc, /whisper_cpu_threads/);
  assert.match(pipeSrc, /whisper_beam_size/);
  /* 365일 자동 삭제를 되살리지 않는다 */
  const pruneSrc = readFileSync(join(root, "pipeline", "hemory_prune.py"), "utf8");
  assert.match(pipeSrc, /RESUMMARIZE_INTERVAL_SEC/);
  assert.match(pruneSrc, /365|retention/);
});

/* ── ④ 목소리 색인 표본 부족 ─────────────────────────────────── */
test("voiceStatusView — 표본 부족 사람의 누적 초·부족분을 계산한다", () => {
  const status = {
    schema: "hemory.voiceprint_status.v1",
    method: "sherpa",
    updated_at: "2026-12-22T11:40:00+09:00",
    criteria: { record_min_sec: 10, records: 2, total_sec: 30, match_min_sec: 15 },
    people: {
      "김서진": { ready: false, records: 1, total_sec: 19.1, longest_sec: 19.1, need_records: 1, need_sec: 10.9, missing: ["녹음 1개 더", "10.9초 더"] },
      "나동하": { ready: false, records: 1, total_sec: 7.3, longest_sec: 7.3, need_records: 1, need_sec: 22.7, missing: ["녹음 1개 더", "22.7초 더", "한 녹음에서 10초 이상"] },
      "김윤찬": { ready: true, records: 2, total_sec: 70.1, longest_sec: 42.0, need_records: 0, need_sec: 0, missing: [] },
    },
  };
  const view = voiceStatusView(status);
  assert.equal(view.hasData, true);
  assert.equal(view.ready.length, 1);
  assert.equal(view.need.length, 2);
  assert.equal(view.need[0].name, "나동하");     // 부족분이 큰 사람이 위
  const seo = view.rows.find((r) => r.name === "김서진");
  assert.equal(seo.needRecords, 1);
  assert.equal(Math.round(seo.needSec * 10) / 10, 10.9);
  assert.match(voiceNeedText(seo), /녹음 1개 · 10\.9초 더 필요/);
  assert.match(voiceProgressText(seo), /19\.1초 \/ 30초 · 녹음 1\/2개/);
  const na = view.rows.find((r) => r.name === "나동하");
  assert.match(voiceNeedText(na), /한 녹음 10초 이상/);
  const yoon = view.rows.find((r) => r.name === "김윤찬");
  assert.equal(voiceNeedText(yoon), "자동 호명 준비됨");
  /* 원합 29.96초 — 반올림 30.0 이어도 부족이면 최소 0.1초를 남긴다 */
  const edge = voiceStatusView({ people: { 경계: { ready: false, records: 2, total_sec: 29.96, longest_sec: 15, need_records: 0 } } });
  assert.equal(edge.rows[0].needSec, 0.1);
  assert.match(voiceNeedText(edge.rows[0]), /0\.1초 더 필요/);
  const empty = voiceStatusView(null);
  assert.equal(empty.hasData, false);
  assert.equal(empty.need.length, 0);
});

test("앱 — 인물·설정 화면에 표본 부족 현황을 보여 주고 한 번 더 지정할 수 있게 연결한다", () => {
  assert.match(appSrc, /voiceprint_status\.json/);
  assert.match(appSrc, /\$\("#people-voice"\)/);
  assert.match(appSrc, /id="sgroup-voice"/);
  assert.match(appSrc, /id="s-voice-sum"/);
  assert.match(appSrc, /id="s-voice-need"/);
  assert.match(appSrc, /function openVoicePerson/);
  assert.match(appSrc, /function voicePanelHtml/);
  assert.match(appSrc, /녹음 <b>2개 · 합계 30초<\/b>\(한 녹음 10초 이상\)/);
  assert.match(indexHtml, /id="people-voice"/);
  assert.match(cssSrc, /\.voice-card\{/);
  assert.match(cssSrc, /\.voice-box\{/);
  assert.match(cssSrc, /\.vbadge\{/);
  /* _state 상태 파일은 전사 기록 목록에서 제외한다 */
  assert.match(driveSrc, /f\.name === \(CONFIG\.stateFolder \|\| "_state"\)/);
  assert.match(driveSrc, /async stateText\(name\)/);
  assert.match(voiceSrc, /VOICEPRINT_STATUS_FILE/);
  assert.match(voiceSrc, /def voiceprint_status/);
  assert.match(voiceSrc, /save_voiceprint_status/);
  assert.match(pipeSrc, /save_voiceprint_status\(/);
});

test("교차검수 반영 — 터치 가드·준비된 칩 설정 이동·데모 캐시 차단·mlx 안전장치", () => {
  /* armMicGesture 도 버튼을 제외해야 설정 버튼 탭이 센서 권한을 다시 묻지 않는다 */
  const guards = appSrc.match(/#s-flip-on, #s-flip-perm, #rec-face, #s-flip-test, #flip-chip, #s-flip-mic-btn/g) || [];
  assert.ok(guards.length >= 2, `버튼 제외 가드가 두 리스너에 모두 있어야 한다: ${guards.length}`);
  assert.match(appSrc, /이미 둘 다 준비된 상태에서 칩을 누른 것은 '설정 보기'/);
  assert.match(appSrc, /if \(flip\.granted && flip\.listening && flip\.hasSignal && micStatus\(\)\.live\) \{ goSettingsFlip\(\); return; \}/);
  assert.match(appSrc, /goSettingsFlip\(\);/);
  /* 데모 모드에는 실제 화자 현황 캐시를 읽지 않는다 */
  const bootBody = appSrc.slice(appSrc.indexOf("async function boot()"), appSrc.indexOf("async function boot()") + 900);
  assert.doesNotMatch(bootBody, /loadCachedVoiceStatus\(\)/);
  assert.match(appSrc, /async function enterLive\(\) \{[\s\S]{0,300}loadCachedVoiceStatus\(\)/);
  assert.match(appSrc, /function paintVoiceStatus\(\) \{\n\s+if \(S\.mode !== "live"\) return;/);
  /* mlx-whisper: 임시 파일 자동 삭제·깨진 파일은 백엔드 실패로 치지 않음·연속 2회에만 고정 */
  assert.match(pipeSrc, /tmp = tempfile\.NamedTemporaryFile\(suffix=suffix, delete=True\)/);
  assert.match(pipeSrc, /except AudioDecodeError:/);
  assert.match(pipeSrc, /_MLX\["fails"\] >= 2/);
  assert.match(pipeSrc, /if req_device == "cpu" and req_compute == "int8":/);
  assert.match(pipeSrc, /platform\.machine\(\) == "arm64"/);
  assert.match(pipeSrc, /"large-v3-turbo": "mlx-community\/whisper-large-v3-turbo"/);
  assert.match(pipeSrc, /naive_utc=/);
  assert.match(pipeSrc, /def _valid_stamp_dt/);
  assert.match(pipeSrc, /def _parse_meta_time\(value: str, naive_utc: bool = False\)/);
});
