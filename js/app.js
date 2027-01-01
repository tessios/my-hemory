/* Hemory 개인용 — 앱 셸, 화면, 동기화, 재생 */
import { CONFIG, TYPES, TINYASR } from "./config.js";
import { drive, AuthError } from "./drive.js";
import { store } from "./store.js";
import { buildIndex, search as doSearch, evidence, keywords, highlight } from "./search.js";
import { ask as askGemini, transcribe as geminiTranscribe, hasGemini } from "./qa.js";
import { tinyPreview, tinyModelStatus, tinyClearModelCache, tinySupported, tinyReset, fmtMiB } from "./tinyasr.js";
import { Recorder, pickAudioFile, extFor, mimeFor, probeDuration, prewarmMic, unlockAudio, rebuildAudioContext, acquireMic, releaseMic, reopenMic, micStatus, micStream, onMicChange, markBackgrounded, resumeMicAfterBackground, micPermissionState, micEverAllowed, micMeterRead, micHeld, audioContextIfAny } from "./record.js";
import { FlipWatcher } from "./flip.js";
import { flipBootPlan, resumePlan, RESUME_GAP_MS } from "./flow.js";
import {
  previewLine, segmentRangeLabel, segmentDue, groupTranscript, silentVerdict, recordSegmentLabel, SEGMENT_SEC,
  timelineFlow, weekDays, dateKeyOf, blockRangeLabel, CATEGORY_WORD, minutesOf, hhmm,
  autoSyncDue, recordSignature, AUTO_SYNC_TICK_MS,
  scheduleSlotOf, mutedAutoSlot, nextAutoAction,
  approxSecFromBytes, openPartGroups, matchedRecordForGroup,
  speakerRows, applySpeakerNames, setSpeakerName, speakerNameOf, replaceSpeakerRefs, normName,
  setSegmentSpeaker, segmentNameOf, spanNameOf, setSegmentSpan, autoNameOf,
  sessionTag, sessionStartMs, UNKNOWN_SPEAKER, recordingBase, groupPartsByTag, recTagName, speakerSummary,
  representativeSegments, speakerAssignmentsOf, previewWindow, previewRateFor,
  voiceStatusView, voiceNeedText, voiceProgressText,
  classifyType, reclassifyRecord, normalizeLocation, placeLabelOf, mapUrlFor,
} from "./pure.js";
import { sensorResumePlan, sensorQuietLabel, SENSOR_QUIET_MS, autoMicPlan, micGuide, queueDue, speechLabel, faceChipStatus } from "./lifecycle.js";
import {
  $, $$, esc, fmtClock, fmtDuration, fmtDay, fmtTime, dayKey, fmtMoment,
  toast, haptic, debounce, uid, stamp, localSettings, saveSettings, sleep,
} from "./util.js";

const S = {
  mode: null,          // 'live' | 'demo'
  records: [],
  index: { segs: [], records: [] },
  filter: "all",
  tab: "timeline",
  searchMode: "search",
  query: "",
  syncState: "idle",
  lastSync: 0,
  player: null,
  recorder: new Recorder(),
  recordingSheet: null,
  sheet: null,
  day: dateKeyOf(new Date()),                 // 타임라인이 보여 주는 날
  auto: { on: false, pending: false, stopping: false, failAt: 0, startedAt: 0, type: "daily", timer: null, gestureBound: false },
  sel: { on: false, ids: new Set() },          // 타임라인 선택 모드
  seg: { index: 0, startAt: 0, timer: null, type: "daily", rotating: null, speechTotal: 0, loc: null },  // 30분 세그먼트 + 위치
  segSession: null,                            // 로컬 적립 중인 녹음 세션 메타
  mic: { warn: false, denied: false, nextTry: 0, armed: false, resumeAt: 0, guideShown: false, trying: false },   // 마이크 연결 유지 감시
  queue: { count: 0, fails: 0, lastTry: 0, busy: false },   // 드라이브 업로드 재전송 큐
  week: [],                                    // 현재 주간 바
  resume: { armed: false, kind: "", type: "daily", at: 0 },   // 앱을 나갔다 돌아와 이어서 녹음할 대기
  res: { on: false, type: "daily", startedAt: 0, title: "" },  // 이어서 녹음(세션 연결) 중
  recSheet: null,                              // 열려 있는 녹음 시트
  recStop: null,                               // 그 시트의 정지·저장 핸들러
  spkNames: {},                                // 화자 이름 표 { 기록 base: { 라벨: 이름 } } (v1.8)
  voice: { status: null, fetchedAt: 0, sig: "" },   // 목소리 색인 표본 현황(경량 status, v1.9.5)
  lastSave: { durable: false, base: "" },      // 마지막 저장의 '기기 보관' 여부 — parts 정리 판단용
  geo: { loc: null, pending: null, at: 0 },    // v2.0.0 녹음 시작 시 잡은 위치(navigator.geolocation, best-effort)
};

/* ── 예약 녹음(요일·시간) ─────────────────────────────── */
const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_LABELS = ["일", "월", "화", "수", "목", "금", "토"];

function defaultSchedule() {
  const day = (on) => ({ on, start: on ? "09:00" : "10:00", end: on ? "18:00" : "18:00" });
  const days = {};
  for (const k of DAY_KEYS) days[k] = day(k !== "sun" && k !== "sat");
  return { enabled: false, type: "daily", days };
}

function getSchedule() {
  const base = defaultSchedule();
  const saved = localSettings().schedule || {};
  const out = { enabled: !!saved.enabled, type: saved.type || base.type, days: { ...base.days } };
  for (const k of DAY_KEYS) {
    const d = saved.days?.[k];
    if (!d) continue;
    out.days[k] = {
      on: !!d.on,
      start: /^\d{1,2}:\d{2}$/.test(d.start || "") ? d.start : base.days[k].start,
      end: /^\d{1,2}:\d{2}$/.test(d.end || "") ? d.end : base.days[k].end,
    };
  }
  return out;
}

function saveSchedule(patch) {
  const next = { ...getSchedule(), ...patch };
  saveSettings({ schedule: next });
  return next;
}

function mins(hhmm) {
  const [h, m] = String(hhmm || "0:0").split(":").map((x) => parseInt(x, 10) || 0);
  return h * 60 + m;
}

/* 자정을 넘기는 구간(22:00~06:00)도 처리 */
function inWindow(now, d) {
  if (!d?.on) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  const a = mins(d.start), b = mins(d.end);
  if (a === b) return false;
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

function scheduleActiveNow(now = new Date()) {
  const sch = getSchedule();
  if (!sch.enabled) return null;
  const d = sch.days[DAY_KEYS[now.getDay()]];
  return inWindow(now, d) ? d : null;
}

/* ── 예약 슬롯 억제(v1.6.2) ───────────────────────────
   사용자가 예약 녹음 [종료]를 직접 누르면 그 슬롯이 끝날 때까지 자동으로 다시 켜지 않는다.
   예전에는 종료 후 20초 틱·화면 복귀에서 schedTick 이 즉시 다시 켜서 '종료가 안 먹히는' 것처럼 보였다. */
function autoMute() {
  const m = localSettings().autoMute;
  return m && typeof m === "object" ? m : null;
}
function autoMutedNow(now = new Date()) {
  const slot = scheduleSlotOf(now, scheduleActiveNow(now));
  return !!slot && mutedAutoSlot(autoMute(), slot.id, now.getTime());
}
function setAutoMute(slot) {
  if (!slot) return;
  saveSettings({ autoMute: { slot: slot.id, until: slot.until, at: Date.now() } });
}
/* 예약 설정을 바꾸면 억제를 풀어 새 설정대로 동작하게 한다 */
function clearAutoMute() {
  if (autoMute()) saveSettings({ autoMute: null });
}

/* 녹음 상태가 바뀔 때마다 화면 조각들을 다시 그린다 */
const recListeners = new Set();
function recStatus() {
  for (const fn of recListeners) { try { fn(); } catch (e) { console.warn(e); } }
}
function addRecListener(fn) { recListeners.add(fn); return fn; }
function delRecListener(fn) { recListeners.delete(fn); }

/* ── 뒤집어서 자동 녹음(Face-Down) ─────────────────────
   감지·권한은 js/flip.js 의 FlipWatcher 가 맡고, 여기서는 녹음 시작/정지와 화면만 다룬다. */
S.face = { active: false, startedAt: 0, timer: null, pending: false, starting: false };

const flip = new FlipWatcher({
  onStart: () => startFaceRecording(),
  onStop: () => stopFaceRecording(true),
  onState: () => { renderFlipChip(); },
  onSample: () => { paintFlipReadout(); },
});
S.flip = flip;

function faceDownPref() { return localSettings().faceDown === true; }

/* 스위치 상태를 저장하고 감시를 켜고 끈다 */
function setFaceDown(on, { prewarm = false } = {}) {
  saveSettings({ faceDown: !!on });
  flip.setArmed(!!on);
  if (on) {
    if (prewarm) { unlockAudio(); ensureMicStandby({ gesture: true }).catch?.(() => {}); }
    flip.ensure();                 // 감시가 꺼져 있었으면 다시 건다(v1.5.1)
  } else {
    flip.disable();
    // 기능을 끄면 마이크도 닫는다(대기 중인 동안에는 계속 열어 두었던 것)
    releaseMic();
    S.mic.warn = false; S.mic.denied = false;
  }
  renderFlipChip();
  return flip.state;
}

/* 앱을 열었을 때·로그인했을 때 저장된 설정으로 뒤집어 녹음을 되살린다(v1.5.1).
   v1.5.0 은 이 복원을 bindGlobal() 끝의 `if (S.mode === "live")` 블록에 두었는데,
   그 시점 S.mode 는 아직 null 이라 한 번도 실행되지 않았다. 그래서 설정에서 스위치를
   켜 둔 사용자도 앱을 새로 열면 armed=false 가 되고, setTab() 의 setProbe(false) 가
   센서 리스너를 꺼 버려 타임라인에서 엎어도 아무 일도 일어나지 않았다. */
function restoreFaceDown() {
  if (S.mode !== "live") return;
  const plan = flipBootPlan({
    pref: faceDownPref(), supported: flip.supported,
    granted: flip.granted, perm: flip.perm, micLive: micStatus().live,
  });
  flip.setArmed(plan.arm);
  if (plan.listen) flip.start();
  else if (plan.ask === "silent") {
    // 이미 허용된 사이트면 프롬프트 없이 granted → 앱을 열자마자 엎기 동작
    flip.requestPermission({ silent: true }).then((r) => {
      if (r.ok) { flip.start(); renderFlipChip(); }
      else if (!flip.granted) armFlipPermission();   // 아니면 첫 탭에서 한 번만
    }).catch(() => armFlipPermission());
  } else if (plan.ask === "none" && plan.arm && !flip.granted && flip.perm !== "denied") {
    armFlipPermission();
  }
  if (plan.warmMic) {
    // v1.7: 앱을 처음 열었을 때도 조용히 한 번 시도한다 — 권한이 남아 있으면 탭 없이 연결된다.
    //   (안 되면 첫 탭에서 열도록 armMicGesture 가 대기한다)
    armMicGesture();
    setTimeout(() => {
      if (S.mode === "live" && faceDownPref() && !micStatus().live) silentMicReconnect("boot");
    }, 600);
  }
  renderFlipChip();
}

/* ── 마이크 연결 유지(v1.4.1) ───────────────────────────────
   한 번 허용한 마이크는 뒤집어 녹음 대기 중에 **계속 열어 둔다**. 그래야 두 번째·세 번째
   엎기에서도 사용자 터치 없이 바로 녹음이 시작된다(iOS 는 캡처가 끊기면 권한을 푼다).
   iOS 가 전화·화면 잠금·백그라운드로 트랙을 끊으면 조용히 다시 열어 보고, 그것도 막히면
   한 번 탭해서 다시 연결하라고 알린 뒤 다음 터치에서 다시 연다. */
/* ── 마이크 자동 재연결 (v1.7) ─────────────────────────────
   사용자 요청: "나갔다가 들어와도 마이크 access 안 눌러도 자동으로 켜지게".
   iOS WebKit 은 getUserMedia 에 제스처를 요구하지 않는다 — 막는 것은 '아직 허용하지
   않은 사이트의 권한 창'이다. 그래서 아래 경우에만 조용히 다시 잡는다.
     · 권한이 이미 granted (permissions.query)
     · 이번 실행에서 열어 둔 대여가 끊김 → 같은 권한으로 재개
     · 한 번이라도 허용한 적이 있고 권한 상태를 알 수 없음(unknown)
   아직 prompt 이고 허용한 적이 없다면 맥락 없이 권한 창을 띄우지 않고 첫 탭을 기다린다.
   (Claude 검토 반영 — pointerdown 은 사용자 제스처로 인정되지 않으므로 실제 획득은
    pointerup·touchend·click 에서 하고, pointerdown 에서는 조용한 시도만 한다) */
async function silentMicReconnect(why = "resume") {
  if (S.mic.trying) return { ok: false, action: "skip" };
  S.mic.trying = true;
  try { return await silentMicReconnectInner(why); }
  finally { S.mic.trying = false; }
}

async function silentMicReconnectInner(why = "resume") {
  if (S.mode !== "live") return { ok: false, action: "none" };
  if (recordingNow()) return { ok: true, action: "keep" };
  const st = micStatus();
  if (st.live) {
    if (S.mic.warn || S.mic.denied) { S.mic.warn = false; S.mic.denied = false; renderFlipChip(); }
    return { ok: true, action: "keep" };
  }
  const permission = await micPermissionState();
  const plan = autoMicPlan({
    permission, held: st.held, live: st.live,
    everAllowed: micEverAllowed(), busy: !recorderIdle(),
  });
  if (plan.action === "keep") return { ok: true, action: "keep" };
  if (plan.action === "skip") return { ok: false, action: "skip" };
  if (plan.action === "denied") {
    S.mic.denied = true; S.mic.warn = false;
    renderFlipChip();
    return { ok: false, action: "denied", reason: "permission-denied" };
  }
  if (plan.action === "gesture") {
    S.mic.denied = false; S.mic.warn = false;
    armMicGesture();
    renderFlipChip();
    return { ok: false, action: "gesture", reason: plan.reason };
  }
  const r = st.held ? await resumeMicAfterBackground() : await acquireMic();
  if (r.ok) {
    const wasWarn = S.mic.warn;
    S.mic.warn = false; S.mic.denied = false;
    renderFlipChip(); paintMicMeter();
    if (wasWarn) toast("마이크를 다시 연결했습니다 · 폰을 엎으면 바로 녹음됩니다", 2200);
    return { ok: true, action: plan.action };
  }
  const denied = r.reason === "denied" || S.mic.denied;
  S.mic.denied = denied;
  S.mic.warn = !denied;
  const guide = micGuide({ reason: r.reason || r.error, permission, everAllowed: micEverAllowed() });
  if (guide && !S.mic.guideShown) { S.mic.guideShown = true; toast(guide, 4200); }
  if (!denied) armMicGesture();
  renderFlipChip();
  return { ok: false, action: "failed", reason: r.reason || "error" };
}

async function ensureMicStandby({ gesture = false, tryAnyway = false } = {}) {
  if (S.mode !== "live") return false;
  if (S.recorder.state === "recording" || S.recorder.state === "paused") return true;
  const st = micStatus();
  if (st.live) {
    if (S.mic.warn || S.mic.denied) { S.mic.warn = false; S.mic.denied = false; renderFlipChip(); }
    return true;
  }
  // 제스처 안이면 곧바로 연다(권한 창도 이 안에서). 아니면 위의 자동 재연결 판단을 따른다.
  if (gesture || tryAnyway) {
    const r = await acquireMic();
    if (r.ok) {
      if (S.mic.warn) toast("마이크를 다시 연결했습니다 · 폰을 엎으면 바로 녹음됩니다", 2400);
      S.mic.warn = false; S.mic.denied = false;
      renderFlipChip(); paintMicMeter();
      return true;
    }
    S.mic.warn = true;
    /* v1.9.9: 센서 권한 창 뒤에는 iOS 사용자 활성화가 만료되어 getUserMedia 가 NotAllowedError 를
       낼 수 있다 — 이걸 권한 차단으로 단정하면 armFlipPermission/armMicGesture 가 즉시 풀려
       재대기 없이 '권한 차단됨'으로 굳는다. 실제 권한 상태가 denied 일 때만 차단으로 본다. */
    S.mic.denied = r.reason === "denied" && (await micPermissionState()) === "denied";
    const guide = micGuide({ reason: r.reason || r.error, permission: "unknown", everAllowed: micEverAllowed() });
    if (S.mic.denied && guide && !S.mic.guideShown) { S.mic.guideShown = true; toast(guide, 4200); }
    renderFlipChip();
    return false;
  }
  return (await silentMicReconnect("standby")).ok;
}

/* 마지막 녹음 시작 시각 — 상단 바의 '마지막 시작 ...' */
function noteRecordingStart(at = new Date().toISOString()) {
  saveSettings({ lastStart: at });
  paintLastStart();
}
function paintLastStart() {
  const el = $("#last-start");
  if (!el) return;
  const at = localSettings().lastStart || S.records?.[0]?.started_at;
  el.textContent = at ? fmtMoment(at) : "아직 없음";
}

/* ── 앱을 떠났다 돌아오기 (v1.5) ─────────────────────────────
   돌아왔을 때 **다시 묻지 않고** 이어 쓰는 것이 목표다.
   · 마이크: 대여 중인 트랙이 살아 있으면 그대로, 끊겼으면 조용히 다시 연다.
   · 센서: 권한은 페이지 단위라 그대로다 — 리스너만 다시 건다.
   · 녹음 중이었다면: 살아 있으면 계속, 끊겼으면 담긴 데까지 저장한다. */
let _resumeBusy = false;
/* 떠날 때 시작한 '저장 마무리'가 끝날 때까지 잠깐 기다린다.
   복귀가 저장보다 먼저 돌면 recorder 가 아직 recording 이라 이어서 녹음 판단이 틀어진다. */
async function waitForRescue(ms = 4000) {
  const t0 = Date.now();
  while (_rescueBusy && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 100));
}

/* 복귀 처리는 한 번에 하나만 — visibilitychange·pageshow·focus 가 겹쳐 와도
   350ms 동안 하나로 모은다(오디오 세션이 다시 살아날 시간도 준다, Claude 검토 반영). */
let _resumeTimer = null;
function scheduleResume(delay = 350) {
  if (S.mode !== "live") return;
  clearTimeout(_resumeTimer);
  _resumeTimer = setTimeout(() => { _resumeTimer = null; resumeAfterBackground(); }, delay);
}

/* ── v1.9.3: 녹음기와 마이크 대여의 스트림 맞추기 ──────────────────────
   iOS 는 앱을 다녀오거나 권한을 다시 허용하면 **새 스트림**을 준다. 녹음기(MediaRecorder·
   analyser)가 옛 스트림을 물고 있으면 소리는 담기지 않고 레벨만 0(빨간 막대)·"마이크 신호
   없음"이 된다. 사용자 보고: "나갔다가 들어오면 마이크연결해도 연결안되고 빨간색 남는거 같음".
   순서는 v1.8.9 복구와 같다: 새 스트림으로 옮기기 → 지금 파일 마감(회전) → 그 뒤 옛 트랙 정리. */
let _streamSyncBusy = false;
async function syncRecorderStream(reason = "") {
  const R = S.recorder;
  if (S.mode !== "live" || _streamSyncBusy || _micRecoverBusy) return false;   // 두 복구 경로가 겹치지 않게
  if (R.state !== "recording" && R.state !== "paused") return false;
  if (S.auto.stopping) return false;
  if (!micStatus().live) return false;
  const lease = micStream();
  if (!lease || lease === R.stream) return false;
  _streamSyncBusy = true;
  try {
    if (S.seg.rotating) { try { await S.seg.rotating; } catch {} }
    if (R.state !== "recording" && R.state !== "paused") return false;   // [종료] 와의 경합
    const old = R.stream;
    await segRotate({ stream: lease });          // 새 스트림으로 원자적 교체 + 옛 파일 마감
    if (old && old !== lease) stopTracks(old);   // 파일을 저장한 뒤에야 옛 트랙을 정리한다
    try { R.verifyTap?.(); } catch {}
    renderAutoBar();
    if (S.res.on) renderResBar();
    console.info("recorder stream synced", reason);
    return true;
  } catch (e) {
    console.warn("stream sync failed", e);
    return false;
  } finally { _streamSyncBusy = false; }
}

/* ── v1.9.3: 굳은 AudioContext 살리기 ─────────────────────────
   iOS 는 백그라운드·권한 창·통화 뒤에 공유 컨텍스트를 'interrupted'/'suspended' 로 둔다.
   그 위의 analyser 는 정확히 0 만 돌려주므로 마이크가 살아 있는데도 빨간 막대가 된다.
   제스처 안에서는 새 컨텍스트를 만들어 바로 깨우고, 밖에서는 일정 간격으로만 시도한다. */
let _audioRepairAt = 0;
let _audioRepairFails = 0;
let _resumeTriedCtx = null;      // 제스처 없이 이 컨텍스트에 resume() 을 먼저 해 봤는가(v1.9.4)
let _rebuildPendingUntil = 0;    // 방금 만든 컨텍스트의 판정 대기 — touchstart+pointerdown 중복 방지
let _ctxBuilt = 0;               // 진단: 이번 실행에서 만든 컨텍스트 수
const REBUILD_JUDGE_MS = 2500;   // 새 컨텍스트 판정 시점(시계 판정 1.5초 + 여유)
const MAX_SILENT_REBUILDS = 2;   // 제스처 없는 재생성 상한 — '화면 복귀 1회당'

/* v1.9.4 — 무음 1샘플 kick. 부르는 곳은 셋뿐: 제스처 안 / 새 컨텍스트 직후 / resume 이 풀린 직후.
   (suspended 컨텍스트에서는 렌더가 안 돌아 소용이 없고, 200ms 틱마다 부르면 노드만 늘어난다) */
function kickSilent(ctx) {
  try {
    if (!ctx || ctx.state !== "running") return;
    const s = ctx.createBufferSource();
    s.buffer = ctx.createBuffer(1, 1, ctx.sampleRate || 48000);
    s.connect(ctx.destination);
    s.onended = () => { try { s.disconnect(); } catch {} };
    s.start(0);
  } catch {}
}

function repairAudio({ gesture = false, force = false } = {}) {
  const R = S.recorder;
  if (!R || (R.state !== "recording" && R.state !== "paused")) return false;
  const now = Date.now();
  const cur = audioContextIfAny();
  /* v1.9.4 — state==='running' 만으로 '살아 있다'고 보지 않는다. iOS 는 복귀 뒤에
     state 는 running 인데 currentTime 이 멈춘 컨텍스트를 남기고, 그 위의 analyser 는 계속 0 만
     돌려준다. v1.9.3 은 이것을 성공으로 보고 rebuildTap 만 해서 34분 동안 아무 것도 못 고쳤다
     (12/01 13:21 IMG_7477 — 탭해도 같은 분기로 빠져 살아나지 않았다).
     판단 불가(undefined)는 정상으로 본다 — 복귀 직후의 낡은 기록으로 갈아엎지 않게. */
  const clockOk = R.ctx === cur ? R.ctxClockOk?.() !== false : true;
  if (cur?.state === "running" && clockOk && !force) {
    _audioRepairFails = 0;
    if (R.ctx !== cur) R.retargetAudio?.();
    else if (R.tapState !== "live") R.rebuildTap?.();
    return true;
  }
  if (R.tapState === "live" && !force) return true;             // 아직 살아 있음 — 건드리지 않는다
  if (now < _rebuildPendingUntil) return false;                 // 방금 만든 컨텍스트를 판정하는 중
  if (!gesture && now - _audioRepairAt < 6000) return false;    // 배터리·컨텍스트 남용 방지
  _audioRepairAt = now;

  /* v1.9.4 (클로드 검토): 상태가 suspended/interrupted 면 제스처 없이는 먼저 resume 만 시도한다.
     그것도 안 풀렸을 때(다음 6초 회차) 새 컨텍스트를 만든다 — 매번 새로 만들면 노드·세션이 요동친다.
     running 인데 시계가 멈춘 경우는 resume 으로 안 풀리므로 곧바로 재생성 대상이다. */
  const frozen = cur?.state === "running";
  if (!gesture && !force && cur && !frozen && _resumeTriedCtx !== cur) {
    _resumeTriedCtx = cur;
    try { cur.resume?.().then(() => kickSilent(cur)).catch(() => {}); } catch {}
    return false;
  }
  /* 상한: 제스처 없는 재생성은 '화면 복귀 1회당' MAX_SILENT_REBUILDS 번. 넘으면 resume 만 하고 탭을 기다린다. */
  if (!(force || gesture || _audioRepairFails < MAX_SILENT_REBUILDS)) {
    if (!frozen) { try { cur?.resume?.().then(() => kickSilent(cur)).catch(() => {}); } catch {} }
    return false;
  }
  const next = rebuildAudioContext() || cur;
  if (!next || next === cur) { if (!gesture) _audioRepairFails++; return false; }
  _ctxBuilt++;
  try { next.resume?.().catch(() => {}); } catch {}    // 제스처 안이면 같은 동기 구간에서 바로 running
  kickSilent(next);                                    // 새 컨텍스트 직후 kick
  if (R.ctx !== next) R.retargetAudio?.();             // 녹음기를 먼저 옮기고
  try { if (cur && cur !== next && cur.state !== "closed") { const q = cur.close(); q?.catch?.(() => {}); } } catch {}   // 그다음 옛 것(누수 방지)
  if (gesture) _audioRepairFails = 0;
  /* 새 컨텍스트는 iOS 에서 suspended 로 생겼다가 비동기로 running 이 된다 — 그 자리에서
     판정하면 살아날 컨텍스트도 실패로 세어 상한을 태운다. 2.5초 뒤 시계까지 보고 판정한다. */
  _rebuildPendingUntil = now + REBUILD_JUDGE_MS;
  setTimeout(() => {
    if (audioContextIfAny() !== next) return;          // 그 사이 또 바뀌었으면 판정하지 않는다
    const ok = next.state === "running" && (R.ctx !== next || R.ctxClockOk?.() !== false);
    if (ok) _audioRepairFails = 0;
    else if (!gesture) _audioRepairFails++;
  }, REBUILD_JUDGE_MS);
  return true;      // '시도함' — 성공 여부는 위 판정과 녹음기 쪽 tapState 가 알려 준다
}

async function resumeAfterBackground() {
  if (S.mode !== "live" || _resumeBusy) return;
  _resumeBusy = true;
  /* v1.9.4: 화면 복귀는 새 횟차다 — 컨텍스트 재생성 상한과 'resume 먼저' 기록을 다시 열어 준다.
     예전에는 오전에 두 번 실패하면 그날 남은 시간에는 제스처 없이 다시 만들지 않았다. */
  _audioRepairFails = 0;
  _resumeTriedCtx = null;
  try {
    await waitForRescue();
    if (document.visibilityState === "hidden") return;
    /* 예약 녹음 판단도 여기서 한 번만 한다 — 예전에는 visibilitychange 가 schedTick 과
       resumeAfterBackground 를 따로 불러, 예약 녹음과 '이어서 녹음'이 동시에 시작될 수 있었다. */
    schedTick();
    if (S.recorder.state === "recording" || S.recorder.state === "paused") {
      await resumeRecordingAfterBackground();
      renderFlipChip();
      refreshQueue();
      return;
    }

    /* 떠날 때 녹음 중이었다면 이어서 녹음(v1.5.1) */
    if (S.resume.armed) {
      // 사용자가 그 예약 슬롯을 직접 꺼 두었으면 이어서 녹음도 시작하지 않는다(v1.6.2)
      if (S.resume.kind === "auto" && autoMutedNow()) S.resume.armed = false;
    }
    if (S.resume.armed) {
      const st = micStatus();
      const perm = await micPermissionState();
      const rp = resumePlan({
        armed: true, gapMs: Date.now() - (S.resume.at || 0),
        micLive: st.live, micMuted: st.muted, perm,
        visible: document.visibilityState === "visible",
        busy: !recorderIdle() || S.auto.on || S.auto.pending || S.face.active || S.res.on,
      });
      if (rp.action === "expire") {
        S.resume.armed = false;
        toast("앱을 나갔던 시간이 길어 이어서 녹음은 마쳤습니다", 2600);
      } else if (rp.action === "auto") {
        await resumeMicAfterBackground();           // 살아 있으면 그대로, 끊겼으면 조용히 다시 연다
        const ok = await startResumedRecording({ type: S.resume.type || "daily" });
        if (!ok) armResumeGesture();
        renderFlipChip();
        return;
      } else if (rp.action === "gesture") {
        armResumeGesture();                          // 한 번 탭하면 이어서 시작
      }
    }

    if (faceDownPref() && (flip.armed || flip.probe)) {
      const plan = sensorResumePlan({
        perm: flip.perm, listening: flip.listening, armed: flip.armed, probe: flip.probe,
        hasSignal: flip.hasSignal, quietMs: flip.signalAgeMs,
      });
      if (plan === "restart") flip.resume();
      else if (plan === "need-tap") armFlipPermission();
    }

    if (micStatus().held) {
      const r = await resumeMicAfterBackground();
      if (r.ok) { S.mic.warn = false; S.mic.denied = false; }
      else if (r.action === "gesture") {
        S.mic.denied = r.reason === "denied";
        S.mic.warn = !S.mic.denied;
        if (faceDownPref() && recorderIdle()) armMicGesture();
      }
    } else if (faceDownPref() && recorderIdle()) {
      /* v1.7: 이번 실행에서 아직 연 적이 없거나 iOS 가 페이지를 새로 만들었다.
         권한이 남아 있으면 탭 없이 조용히 다시 잡고, 아니면 첫 탭을 기다린다. */
      const r = await silentMicReconnect("resume");
      if (!r.ok && r.action === "gesture") armMicGesture();
    }

    renderFlipChip();
    paintFlipReadout();
    paintMicMeter();
    refreshQueue();                  // 업로드 대기 항목이 남아 있으면 바로 재전송을 시도한다
    queueTick();
    scheduleSensorQuietCheck();
  } finally { _resumeBusy = false; }
}

async function resumeRecordingAfterBackground() {
  const R = S.recorder;
  /* v1.8.9: 회전은 **마이크가 살아 있을 때만** 한다.
     백그라운드에서 트랙이 ended 되었는데 먼저 회전하면, 끝난 스트림 위에 새 recorder 를
     만들려다 실패하고 그대로 return 해 v1.7.0 자동 마이크 복구·rescue 가 건너뛰어진다
     (클로드 검토 P1-2). 그래서 순서를 바꿨다: 마이크 확인 → (살아 있으면) 회전 → 이어 담기.
     v1.9.3: 대여가 살아 있어도 **스트림이 바뀌었는지**를 본다 — 허용 창에서 Allow 를 눌러
     새 스트림을 받은 경우, 녹음기가 옛(죽은) 스트림을 물고 있으면 소리 없이 시간만 흐른다. */
  const rotateIfDue = async () => {
    try {
      if (R.state === "recording" && segmentDue(S.seg.startAt, Date.now(), segLimitSec())) await segRotate();
    } catch (e) { console.warn("resume rotate", e); }
  };
  /* 복귀는 사용자가 앱을 다시 연 상황이다 — 오디오 세션 종류를 다시 잡아 준다(iOS 가 초기화하는 경우) */
  try { if (navigator.audioSession) navigator.audioSession.type = "play-and-record"; } catch {}
  const liveMic = micStatus().live;
  if (liveMic) {
    if (micStream() && micStream() !== R.stream) {
      await syncRecorderStream("resume");          // 새 스트림으로 옮기며 지금 파일을 마감한다
    } else {
      repairAudio({ gesture: true });             // 굳은 컨텍스트면 새로 만들고 탭을 다시 붙인다
      try { await R.ctx?.resume?.(); } catch {}
      R.verifyTap?.();
    }
    await rotateIfDue();
    renderAutoBar();
    return;
  }
  const r = await resumeMicAfterBackground();
  if (r.ok && micStatus().live) {
    if (micStream() && micStream() !== R.stream) await syncRecorderStream("resume-reopened");
    else {
      repairAudio({ gesture: true });
      try { await R.ctx?.resume?.(); } catch {}
      R.verifyTap?.();
    }
    await rotateIfDue();
    renderAutoBar();
    return;
  }
  await rescueRecording("resume");   // 끊긴 뒤에는 담긴 데까지 저장(빈 파일·깨진 파일 방지)
}

/* 복귀 뒤 센서가 1초 넘게 조용하면 '탭해서 재개'로 안내 */
let _quietTimer = null;
function scheduleSensorQuietCheck() {
  clearTimeout(_quietTimer);
  if (!faceDownPref()) return;
  _quietTimer = setTimeout(() => {
    if (document.visibilityState !== "visible") return;
    if (!(flip.armed || flip.probe) || flip.state === "active") return;
    if (flip.hasSignal) return;
    renderFlipChip();
    const label = sensorQuietLabel({ perm: flip.perm, listening: flip.listening, hasSignal: flip.hasSignal, quietMs: flip.signalAgeMs, armed: flip.armed });
    if (label) toast(`${label} · 아래 칩을 한 번 탭하세요`, 2800);
  }, SENSOR_QUIET_MS + 400);
}

/* ── v1.9.5: 한 번의 탭으로 센서 + 마이크 + 오디오 언락 ──────────────
   iOS 는 앱을 완전히 새로 열 때마다 센서(DeviceMotion)·마이크 권한을 한 번 더 묻는다.
   예전에는 '센서 연결' 첫 탭 → '마이크 연결' 두 번째 탭으로 나뉘어 보였다.
   이제 첫 탭 하나에서 센서 권한 창 → (그 창의 허용 탭으로 이어서) 마이크·오디오를 연다.
   · ensureMicStandby({gesture:true}) 를 쓴다 — 예전 prewarmMic() 는 UI 칩·토스트 갱신이 늦었다.
   · 두 리스너(armFlipPermission·armMicGesture)가 같은 탭에서 겹쳐도 _connectOnce 로 한 번만 실행.
   · v1.9.3 rotateTo·v1.9.4 ctxClockOk/repairAudio 경로는 건드리지 않는다. */
let _connectOnce = null;
let _connectAnnounce = false;
async function connectAllInGesture({ announce = false, forceMotion = false } = {}) {
  if (_connectOnce) { if (announce) _connectAnnounce = true; return _connectOnce; }
  _connectAnnounce = !!announce;
  _connectOnce = (async () => {
    try { unlockAudio(); } catch {}
    let mres = { ok: !!flip.granted, skipped: true };
    let newly = false;
    if ((forceMotion || faceDownPref()) && flip.perm !== "denied") {
      if (flip.granted) {
        if (!flip.listening) { try { flip.start(); } catch {} }
      } else {
        newly = true;
        try { mres = await flip.requestPermission(); } catch { mres = { ok: false, reason: "error" }; }
        if (mres?.ok) { try { flip.start(); } catch {} }
      }
    }
    let micOk = false;
    try { micOk = await ensureMicStandby({ gesture: true }); } catch { micOk = false; }
    if (!micOk && S.mode === "live" && (forceMotion || faceDownPref()) && !micStatus().live) {
      armMicGesture();                    // 이미 장착돼 있으면 no-op, 아니면 다음 탭에서 다시 시도
    }
    renderFlipChip();
    paintFlipReadout(true);
    paintMicMeter();
    if (_connectAnnounce) {
      if (mres?.ok && micOk && newly) toast("녹음 준비됨 · 폰을 엎어 보세요", 2000);
      else if (mres?.ok && !micOk) toast("센서 연결됨 · 마이크는 화면을 한 번 더 탭하면 연결됩니다", 3000);
      else if (!mres?.ok && micOk && newly && mres?.reason === "denied") toast("마이크 연결됨 · 센서 권한이 차단되어 있습니다", 3000);
    }
    return { motion: mres, mic: micOk };
  })().finally(() => { _connectOnce = null; _connectAnnounce = false; });
  return _connectOnce;
}

/* 마이크가 끊긴 뒤에는 '다음 터치'에서 다시 연다.
   v1.7: 실제 획득(사용자 제스처)은 pointerup·touchend·click 에서 하고,
   pointerdown 에서는 제스처 없이 되는 경우(권한 granted)를 조용히 다시 시도한다.
   v1.9.5: 센서 권한이 아직 없으면 같은 탭에서 센서도 함께 요청한다. */
function armMicGesture() {
  if (S.mic.armed) return;
  S.mic.armed = true;
  let busy = false;
  const events = ["pointerup", "touchend", "click", "keydown"];
  const armAllowed = () => S.mode === "live" && faceDownPref() && !micStatus().live && recorderIdle();
  const onDown = () => { if (armAllowed()) silentMicReconnect("touch"); };
  const detach = () => {
    S.mic.armed = false;
    events.forEach((t) => document.removeEventListener(t, once, true));
    document.removeEventListener("pointerdown", onDown, true);
  };
  const once = async (e) => {
    if (busy) return;
    if (S.mode !== "live" || !faceDownPref()) return detach();
    const t = e?.target;
    if (t?.closest?.("#s-flip-on, #s-flip-perm, #rec-face, #s-flip-test, #flip-chip, #s-flip-mic-btn")) return;
    busy = true;
    const r = await connectAllInGesture();
    busy = false;
    if (r.mic || micStatus().live || S.mic.denied) {
      if (flip.granted || flip.perm === "denied" || flip.perm === "unsupported" || !faceDownPref()) detach();
    }
  };
  events.forEach((t) => document.addEventListener(t, once, true));
  document.addEventListener("pointerdown", onDown, true);
}

/* 앱을 새로 열면 iOS 센서 권한은 다시 한 번 필요하다 → 첫 터치에서 조용히 요청
   iOS 가 '사용자 동작'으로 인정하는 이벤트는 pointerup·touchend·click·keydown 이다
   (pointerdown·touchstart 는 인정되지 않아 권한 요청이 거부될 수 있다).
   v1.9.5: 이 한 번의 탭 안에서 센서 + 마이크 + 오디오 언락을 모두 마친다. */
function armFlipPermission() {
  if (S.faceArm) return;
  S.faceArm = true;
  let busy = false;
  const events = ["pointerup", "touchend", "click", "keydown"];
  const detach = () => {
    S.faceArm = false;
    events.forEach((t) => document.removeEventListener(t, once, true));
  };
  const once = async (e) => {
    if (busy) return;
    if (S.mode !== "live" || !faceDownPref()) return detach();
    const t = e?.target;
    if (t?.closest?.("#s-flip-on, #s-flip-perm, #rec-face, #s-flip-test, #flip-chip, #s-flip-mic-btn")) return;
    busy = true;
    const r = await connectAllInGesture({ announce: true });
    busy = false;
    const motionDone = r.motion?.ok || flip.granted || flip.perm === "denied" || flip.perm === "unsupported";
    const micDone = r.mic || micStatus().live || S.mic.denied || micStatus().state === "denied";
    if (motionDone && micDone) detach();
  };
  events.forEach((t) => document.addEventListener(t, once, true));
}

async function startFaceRecording() {
  if (S.mode !== "live") return false;
  if (S.face.active || S.face.starting) return false;
  if (!recorderIdle()) return false;                 // 이미 다른 녹음이 진행 중
  // 녹음 시트가 열려 있어도(대기 상태면) 닫고 시작 — 엎는 순간이 우선이다
  if (S.sheet?._rec) { try { closeSheet(); } catch {} }
  S.face.starting = true;            // v1.9.9: await 사이 같은 시작이 두 번 들어와도 하나만
  S.face.pending = false;
  S.resume.armed = false;            // 엎어서 시작하면 '이어서 녹음' 대기는 끝난다
  try {
    // 마이크는 한 번 열어 둔 것을 그대로 쓴다(끝나도 닫지 않는다) → 다음 엎기에도 재세팅 없음
    vpShutdown();                       // 녹음 시작 전에 미리듣기 엔진·세션을 완전히 내린다(v1.9.2)
    await S.recorder.start({ vad: localSettings().vad !== false, keepMic: true });
  } catch (e) {
    console.warn("face start", e);
    S.face.starting = false;
    S.face.pending = true;
    S.mic.warn = true;
    S.mic.denied = e?.code === "denied";
    showSleepOverlay("tap");
    armMicGesture();
    toast("마이크를 열지 못했습니다 · 화면을 한 번 탭해 주세요", 3200);
    renderFlipChip();
    return false;
  }
  S.face.starting = false;
  S.face.active = true;
  S.face.startedAt = Date.now();
  S.face.pending = false;
  noteRecordingStart(new Date(S.face.startedAt).toISOString());
  beginLocalSession({ title: `뒤집어 녹음 ${fmtTime(new Date().toISOString())}`, type: "daily" });
  startSegTimer("daily", S.face.startedAt);
  if (!flip.active) flip.adopt();     // 탭으로 시작한 경우에도 들면 자동 저장되도록
  haptic(16);
  showSleepOverlay();
  clearInterval(S.face.timer);
  S.face.timer = setInterval(updateSleepOverlay, 1000);
  renderFlipChip();
  return true;
}

/* 이전 녹음이 'done' 상태로 남아 있으면 idle 로 되돌린다 */
function recorderIdle() {
  const R = S.recorder;
  if (R.state === "done") { try { R.cancel(); } catch {} }
  return R.state === "idle";
}

/* ── 한 번 탭해서 바로 녹음(v1.5.1) ────────────────────────────
   상단 '탭하여 듣기 시작'·FAB 를 누르면 시트만 열리던 것을, 누른 그 제스처 안에서
   마이크·오디오·(켜 두었다면) 센서 권한까지 확보하고 **곧바로 녹음을 시작**한다. */
function recordingNow() {
  const st = S.recorder.state;
  return st === "recording" || st === "paused";
}

/* ── 자동 반영 (v1.6) ─────────────────────────────────
   맥이 상주 감시(15초)로 _inbox 를 전사·요약하므로, 앱을 켜 둔 채로도
   "전사 대기" 항목이 곧 실제 기록으로 바뀐다. 5초마다 조건만 보고,
   조건이 맞을 때만 드라이브를 다시 읽는다(녹음 중·화면 가려짐·동기화 중 제외). */
function autoSyncNow({ force = false } = {}) {
  const due = autoSyncDue({
    now: Date.now(),
    lastSync: S.lastSync,
    syncState: S.syncState,
    mode: S.mode,
    visibility: document.visibilityState,
    recording: recordingNow() || S.face.active || S.auto.on || S.res.on || !!S.recSheet,
    records: S.records,
    force,
  });
  if (due) syncNow({ auto: true }).catch(() => {});
}

function startQuickRecording() {
  if (S.auto.on || S.res.on || S.face.active) return toast("녹음 중입니다 · 먼저 종료해 주세요");
  if (!Recorder.supported) return toast("이 브라우저에서는 녹음을 지원하지 않습니다");
  if (S.recSheet) { try { S.recStop?.(); } catch {} return; }   // 이미 열린 시트면 정지
  unlockAudio();                       // 제스처 안에서 AudioContext 를 깨운다
  /* v1.9.5: prewarmMic() 대신 ensureMicStandby({gesture:true}) — 같은 getUserMedia 를
     쓰면서도 상태 칩·토스트를 바로 갱신한다. 열린 녹음 시트의 Recorder.start 와는
     acquireMic 의 단일 실행 잠금으로 한 번만 요청된다. */
  try { ensureMicStandby({ gesture: true }).catch(() => {}); } catch {}
  if (faceDownPref() && !flip.granted && flip.perm !== "denied") {
    // 이 탭이 센서 권한도 함께 받아 둔다 → 다음부터는 엎기만 하면 된다
    flip.requestPermission({ silent: true }).then((r) => { if (r.ok) flip.start(); }).catch(() => {});
  }
  openRecorder({ autoStart: true });
}

function stopQuickRecording() {
  if (S.recSheet && S.recStop) { S.recStop(); return true; }
  if (S.face.active || S.face.pending) { stopFaceRecording(true); return true; }
  if (S.auto.on) { stopAutoRecording({ reason: "manual" }); return true; }
  if (S.res.on) { stopResumedRecording({ reason: "manual" }); return true; }
  return false;
}

/* 상단 바의 상태 — 녹음 중이면 시간이 흐르고, 누르면 정지라고 알린다 */
function paintPill() {
  const pill = $("#btn-listen");
  if (!pill) return;
  const title = $(".lp-title", pill);
  const sub = $(".lp-sub", pill);
  const on = recordingNow() || S.face.active || S.res.on || S.auto.on;
  pill.classList.toggle("on", !!on);
  if (title) {
    title.textContent = on
      ? `녹음 중 ${fmtClock(S.recorder.elapsedSec())} · 탭하여 정지`
      : "탭하여 듣기 시작";
  }
  if (sub) sub.hidden = !!on;
  pill.setAttribute("aria-label", on ? "녹음 정지" : "탭하여 듣기 시작");
  // 녹음 중이라 미뤄 둔 앱 업데이트는 녹음이 끝난 이 순간 적용한다
  if (!on && S.pendingReload) maybeApplyPendingUpdate();
}

/* ── 실시간 레벨 그래프 (v1.8.9) ─────────────────────────────
   상단 '녹음 중' 바(.lp-wave)와 예약 배너(#ab-wave)에 목소리 크기를 따라 움직이는 막대를 그린다.
   예약·엎기·이어서 녹음처럼 사용자 제스처 없이 시작한 녹음에서도 보여야 하므로
   '어떤 경로로 시작했나'가 아니라 '지금 녹음 중인가'로 그린다.
   · 화면이 보일 때만 15Hz 로 그린다(배터리·CPU 배려).
   · 탭이 죽어 있으면(정확히 0) 막대를 붉게 두고 올리지 않는다 — '무음'과 '측정 불가'를 구분.
   · 녹음 중이 아니면 잔잔한 점선 모양으로 돌아간다. */
const WAVE_TICK_MS = 66;
const WAVE_N = { pill: 9, ab: 11 };
const waveHist = { pill: [], ab: [] };

function paintWaveBars(el, n) {
  if (!el) return [];
  if (el.childElementCount !== n) el.innerHTML = Array.from({ length: n }, () => "<i></i>").join("");
  return Array.from(el.children);
}

function drawWave(key, el, n, level, { dead = false, rec = false } = {}) {
  if (!el) return;
  const bars = paintWaveBars(el, n);
  if (!bars.length) return;
  const h = waveHist[key];
  h.push(rec && !dead ? Math.max(0, Math.min(1, level)) : 0);
  while (h.length > n) h.shift();
  el.dataset.s = dead && rec ? "dead" : rec ? "live" : "off";
  const max = key === "ab" ? 18 : 15;
  for (let i = 0; i < bars.length; i++) {
    const v = h[h.length - bars.length + i] ?? 0;
    bars[i].style.height = (dead && rec ? 3 : 3 + Math.round(Math.pow(v, 0.62) * max)) + "px";
  }
}

function paintLiveWave() {
  const R = S.recorder;
  const rec = R.state === "recording";
  const on = rec || R.state === "paused" || S.res.on || S.auto.on;
  const pill = $(".lp-wave");
  const ab = $("#ab-wave");
  /* 녹음 중이 아니고 이미 'off' 로 그려 둔 상태면 아무 것도 하지 않는다(검토 P2). */
  if (!on && (pill?.dataset.s === "off" || !pill) && (ab?.dataset.s === "off" || !ab)) return;
  const dead = !!R.signalDead || R.tapState === "dead";
  const lv = rec && R.meterLevel ? R.meterLevel() : 0;
  if (pill) drawWave("pill", pill, WAVE_N.pill, lv, { dead, rec });
  if (ab) drawWave("ab", ab, WAVE_N.ab, lv, { dead, rec });
  if (!on) { waveHist.pill.length = 0; waveHist.ab.length = 0; }
}

function startWaveDriver() {
  clearInterval(S.waveTimer);
  S.waveTimer = setInterval(() => {
    if (document.visibilityState !== "visible") return;
    paintLiveWave();
  }, WAVE_TICK_MS);
}

/* ── 재생용 오디오 캐시 (같은 파일을 두 번 받지 않게) ── */
const audioCache = new Map();   // fileId → Blob
const audioCacheMax = 12;
function rememberAudio(fileId, blob) {
  if (!fileId || !blob) return;
  if (audioCache.size >= audioCacheMax) {
    const first = audioCache.keys().next().value;
    if (first) audioCache.delete(first);
  }
  audioCache.set(fileId, blob);
}

/* ── 녹음 중 로컬 적립(IndexedDB) ────────────────────────────
   어떤 경우에도 기기에 먼저 남긴다. 앱이 강제 종료되거나 업로드가 실패해도
   다음 실행에서 '복구' 배너로 되살릴 수 있다. */
function beginLocalSession({ title, type }) {
  S.segSession = { id: "s" + Date.now().toString(36), startedAt: Date.now(), title, type };
  store.sessionSet({ ...S.segSession }).catch(() => {});
}
/* 세션 종료 — parts(복구용 임시 적립)를 비운다.
   saved=false 는 "오디오를 어디에도 못 넣었다"는 뜻이다(그때만 parts 를 남긴다).
   v1.8: 저장을 마친 세션은 savedSessions 에 남겨, 다음 실행의 복구 배너가
   같은 녹음을 다시 '미저장'으로 권하지 않게 한다.
   세션 메모리는 항상 비우고, parts·마커는 saved 일 때만 건드린다. */
function endLocalSession({ saved = true } = {}) {
  const meta = S.segSession;
  const id = meta?.id;
  S.segSession = null;
  if (!id) { store.sessionDel().catch(() => {}); return; }
  if (!saved) return;                 // 못 넣었으면 parts·세션 메타를 그대로 둔다 → 다음 실행 배너
  store.markSessionSaved(id, { startedAt: meta.startedAt, title: meta.title, type: meta.type }).catch(() => {});
  store.partClearGroup(id).catch(() => {});
  store.sessionDel().catch(() => {});
}
/* 저장이 '기기 보관(pending)'까지 갔는지에 따라 임시 적립을 정리한다.
   업로드가 실패해도 오디오는 큐에 있으므로 복구 배너를 또 띄우지 않는다. */
function settleLocalSession() {
  if (S.lastSave?.durable) { endLocalSession(); return true; }
  return false;
}
function wireRecorder() {
  S.recorder.onPart = (chunk, index, tag) => {
    if (!S.segSession) return;
    /* v1.8: 30분마다 MediaRecorder 를 새로 만들면 청크 번호가 1부터 다시 시작해
       같은 세션 안에서 part id 가 충돌했다(뒤 청크가 앞 청크를 덮어씀).
       녹음기 회전 태그(tag)를 넣어 세션 하나의 모든 청크가 살아남게 한다. */
    const rec = String(tag || 1).padStart(2, "0");
    store.partPut(`${S.segSession.id}:${rec}:${String(index).padStart(5, "0")}`, chunk).catch(() => {});
  };
  S.recorder.onSignalAlert = ({ ms, track }) => {
    if (S.recorder.state !== "recording") return;
    const dead = !track || track.readyState !== "live" || track.muted || !track.enabled;
    toast(dead
      ? "마이크 입력이 끊겼습니다 · 폰을 들었다 다시 엎으면 새로 녹음합니다"
      : "마이크 소리가 들어오지 않습니다 · 마이크 구멍이 막혔는지 확인하세요", 4200);
    const hint = $(".so-hint");
    if (hint) hint.textContent = "마이크 신호 없음 · 들었다 다시 엎어 주세요";
    haptic([12, 60, 12]);
    console.warn("mic signal lost", ms, track);
  };
  /* v1.8.9: 탭(analyser)을 다시 붙여도 정확히 0 이면 스트림 자체가 무음이다 —
     마이크를 새로 열어 녹음을 이어 간다(예약 녹음이 1시간씩 무음으로 담기던 문제). */
  S.recorder.onSignalDead = () => { recoverMicStream("tap-zero").catch(() => {}); };
  /* v1.9.3 — 녹음기가 물고 있는 스트림이 끝났다/끊겼다: 대여 스트림으로 옮기거나 다시 연다 */
  S.recorder.onStreamLost = () => { syncRecorderStream("stream-lost").catch(() => {}); };
  /* v1.9.4 — 오디오 컨텍스트가 굳어 측정이 멈추면(34분 고착 사례) **컨텍스트만** 살린다.
     마이크를 다시 열면(v1.9.3 이 막은 것) iOS 권한이 날아가 녹음까지 끊길 수 있다. */
  S.recorder.onCtxStalled = () => {
    if (document.visibilityState !== "visible") return;
    repairAudio({ force: true });      // 컨텍스트만 다시 살린다(repairAudio 는 마이크를 건드리지 않는다)
    renderAutoBar();                   // 문구를 '측정 멈춤'으로 바로 반영
  };
  /* v1.9.4 — 실기기 진단(읽기 전용): 맥 Safari 웹 인스펙터 콘솔에서 __hemoryDiag() 로
     컨텍스트·측정 상태를 바로 본다(다음 재현 때 원인을 한 번에 가르기 위해서). */
  window.__hemoryDiag = () => ({
    ...(S.recorder?.diag?.() || {}),
    fails: _audioRepairFails, ctxBuilt: _ctxBuilt, pending: Date.now() < _rebuildPendingUntil,
    vis: document.visibilityState, mode: S.mode, auto: !!S.auto.on, segIndex: S.seg.index,
  });
}

/* ── v2.0.0 녹음 위치(geolocation) ─────────────────────────────────
   녹음 시작 시 현재 위치를 best-effort 로 한 번 잡아 둔다.
   · 설정(localSettings().location !== false)이 기본 ON — 사용자가 끄면 요청하지 않는다.
   · 권한 거부·타임아웃·미지원이면 조용히 null — 녹음 시작·저장을 절대 막지 않는다.
   · 위치는 드라이브 `_inbox` 에 오디오 옆 `<base>.loc.json` sidecar 로 올라간다. */
function locationPref() { return localSettings().location !== false; }

function captureLocation() {
  if (S.mode !== "live" || !locationPref()) return Promise.resolve(null);
  try {
    const g = navigator.geolocation;
    if (!g || typeof g.getCurrentPosition !== "function") return Promise.resolve(null);
    const p = new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        if (v) { S.geo.loc = v; S.geo.at = Date.now(); }
        resolve(v);
      };
      try {
        g.getCurrentPosition(
          (pos) => {
            const lat = Number(pos?.coords?.latitude), lng = Number(pos?.coords?.longitude);
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) return finish(null);
            finish({ lat, lng, accuracy_m: Math.round(Number(pos?.coords?.accuracy) || 0), captured_at: new Date().toISOString(), source: "pwa" });
          },
          () => finish(null),
          { enableHighAccuracy: false, timeout: 8000, maximumAge: 120000 },
        );
      } catch { finish(null); }
      setTimeout(() => finish(null), 8500);
    });
    S.geo.pending = p;
    return p;
  } catch { return Promise.resolve(null); }
}

function freshLocation(loc) {
  const n = normalizeLocation(loc);
  if (!n) return null;
  if (n.captured_at) {
    const t = Date.parse(n.captured_at);
    if (Number.isFinite(t) && Date.now() - t > 6 * 3600 * 1000) return null;   // 6시간 지난 위치는 쓰지 않는다
  }
  return n;
}

function currentLocation() { return freshLocation(S.geo.loc); }

/* 지금 시작한 30분 구간의 위치를 잡아 둔다(비동기·비차단). */
function captureLocationForSegment() {
  const idx = S.seg.index;
  S.seg.loc = null;
  captureLocation().then((loc) => {
    if (loc && S.seg.index === idx) S.seg.loc = loc;
  }).catch(() => {});
}

/* 저장할 때 이 구간의 위치 — 시작 시 요청이 아직 안 끝났으면 잠깐(최대 2.5초) 기다린다. */
async function segmentLocation() {
  if (S.seg.loc) return freshLocation(S.seg.loc);
  if (S.geo.pending) {
    try { await Promise.race([S.geo.pending, sleep(2500)]); } catch {}
  }
  return freshLocation(S.seg.loc || S.geo.loc);
}

/* `_inbox` 의 오디오 옆에 위치 sidecar(`<base>.loc.json`)를 올린다 — 실패해도 녹음 저장은 계속. */
async function uploadLocationSidecar(base, parent, loc) {
  const n = normalizeLocation(loc);
  if (!n || !base || !parent) return true;
  const name = `${base}.loc.json`;
  try {
    const dup = await drive.findByName(name).catch(() => null);
    if (dup) return true;
    const payload = { ...n, source: n.source || "pwa" };
    await drive.upload(new Blob([JSON.stringify(payload)], { type: "application/json" }), name, parent, { mimeType: "application/json" });
    return true;
  } catch { return false; }
}

/* ── 30분 세그먼트 ─────────────────────────────────────────
   녹음을 끊지 않고(같은 스트림·게이트) MediaRecorder 만 교체해
   30분 블록으로 타임라인에 쌓는다. */
function startSegTimer(type, startedAt = Date.now()) {
  clearInterval(S.seg.timer);
  S.seg.index = 0;
  S.seg.speechTotal = 0;          // v1.8.9: 회전해도 '지금까지 말한 합계'는 따로 남긴다
  S.seg.startAt = startedAt;
  S.seg.type = type || "daily";
  S.seg.timer = setInterval(() => { segTick().catch(() => {}); }, 1000);
  captureLocationForSegment();    // v2.0.0 — 녹음 시작 시 현재 위치 기록(실패해도 조용히 스킵)
}
function stopSegTimer() {
  clearInterval(S.seg.timer);
  S.seg.timer = null;
}
/* 30분 제한 — 테스트에서만 localStorage(hemory.segTest)로 줄여 검증한다 */
function segLimitSec() {
  try {
    const v = Number(localStorage.getItem("hemory.segTest"));
    if (v >= 2 && v <= 3600) return v;
  } catch {}
  return SEGMENT_SEC;
}
async function segTick({ force = false } = {}) {
  if (S.recorder.state !== "recording") return;
  if (S.auto.stopping || S.seg.rotating) return;      // 종료·회전 중에는 새로 돌리지 않는다
  if (!force && !segmentDue(S.seg.startAt, Date.now(), segLimitSec())) return;
  await segRotate();
}
/* 30분 구간 교체 — 회전은 앱 안에서 **한 번에 하나**만 한다.
   예전에는 1초 틱·화면 복귀·마이크 복구가 각자 segRotate 를 불러, 같은 순간에 두 번씩
   회전하는 경합이 있었다(같은 분에 파일 두 개·0초짜리 파일 — 클로드·제미나이 검토 지적).
   진행 중인 회전이 있으면 그 promise 를 그대로 돌려준다. */
async function segRotate({ stream = null } = {}) {
  if (S.seg.rotating) return S.seg.rotating;
  const startAt = S.seg.startAt;
  // rotate 는 스트림은 두고 MediaRecorder 만 바꾼다 — 그 사이 stop 이 들어오면
  //   stop 이 이 promise 를 기다렸다가 마무리한다(그래야 새 recorder 가 고아로 남지 않는다).
  //   v1.9.3: stream 을 주면 한 번의 원자적 동작으로 그 스트림으로 갈아탄다(recorder.rotateTo).
  const task = (async () => {
    const p = stream ? S.recorder.rotateTo(stream) : S.recorder.rotate();
    let out = null;
    try { out = await p; } catch (e) { console.warn("rotate failed", e); }
    if (!out || !out.blob?.size) return null;
    const segLoc = await segmentLocation();          // v2.0.0 — 이 구간의 위치(시작 시 잽은 것)
    const index = S.seg.index;
    const endAt = Date.now();
    S.seg.index = index + 1;
    S.seg.startAt = endAt;
    captureLocationForSegment();                     // 다음 구간의 위치를 새로 잽는다
    S.seg.speechTotal = (S.seg.speechTotal || 0) + (out.speechSec || 0);
    const label = segmentRangeLabel(startAt, endAt);
    const verdict = silentVerdict({ maxRms: out.maxRms, durationSec: out.duration, speechSec: out.speechSec, vad: out.vad, coverage: out.speechCoverage ?? 1 });
    const title = `${label} 녹음${verdict.silent ? " · 무음" : ""}`;
    try {
      /* v1.8.9: 저장은 IndexedDB 큐까지 보장하고 업로드는 백그라운드로 — 화면 복귀 경로에서
         업로드 시간만큼 복귀가 멈추지 않게. (큐에 들어가면 연결되면 다시 올라간다) */
      await saveRecordingFast({
        blob: out.blob, duration: out.duration, mime: out.mime, title,
        type: S.seg.type, speechSec: out.speechSec, speechFromSec: out.speechFromSec, recTag: out.tag || null,
        started_at: new Date(startAt).toISOString(), loc: segLoc,
        segment: { index, start: new Date(startAt).toISOString(), end: new Date(endAt).toISOString(), label },
      });
      toast(`${label} 구간을 저장했습니다`);
    } catch (e) {
      toast("구간을 기기에 보관했습니다 · 연결되면 올라갑니다", 3200);
    }
    if (verdict.silent) toast("이 구간은 소리가 거의 없었습니다 (마이크 확인)", 3200);
    return out;
  })();
  S.seg.rotating = task;
  try { return await task; } finally { if (S.seg.rotating === task) S.seg.rotating = null; }
}

/* 녹음 결과에 무음 판정을 붙여 저장 */
async function saveRecordedOut(out, { title, type, startedAt, segment } = {}) {
  const verdict = silentVerdict({ maxRms: out.maxRms, durationSec: out.duration, speechSec: out.speechSec, vad: out.vad, coverage: out.speechCoverage ?? 1 });
  const finalTitle = verdict.silent ? `${title} · 무음` : title;
  const loc = await segmentLocation();          // v2.0.0 — 이 구간의 위치
  await saveRecordingFast({
    blob: out.blob, duration: out.duration, mime: out.mime, title: finalTitle,
    type, speechSec: out.speechSec, speechFromSec: out.speechFromSec, started_at: startedAt, segment, recTag: out.tag || null, loc,
  });
  if (verdict.silent) {
    toast(verdict.reason === "no_signal"
      ? "저장했지만 마이크 소리가 없었습니다 · 마이크를 확인해 주세요"
      : "저장했지만 말소리가 거의 없었습니다", 4200);
  }
  return verdict;
}

async function stopFaceRecording(save = true) {
  const was = S.face.active || S.face.pending;
  if (!was) return;
  S.face.active = false;
  S.face.pending = false;
  S.resume.armed = false;            // 사용자가 직접 멈췄다 → '이어서 녹음' 대기 없음
  clearInterval(S.face.timer);
  S.face.timer = null;
  hideSleepOverlay();
  flip.markStopped();
  renderFlipChip();
  stopSegTimer();
  /* v1.9.9: 30분 회전(rotate)이 진행 중이면 끝나기를 기다린 뒤 멈춘다 — 회전이 만든 새 녹음기가
     고아로 남거나 멈춘 뒤 rotate 가 이어서 새 녹음기를 되살리는 경합을 막는다(종료 저장과 같은 순서). */
  if (S.seg.rotating) { try { await S.seg.rotating; } catch {} }
  if (S.recorder.state === "idle") return;
  const segIndex = S.seg.index;
  const segStart = S.seg.startAt || S.face.startedAt;
  const out = await S.recorder.stop();
  if (!save || !out || !out.blob?.size) { endLocalSession(); return; }
  const endAt = Date.now();
  const label = segmentRangeLabel(segStart, endAt);
  const title = segIndex === 0
    ? `뒤집어 녹음 ${fmtTime(new Date(segStart).toISOString())}`
    : `${label} 녹음`;
  try {
    await saveRecordedOut(out, {
      title, type: "daily",
      startedAt: new Date(segStart).toISOString(),
      segment: { index: segIndex, start: new Date(segStart).toISOString(), end: new Date(endAt).toISOString(), label },
    });
    endLocalSession();
    haptic([10, 40, 10]);
    toast("녹음을 저장했습니다");
  } catch (e) {
    /* 오디오는 이미 기기 업로드 큐에 들어가 있다(durable). 그러면 복구용 임시 적립(parts)은
       사본이므로 비운다 — 남기면 같은 녹음이 '미저장'으로 계속 배너에 뜨고,
       복구를 누를 때 사본이 하나 더 올라간다(v1.8). */
    settleLocalSession();
    toast("기기에 보관했습니다 · 연결되면 올라갑니다");
  }
}

/* ── 앱을 나갔다 돌아와 이어서 녹음(v1.5.1) ──────────────────────
   iOS 는 앱을 전환하면 오디오 캡처를 멈추기 때문에, 떠날 때 그때까지를 저장하는 것은 맞다.
   문제는 돌아와도 다시 시작하지 않아 녹음이 끊긴 채로 끝나던 것.
   이제 떠날 때 '이어서 녹음' 의사를 기억해 두고, 돌아오면
     · 대여한 마이크 트랙이 살아 있으면 사용자 터치 없이 바로(new MediaRecorder),
     · 권한은 있는데 트랙이 끝났으면 조용히 다시 열어서,
     · 그래도 막히면 한 번 탭으로 이어서 시작한다. */
function renderResBar() {
  const bar = $("#resume-bar");
  if (!bar) return;
  if (!S.res.on) { bar.hidden = true; bar.innerHTML = ""; bar.classList.remove("show"); return; }
  const el = (Date.now() - S.res.startedAt) / 1000;
  bar.hidden = false;
  bar.classList.add("show");
  bar.innerHTML = `<span class="ab-dot"></span>
    <div class="ab-main"><b>이어서 녹음 중</b>
      <span>${fmtClock(el)} · 앱을 다녀온 뒤에도 계속 담고 있습니다</span></div>
    <button class="ab-stop" id="res-stop">저장</button>`;
  $("#res-stop", bar).addEventListener("click", () => stopResumedRecording({ reason: "manual" }));
}

async function startResumedRecording({ type = "daily" } = {}) {
  if (S.mode !== "live" || S.res.on || _resStarting || !recorderIdle()) return false;
  _resStarting = true;               // v1.9.9: await 사이 같은 시작(pointerup→click)이 두 번 들어와도 하나만
  try {
    try {
      vpShutdown();                       // 녹음 시작 전에 미리듣기 엔진·세션을 완전히 내린다(v1.9.2)
      await S.recorder.start({ vad: localSettings().vad !== false, keepMic: true });
    } catch (e) {
      console.warn("resume start", e);
      S.resume.armed = true;            // 탭 한 번으로 이어서 시작
      armResumeGesture();
      toast("이어서 녹음하려면 화면을 한 번 탭해 주세요", 3200);
      return false;
    }
    S.resume.armed = false;
    S.res.on = true;
    S.res.type = TYPES[type] ? type : "daily";
    S.res.startedAt = Date.now();
    noteRecordingStart(new Date(S.res.startedAt).toISOString());
    beginLocalSession({ title: `이어서 녹음 ${fmtTime(new Date().toISOString())}`, type: S.res.type });
    startSegTimer(S.res.type, S.res.startedAt);
    haptic(12);
    clearInterval(S.res.timer);
    S.res.timer = setInterval(renderResBar, 1000);
    renderResBar();
    toast("이어서 녹음 중입니다", 2000);
    return true;
  } finally { _resStarting = false; }
}

async function stopResumedRecording({ reason = "end" } = {}) {
  if (!S.res.on) return;
  clearInterval(S.res.timer);
  S.res.timer = null;
  stopSegTimer();
  /* v1.9.9: 30분 회전이 진행 중이면 끝나기를 기다린 뒤 멈춘다(rotate 와 stop 의 경합). */
  if (S.seg.rotating) { try { await S.seg.rotating; } catch {} }
  const segIndex = S.seg.index;
  const segStart = S.seg.startAt || S.res.startedAt;
  const out = await S.recorder.stop();
  S.res.on = false;
  S.resume.armed = false;
  renderResBar();
  if (!out || !out.blob?.size) { endLocalSession({ saved: false }); return; }   // 빈 결과 = parts 가 유일한 사본
  const endAt = Date.now();
  const label = segmentRangeLabel(segStart, endAt);
  try {
    await saveRecordedOut(out, {
      title: segIndex === 0 ? `이어서 녹음 ${fmtTime(new Date(segStart).toISOString())}` : `${label} 녹음`,
      type: S.res.type || "daily",
      startedAt: new Date(segStart).toISOString(),
      segment: { index: segIndex, start: new Date(segStart).toISOString(), end: new Date(endAt).toISOString(), label },
    });
    endLocalSession();
    haptic([10, 40, 10]);
    toast(reason === "end" ? "이어서 담은 녹음을 저장했습니다" : "녹음을 저장했습니다");
  } catch {
    settleLocalSession();
    toast("기기에 보관했습니다 · 연결되면 올라갑니다");
  }
}

/* 한 번 탭으로 이어서 녹음 — 마이크가 막혔을 때의 정상 경로다 */
let _resStarting = false;
function armResumeGesture() {
  if (S.resArm) return;
  S.resArm = true;
  const events = ["pointerup", "touchend", "click", "keydown"];
  let busy = false;
  const detach = () => { S.resArm = false; events.forEach((t) => document.removeEventListener(t, once, true)); };
  const once = async () => {
    if (busy) return;                 // v1.9.9: 한 번의 탭(pointerup→touchend→click)이 여러 번 시작하지 않게
    if (!S.resume.armed) return detach();
    if (S.mode !== "live") return detach();
    busy = true;
    try {
      const ok = await ensureMicStandby({ gesture: true });
      if (!ok) return;
      detach();
      await startResumedRecording({ type: S.resume.type || "daily" });
    } finally { busy = false; }
  };
  events.forEach((t) => document.addEventListener(t, once, true));
}

function showSleepOverlay(mode) {
  const el = $("#sleep-overlay");
  if (!el) return;
  const hint = $(".so-hint", el);
  if (hint) hint.textContent = mode === "tap" ? "화면을 한 번 탭하면 녹음을 시작합니다" : "들면 자동으로 저장합니다";
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add("show"));
  updateSleepOverlay();
}

function hideSleepOverlay() {
  const el = $("#sleep-overlay");
  if (!el) return;
  el.classList.remove("show");
  el.hidden = true;
  S.face.pending = false;
}

function updateSleepOverlay() {
  const el = $("#sleep-overlay");
  if (!el || el.hidden) return;
  const t = $("#so-time", el);
  if (t) {
    t.textContent = S.face.active
      ? fmtClock((Date.now() - S.face.startedAt) / 1000)
      : S.face.pending ? "—" : fmtClock(0);
  }
  /* v1.5.2 — 화면 꺼짐 방지가 안 걸린 채로 녹음 중이면(아이폰 홈화면 앱 iOS 18.4 미만·저전력 모드)
     자동 잠금으로 화면이 꺼지는 순간 iOS 가 마이크를 끊는다. 검은 화면에는 이 경고밖에 보이지 않는다. */
  const hint = el.querySelector(".so-hint");
  if (hint) {
    const warn = S.face.active && Recorder.wakeSupported && S.recorder.wake !== "held";
    hint.textContent = warn
      ? "화면이 꺼지면 녹음이 끊깁니다 · 설정 > 화면 자동 잠금 '안 함'"
      : "들면 자동으로 저장합니다";
    hint.classList.toggle("warn", !!warn);
  }
  renderFlipChip();
}

/* 타임라인 위의 '뒤집어 녹음' 상태 칩 — v1.9.5: 센서·마이크를 2단계로 보여 주지 않고
   한 줄의 단일 상태로 적는다. '탭 한 번으로 연결'을 누르면 같은 탭에서 둘 다 연결된다. */
function renderFlipChip() {
  const el = $("#flip-chip");
  if (!el) return;
  const show = S.mode === "live" && S.tab !== "settings" && !S.auto.on && (faceDownPref() || flip.state === "active");
  el.hidden = !show;
  if (!show) return;
  const m = micStatus();
  const cs = faceChipStatus({
    facePref: faceDownPref(), flipState: flip.state, flipPerm: flip.perm,
    micLive: m.live, micDenied: S.mic.denied || m.state === "denied", micState: m.state,
    everAllowed: micEverAllowed(),
  });
  el.dataset.state = cs.key;
  el.dataset.mic = cs.mic;
  const t = flip.state === "active" ? ` · ${fmtClock(flip.elapsedSec)}` : "";
  /* v1.7: 마이크를 들고 있는 동안은 5칸 레벨 미터를 함께 보여, 대기 중에도 마이크가
     실제로 소리를 받고 있는지 즉시 확인할 수 있게 한다(0을 무음으로 오탐하지 않는다). */
  const meter = m.held ? `<span class="fc-meter" id="fc-meter" data-s="${m.live ? "live" : "wait"}" aria-hidden="true">${Array.from({ length: 5 }, () => "<i></i>").join("")}</span>` : "";
  el.innerHTML = `<span class="fc-dot"></span><span>뒤집어 녹음 · ${esc(cs.label)}${t}</span>${meter}`;
  paintMicMeter();
}

/* 대기 중 마이크 레벨 — 5칸 막대. 상태가 '측정 대기'면 막대를 비워 0을 무음으로 보이지 않게 한다. */
function paintMicMeter() {
  const el = $("#fc-meter");
  if (!el) return;
  if (document.visibilityState !== "visible") return;
  const st = micStatus();
  if (!st.held) { el.hidden = true; return; }
  el.hidden = false;
  const m = micMeterRead();
  el.dataset.s = m.state;
  const level = Math.min(1, Math.sqrt(Math.max(0, m.rms || 0) * 26));
  const bars = $$("i", el);
  bars.forEach((b, i) => {
    const on = m.state === "live" && level >= (i + 1) / (bars.length + 0.6);
    b.classList.toggle("on", on);
  });
  el.title = m.state === "waiting" ? "마이크 레벨 측정 대기 · 화면을 한 번 탭하면 확인합니다"
    : m.state === "nosignal" ? "마이크 신호가 없습니다"
    : m.state === "silent" ? "마이크 연결됨 · 지금은 조용합니다"
    : m.state === "interrupted" ? "마이크가 잠시 끊겼습니다 · 곧 다시 연결합니다"
    : m.state === "lost" ? "마이크 연결이 끊겼습니다"
    : "마이크 연결됨";
}

/* 설정 화면의 실시간 센서 표시 */
let _flipPaintAt = 0;
function paintFlipReadout(force = false) {
  const body = $("#settings-body");
  if (!body) return;
  const nowEl = $("#s-flip-now", body);
  if (!nowEl) return;
  const now = Date.now();
  if (!force && now - _flipPaintAt < 180) return;
  _flipPaintAt = now;
  const beta = flip.last.beta, gz = flip.last.gz;
  const has = flip.hasSignal;
  nowEl.textContent = has
    ? `${flip.poseLabel} · β ${beta == null ? "—" : Math.round(beta)}° · z ${gz == null ? "—" : gz.toFixed(1)}`
    : (flip.granted ? "센서 값을 기다리는 중…" : "센서 권한을 허용하면 값이 보입니다");
  const verdict = $("#s-flip-verdict", body);
  if (verdict) {
    verdict.dataset.pose = flip.pose;
    verdict.textContent = flip.active ? "녹음 중입니다"
      : flip.pose === "down" ? "엎임 — 이 상태가 1.5초 이어지면 녹음이 시작됩니다"
      : flip.pose === "up" ? "화면이 위 — 폰을 엎어 보세요"
      : flip.pose === "tilt" ? "들고 있는 상태 — 책상에 엎어 두세요"
      : "센서 신호를 기다리는 중";
  }
  const permEl = $("#s-flip-perm-state", body);
  if (permEl) {
    permEl.textContent = flip.perm === "denied" ? "차단됨"
      : flip.granted ? (flip.hasSignal ? "허용됨 · 신호 정상" : "허용됨") : "확인 필요";
  }
  const micEl = $("#s-flip-mic", body);
  if (micEl) {
    const m = micStatus();
    const denied = S.mic.denied || m.state === "denied";
    micEl.dataset.mic = m.live ? "live" : denied ? "denied" : "lost";
    micEl.textContent = m.live ? "연결됨 · 대기 중에도 열어 둠"
      : denied ? "차단됨 · 폰 설정에서 허용"
      : m.state === "interrupted" ? "끊김 · 다시 연결 중"
      : m.state === "lost" ? "끊김 · 탭해서 다시 연결"
      : "아직 열지 않음";
  }
}


/* ────────────────────────────────── 시작 ── */
async function boot() {
  drive.init();
  // iOS 가 저장소를 임의로 비우지 않게(청크 복구 데이터 보호)
  try { navigator.storage?.persist?.().catch(() => {}); } catch {}
  $("#app-version").textContent = CONFIG.version;

  let redirect = { ok: false };
  try { redirect = drive.consumeRedirect() || { ok: false }; } catch {}

  bindGlobal();
  // 첫 실행: 권한이 이미 있으면 조용히 한 번 시도해 본다(성공하면 무터치로 준비)
  setTimeout(() => { if (faceDownPref() && !flip.granted && S.mode === "live") armFlipPermission(); }, 1200);

  const notice = (() => { try { return localStorage.getItem("hemory.authNotice") || ""; } catch { return ""; } })();
  if (notice) {
    try { localStorage.removeItem("hemory.authNotice"); } catch {}
    setTimeout(() => toast(notice, 4500), 500);
  }

  // ?demo=1 — 로그인 없이(또는 로그인 상태에서도) 가상 데모로 둘러보기
  if (new URLSearchParams(location.search).get("demo") === "1") { enterDemo(); return; }

  // 한 번이라도 로그인했다면 토큰이 만료돼도 첫 화면으로 돌아가지 않는다.
  if (drive.hasSession) {
    enterLive();
    if (redirect.ok) toast(redirect.silent ? "Google 연결을 자동으로 갱신했습니다" : "Google 계정에 연결했습니다", 1800);
    else if (redirect.error) showConnBar();
    return;
  }

  showScreen("gate");
  if (!drive.configured) $("#btn-signin").textContent = "처음 설정이 필요합니다";
}

/* 녹음 중이거나 시트가 열려 있으면 Google로 화면을 넘기지 않는다 */
function canLeaveApp() {
  if (S.recorder.state !== "idle") return false;
  if (S.face.active || S.auto.on || S.res.on) return false;
  if (S.sheet?._rec) return false;
  if ($("#sheet-root").querySelector(".sheet")) return false;
  if (document.visibilityState !== "visible") return false;
  return true;
}

/* ── 연결 상태 막대 ───────────────────────── */
function showConnBar() {
  const el = $("#conn-bar");
  if (!el || S.mode !== "live") return;
  el.hidden = false;
}
function hideConnBar() {
  const el = $("#conn-bar");
  if (el) el.hidden = true;
}

/* 앱으로 돌아왔을 때: 토큰이 죽어 있으면 조용한 갱신을 한 번 시도 */
function resumeConnection() {
  if (S.mode !== "live" || !drive.hasSession) return;
  if (drive.tokenValid) { hideConnBar(); return; }
  drive.ensureToken()
    .then(() => { hideConnBar(); if (S.mode === "live") syncNow(); })
    .catch((e) => { if (e?.code === "needs_reconnect") showConnBar(e.code); });
}

async function reconnect() {
  hideConnBar();
  try {
    toast("Google 연결을 확인합니다…");
    await drive.signIn({ interactive: true });
    if (drive.signedIn) {
      toast("연결되었습니다");
      syncNow({ manual: true });
    }
  } catch (e) {
    if (e?.code === "cancelled") return;
    toast(e?.message || "다시 연결하지 못했습니다");
    showConnBar();
  }
}

/* ── 앱 버전 확인(v1.5.1) ────────────────────────────────────
   아이폰 홈화면 앱은 서비스워커·HTTP 캐시 때문에 구버전 화면이 남기 쉽다.
   서버의 version.json 과 지금 실행 중인 버전을 직접 대조하고, 다르면
   캐시·서비스워커를 모두 지우고 새 주소로 한 번만 새로 연다. */
let _lastUpdateCheck = 0;
async function checkForUpdate({ force = false, minGapMs = 10 * 60 * 1000 } = {}) {
  if (!force && Date.now() - _lastUpdateCheck < minGapMs) return { updated: false, skipped: true };
  _lastUpdateCheck = Date.now();
  try {
    const res = await fetch(`version.json?ts=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) throw new Error("no version.json");
    const j = await res.json();
    const latest = String(j.version || "").trim();
    if (!latest || latest === CONFIG.version) return { updated: false, latest: latest || CONFIG.version };
    // 녹음 중에 새로고침하면 담고 있던 소리가 끊긴다 → 끝난 뒤에 바꿔 끼운다
    if (recordingNow() || S.face.active || S.auto.on || S.res.on || S.resume.armed) {
      S.pendingReload = latest;
      if (force) toast("새 버전이 있습니다 · 녹음이 끝나면 자동으로 업데이트합니다", 3200);
      return { updated: false, latest, pending: true };
    }
    toast(`새 버전 v${latest} 로 업데이트합니다`, 2200);
    await hardReloadVersion(latest);
    return { updated: true, latest };
  } catch {
    return { updated: false, error: true };
  }
}

/* 녹음이 끝난 뒤 미뤄 둔 업데이트 적용 */
function maybeApplyPendingUpdate() {
  const v = S.pendingReload;
  if (!v) return;
  if (recordingNow() || S.face.active || S.auto.on || S.res.on || S.resume.armed) return;
  S.pendingReload = null;
  toast("새 버전으로 업데이트합니다", 1800);
  setTimeout(() => { if (v === "sw") location.reload(); else hardReloadVersion(v); }, 900);
}

async function hardReloadVersion(latest) {
  // 같은 버전으로 두 번 새로고침하지 않는다(무한 반복 방지)
  try {
    if (sessionStorage.getItem("hemory.reloadedFor") === latest) {
      toast("업데이트가 적용되지 않았습니다 · 앱을 완전히 닫았다 열어 주세요", 4200);
      return;
    }
    sessionStorage.setItem("hemory.reloadedFor", latest);
  } catch {}
  try {
    const regs = (await navigator.serviceWorker?.getRegistrations?.()) || [];
    await Promise.all(regs.map((r) => r.unregister().catch(() => {})));
  } catch {}
  try {
    if (window.caches) {
      const keys = await caches.keys();
      // v2.1.0: 즉시 미리보기 모델 캐시(hemory-tinyasr-*)는 앱 업데이트에서도 보존(재다운로드 방지)
      await Promise.all(keys.filter((k) => !k.startsWith("hemory-tinyasr-")).map((k) => caches.delete(k).catch(() => {})));
    }
  } catch {}
  try {
    const url = new URL(location.href);
    url.searchParams.set("v", latest);
    url.searchParams.set("u", String(Date.now()));
    location.replace(url.toString());
  } catch { location.reload(); }
}

function bindGlobal() {
  drive.canNavigate = canLeaveApp;
  wireRecorder();
  $("#auto-bar")?.addEventListener("click", onAutoBarClick);   // 예약 바는 매초 바뀌므로 위임(v1.6.2)
  $("#conn-bar")?.addEventListener("click", reconnect);
  $("#btn-signin").addEventListener("click", async () => {
    if (!drive.configured) return openSetupSheet();
    try {
      setBtnLoading($("#btn-signin"), true);
      await drive.signIn({ interactive: true });
    } catch (e) {
      setBtnLoading($("#btn-signin"), false);
      if (e?.code === "no_client") return openSetupSheet();
      toast(e.message || "로그인하지 못했습니다.");
      return;
    }
    setBtnLoading($("#btn-signin"), false);
    if (drive.signedIn) enterLive();
  });
  $("#btn-demo").addEventListener("click", () => enterDemo());
  $("#btn-gate-setup").addEventListener("click", openSetupSheet);

  $$("#tabbar button").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
  $("#btn-menu")?.addEventListener("click", openMenuSheet);
  $("#btn-listen")?.addEventListener("click", () => {
    // 탭하면 곧바로 녹음 시작(이미 녹음 중이면 정지·저장)
    if (recordingNow() || S.face.active || S.auto.on || S.res.on) { stopQuickRecording(); return; }
    startQuickRecording();
  });
  $("#btn-today")?.addEventListener("click", gotoToday);
  $("#dn-month")?.addEventListener("click", openDayPicker);
  $("#btn-settings-back")?.addEventListener("click", () => setTab("timeline"));
  $("#queue-dot")?.addEventListener("click", () => openQueueSheet());
  $("#fab").addEventListener("click", () => {
    if (recordingNow() || S.face.active || S.auto.on || S.res.on) { stopQuickRecording(); return; }
    startQuickRecording();
  });

  // 에이전트 탭
  $("#ask-run")?.addEventListener("click", async () => {
    const inp = $("#ask-input");
    const q = (inp?.value || "").trim();
    if (!q) { inp?.focus(); return toast("궁금한 것을 적어 주세요"); }
    await askInto($("#ask-body"), q);
  });
  $("#ask-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $("#ask-run")?.click(); }
  });
  $$("#agent-links .alink").forEach((b) => b.addEventListener("click", () => {
    setTab("settings");
    const id = b.dataset.scroll;
    setTimeout(() => document.getElementById(id)?.scrollIntoView({ block: "start", behavior: "smooth" }), 80);
  }));

  // 검색
  $("#q").addEventListener("input", debounce((e) => { S.query = e.target.value; renderSearch(); }, 120));
  $("#q").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && S.searchMode === "ask") { e.preventDefault(); runAsk(); }
  });
  $("#q-clear").addEventListener("click", () => { $("#q").value = ""; S.query = ""; renderSearch(); $("#q").focus(); });
  $$("#search-mode button").forEach((b) => b.addEventListener("click", () => {
    S.searchMode = b.dataset.mode;
    $$("#search-mode button").forEach((x) => x.classList.toggle("on", x === b));
    $("#q").placeholder = S.searchMode === "ask" ? "기록에 물어보기 · 예: 지난 회의에서 결정된 것" : "기억나지 않는 말을 검색";
    renderSearch();
  }));

  window.addEventListener("online", () => { if (S.mode === "live") { syncNow(); queueTick(true); } });
  /* v1.6.1: 예약·엎기로 제스처 없이 시작한 녹음은 iOS 가 AudioContext 를 잠가
     "말한 구간"이 잡히지 않는다. 앱 안의 첫 탭(제스처)에서 바로 깨우고,
     화면 복귀·앞으로 오기에서도 깨운다(비용이 거의 없고 녹음에는 영향 없음). */
  /* v1.6.1: 예약·엎기로 제스처 없이 시작한 녹음은 iOS 가 AudioContext 를 잠가
     "말한 구간"이 잡히지 않는다. 앱 안의 첫 탭(제스처)에서 바로 깨우고,
     화면 복귀·앞으로 오기에서도 깨운다(비용이 거의 없고 녹음에는 영향 없음).
     v1.8.9: 예전에는 여기서 tryResumeAudio 만 불렀는데, 'running 인데 0' 상태에서는
     아무 것도 하지 않아 화면 문구 '화면을 탭하세요'가 거짓말이 됐다. 이제는 제스처에서
     탭을 바로 다시 붙이고(wakeFromGesture), 스트림까지 무음이면 마이크를 다시 연다. */
  /* v1.9.9: 예전엔 pointerdown·touchstart 에 걸어 한 번의 탭이 두 번 돌았고(게다가 그 둘은
     iOS 가 사용자 동작(제스처)으로 인정하지 않는 이벤트다 — 이 파일의 다른 헬퍼도
     pointerup·touchend·click·keydown 만 쓴다), wakeFromGesture() 가 먼저 signalDead=false 를
     써 버리면 바로 아래 `if (R.signalDead) recoverMicStream(...)` 이 영영 거짓이 됐다 —
     '화면을 탭하면 재개' 안내로 탭해도 죽은 마이크를 다시 열지 않았다. */
  let _wakeAt = 0;
  const wakeRecorderAudio = () => {
    const now = Date.now();
    if (now - _wakeAt < 350) return;      // 한 번의 탭(pointerup→touchend→click)은 한 번만
    _wakeAt = now;
    const R = S.recorder;
    if (!R || (R.state !== "recording" && R.state !== "paused")) return;
    const wasDead = !!R.signalDead;
    try {
      if (R.tapState !== "live") {
        repairAudio({ gesture: true });          // v1.9.3: 굳은 컨텍스트면 이 제스처에서 새로 만든다
        kickSilent(audioContextIfAny());          // v1.9.4: 제스처 동기 구간 안의 kick
        R.wakeFromGesture?.();
      } else R.tryResumeAudio?.();
    } catch {}
    if (wasDead || R.signalDead) recoverMicStream("gesture", { gesture: true }).catch(() => {});
    renderAutoBar();
  };
  ["pointerup", "touchend", "click", "keydown"].forEach((ev) =>
    document.addEventListener(ev, wakeRecorderAudio, { passive: true }));
  /* v1.7: 대기 중 마이크 레벨은 이미 깨어 있는 AudioContext 가 있어야 잰다.
     첫 터치(제스처)에서 한 번 깨워 두면 이후 대기 중에도 레벨이 보인다. */
  const unlockOnce = () => {
    try { unlockAudio(); } catch {}
    document.removeEventListener("pointerdown", unlockOnce, true);
    document.removeEventListener("touchend", unlockOnce, true);
    document.removeEventListener("keydown", unlockOnce, true);
  };
  document.addEventListener("pointerdown", unlockOnce, true);
  document.addEventListener("touchend", unlockOnce, true);
  document.addEventListener("keydown", unlockOnce, true);
  if ("serviceWorker" in navigator) {
    let swReloaded = false;
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then((reg) => {
      S.swReg = reg;
      reg.addEventListener?.("updatefound", () => {
        const w = reg.installing;
        if (!w) return;
        w.addEventListener("statechange", () => {
          if (w.state === "installed" && navigator.serviceWorker.controller) {
            try { reg.waiting?.postMessage({ type: "SKIP_WAITING" }); } catch {}
            toast("새 버전이 준비되어 다시 열겠습니다", 1800);
          }
        });
      });
      reg.update?.().catch(() => {});
      // 주기적으로 새 버전 확인 — 홈화면 앱은 다시 열어도 확인이 늦다
      setInterval(() => {
        if (document.visibilityState !== "visible") return;
        reg.update?.().catch(() => {});
        checkForUpdate().catch(() => {});
      }, 30 * 60 * 1000);
      setTimeout(() => checkForUpdate().catch(() => {}), 3000);
    }).catch(() => {});
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (swReloaded || !hadController) return;
      swReloaded = true;
      // 녹음 중·시트 열림이면 건드리지 않는다 (녹음이 끝난 뒤 반영)
      if (canLeaveApp()) location.reload();
      else S.pendingReload = S.pendingReload || "sw";
    });
  }

  /* 녹음 상태 → 화면 조각들 */
  S.recorder.onStatus = recStatus;
  addRecListener(renderAutoBar);
  addRecListener(updateSleepOverlay);
  addRecListener(paintPill);
  setInterval(paintPill, 1000);      // 상단 바의 녹음 시간
  startWaveDriver();                 // 상단 바·예약 배너의 실시간 레벨 그래프(v1.8.9)

  /* ── 앱을 떠났다 돌아오기 (v1.5) ───────────────────────────
     떠날 때: 녹음 중이면 지금까지를 저장한다(iOS 는 백그라운드에서 캡처를 멈춘다).
     **마이크는 닫지 않는다** — 닫으면 iOS 가 권한을 풀어 복귀 때 다시 묻게 된다.
     돌아올 때: 살아 있으면 아무 것도 하지 않고, 끊겼으면 조용히 복구한다. */
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      rescueRecording("hidden");
      markBackgrounded();          // 스트림은 그대로 들고 간다(대여 유지)
      stopVoicePreview();               // 화면 잠금·앱 전환에서 미리듣기가 남지 않게(v1.9)
      vpReleaseBuffer();                // 떠날 때 디코딩 버퍼(수십 MB)도 놓는다(v1.9.2)
      vpSleep(true);                    // 오디오 하드웨어·세션도 바로 놓는다(배터리·녹음 세션 보호)
    } else {
      renderAutoBar(); resumeConnection();
      scheduleResume();
      renderFlipChip();
      paintPill();
      S.swReg?.update?.().catch(() => {});
      checkForUpdate().catch(() => {});     // 새 버전이면 캐시를 지우고 새로 연다
      autoSyncNow({ force: true });         // 돌아오면 바로 최신 전사·요약을 반영한다(v1.6)
      wakeRecorderAudio();                  // 녹음 중이면 잠긴 AudioContext 도 깨운다(v1.6.1)
    }
  });
  window.addEventListener("pagehide", () => { rescueRecording("pagehide"); markBackgrounded(); });
  window.addEventListener("pageshow", (e) => {
    // bfcache·프로세스 재개로 돌아온 경우: 권한을 다시 묻지 않고 감시만 되살린다
    if (!e.persisted) { renderFlipChip(); return; }
    scheduleResume();
    autoSyncNow({ force: true });
  });
  // focus 는 visibilitychange 를 놓치는 경우(데스크톱·안드로이드 브라우저)의 보조 신호
  window.addEventListener("focus", debounce(() => {
    if (document.visibilityState === "visible") { scheduleResume(); autoSyncNow({ force: true }); }
  }, 700));

  /* 절전 오버레이를 탭하면 바로 종료·저장(시작이 막혀 있으면 시작) */
  $("#sleep-overlay")?.addEventListener("click", () => {
    if (S.face.active) stopFaceRecording(true);
    else if (S.face.pending) {
      S.face.pending = false;
      hideSleepOverlay();
      startFaceRecording();
    }
  });

  /* 타임라인의 상태 칩 → 한 번의 탭으로 센서·마이크를 함께 연결(v1.9.5).
     예전에는 센서만 연결하고 돌아와 마이크를 또 눌러야 하는 2단계로 보였다. */
  $("#flip-chip")?.addEventListener("click", async () => {
    if (S.mode !== "live") return;
    if (!faceDownPref()) { setTab("settings"); return; }
    if (flip.state === "active") { setTab("settings"); return; }
    const goSettingsFlip = () => {
      setTab("settings");
      setTimeout(() => $("#sgroup-flip")?.scrollIntoView({ block: "center", behavior: "smooth" }), 60);
    };
    if (flip.perm === "denied") {
      toast("센서 권한이 차단되어 있습니다 · 설정에서 허용해 주세요", 3200);
      goSettingsFlip();
      return;
    }
    /* 이미 둘 다 준비된 상태에서 칩을 누른 것은 '설정 보기'다(예전 동작 유지) */
    if (flip.granted && flip.listening && flip.hasSignal && micStatus().live) { goSettingsFlip(); return; }
    const r = await connectAllInGesture({ announce: true });
    if (r.motion?.reason === "denied") {
      toast("센서 권한이 차단되어 있습니다 · 설정에서 허용해 주세요", 3200);
      goSettingsFlip();
      return;
    }
    if (!flip.granted && !r.motion?.ok) { renderFlipChip(); return; }
    if (!flip.listening) { try { flip.start(); } catch {} }
    if (!flip.hasSignal) {
      try { await flip.reanimate(); } catch {}
      renderFlipChip();
      setTimeout(() => {
        if (flip.hasSignal) { toast("센서를 다시 붙였습니다 · 폰을 엎어 보세요", 2000); return; }
        goSettingsFlip();
      }, 900);
    }
  });

  /* 예열: 예약 녹음 20초마다 확인, 뒤집어 녹음은 첫 탭에서 센서 권한 */
  setInterval(schedTick, 20000);
  /* v1.7: 업로드 재전송 큐 — 30초마다 조건만 보고(실패할수록 간격을 늘린다) 보낸다 */
  setInterval(() => queueTick(), 30000);
  /* v1.7: 대기 중 마이크 레벨 표시 — 화면이 보일 때만 8Hz로 읽는다 */
  setInterval(() => { if (document.visibilityState === "visible") paintMicMeter(); }, 130);
  /* 자동 반영(v1.6): 5초마다 조건만 보고, 전사·요약 대기 중이면 20초·아니면 30초마다
     드라이브를 다시 읽는다. 녹음 중·화면 가려짐·동기화 중에는 건너뛴다. */
  setInterval(() => autoSyncNow(), AUTO_SYNC_TICK_MS);
  /* 마이크 연결 유지 감시(v1.4.1) — 엎기 대기 중에 트랙이 조용해졌으면 다시 잡는다.
     실패하면 간격을 늘려 iOS 에 권한 질문을 연속으로 던지지 않는다. */
  onMicChange((s) => {
    renderFlipChip(); paintFlipReadout();
    // 마이크가 돌아오면 '들었다 다시 엎어야' 하던 막힘을 풀어 준다(v1.7)
    if (s.live && flip.blockUntilRelease && flip.pose === "down") flip.unblock();
    /* v1.9.3 — 마이크가 새로 연결되면(권한 창의 Allow 포함) 녹음 중인 녹음기도 그 스트림으로 옮긴다.
       예전에는 여기서 화면만 다시 그려서, 새 스트림은 대여에만 들어가고 녹음은 죽은 스트림에 남았다. */
    if (s.live && (S.recorder.state === "recording" || S.recorder.state === "paused")) {
      if (micStream() !== S.recorder.stream) syncRecorderStream("mic-change").catch(() => {});
    }
    if (s.live) micLog(`마이크 연결됨 · ${s.label || ""}`);
  });
  /* v1.9.3 — 4초마다 '녹음기 스트림·오디오 컨텍스트'가 살아 있는지 조용히 점검한다.
     화면이 보일 때만 돌고, 할 일이 없으면 아무 것도 하지 않는다. */
  setInterval(() => {
    if (S.mode !== "live" || document.visibilityState !== "visible") return;
    const R = S.recorder;
    if (R.state !== "recording") return;
    if (micStatus().live && micStream() && micStream() !== R.stream) { syncRecorderStream("watch").catch(() => {}); return; }
    if (R.tapState === "dead") { recoverMicStream("watch").catch(() => {}); return; }   // 진짜 막힘 — 승격해서 복구
    if (R.tapState !== "live") repairAudio();
  }, 4000);
/* 엎어 대기 중 마이크가 조용해지면 다시 잡는다. 녹음 중이거나 화면이 가려져 있으면 건드리지 않는다. */
  setInterval(() => {
    if (S.mode !== "live" || !faceDownPref()) return;
    if (document.visibilityState !== "visible") return;
    if (!recorderIdle()) return;
    if (micStatus().live) return;
    if (Date.now() < (S.mic.nextTry || 0)) return;
    S.mic.nextTry = Date.now() + 8000;
    ensureMicStandby().then((ok) => { if (!ok) S.mic.nextTry = Date.now() + 20000; });
  }, 5000);
  /* 뒤집어 녹음 복원 — 로그인 전(boot)에는 아무 것도 하지 않고, enterLive() 에서 한 번 더 부른다.
     (v1.5.0 은 여기서 S.mode === "live" 를 확인했는데 이 시점에는 항상 null 이었다) */
  restoreFaceDown();
  renderFlipChip();
}

function setBtnLoading(btn, on) {
  if (on) {
    btn._html = btn.innerHTML;
    btn.innerHTML = '<span class="spinner"></span>';
    btn.disabled = true;
  } else {
    btn.innerHTML = btn._html || "Google 계정으로 시작";
    btn.disabled = false;
  }
}

function showScreen(name) {
  $$(".screen").forEach((s) => s.classList.toggle("active", s.id === "screen-" + name));
  const chrome = name !== "gate";
  $("#tabbar").hidden = !chrome;
  $("#fab").hidden = !chrome || name !== "timeline";
}

function setTab(tab) {
  S.tab = tab;
  $$("#tabbar button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  showScreen(tab);
  $("#fab").hidden = tab !== "timeline";
  if (tab === "timeline") renderTimeline();
  if (tab === "search") { renderSearch(); }
  if (tab === "people") { renderPeople(); refreshVoiceStatus().catch(() => {}); }
  if (tab === "agent") { renderAgent(); setTimeout(() => $("#ask-input")?.focus(), 120); }
  if (tab === "settings") renderSettings();
  else if (typeof flip !== "undefined") {
    flip.setProbe(false);
    // 설정을 켜 둔 채 타임라인·다른 탭으로 오면 감시가 꺼지지 않게 다시 건다(v1.5.1)
    if (faceDownPref()) flip.ensure();
  }
  renderFlipChip();
}

/* ────────────────────────────────── 모드 ── */
async function enterDemo() {
  S.mode = "demo";
  const res = await fetch("demo/demo-transcripts.json");
  const data = await res.json();
  S.records = data.recordings.map((r, i) => normalizeDemo(r, i));
  reindex();
  showChrome();
  setTab("timeline");
  applyDeepLink();
  toast("데모 데이터입니다 · 실제 저장은 되지 않습니다", 3000);
}

async function enterLive() {
  S.mode = "live";
  loadCachedVoiceStatus();                 // 실제 화자 현황은 live 모드에서만 읽는다(데모에 실제 이름을 보이지 않게);
  /* 기기에 저장해 둔 화자 이름 표를 먼저 읽는다 — 기록을 그릴 때부터 이름이 보이게 */
  S.spkNames = await store.speakerNamesAll().catch(() => ({})) || {};
  showChrome();
  drive.about().then((u) => {
    if (u.emailAddress) { drive.email = u.emailAddress; localStorage.setItem("hemory.email", u.emailAddress); }
    if (S.tab === "settings") renderSettings();
  }).catch(() => {});
  if (drive.needsReconnect && !drive.tokenValid) showConnBar();
  const cached = await store.allRecords().catch(() => []);
  if (cached.length) {
    S.records = cached.sort(byRecent);
    reindex();
    renderTimeline();
  } else {
    $("#dayview").innerHTML = '<div class="loading"><span class="spinner dark"></span></div>';
  }
  setTab("timeline");
  applyDeepLink();
  restoreFaceDown();                       // 저장된 뒤집어 녹음 설정을 되살린다(v1.5.1)
  checkLocalRecovery().catch(() => {});
  refreshQueue({ force: true }).then(() => queueTick(true));   // 기기에 남은 업로드를 먼저 보낸다
  refreshVoiceStatus({ force: true }).catch(() => {});
  syncNow();
}

/* 매니페스트 바로가기(?tab=search, ?action=record) */
function applyDeepLink() {
  const p = new URLSearchParams(location.search);
  if (p.get("tab") === "search") setTab("search");
  if (p.get("tab") === "people") setTab("people");
  if (p.get("tab") === "agent") setTab("agent");
  if (p.get("action") === "record") setTimeout(openRecorder, 500);
}

function showChrome() {
  showScreen(S.tab || "timeline");
  $("#tabbar").hidden = false;
  $("#fab").hidden = false;
  $$("#tabbar button").forEach((b) => b.classList.toggle("active", b.dataset.tab === (S.tab || "timeline")));
}

const byRecent = (a, b) => new Date(b.started_at) - new Date(a.started_at);

function normalizeDemo(r, i) {
  let started = r.started_at;
  if (!started && r.day_offset != null) {
    const d = new Date();
    d.setDate(d.getDate() - Number(r.day_offset || 0));
    const [hh, mm] = String(r.time || "09:00").split(":");
    d.setHours(Number(hh) || 9, Number(mm) || 0, 0, 0);
    started = d.toISOString();
  }
  if (!started) started = new Date(Date.now() - i * 86400000).toISOString();
  return {
    id: r.id || "demo-" + i,
    base: r.id || "demo-" + i,
    title: r.title,
    type: TYPES[r.type] ? r.type : "etc",
    started_at: started,
    duration_sec: r.duration_sec || 0,
    location: normalizeLocation(r.location),
    typeLocked: r.type_locked === true,
    status: "done",
    summary: r.summary || {},
    speakers: r.speakers || [],
    segments: (r.segments || []).map((s, k) => ({ i: k, start: s.start, end: s.end, speaker: s.speaker, text: s.text })),
    source: "demo",
    fileId: null,
    audioId: null,
    demo: true,
  };
}

/* ────────────────────────────────── 동기화 ── */
async function syncNow({ manual = false, auto = false } = {}) {
  if (S.mode !== "live" || S.syncState === "syncing") return;
  S.syncState = "syncing";
  if (!auto) syncSpin(true);
  const beforeSig = recordSignature(S.records);
  const beforePending = new Set(S.records.filter((r) => r.status === "pending").map((r) => r.base));
  try {
    const { files } = await drive.listTree();
    const audioRe = /\.(m4a|mp3|wav|aac|caf|ogg|opus|webm)$/i;
    const audioByName = {};
    const jsons = [];
    for (const f of files) {
      const base = stripExt(f.name);
      if (/\.json$/i.test(f.name)) jsons.push({ ...f, base });
      else if (audioRe.test(f.name)) audioByName[base] = f;
    }

    const cached = new Map(S.records.filter((r) => r.fileId).map((r) => [r.fileId, r]));
    const next = [];
    const toFetch = jsons.filter((j) => cached.get(j.id)?.modifiedTime !== j.modifiedTime);

    const results = await mapLimit(toFetch, 4, async (j) => {
      try {
        const text = await drive.getText(j.id);
        const data = JSON.parse(text);
        return normalizeRecord(data, j, audioByName[j.base]);
      } catch (e) {
        console.warn("json parse fail", j.name, e);
        return null;
      }
    });

    for (const j of jsons) {
      const hit = results.find((r) => r && r.fileId === j.id);
      if (hit) next.push(hit);
      else if (cached.get(j.id)) next.push(cached.get(j.id));
    }

    // 전사 대기: 오디오만 있고 json 이 없는 파일
    const jsonBases = new Set(jsons.map((j) => j.base));
    for (const [base, a] of Object.entries(audioByName)) {
      if (jsonBases.has(base)) continue;
      next.push(pendingRecord(a, base));
    }

    S.records = next.sort(byRecent);
    const changed = recordSignature(S.records) !== beforeSig;
    if (changed) {
      reindex();
      await store.replaceAll(S.records.filter((r) => !r.demo)).catch(() => {});
      renderTimeline();
      if (S.tab === "search") renderSearch();
    }
    hideConnBar();
    S.lastSync = Date.now();
    await store.setKV("lastSync", S.lastSync).catch(() => {});
    refreshVoiceStatus().catch(() => {});
    flushPending().catch(() => {});
    refreshQueue();
    S.syncState = "idle";
    syncSpin(false);
    /* 동기화로 기록 목록이 갱신됐으니, 기기에 남은 parts 가 그 기록과 같은 오디오인지 다시 본다.
       (시작할 때는 캐시만 있어 지문을 못 맞춘 오래된 그룹이 여기서 정리된다) */
    checkLocalRecovery().catch(() => {});
    // 자동 반영으로 "전사 대기"가 실제 기록이 되면 조용하지 않게 한 번만 알린다
    if (auto && changed) {
      const filled = S.records.filter((r) => r.fileId && r.status !== "pending" && beforePending.has(r.base));
      if (filled.length) toast(`전사 완료 · ${filled[0].title}`, 2600);
    }
    flushSpeakerNames().catch(() => {});
    flushTypeChanges().catch(() => {});
    if (manual) toast(`동기화 완료 · 기록 ${S.records.length}건`);
  } catch (e) {
    S.syncState = "idle";
    syncSpin(false);
    if (e instanceof AuthError) {
      // 토큰이 만료된 것이지 로그아웃된 것이 아니다. 첫 화면으로 돌아가지 않는다.
      if (e.code === "needs_reconnect") showConnBar(e.code);
      else if (!auto) toast(e.message);
    } else if (!auto) {
      toast("동기화 실패: " + (e.message || "알 수 없는 오류"));
    } else {
      console.warn("auto sync failed", e);      // 자동 동기화는 조용히 다음 회차에 다시 시도한다
    }
    if (!S.records.length) renderTimeline();
  }
}

function stripExt(name = "") { return name.replace(/\.[a-z0-9]+$/i, ""); }

/* 화자 이름 표 — Drive JSON 의 speaker_names 를 기준으로 하고,
   기기에 저장한 값(local)은 '더 최신'일 때만 쓴다. 무조건 로컬을 우선하면 다른 기기에서
   고친 이름이 영원히 가려진다(Claude 검토 반영). */
function recordSpeakerMeta(data, base) {
  const remoteNames = data && typeof data.speaker_names === "object" && data.speaker_names ? data.speaker_names : {};
  const remoteSegs = data && typeof data.segment_speakers === "object" && data.segment_speakers ? data.segment_speakers : {};
  const remoteAt = String((data && (data.speaker_names_updated_at || data.segment_speakers_updated_at)) || "");
  const raw = base ? S.spkNames?.[base] : null;
  const local = raw && typeof raw === "object" ? (raw.names || raw) : null;   // 구형(평면) 호환
  const localAt = raw && raw.names ? String(raw.updated_at || "") : "";
  if (local && (!remoteAt || localAt >= remoteAt)) {
    return { names: { ...(local || {}) }, segments: { ...((raw && raw.segments) || {}) }, spans: (raw && raw.spans) || [], updatedAt: localAt };
  }
  /* Drive 가 우리가 쓴 이름을 이미 갖고 있으면 기기 오버라이드는 할 일이 끝났다.
     (PATCH 직후 바로 지우면 동기화 경합에서 이름이 되돌아가 보였다 — 클로드 검토) */
  if (local && remoteAt && remoteAt >= localAt) {
    delete S.spkNames[base];
    store.speakerNamesSet(S.spkNames).catch(() => {});
  }
  return { names: { ...(remoteNames || {}) }, segments: { ...(remoteSegs || {}) }, spans: [], updatedAt: remoteAt };
}

/* 이름만 필요한 곳 호환 */
function recordSpeakerNames(data, base) { return recordSpeakerMeta(data, base).names; }

/* 요약·액션 문장 속 "화자 1" 을 붙인 이름으로 바꿔 보여 준다("화자 10" 은 건드리지 않음) */
function spkText(rec, text) {
  const names = rec?.speakerNames || {};
  const has = names && Object.keys(names).length;
  return has ? replaceSpeakerRefs(text, names) : text;
}

/* 레코드에 이름 표를 적용해 화면용 값(표시 이름·화자 목록)을 다시 만든다. */
function applyNamesToRecord(rec, names, segMap = null, spans = null, auto = null) {
  const segs = segMap == null ? (rec.segmentSpeakers || {}) : segMap;
  const sp = spans == null ? (rec.segmentSpans || []) : spans;
  const au = auto == null ? (rec.speakerAuto || {}) : auto;
  const mapped = applySpeakerNames(rec.segments || [], names || {}, segs, sp, au);
  rec.segments = mapped.segments;
  const list = [];
  for (const sp of rec.speakerLabels || []) {
    const n = speakerNameOf(sp.label, names) || String(sp.label || "").trim();
    if (n && !list.includes(n)) list.push(n);
  }
  for (const n of mapped.speakers) if (!list.includes(n)) list.push(n);
  rec.speakers = list;
  rec.speakerNames = { ...(names || {}) };
  rec.segmentSpeakers = { ...(segs || {}) };
  rec.segmentSpans = Array.isArray(sp) ? sp : [];
  rec.speakerLabels = speakerRows(mapped.segments, (rec.speakerLabels || []).map((r) => r.label), names || {});
  return rec;
}

function normalizeRecord(data, fileMeta, audioMeta) {
  const started = data.started_at || data.created_at || guessTime(fileMeta.base) || fileMeta.createdTime;
  const segs = (data.segments || []).map((s, i) => ({
    i: Number.isFinite(s.i) ? s.i : i,
    start: Number(s.start) || 0,
    end: s.end != null ? Number(s.end) : null,
    speaker: s.speaker || s.spk || "",
    text: String(s.text || "").trim(),
  })).filter((s) => s.text);

  let summary = data.summary || {};
  if (!summary.one_line && data.one_line) summary = { ...summary, one_line: data.one_line };
  if (!summary.bullets && data.bullets) summary = { ...summary, bullets: data.bullets };
  if (!Array.isArray(summary.bullets)) summary.bullets = [];

  const dur = data.duration_sec || (segs.length ? Math.max(...segs.map((s) => s.end || s.start)) : 0);
  const m = (fileMeta.name || "").match(/^(\d{8})-(\d{4})_([a-z]+)_/i);

  const spkMeta = recordSpeakerMeta(data, fileMeta.base);
  const names = spkMeta.names;
  const labels = speakerRows(segs, data.speakers || [], names);

  const rec = {
    id: data.id || fileMeta.base,
    base: fileMeta.base,
    title: data.title || defaultTitle(started, summary.one_line) || "제목 없는 기록",
    type: (data.type && TYPES[data.type]) ? data.type : (m && TYPES[m[3]] ? m[3] : "etc"),
    started_at: started,
    duration_sec: dur,
    status: data.status || (segs.length ? "done" : "pending"),
    summary,
    speakers: [],
    segments: segs,
    speakerLabels: labels,
    speakerNames: names,
    segmentSpeakers: spkMeta.segments,
    speakerMetaAt: spkMeta.updatedAt,
    source: data.source || "mac",
    language: data.language || "ko",
    fileId: fileMeta.id,
    modifiedTime: fileMeta.modifiedTime,
    segment: data.segment || null,
    location: normalizeLocation(data.location),          // v2.0.0 — 없으면 null(기존 녹음 호환)
    typeLocked: data.type_locked === true,               // 사용자가 직접 고른 유형(자동 재분류 금지)
    typeEditedAt: data.type_edited_at || data.type_reclassified_at || "",
    audioId: audioMeta?.id || data.audio?.file_id || null,
    audioName: audioMeta?.name || data.audio?.file_name || null,
    webViewLink: fileMeta.webViewLink || null,
    folderName: fileMeta.folderName,
    engine: data.engine || null,
  };
  return applyNamesToRecord(rec, names, spkMeta.segments, Array.isArray(data.segment_speaker_spans) ? data.segment_speaker_spans : [],
                            (data.speaker_names_auto && typeof data.speaker_names_auto === "object") ? data.speaker_names_auto : {});
}

function pendingRecord(fileMeta, base) {
  const m = base.match(/^(\d{8})-(\d{4})_([a-z]+)_(.*)$/i);
  const started = m ? `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T${m[2].slice(0, 2)}:${m[2].slice(2, 4)}:00+09:00` : fileMeta.createdTime;
  return {
    id: "p-" + base,
    base,
    title: m ? `${(TYPES[m[3]] || TYPES.etc).label} 녹음` : "전사 대기 중인 녹음",
    type: m && TYPES[m[3]] ? m[3] : "etc",
    started_at: started,
    duration_sec: fileMeta.size ? Math.round(Number(fileMeta.size) / 8000) : 0,   // 전사 전에도 블록 높이가 맞게
    status: "pending",
    summary: {},
    speakers: [],
    segments: [],
    source: fileMeta.folderName === CONFIG.inboxFolder ? "iphone" : "web",
    fileId: null,
    modifiedTime: fileMeta.modifiedTime,
    audioId: fileMeta.id,
    audioName: fileMeta.name,
    folderName: fileMeta.folderName,
    webViewLink: fileMeta.webViewLink || null,
  };
}

function guessTime(base) {
  const m = base.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+09:00`;
}

function prettySlug(s) {
  if (!s) return "녹음";
  const t = s.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > 30 ? t.slice(0, 30) + "…" : (t || "녹음");
}

function defaultTitle(started, oneLine) {
  if (oneLine) return oneLine.length > 34 ? oneLine.slice(0, 34) + "…" : oneLine;
  try { return `${fmtDay(started)} 기록`; } catch { return ""; }
}

function reindex() { S.index = buildIndex(S.records); }

async function mapLimit(arr, limit, fn) {
  const out = new Array(arr.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, arr.length) }, async () => {
    while (i < arr.length) {
      const k = i++;
      try { out[k] = await fn(arr[k], k); } catch (e) { out[k] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}

/* ────────────────────────────────── 타임라인 ── */
function typeChips(counts) {
  const order = Object.keys(TYPES).filter((t) => counts[t]);
  const items = [{ k: "all", label: "전체", n: S.records.length }, ...order.map((t) => ({ k: t, label: TYPES[t].label, n: counts[t] }))];
  return items.map((it) => `<button class="chip ${S.filter === it.k ? "on" : ""}" data-f="${it.k}">${it.label} <span style="opacity:.5">${it.n}</span></button>`).join("");
}

function filteredRecords() {
  const day = recordsOnDay(S.day);
  return S.filter === "all" ? day : day.filter((r) => r.type === S.filter);
}

function setSelectMode(on) {
  S.sel.on = !!on;
  S.sel.ids.clear();
  renderTimeline();
  if (S.sel.on) toast("블록을 눌러 선택하세요", 1800);
}

/* 동기화 중 표시 — 상단 메뉴 버튼 옆 회전 */
function syncSpin(on) {
  const b = $("#btn-menu");
  if (b) b.classList.toggle("spin", !!on);
}

function toggleSel(id) {
  if (S.sel.ids.has(id)) S.sel.ids.delete(id);
  else S.sel.ids.add(id);
  renderTimeline();
}

function renderSelBar() {
  const bar = $("#del-bar");
  if (!bar) return;
  if (!S.sel.on) { bar.hidden = true; bar.innerHTML = ""; return; }
  const n = S.sel.ids.size;
  bar.hidden = false;
  bar.innerHTML = `<span class="db-n">${n}개 선택</span>
    <button class="db-btn" id="db-all">전체 선택</button>
    <button class="db-btn danger" id="db-del" ${n ? "" : "disabled"}>삭제</button>`;
  $("#db-all", bar).addEventListener("click", () => {
    const all = filteredRecords();
    S.sel.ids = new Set(S.sel.ids.size === all.length ? [] : all.map((r) => r.id));
    renderTimeline();
  });
  $("#db-del", bar).addEventListener("click", () => {
    confirmDeleteRecords(S.records.filter((r) => S.sel.ids.has(r.id)));
  });
}

/* 삭제 — 드라이브는 휴지통으로(30일 복원 가능), 기기 캐시·인덱스는 즉시 제거 */
function confirmDeleteRecords(recs) {
  const list = (recs || []).filter(Boolean);
  if (!list.length) return;
  const n = list.length;
  const rows = list.slice(0, 6).map((r) => `<div class="del-row"><span class="dr-t">${esc(fmtDay(r.started_at))} ${esc(fmtTime(r.started_at))}</span><span class="dr-n">${esc(r.title || "")}</span></div>`).join("");
  const sheet = openSheet({
    title: n === 1 ? "이 녹음을 삭제할까요?" : `${n}개 녹음을 삭제할까요?`,
    sub: "드라이브 휴지통으로 이동합니다 · 30일 안에 복원할 수 있습니다",
    body: `<div class="del-list">${rows}${n > 6 ? `<div class="del-row muted"><span>외 ${n - 6}개</span></div>` : ""}</div>
      <p class="note" style="margin-top:12px">이 기기의 캐시와 검색 인덱스에서도 바로 사라집니다.</p>`,
    foot: `<div style="display:flex;gap:8px"><button class="btn btn-ghost btn-block" id="del-cancel">취소</button><button class="btn btn-danger btn-block" id="del-ok">삭제</button></div>`,
  });
  $("#del-cancel", sheet).addEventListener("click", () => closeSheet());
  $("#del-ok", sheet).addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>';
    await deleteRecords(list);
  });
}

async function deleteRecords(list) {
  const done = new Set();
  let failed = 0;
  for (const r of list) {
    const fileIds = [r.fileId, r.audioId].filter(Boolean);
    let ok = true;
    if (fileIds.length) {
      const res = await drive.trashMany(fileIds);
      failed += res.failed.length;
      ok = res.failed.length === 0;
    }
    if (!ok) continue;
    done.add(r.id);
    try { await store.deleteRecords([r.id]); } catch {}
    if (r.base) store.pendingDelBase(r.base).catch(() => {});
  }
  if (done.size) {
    S.records = S.records.filter((r) => !done.has(r.id));
    S.sel.ids = new Set([...S.sel.ids].filter((id) => !done.has(id)));
    reindex();
  }
  closeSheet();
  if (S.sel.on && !S.sel.ids.size) setSelectMode(false);
  else renderTimeline();
  if (failed) toast(`삭제하지 못한 파일 ${failed}개 · 연결을 확인해 주세요`, 3600);
  else toast(`${done.size}개 삭제했습니다`);
}

/* ────────────────────────────────── 타임라인 ── */
function recordsOnDay(key) {
  return S.records
    .filter((r) => dayKey(r.started_at) === key)
    .sort((a, b) => new Date(a.started_at) - new Date(b.started_at));
}

function dotsFor(key) {
  return Math.min(3, recordsOnDay(key).length);
}

function renderWeek() {
  const strip = $("#weekstrip");
  if (!strip) return;
  const today = dateKeyOf(new Date());
  S.week = weekDays(S.day, 7);
  strip.innerHTML = S.week.map((d) => {
    const on = d.key === S.day;
    const n = dotsFor(d.key);
    return `<button class="wd ${on ? "on" : ""} ${d.key === today ? "today" : ""}" data-day="${d.key}" role="tab" aria-selected="${on}">
      <span class="wd-dow">${DAY_LABELS[d.dow]}</span>
      <span class="wd-day">${d.day}</span>
      <span class="wd-dots">${Array.from({ length: n }, () => "<i></i>").join("")}</span>
    </button>`;
  }).join("");
  $$("#weekstrip .wd").forEach((b) => b.addEventListener("click", () => {
    if (S.sel.on) setSelectMode(false);
    S.day = b.dataset.day;
    renderTimeline();
  }));
}

function renderDayHeader() {
  const [y, m] = String(S.day).split("-");
  const el = $("#dn-month-text");
  if (el) el.textContent = `${y} / ${String(Number(m)).padStart(2, "0")}`;
  const t = $("#btn-today");
  if (t) t.classList.toggle("on", S.day === dateKeyOf(new Date()));
}

/* 블록 하단 정보 — 화자/전사 상태 */
/* v1.9.4 — 15초 미만·문장 1개 째짧은 메모는 타임라인에서 한 줄 짜리 카드로 보여 준다.
   12/01 화면: "11:03 4초 째음", "11:15 4초" 카드가 일반 카드만 한 높이를 차지해
   앞뒤 엄무 기록을 밀어냈고, '화자 미확인 · 문장 1개' 줄은 째짧은 카드에서 의미가 없다.
   (데이터는 그대로 — 보이는 방식만 줄인다. 전사·병합은 맥 파이프라인 몫.) */
function shortMemo(rec) {
  if (!rec || rec.status === "pending") return false;
  const dur = Number(rec.duration_sec) || 0;
  const segs = (rec.segments || []).length;
  return dur > 0 && dur < 15 && segs <= 1;
}

function blockFoot(rec) {
  if (rec.status === "pending") return "전사 대기 · 맥이 처리하면 요약이 채워집니다";
  const line = speakerSummary(rec.speakers || [], rec.segments || []);
  if (line) return line;
  return `기록 ${fmtDuration(rec.duration_sec || 0)}`;
}

function renderDay() {
  const view = $("#dayview");
  if (!view) return;
  const recs = recordsOnDay(S.day);
  const status = $("#tl-status");
  if (status) {
    if (S.mode === "demo") {
      status.hidden = false;
      status.innerHTML = `데모 기록 <b>${recs.length}건</b> · 실제 저장은 되지 않습니다`;
    } else { status.hidden = true; status.innerHTML = ""; }
  }

  if (!recs.length) {
    // 빈 날: 06:00~22:00 눈금만
    const top = 10, step = 46, from = 6, to = 22;
    let html = `<div class="grid" style="height:${(to - from) * step + 46}px"><div class="hlabels">`;
    for (let h = from; h <= to; h++) html += `<span class="hlabel" style="top:${(h - from) * step + top}px">${String(h).padStart(2, "0")}:00</span>`;
    html += `</div><div class="canvas"><span class="spine" style="top:${top}px;height:${(to - from) * step}px;opacity:.18"></span>`;
    for (let h = from; h <= to; h++) html += `<span class="hline" style="top:${(h - from) * step + top}px"></span>`;
    html += `<div class="day-empty"><b>이 날은 기록이 없습니다</b>아래 버튼으로 녹음을 시작하거나<br>아이폰 음성 메모를 올리면 여기에 쌓입니다.</div>`;
    html += `</div></div>`;
    view.innerHTML = html;
    return;
  }

  const flow = timelineFlow(recs.map((r) => ({
    id: r.id,
    startMin: minutesOf(r.started_at),
    durationSec: r.duration_sec || 0,
    compact: shortMemo(r),
  })));
  const byId = new Map(recs.map((r) => [r.id, r]));

  /* 시간 눈금: 흐름의 정시 눈금 + 블록의 실제 시작/종료(정시 눈금과 겹치면 생략) */
  const near = (m) => flow.ticks.some((t) => Math.abs(t.min - m) <= 14);
  const edges = [];
  for (const b of flow.blocks) {
    edges.push([Math.round(b.startMin), b.top]);
    edges.push([Math.round(b.endMin), b.top + b.height]);
  }
  const edgeLabels = [];
  for (const [m, top] of edges.slice().sort((a, b) => a[1] - b[1])) {
    if (near(m)) continue;
    if (edgeLabels.some((e) => Math.abs(e.top - top) < 12)) continue;   // 붙어 있는 시작/종료 라벨은 하나만
    edgeLabels.push({ m, top });
  }
  let labels = flow.ticks.map((t) => `<span class="hlabel" style="top:${t.top}px">${hhmm(t.min)}</span>`).join("")
    + edgeLabels.map((e) => `<span class="hlabel edge" style="top:${e.top}px">${hhmm(e.m)}</span>`).join("");

  let lines = flow.ticks.map((t) => `<span class="hline" style="top:${t.top}px"></span>`).join("");
  const first = flow.blocks[0];
  const last = flow.blocks[flow.blocks.length - 1];
  lines += `<span class="spine" style="top:${first.top}px;height:${last.top + last.height - first.top}px"></span>`;

  const blocks = flow.blocks.map((b) => {
    const r = byId.get(b.id);
    const short = b.height < 128 || !!b.compact;
    const picked = S.sel.ids.has(r.id);
    const place = placeLabelOf(r.location);
    return `<button class="blk ${r.status === "pending" ? "pending" : ""} ${picked ? "on" : ""}" data-id="${esc(r.id)}" data-short="${short ? 1 : 0}" data-compact="${b.compact ? 1 : 0}" style="top:${b.top}px;height:${b.height}px">
      <span class="blk-range">${esc(blockRangeLabel(r.started_at, r.duration_sec))}</span>
      ${place ? `<span class="blk-loc" title="녹음 위치">📍 ${esc(place)}</span>` : ""}
      <span class="blk-wm">${CATEGORY_WORD[r.type] || "ETC"}</span>
      <span class="blk-title">${esc(r.title || "제목 없는 기록")}</span>
      <span class="blk-foot">${esc(blockFoot(r))}</span>
      ${S.sel.on ? `<span class="ck" aria-hidden="true">${picked ? "✓" : ""}</span>` : ""}
    </button>`;
  }).join("");

  view.innerHTML = `<div class="grid" style="height:${flow.height}px">
    <div class="hlabels">${labels}</div>
    <div class="canvas">${lines}${blocks}</div>
  </div>`;

  $$("#dayview .blk").forEach((el) => el.addEventListener("click", () => {
    const rec = S.records.find((r) => r.id === el.dataset.id);
    if (!rec) return;
    if (S.sel.on) { toggleSel(rec.id); return; }
    openDetail(rec);
  }));
  renderSelBar();
}

function renderTimeline() {
  renderDayHeader();
  renderWeek();
  renderDay();
  paintLastStart();
  maybeShowInstallTip();
}

/* 활동 탭의 목록 한 줄 */
function feedRowHTML(r) {
  const t = TYPES[r.type] || TYPES.etc;
  const line = previewLine(r);
  const pending = r.status === "pending";
  return `<button class="frow" data-id="${esc(r.id)}">
    <span class="frow-time">${esc(fmtTime(r.started_at))}</span>
    <span class="frow-main">
      <span class="frow-top"><span class="tag ${r.type === "meeting" ? "meeting" : ""}">${esc(t.label)}</span>${pending ? '<span class="tag pending">전사 대기</span>' : ""}<span class="frow-date">${esc(fmtDay(r.started_at))}</span></span>
      <b class="frow-title">${esc(r.title || "제목 없는 기록")}</b>
      ${line ? `<span class="frow-line">${esc(line)}</span>` : ""}
    </span>
  </button>`;
}

/* ────────────────────────────────── 검색 ── */
function renderSearch() {
  const body = $("#search-body");
  const q = S.query.trim();
  $("#q-clear").hidden = !q;
  const counts = {};
  S.records.forEach((r) => { counts[r.type] = (counts[r.type] || 0) + 1; });
  $("#search-chips").innerHTML = typeChips(counts);
  $$("#search-chips .chip").forEach((c) => c.addEventListener("click", () => { S.filter = c.dataset.f; renderSearch(); }));

  if (S.searchMode === "ask") {
    if (!q) {
      body.innerHTML = `<div class="ask-box"><div class="ask-card">
        <div class="ask-q">기록에 대해 물어보세요</div>
        <div class="note">예: “지난 회의에서 결정된 일정이 뭐였지?”, “울진 출장 관련해서 뭐라고 했어?”<br>
        ${hasGemini() ? "Gemini가 검색된 근거 문장만으로 답합니다." : "Gemini API 키를 설정하면 근거 문장을 모아 답변까지 만들어 줍니다. 지금은 근거 문장만 보여 줍니다."}</div>
      </div></div>`;
      return;
    }
    return;
  }

  if (!q) {
    const list = S.filter === "all" ? S.records : S.records.filter((r) => r.type === S.filter);
    if (!list.length) {
      body.innerHTML = `<div class="empty"><h3>아직 기록이 없습니다</h3><p>타임라인에서 녹음을 시작하거나,<br>아이폰 음성 메모를 <b>${esc(CONFIG.rootFolder)}</b> 폴더에 올려 보세요.</p></div>`;
      return;
    }
    const kw = keywords(S.index, 8);
    body.innerHTML = `<div class="search-hint">최근 기록 ${list.length}건 · 요약</div>
      <div class="feed">${list.slice(0, 40).map(feedRowHTML).join("")}</div>
      ${kw.length ? `<div class="chips" style="flex-wrap:wrap;padding:16px 12px 0">${kw.map((k) => `<button class="chip" data-kw="${esc(k)}">${esc(k)}</button>`).join("")}</div>` : ""}`;
    $$("#search-body [data-kw]").forEach((b) => b.addEventListener("click", () => {
      S.query = b.dataset.kw; $("#q").value = S.query; renderSearch();
    }));
    $$("#search-body .frow").forEach((b) => b.addEventListener("click", () => {
      const rec = S.records.find((r) => r.id === b.dataset.id);
      if (rec) openDetail(rec);
    }));
    return;
  }

  const hits = doSearch(S.index, q, { type: S.filter, limit: 60 });
  if (!hits.length) {
    body.innerHTML = `<div class="empty"><h3>“${esc(q)}” 검색 결과가 없습니다</h3><p>다른 낱말로 찾아보거나,<br>AI에게 묻기로 물어보세요.</p></div>`;
    return;
  }

  let html = `<div class="search-hint">문장 ${hits.filter((h) => h.kind === "seg").length}건 · 요약 ${hits.filter((h) => h.kind !== "seg").length}건</div>`;
  for (const h of hits) {
    const t = TYPES[h.rec.type] || TYPES.etc;
    const where = h.kind === "seg"
      ? `${esc(fmtTime(h.rec.started_at))} · ${h.t != null ? fmtClock(h.t) + " · " : ""}${esc(h.speaker || "")}`
      : (h.kind === "action" ? "액션 아이템" : h.kind === "decision" ? "결정" : h.kind === "oneliner" ? "한 줄 요약" : "요약");
    html += `<button class="hit" data-rid="${esc(h.rec.id)}" data-t="${h.t != null ? h.t : ""}">
      <div class="hit-meta"><span class="tag ${h.rec.type === "meeting" ? "meeting" : ""}">${esc(t.label)}</span><span>${esc(fmtDay(h.rec.started_at))}</span></div>
      <p class="hit-text">${highlight(h.text, h.tokens)}</p>
      <div class="hit-where">${esc(h.rec.title)} · ${where}</div>
    </button>`;
  }
  body.innerHTML = html;
  $$("#search-body .hit").forEach((b) => b.addEventListener("click", () => {
    const rec = S.records.find((r) => r.id === b.dataset.rid);
    if (rec) openDetail(rec, { seek: b.dataset.t ? Number(b.dataset.t) : null, query: q });
  }));
}

async function runAsk() {
  const q = S.query.trim();
  if (!q) return;
  await askInto($("#search-body"), q);
}

/* 질문 → 근거 → (Gemini 키가 있으면) 답변. 활동 탭과 에이전트 탭이 같은 함수를 쓴다. */
async function askInto(body, q) {
  if (!body) return;
  const hits = evidence(S.index, q, 10);
  if (!hits.length) {
    body.innerHTML = `<div class="empty"><h3>관련 기록을 찾지 못했습니다</h3><p>질문에 나온 낱말로 검색되는 문장이 없습니다.</p></div>`;
    return;
  }
  const srcHTML = `<div class="ask-src"><h4>근거</h4>${hits.map((h, i) => `<button class="src" data-rid="${esc(h.rec.id)}" data-t="${h.t != null ? h.t : ""}">
      <b>[${i + 1}]</b> ${esc(h.text.length > 70 ? h.text.slice(0, 70) + "…" : h.text)} <span>· ${esc(fmtDay(h.rec.started_at))}${h.t != null ? " " + fmtClock(h.t) : ""}</span></button>`).join("")}</div>`;

  if (!hasGemini()) {
    body.innerHTML = `<div class="ask-box"><div class="ask-card">
      <div class="ask-q">${esc(q)}</div>
      <div class="ask-a" style="color:var(--muted)">설정에서 Gemini API 키를 넣으면 이 근거들로 답변을 만들어 드립니다. 지금은 가장 관련 있는 문장을 모았습니다.</div>
      ${srcHTML}
    </div></div>`;
    bindAskSources(body);
    return;
  }

  body.innerHTML = `<div class="ask-box"><div class="ask-card"><div class="ask-q">${esc(q)}</div>
    <div class="loading"><span class="spinner dark"></span></div></div></div>`;
  try {
    const { answer } = await askGemini(q, hits);
    body.innerHTML = `<div class="ask-box"><div class="ask-card">
      <div class="ask-q">${esc(q)}</div>
      <div class="ask-a">${esc(answer)}</div>
      ${srcHTML}</div></div>`;
  } catch (e) {
    body.innerHTML = `<div class="ask-box"><div class="ask-card">
      <div class="ask-q">${esc(q)}</div>
      <div class="ask-a" style="color:var(--muted)">답변을 만들지 못했습니다: ${esc(e.message || "오류")}</div>
      ${srcHTML}</div></div>`;
  }
  bindAskSources(body);
}

function bindAskSources(root = document) {
  $$(".src", root).forEach((b) => b.addEventListener("click", () => {
    const rec = S.records.find((r) => r.id === b.dataset.rid);
    if (rec) openDetail(rec, { seek: b.dataset.t ? Number(b.dataset.t) : null });
  }));
}

/* ────────────────────────────────── 인물 ── */
function speakerIndex() {
  const map = new Map();
  const touch = (name) => {
    let p = map.get(name);
    if (!p) { p = { name, records: new Set(), segs: 0, last: 0, lines: [] }; map.set(name, p); }
    return p;
  };
  /* v1.8: "화자 1" 같은 라벨은 사람이 아니다. 이름을 붙인 화자만 인물로 모은다.
     (그러지 않으면 모든 녹음의 '화자 1' 이 한 사람으로 섮여 인물 탭이 망가진다) */
  const generic = (n) => /^화자\s*\d*$/.test(String(n || "").trim()) || /^speaker\s*\d+$/i.test(String(n || "").trim());
  for (const r of S.records) {
    const sp = r.speakers || [];
    const ts = new Date(r.started_at).getTime() || 0;
    const seen = new Set();
    /* 이 기록에서 '제안'으로만 나온 이름 — 확정 목록(sp)에 있어도 사람으로 세지 않는다 */
    const autoOnly = new Set((r.segments || []).filter((s) => s.speakerAuto && s.speaker).map((s) => s.speaker));
    for (const s of r.segments || []) {
      const name = s.speaker || (sp.length === 1 ? sp[0] : "");
      if (!name || generic(name)) continue;
      /* v1.8.5: 목소리 색인이 '제안'한 이름은 확정된 사람으로 세지 않는다(클로드 검토 U6) */
      if (s.speakerAuto) continue;
      const p = touch(name);
      p.records.add(r.id);
      p.segs += 1;
      p.last = Math.max(p.last, ts);
      p.lines.push({ rec: r, t: s.start, text: s.text });
      seen.add(name);
    }
    for (const name of sp) {
      if (seen.has(name) || generic(name)) continue;
      if (autoOnly.has(name)) continue;
      const p = touch(name);
      p.records.add(r.id);
      p.last = Math.max(p.last, ts);
    }
  }
  return [...map.values()].sort((a, b) => b.last - a.last || b.segs - a.segs);
}

function initialOf(name = "") {
  const s = String(name).trim();
  if (!s) return "?";
  if (/^[A-Za-z]/.test(s)) return s.slice(0, 2).toUpperCase();
  return s.slice(0, 1);
}

function voiceRowOfName(name = "") {
  const view = voiceStatusView(S.voice.status);
  return view.rows.find((r) => normName(r.name) === normName(name)) || null;
}

function voicePanelHtml(row) {
  if (!row) return "";
  const crit = row.criteria || {};
  const totalMax = Math.max(1, Number(crit.total_sec) || 30);
  const recMax = Math.max(1, Number(crit.records) || 2);
  const pct = row.ready ? 100 : Math.max(0, Math.min(99, Math.round(Math.min(row.totalSec / totalMax, row.records / recMax) * 100)));
  return `<div class="voice-box ${row.ready ? "ok" : "need"}">
    <div class="vb-head"><b>${row.ready ? "자동 호명 준비됨" : "목소리 색인 표본 부족"}</b><span>${esc(voiceNeedText(row))}</span></div>
    <div class="vb-bar"><i style="width:${pct}%"></i></div>
    <div class="vb-num">${esc(voiceProgressText(row))}</div>
    <p class="note">${row.ready
      ? "다음 녹음부터 닮은 목소리에 이 이름이 자동으로 붙습니다."
      : "아래 최근 기록 하나를 열어 이 사람이 말한 문장(또는 화자)을 이름으로 지정하면 표본이 쌓입니다. 한 녹음에서 10초 이상 말하면 그 기록이 표본 1개가 됩니다."}</p>
  </div>`;
}

function voiceCandidateRecords(name) {
  const nm = normName(name);
  const used = (rec) => (rec.speakers || []).some((s) => normName(s) === nm) ||
    (rec.segments || []).some((s) => normName(s.speaker) === nm);
  return S.records.filter((r) => (r.segments || []).length && !used(r)).slice(0, 5);
}

function recordPickHtml(recs, name) {
  if (!recs.length) return `<p class="note">열 수 있는 다른 기록이 아직 없습니다.</p>`;
  return `<div class="vpick-list">${recs.map((rec) => `<button class="vpick" data-rid="${esc(rec.id)}">
    <span class="vp-main"><b>${esc(rec.title || "제목 없는 기록")}</b><span>${esc(fmtDay(rec.started_at))} · ${esc(fmtTime(rec.started_at))} · ${esc(fmtDuration(rec.duration_sec || 0))}</span></span>
    <span class="vp-go">화자 지정 →</span>
  </button>`).join("")}</div>`;
}

function renderPeople() {
  const list = $("#people-list");
  const sum = $("#people-sum");
  const voiceEl = $("#people-voice");
  if (!list) return;
  const people = speakerIndex();
  const view = voiceStatusView(S.voice.status);
  const unknown = S.records.filter((r) => !(r.speakers || []).length && (r.segments || []).length).length;
  if (sum) sum.innerHTML = `<span><b>${people.length}</b>명의 화자</span><span><b>${S.records.length}</b>개 기록</span>${unknown ? `<span><b>${unknown}</b>건 화자 미확인</span>` : ""}`;
  if (voiceEl) {
    if (S.mode !== "live" || !view.hasData) {
      voiceEl.innerHTML = "";
    } else {
      voiceEl.innerHTML = `<section class="voice-card" id="voice-card">
        <div class="vc-head"><b>목소리 색인</b><span>${view.need.length ? `표본 부족 ${view.need.length}명` : "모두 준비됨"}</span></div>
        <p class="vc-desc">녹음 <b>2개 · 합계 30초</b>(한 녹음 10초 이상)를 넘으면 다음부터 이름이 자동으로 붙습니다.</p>
        <div class="vneed-list">${view.need.length ? view.need.map((r) => `<button class="vneed" data-vname="${esc(r.name)}">
          <span class="vn-main"><b>${esc(r.name)}</b><span>${esc(voiceProgressText(r))}</span></span>
          <span class="vn-gap">${esc(voiceNeedText(r))}</span>
        </button>`).join("") : `<p class="note">${view.rows.length}명 모두 자동 호명 준비가 됐습니다.</p>`}</div>
      </section>`;
      bindVoiceNeedButtons(voiceEl);
    }
  }
  if (!people.length) {
    list.innerHTML = `<div class="empty"><h3>아직 확인된 화자가 없습니다</h3><p>전사가 끝난 기록에서 화자 이름이 잡히면<br>여기에 사람별로 모입니다.</p></div>`;
    return;
  }
  list.innerHTML = people.map((p) => {
    const vr = view.rows.find((r) => normName(r.name) === normName(p.name));
    const vb = vr && !vr.ready ? `<span class="vbadge">${esc(voiceNeedText(vr))}</span>` : vr?.ready ? `<span class="vbadge ok">색인 준비</span>` : "";
    return `<button class="person" data-name="${esc(p.name)}">
    <span class="avatar">${esc(initialOf(p.name))}</span>
    <span class="p-main"><b>${esc(p.name)}</b><span>기록 ${p.records.size} · 문장 ${p.segs}${p.last ? ` · 최근 ${esc(fmtDay(new Date(p.last).toISOString()))}` : ""}</span>${vb}</span>
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="m9 6 6 6-6 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </button>`;
  }).join("");
  $$("#people-list .person").forEach((b) => b.addEventListener("click", () => openPerson(b.dataset.name)));
}

function openVoicePerson(name) {
  const row = voiceRowOfName(name);
  const p = speakerIndex().find((x) => x.name === name) || speakerIndex().find((x) => normName(x.name) === normName(name));
  if (p) return openPerson(p.name, row);
  const recs = voiceCandidateRecords(name).slice(0, 6);
  const sheet = openSheet({
    title: name,
    sub: `<span>목소리 색인 표본 ${esc(voiceProgressText(row))}</span>`,
    body: `<div style="padding:4px 2px 0">
      ${voicePanelHtml(row)}
      <h3 style="font-size:13px;margin:14px 0 6px;color:var(--ink-2)">최근 기록에서 화자 지정하기</h3>
      ${recordPickHtml(recs, name)}
    </div>`,
    tall: true,
  });
  $$(".vpick", sheet).forEach((b) => b.addEventListener("click", () => {
    const rec = S.records.find((r) => r.id === b.dataset.rid);
    if (rec) openDetail(rec);
  }));
}

function openPerson(name, voiceRow = null) {
  const people = speakerIndex();
  const p = people.find((x) => x.name === name);
  if (!p) return openVoicePerson(name);
  const vr = voiceRow || voiceRowOfName(name);
  const byRec = new Map();
  for (const l of p.lines) {
    if (!byRec.has(l.rec.id)) byRec.set(l.rec.id, { rec: l.rec, lines: [] });
    byRec.get(l.rec.id).lines.push(l);
  }
  for (const rid of p.records) {
    if (byRec.has(rid)) continue;
    const rec = S.records.find((r) => r.id === rid);
    if (rec) byRec.set(rid, { rec, lines: [] });
  }
  const rows = [...byRec.values()]
    .sort((a, b) => new Date(b.rec.started_at) - new Date(a.rec.started_at))
    .map(({ rec, lines }) => `<section class="detail-sec">
      <h3>${esc(fmtDay(rec.started_at))} · ${esc(fmtTime(rec.started_at))} · ${esc(fmtDuration(rec.duration_sec || 0))}</h3>
      <button class="p-line" data-rid="${esc(rec.id)}" style="width:100%;text-align:left;border:0;background:none;padding:6px 0">
        <span style="font-size:13.5px;color:var(--ink);font-weight:600">${esc(rec.title || "제목 없는 기록")}</span>
        ${lines.slice(0, 3).map((l) => `<span style="display:block;font-size:10.5px;color:var(--muted-2);margin-top:4px">${fmtClock(l.t || 0)}</span><span style="display:block;font-size:13px;line-height:1.55;color:var(--ink-2)">${esc(l.text)}</span>`).join("")}
        ${lines.length > 3 ? `<span style="display:block;font-size:11px;color:var(--muted-2);margin-top:6px">외 ${lines.length - 3}문장</span>` : ""}
      </button>
    </section>`).join("");
  const more = vr && !vr.ready ? voiceCandidateRecords(name) : [];
  const sheet = openSheet({
    title: name,
    sub: `<span>기록 ${p.records.size} · 문장 ${p.segs}</span>`,
    body: `<div style="padding:4px 2px 0">
      ${voicePanelHtml(vr)}
      ${rows || `<div class="empty"><h3>문장이 아직 없습니다</h3><p>이 기록은 전사 대기 중입니다.</p></div>`}
      ${more.length ? `<section class="detail-sec"><h3>표본 더하기 · 최근 기록</h3>
        <p class="note" style="margin:0 0 8px">다른 녹음을 열어 이 사람의 문장 화자를 지정하면 표본이 하나 늘어납니다.</p>
        ${recordPickHtml(more, name)}</section>` : ""}
    </div>`,
    tall: true,
  });
  $$(".p-line", sheet).forEach((b) => b.addEventListener("click", () => {
    const rec = S.records.find((r) => r.id === b.dataset.rid);
    if (rec) openDetail(rec);
  }));
  $$(".vpick", sheet).forEach((b) => b.addEventListener("click", () => {
    const rec = S.records.find((r) => r.id === b.dataset.rid);
    if (rec) openDetail(rec);
  }));
}

/* ────────────────────────────────── 에이전트 ── */
function renderAgent() {
  const badge = $("#agent-badge");
  if (badge) badge.textContent = hasGemini() ? "Gemini 연결됨" : "Gemini 키 없음";
  const hint = $("#agent-hint");
  if (hint) hint.textContent = hasGemini()
    ? "근거가 된 문장과 함께 답합니다."
    : "지금은 근거 문장만 모아 보여 줍니다 · 설정에서 Gemini 키를 넣으면 답변까지 만듭니다.";
}

/* ────────────────────────────────── 메뉴 · 날짜 고르기 ── */
function openMenuSheet() {
  const email = S.mode === "live" ? (localStorage.getItem("hemory.email") || "") : "";
  const dayN = recordsOnDay(S.day).length;
  const sheet = openSheet({
    title: "메뉴",
    sub: `<span>${esc(fmtDay(S.day + "T00:00:00"))}</span><span>기록 ${dayN}건</span>${S.mode === "demo" ? "<span>데모</span>" : ""}`,
    body: `<div style="padding:4px 16px 8px">
      ${email ? `<div class="srow"><span class="k">계정</span><span class="v">${esc(email)}</span></div>` : ""}
      <button class="btn btn-line btn-block" id="menu-settings">설정 열기</button>
      <button class="btn btn-line btn-block" id="menu-select">${S.sel.on ? "선택 끝내기" : "선택해서 삭제"}</button>
      <button class="btn btn-line btn-block" id="menu-sync">지금 동기화</button>
      <button class="btn btn-line btn-block" id="menu-today">오늘로 이동</button>
      <button class="btn btn-ghost btn-block" id="menu-date">다른 날짜 고르기</button>
      <p class="note">뒤집어 녹음 상태는 타임라인 아래 칩에서 바로 확인할 수 있습니다.</p>
    </div>`,
  });
  $("#menu-settings", sheet).addEventListener("click", () => { closeSheet(); setTab("settings"); });
  $("#menu-select", sheet).addEventListener("click", () => { closeSheet(); setSelectMode(!S.sel.on); });
  $("#menu-sync", sheet).addEventListener("click", () => { closeSheet(); syncNow({ manual: true }); });
  $("#menu-today", sheet).addEventListener("click", () => { closeSheet(); gotoToday(); });
  $("#menu-date", sheet).addEventListener("click", () => { closeSheet(); openDayPicker(); });
}

function gotoToday() {
  S.day = dateKeyOf(new Date());
  renderTimeline();
}

function openDayPicker() {
  let [yy, mm] = String(S.day).split("-").map(Number);
  const sheet = openSheet({ title: "날짜 고르기", body: `<div id="cal-wrap" style="padding:6px 12px 0"></div>` });
  const wrap = $("#cal-wrap", sheet);
  const draw = () => {
    const first = new Date(yy, mm - 1, 1);
    const startDow = first.getDay();
    const daysInMonth = new Date(yy, mm, 0).getDate();
    const today = dateKeyOf(new Date());
    let cells = "";
    for (let i = 0; i < startDow; i++) cells += `<span></span>`;
    for (let d = 1; d <= daysInMonth; d++) {
      const key = `${yy}-${String(mm).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const n = recordsOnDay(key).length;
      cells += `<button class="cal-day ${key === S.day ? "on" : ""} ${key === today ? "today" : ""}" data-day="${key}">${d}${n ? `<i></i>` : ""}</button>`;
    }
    wrap.innerHTML = `<div class="cal-head">
        <button id="cal-prev" aria-label="이전 달">‹</button>
        <b>${yy}년 ${mm}월</b>
        <button id="cal-next" aria-label="다음 달">›</button>
      </div>
      <div class="cal-grid">${["일", "월", "화", "수", "목", "금", "토"].map((d) => `<span class="cal-dow">${d}</span>`).join("")}${cells}</div>
      <p class="note" style="padding:0 6px 6px">점이 있는 날에 기록이 있습니다.</p>`;
    $("#cal-prev", wrap).addEventListener("click", () => { mm--; if (mm < 1) { mm = 12; yy--; } draw(); });
    $("#cal-next", wrap).addEventListener("click", () => { mm++; if (mm > 12) { mm = 1; yy++; } draw(); });
    $$(".cal-day", wrap).forEach((b) => b.addEventListener("click", () => {
      S.day = b.dataset.day;
      closeSheet();
      renderTimeline();
    }));
  };
  draw();
}

/* ────────────────────────────────── 상세 ── */
function openDetail(rec, opts = {}) {
  closeSheet(true);
  const t = TYPES[rec.type] || TYPES.etc;
  const sum = rec.summary || {};
  const metaBits = [fmtDay(rec.started_at), fmtTime(rec.started_at)];
  if (rec.duration_sec) metaBits.push(fmtDuration(rec.duration_sec));
  if ((rec.speakers || []).length) metaBits.push(rec.speakers.join(", "));
  if (rec.source === "iphone") metaBits.push("아이폰 음성메모");

  const sec = (title, inner) => `<section class="detail-sec"><h3>${title}</h3>${inner}</section>`;
  const bullets = (arr) => arr?.length ? `<ul class="bullets">${arr.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>` : "";

  let bodyHTML = "";
  const place = placeLabelOf(rec.location);
  const placeHref = rec.location ? mapUrlFor(rec.location) : "";
  if (rec.status !== "pending" && S.mode === "live" && !rec.demo) {
    bodyHTML += sec("유형", `<div class="chips type-picks" style="padding:0;flex-wrap:wrap">${Object.entries(TYPES).map(([k, v]) => `<button class="chip ${rec.type === k ? "on" : ""}" data-type="${k}" aria-pressed="${rec.type === k}">${v.label}</button>`).join("")}</div>
      <p class="note" style="margin-top:8px">${rec.typeLocked ? "🔒 직접 고른 유형입니다 · 자동 분류에서 바꾸지 않습니다" : "화자·주제에 따라 자동으로 정해집니다. 직접 고르면 이 녹음은 고정됩니다."}</p>
      ${rec.typeLocked ? '<button class="btn btn-ghost btn-block" id="btn-type-unlock" style="margin-top:8px">자동 분류로 되돌리기</button>' : ""}`);
  }
  if (place) {
    bodyHTML += sec("위치", `<a class="loc-link" href="${esc(placeHref)}" target="_blank" rel="noopener">📍 ${esc(place)} <span style="color:var(--muted);font-weight:400">· 지도에서 열기</span></a>`);
  }
  if (rec.status === "pending") {
    bodyHTML += sec("전사 대기", `<p class="oneline" style="font-size:15px;color:var(--muted)">${esc(rec.folderName === CONFIG.inboxFolder ? "아이폰에서 올린 파일입니다. 맥이 전사하면 요약과 전사문이 채워집니다." : "맥 전사 대기 중입니다. 전사가 끝나면 이 화면에 요약과 문장이 표시됩니다.")}</p>
      ${hasGemini() ? `<button class="btn btn-line btn-block" id="btn-quick-transcribe" style="margin-top:14px">지금 이 기기에서 전사하기</button>` : ""}`);
  }

  /* v2.1.0 — 즉시 미리보기(로컬 0원 · 베타): 설정에서 켰을 때만 상세 화면에 버튼이 보인다(기본 꺼짐=옵트인).
     모델은 버튼을 눌렀을 때만 on-demand 로 내려받고, 초안은 저장하지 않는다(비파괴). */
  if (localSettings().tinyPreview === true) {
    const canTiny = S.mode === "live" && !!rec.audioId;
    bodyHTML += sec("즉시 미리보기", `
      <p class="note" style="margin:0 0 8px">이 기기(WebAssembly)에서 곧바로 <b>초안</b>을 뽑습니다. 처음 한 번만 ${fmtMiB(TINYASR.totalBytes)} 모델을 내려받아 기기에 캐시하고, 소리는 어디로도 보내지 않습니다. 초안은 저장되지 않습니다 — 최종 전사·요약은 맥이 합니다.</p>
      <button class="btn btn-line btn-block" id="btn-tiny-preview" ${canTiny ? "" : "disabled"}>이 녹음을 기기에서 미리 전사</button>
      ${canTiny ? "" : '<p class="note" style="margin:8px 0 0">이 기록에는 오디오가 없어 미리 전사할 수 없습니다(데모).</p>'}
      <div id="tiny-state" class="note" hidden style="margin-top:8px"></div>
      <div id="tiny-out" hidden style="margin-top:10px">
        <div class="note" id="tiny-meta" style="margin-bottom:6px"></div>
        <div id="tiny-text" style="white-space:pre-wrap;font-size:14.5px;line-height:1.65"></div>
      </div>`);
  }

  if (sum.one_line) bodyHTML += sec("요약", `<p class="oneline">${esc(spkText(rec, sum.one_line))}</p>`);
  if (sum.agenda?.length) bodyHTML += sec("안건", bullets(sum.agenda.map((x) => spkText(rec, x))));
  if (sum.decisions?.length) bodyHTML += sec("결정", bullets(sum.decisions.map((x) => spkText(rec, x))));
  if (sum.actions?.length) {
    bodyHTML += sec("액션 아이템", `<ul class="bullets actions">${sum.actions.map((a) => `<li>${a.owner ? `<span class="own">${esc(spkText(rec, a.owner))}</span>` : ""}<span>${esc(spkText(rec, a.task || ""))}${a.due ? ` <span style="color:var(--muted)">· ${esc(a.due)}</span>` : ""}</span></li>`).join("")}</ul>`);
  }
  if (sum.bullets?.length) bodyHTML += sec(sum.agenda?.length || sum.decisions?.length ? "그 밖의 내용" : "핵심", bullets(sum.bullets.map((x) => spkText(rec, x))));
  if (sum.keywords?.length) bodyHTML += sec("키워드", `<div class="chips" style="padding:0;flex-wrap:wrap">${sum.keywords.map((k) => `<button class="chip" data-kw="${esc(k)}">${esc(k)}</button>`).join("")}</div>`);

  /* ── 화자 — 이름 붙이기/바꾸기 (v1.8) ── */
  if (rec.status !== "pending" && (rec.segments?.length || rec.speakerLabels?.length)) {
    const rows = (rec.speakerLabels?.length ? rec.speakerLabels : speakerRows(rec.segments || [], [], rec.speakerNames || {}));
    if (rows.length) {
      bodyHTML += sec("화자", `<div class="spk-list">${rows.map((r) => {
        const label = r.label || "";
        const shown = r.name || (label || "화자 미확인");
        return `<div class="spk-item">
          <button class="spk-row" data-label="${esc(label)}">
            <span class="spk-av">${esc(r.name ? initialOf(r.name) : "?")}</span>
            <span class="spk-main"><b>${esc(shown)}</b><span>${r.count ? `문장 ${r.count}개` : "이 기록의 화자"}${r.name && label ? ` · ${esc(label)}` : label ? "" : " · 이름 없음"}</span></span>
            <span class="spk-edit">${r.name ? "바꾸기" : "이름 붙이기"}</span>
          </button>
          <button class="spk-play" type="button" data-vp-play="${esc(label)}" aria-label="${esc(shown)} 대표 목소리 듣기" aria-pressed="false" title="대표 목소리 듣기">${VP_PLAY_ICON}</button>
        </div>`;
      }).join("")}</div>
      <p class="note" style="margin-top:8px">▶ 로 목소리를 먼저 들어보고, 이름을 붙이면 타임라인 카드 · 전사 · 인물 탭에 함께 반영되고 드라이브 JSON에도 남습니다.</p>`);
    }
  }

  if (rec.segments?.length) {
    const lastStart = Number(rec.segments[rec.segments.length - 1]?.start) || 0;
    const long = (rec.duration_sec || 0) > SEGMENT_SEC || lastStart > SEGMENT_SEC;
    const blocks = long ? groupTranscript(rec.segments) : [{ label: "", segments: rec.segments }];
    const trHTML = blocks.map((b) => `${b.label ? `<div class="tr-head">${esc(b.label)}</div>` : ""}${
      b.segments.map((s) => `<button class="tr" data-t="${s.start}" data-i="${s.i}">
        <span class="tr-t">${fmtClock(s.start)}</span>
        <span class="tr-body"><span class="tr-sp tr-spk${s.speaker ? "" : " empty"}${s.speakerPinned ? " pin" : ""}" role="button" tabindex="0" data-spk="${esc(s.i)}" data-label="${esc(s.speakerLabel || "")}" data-line="${esc(s.start)}" title="이 문장의 화자 지정">${esc(s.speaker || "+ 화자")}</span>${esc(s.text)}</span>
      </button>`).join("")}`).join("");
    bodyHTML += `<section class="detail-sec" style="padding-bottom:4px"><h3>전사 ${rec.segments.length}문장${long ? " · 30분 단위" : ""}</h3><div class="tr-hint">문장을 누르면 그 지점부터 재생됩니다.</div></section>
      <div class="transcript" id="transcript">${trHTML}</div>`;
  }

  if (rec.webViewLink) {
    bodyHTML += `<section class="detail-sec"><a href="${esc(rec.webViewLink)}" target="_blank" rel="noopener" style="font-size:12.5px;color:var(--muted);text-decoration:underline;text-underline-offset:3px">드라이브에서 원본 열기</a></section>`;
  }

  if (S.mode === "live" && !rec.demo) {
    bodyHTML += `<section class="detail-sec"><button class="link-danger" id="btn-del-one">이 녹음 삭제</button></section>`;
  }

  const hasAudio = !!rec.audioId && S.mode === "live";
  const foot = rec.segments?.length || hasAudio
    ? `<div class="player" id="player">
        <button class="pl-btn" id="pl-toggle" aria-label="재생">▶</button>
        <button class="pl-btn small" id="pl-back" aria-label="15초 뒤로">−15</button>
        <div class="pl-mid">
          <div class="pl-title" id="pl-title">${esc(rec.title)}</div>
          <div class="pl-bar"><i id="pl-fill"></i></div>
          <div class="pl-time"><span id="pl-cur">00:00</span><span id="pl-dur">${fmtClock(rec.duration_sec || 0)}</span></div>
        </div>
        <button class="pl-btn small" id="pl-fwd" aria-label="15초 앞으로">+15</button>
        <button class="pl-btn small" id="pl-rate" aria-label="재생 속도">1×</button>
      </div>
      <div class="pl-status" id="pl-status" hidden></div>
      ${hasAudio ? "" : '<div style="font-size:11px;color:var(--muted-2);margin-top:8px">데모 · 오디오 파일이 없습니다</div>'}`
    : "";

  const sheet = openSheet({
    title: rec.title,
    sub: `<span>${esc(metaBits.join(" · "))}</span>${place ? `<a class="loc-badge" href="${esc(placeHref)}" target="_blank" rel="noopener">📍 ${esc(place)}</a>` : ""}<span class="tag ${rec.type === "meeting" ? "meeting" : ""}" style="margin-left:auto">${esc(t.label)}${rec.typeLocked ? " 🔒" : ""}</span>`,
    body: bodyHTML,
    foot,
    tall: true,
  });

  /* v2.0.0 — 유형 수동 변경(칩). 바꾸면 type_locked=true 로 고정되어 자동 분류가 덮지 않는다. */
  $$("[data-type]", sheet).forEach((b) => b.addEventListener("click", async () => {
    const next = b.dataset.type;
    if (!TYPES[next]) return;
    if (rec.type === next && rec.typeLocked) return;
    await setRecordType(rec, next, { locked: true });
    openDetail(rec);
  }));
  $("#btn-type-unlock", sheet)?.addEventListener("click", async () => {
    const next = reclassifyRecord(rec, localSettings().typeRules || {}, "");
    await setRecordType(rec, TYPES[next] ? next : rec.type, { locked: false, reclassified: true });
    openDetail(rec);
  });

  // 키워드 → 검색 이동
  $$("[data-kw]", sheet).forEach((b) => b.addEventListener("click", () => {
    S.query = b.dataset.kw; $("#q").value = S.query; S.searchMode = "search";
    $$("#search-mode button").forEach((x) => x.classList.toggle("on", x.dataset.mode === "search"));
    closeSheet(); setTab("search"); renderSearch();
  }));

  $("#btn-del-one", sheet)?.addEventListener("click", () => confirmDeleteRecords([rec]));

  /* 화자 이름 편집 — 라벨(또는 '화자 미확인') 하나를 골라 이름을 붙인다 */
  $$(".spk-row", sheet).forEach((b) => b.addEventListener("click", () => openSpeakerNameSheet(rec, b.dataset.label || "")));
  /* ▶ — 이름 시트를 열지 않고 그 화자의 대표 문장을 바로 재생 */
  $$(".spk-play", sheet).forEach((b) => b.addEventListener("click", (e) => {
    e.preventDefault(); e.stopPropagation();
    playLabelPreview(rec, b.dataset.vpPlay || "", b);
  }));
  /* 전사 문장의 화자 배지를 탭하면 그 문장만 지정/변경 (다자 대화를 문장마다 나눌 때) */
  $$(".tr-spk", sheet).forEach((el) => {
    const open = (e) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      openSpeakerNameSheet(rec, el.dataset.label || "", {
        segIndex: Number(el.dataset.spk),
        segStart: Number.isFinite(Number(el.dataset.line)) ? Number(el.dataset.line) : null,
      });
    };
    el.addEventListener("click", open);
    el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") open(e); });
  });

  if (rec.status === "pending" && $("#btn-quick-transcribe")) {
    $("#btn-quick-transcribe").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true; btn.textContent = "전사 중…";
      try {
        const blob = await fetchAudioBlob(rec.audioId);
        const data = await geminiTranscribe(blob, { hint: "짧은 개인 메모" });
        await uploadTranscriptForExisting(rec, data, blob);
        toast("전사했습니다");
        closeSheet(); await syncNow();
      } catch (err) {
        toast(err.message || "전사하지 못했습니다");
        btn.disabled = false; btn.textContent = "지금 이 기기에서 전사하기";
      }
    });
  }

  if ($("#btn-tiny-preview", sheet)) wireTinyPreview(sheet, rec);

  setupPlayer(rec, opts);
}

/* v2.1.0 — 즉시 미리보기(로컬 0원 · 베타) 버튼 처리.
   드라이브에서 오디오를 이 기기로 받아(fetchAudioBlob) WASM(TinyASR 단일 스레드)으로 초안만 뽑는다.
   드라이브 업로드·전사 JSON 덮어쓰기 없음 — 미리보기 텍스트는 시트 안에만 보이고 저장하지 않는다. */
function wireTinyPreview(sheet, rec) {
  const btn = $("#btn-tiny-preview", sheet);
  const stateEl = $("#tiny-state", sheet), outEl = $("#tiny-out", sheet), metaEl = $("#tiny-meta", sheet), textEl = $("#tiny-text", sheet);
  const setState = (msg) => { if (!stateEl) return; stateEl.hidden = !msg; stateEl.textContent = msg || ""; };
  btn?.addEventListener("click", async () => {
    if (btn.dataset.busy === "1") return;
    if (S.mode !== "live" || !rec.audioId) { toast("이 기록에는 오디오가 없습니다"); return; }
    btn.dataset.busy = "1"; btn.disabled = true; btn.textContent = "미리 전사 중…";
    outEl.hidden = true; setState("준비 중…");
    try {
      const blob = await fetchAudioBlob(rec.audioId);
      const r = await tinyPreview(blob, {
        onStatus: (s) => setState(s),
        onProgress: (a, b) => { if (b > 1) setState(`${Math.round((a / b) * 100)}% (${fmtMiB(a)} / ${fmtMiB(b)})`); },
      });
      metaEl.textContent = `초안 · 오디오 ${Math.round(r.meta.audioSec)}초${r.meta.truncated ? ` 중 앞 ${Math.round(r.meta.usedSec)}초만` : ""} · ${r.meta.sec}초 걸림${r.meta.speedup ? ` (${r.meta.speedup}×)` : ""} · 문장 ${r.meta.sentences} · 글자 ${r.meta.chars} · beam ${r.meta.beam}+문단 · 기기 안에서만 처리 · 저장 안 됨`;
      textEl.textContent = r.text || "(인식된 말이 없습니다)";
      outEl.hidden = false; setState("");
      if (!r.text) toast("초안에 인식된 말이 없습니다");
    } catch (e) {
      console.warn("tiny preview failed", e);
      setState("미리보기 실패: " + (e.message || "오류"));
    } finally { btn.disabled = false; btn.dataset.busy = ""; btn.textContent = "다시 미리 전사"; }
  });
}

/* ── 화자 이름 지정 (v1.8) ─────────────────────────────────
   전사 JSON 의 라벨(화자 1·화자 2·빈 값)은 그대로 두고, 라벨→이름 표만 따로 저장한다.
   그래야 이름을 다시 바꿀 수 있고, 다른 기기·드라이브 JSON 에서도 같은 이름이 보인다. */
/* 화자 이름 시트 — 두 가지 모드
   ① 라벨 모드(segIndex 없음): '화자 1' 전체, 또는 '화자 미확인' 전체를 한 사람으로
   ② 문장 모드(segIndex 있음): 그 문장만 지정(다자 대화를 문장마다 나눠 붙일 때) */
function openSpeakerNameSheet(rec, label, { segIndex = null, segStart = null } = {}) {
  const perSeg = segIndex != null;
  const key = label || UNKNOWN_SPEAKER;
  /* v1.8.5: 목소리 색인이 제안한 이름이 있으면 입력칸에 미리 채워 둔다 —
     사용자가 [저장]만 눌러 확정하면 그 순간 실제 이름이 되어 색인 학습 재료가 된다(클로드 검토 U5의 최소판). */
  const autoFor = (lb) => ((rec.segments || []).find((x) => x.speakerAuto && (x.speakerLabel || "") === (lb || "")) || {}).speaker || "";
  const segRow = perSeg ? ((rec.segments || []).find((x) => String(x.i) === String(segIndex)) || null) : null;
  const autoCur = perSeg ? (segRow && segRow.speakerAuto ? (segRow.speaker || "") : "") : autoFor(label);
  const cur = perSeg
    ? ((rec.segmentSpeakers || {})[String(segIndex)] || autoCur)
    : ((rec.speakerNames || {})[key] || autoCur);
  const count = (rec.speakerLabels || []).find((r) => (r.label || "") === label)?.count || 0;
  const seg = (rec.segments || []).find((x) => String(x.i) === String(segIndex));
  const segText = seg ? String(seg.text || "").slice(0, 40) : "";
  const inRecord = [...new Set((rec.segments || []).map((x) => x.speaker).filter((n) => n && !/^화자\s*\d*$/.test(n)))];
  const people = [...new Set([...inRecord, ...speakerIndex().map((p) => p.name)])].filter((n) => n && n !== cur).slice(0, 16);
  const labels = (rec.speakerLabels || []).map((r) => r.label).filter(Boolean);
  const head = perSeg
    ? `<span>${segStart != null ? fmtClock(segStart) + " · " : ""}${esc(segText)}${segText.length >= 40 ? "…" : ""}</span>`
    : `<span>${esc(label || "화자 미확인")}${count ? ` · 문장 ${count}개` : ""}${autoCur ? ` · 목소리 색인 제안 “${esc(autoCur)}”` : ""}</span><span style="margin-left:auto">${label ? "이 화자 전체" : "이 녹음 전체를 한 사람으로"}</span>`;
  const sheet = openSheet({
    title: perSeg ? "이 문장의 화자" : "화자 이름",
    sub: head,
    body: `<div class="spk-sheet">${perSeg ? `<div class="spk-mode">문장 하나만 바꿉니다 · 다른 문장은 그대로</div>` : ""}
      ${perSeg && labels.length ? `<p class="note" style="margin:2px 0 6px">이 녹음의 화자</p><div class="chips" id="spk-labels" style="padding:0;flex-wrap:wrap">${labels.map((l) => `<button class="chip" data-l="${esc(l)}"><span class="chip-play" aria-hidden="true">▶</span>${esc(speakerNameOf(l, rec.speakerNames || {}) || l)}</button>`).join("")}</div>` : ""}
      <div id="spk-voice" style="margin-top:${perSeg && labels.length ? 10 : 2}px">${voicePreviewHTML(rec, label || "", { title: perSeg ? "이 화자의 대표 목소리" : "대표 목소리" })}</div>
      <div class="field" style="margin-top:${perSeg && labels.length ? 12 : 10}px"><label>${perSeg ? "이 문장의 화자 이름" : "이름"}</label>
        <input id="spk-input" type="text" value="${esc(cur)}" placeholder="예: 김윤찬" autocomplete="off" autocapitalize="off">
      </div>
      ${people.length ? `<p class="note" style="margin:2px 0 6px">${perSeg ? "골라 붙이기" : "이미 붙인 이름"}</p><div class="chips" id="spk-people" style="padding:0;flex-wrap:wrap">${people.map((n) => `<button class="chip" data-n="${esc(n)}">${esc(n)}</button>`).join("")}</div>` : ""}
      <button class="btn btn-primary btn-block" id="spk-save" style="margin-top:14px">${perSeg ? "이 문장에 붙이기" : "저장"}</button>
      ${cur ? `<button class="btn btn-ghost btn-block" id="spk-clear" style="margin-top:8px">${perSeg ? "이 문장 지정 해제" : "이름 지우기"}</button>` : ""}
      ${perSeg && label ? `<button class="btn btn-ghost btn-block" id="spk-all" style="margin-top:8px">'${esc(speakerNameOf(label, rec.speakerNames || {}) || label)}' 문장 ${count}개 전부 바꾸기</button>` : ""}</div>`,
  });
  $$("#spk-people .chip", sheet).forEach((b) => b.addEventListener("click", () => {
    const input = $("#spk-input", sheet);
    if (input) { input.value = b.dataset.n; input.focus(); }
  }));
  $$("#spk-labels .chip", sheet).forEach((b) => b.addEventListener("click", () => {
    const input = $("#spk-input", sheet);
    if (input) input.value = speakerNameOf(b.dataset.l, rec.speakerNames || {}) || b.dataset.l;   // 키보드가 올라와 시트를 덮지 않게 포커스는 주지 않는다
    /* v1.9: 화자를 누르면 그 화자의 대표 문장을 바로 들려준다 — 듣고 나서 이름을 정할 수 있게 */
    const box = $("#spk-voice", sheet);
    if (box) {
      box.innerHTML = voicePreviewHTML(rec, b.dataset.l, { title: "이 화자의 대표 목소리" });
      wireVoicePreview(box, rec);
      const first = $(".vr-row", box);
      if (first) playVoicePreview(rec, { start: Number(first.dataset.vpStart), end: Number(first.dataset.vpEnd) }, { row: first }).catch(() => {});
    }
  }));
  wireVoicePreview(sheet, rec);
  const apply = async (name) => {
    const btn = $("#spk-save", sheet);
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>'; }
    try {
      await renameSpeaker(rec, label, name, perSeg ? segIndex : null);
      closeSheet();
      openDetail(rec, perSeg && segStart != null ? { seek: segStart } : {});
    } catch (e) {
      toast(e.message || "이름을 저장하지 못했습니다");
      if (btn) { btn.disabled = false; btn.textContent = "저장"; }
    }
  };
  $("#spk-save", sheet).addEventListener("click", () => apply(($("#spk-input", sheet)?.value || "").trim()));
  $("#spk-clear", sheet)?.addEventListener("click", () => apply(""));
  $("#spk-all", sheet)?.addEventListener("click", () => {
    const v = ($("#spk-input", sheet)?.value || "").trim();
    closeSheet();
    openSpeakerNameSheet(rec, label);
    if (v) { const inp = $("#spk-input"); if (inp) inp.value = v; }
  });
  setTimeout(() => $("#spk-input", sheet)?.focus(), 120);
}

/* 아직 드라이브 JSON 에 반영되지 않은 화자 이름을 다시 보낸다(오프라인·실패 대비) */
async function flushSpeakerNames() {
  if (S.mode !== "live") return;
  const bases = Object.keys(S.spkNames || {});
  if (!bases.length) return;
  for (const base of bases.slice(0, 5)) {
    const loc = S.spkNames[base];
    const rec = S.records.find((r) => (r.base || r.id) === base);
    if (!loc || !rec?.fileId) continue;
    const sameNames = JSON.stringify(rec.speakerNames || {}) === JSON.stringify(loc.names || {});
    const sameSegs = JSON.stringify(rec.segmentSpeakers || {}) === JSON.stringify(loc.segments || {});
    if (sameNames && sameSegs) continue;
    try {
      await pushSpeakerNames(rec, loc.names || {}, loc.segments || {}, loc.updated_at || new Date().toISOString());
    } catch { /* 다음 동기화에 다시 */ }
  }
}

async function pushSpeakerNames(rec, names, segs = null, updatedAt = new Date().toISOString(), spans = null) {
  const text = await drive.getText(rec.fileId);
  const data = JSON.parse(text);
  const segMap = segs == null ? (rec.segmentSpeakers || {}) : segs;
  data.speaker_names = names || {};
  data.speaker_names_updated_at = updatedAt;
  const spanList = spans == null ? (rec.segmentSpans || []) : spans;
  if (Object.keys(segMap || {}).length) {
    data.segment_speakers = segMap;                    // 문장별 지정(키 = 세그먼트 i)
    data.segment_speakers_updated_at = updatedAt;
    data.segment_speaker_spans = spanList;             // 재전사로 i 가 밀려도 start 로 되찾는 열쇠
  } else if (data.segment_speakers) {
    delete data.segment_speakers;
    delete data.segment_speakers_updated_at;
    delete data.segment_speaker_spans;
  }
  /* v1.8.5: 시각 기반 지정(spans)도 같이 넘긴다 — 재전사 뒤 문장 지정이 학습에서 빠지던 문제(클로드 검토 B15) */
  const mappedSegs = applySpeakerNames(rec.segments || [], names || {}, segMap || {}, spanList).segments;
  data.speakers_named = applySpeakerNames(rec.segments || [], names || {}, segMap || {}, spanList).speakers;
  /* 맥이 목소리 색인(voiceprint)을 만들 수 있게 '이름 + 오디오 구간'을 남긴다.
     한 문장만 지정해도 그 구간이 들어가므로, 다음 녹음부터 같은 목소리를 자동으로 붙일 수 있다. */
  /* 목소리 색인이 자동으로 붙인 이름(speakerAuto)은 학습에 넣지 않는다 —
     자동 추정이 색인에 다시 학습되면 틀린 이름이 스스로 강화된다(클로드 검토). */
  data.speaker_assignments = speakerAssignmentsOf(mappedSegs);
  data.speaker_assignments_updated_at = updatedAt;
  /* v2.0.0 — 화자 이름이 새로 확정되면 유형(type)을 다시 평가한다(수동 고정 type_locked 는 보존) */
  if (data.type_locked !== true && !rec.typeLocked) {
    const nt = reclassifyRecord({ ...rec, speakerNames: names || {}, segments: mappedSegs, summary: rec.summary || {} }, localSettings().typeRules || {});
    if (TYPES[nt] && nt !== data.type) { data.type = nt; data.type_reclassified_at = updatedAt; }
  }
  const res = await drive.updateText(rec.fileId, JSON.stringify(data, null, 2));
  if (res?.modifiedTime) rec.modifiedTime = res.modifiedTime;
  return res;
}

/* ── v2.0.0 유형(type) 수동 변경 · 동기화 대기열 ───────────────────────
   상세 시트의 유형 칩으로 바꾸면 type_locked=true 로 저장해 자동 분류가 덮어쓰지 않는다.
   드라이브 반영이 실패하면 기기(localStorage)에 보관했다가 다음 동기화에 다시 보낸다. */
function readTypePending() {
  try { return JSON.parse(localStorage.getItem("hemory.typePending") || "{}") || {}; } catch { return {}; }
}
function saveTypePending(q) {
  try { localStorage.setItem("hemory.typePending", JSON.stringify(q || {})); } catch {}
}

async function pushRecordType(rec, type, locked, updatedAt = new Date().toISOString()) {
  const base = rec.base || rec.id;
  const text = await drive.getText(rec.fileId);
  const data = JSON.parse(text);
  data.type = type;
  data.type_edited_at = updatedAt;
  if (locked) { data.type_locked = true; data.type_locked_at = updatedAt; }
  else { delete data.type_locked; delete data.type_locked_at; data.type_reclassified_at = updatedAt; }
  const res = await drive.updateText(rec.fileId, JSON.stringify(data, null, 2));
  if (res?.modifiedTime) rec.modifiedTime = res.modifiedTime;
  const q = readTypePending();
  if (q[base]) { delete q[base]; saveTypePending(q); }
  return res;
}

async function setRecordType(rec, type, { locked = true, reclassified = false } = {}) {
  if (!rec || !TYPES[type]) return false;
  if (rec.type === type && rec.typeLocked === !!locked) return true;
  const updatedAt = new Date().toISOString();
  rec.type = type;
  rec.typeLocked = !!locked;
  rec.typeEditedAt = updatedAt;
  reindex();
  renderTimeline();
  if (S.tab === "search") renderSearch();
  await store.putRecords([rec]).catch(() => {});
  if (S.mode !== "live" || !rec.fileId || rec.demo) return true;
  try {
    await pushRecordType(rec, type, !!locked, updatedAt);
    await store.putRecords([rec]).catch(() => {});
    toast(reclassified ? `유형을 자동 분류로 되돌렸습니다 · ${TYPES[type].label}` : `유형을 '${TYPES[type].label}'로 고정했습니다`, 2200);
    return true;
  } catch (e) {
    const q = readTypePending();
    q[rec.base || rec.id] = { type, locked: !!locked, at: updatedAt };
    saveTypePending(q);
    toast("기기에는 저장했습니다 · 연결되면 드라이브에도 반영합니다", 3400);
    return false;
  }
}

/* 아직 드라이브 JSON 에 반영되지 않은 유형 변경을 다시 보낸다 */
async function flushTypeChanges() {
  if (S.mode !== "live") return;
  const q = readTypePending();
  for (const base of Object.keys(q).slice(0, 5)) {
    const it = q[base];
    const rec = S.records.find((r) => (r.base || r.id) === base);
    if (!it || !rec?.fileId) continue;
    try {
      await pushRecordType(rec, it.type, !!it.locked, it.at || new Date().toISOString());
      if (TYPES[it.type]) { rec.type = it.type; rec.typeLocked = !!it.locked; }
      await store.putRecords([rec]).catch(() => {});
    } catch { /* 다음 동기화에 다시 */ }
  }
}

/* 이름을 붙이고 화면·기기·드라이브 JSON 에 함께 남긴다.
   segIndex 가 있으면 그 문장만, 없으면 라벨(화자 1 등) 전체를 바꾼다. */
async function renameSpeaker(rec, label, name, segIndex = null) {
  const base = rec.base || rec.id;
  const names = { ...(rec.speakerNames || {}) };
  const segs = { ...(rec.segmentSpeakers || {}) };
  const nextNames = segIndex == null ? setSpeakerName(names, label || UNKNOWN_SPEAKER, name) : names;
  const nextSegs = segIndex == null ? segs : setSegmentSpeaker(segs, segIndex, name);
  const seg = segIndex == null ? null : (rec.segments || []).find((x) => String(x.i) === String(segIndex));
  const nextSpans = segIndex == null ? (rec.segmentSpans || [])
    : setSegmentSpan(rec.segmentSpans || [], seg?.start ?? null, seg?.end ?? null, name, segIndex);
  const updatedAt = new Date().toISOString();
  applyNamesToRecord(rec, nextNames, nextSegs, nextSpans);
  /* v2.0.0 — 화자 이름이 새로 확정되면 유형(type)을 다시 평가한다(사용자가 고정한 typeLocked 는 그대로) */
  let typeNote = "";
  if (!rec.typeLocked) {
    const nt = reclassifyRecord(rec, localSettings().typeRules || {});
    if (TYPES[nt] && nt !== rec.type) { rec.type = nt; typeNote = ` · 유형 → ${TYPES[nt].label}`; }
  }
  reindex();
  S.spkNames[base] = { names: nextNames, segments: nextSegs, spans: nextSpans, updated_at: updatedAt };   // 기기 보관
  await store.putRecords([rec]).catch(() => {});
  await store.speakerNamesSet(S.spkNames).catch(() => {});
  renderTimeline();
  if (S.tab === "people") renderPeople();
  if (S.tab === "search") renderSearch();
  if (!rec.fileId || S.mode !== "live") return true;
  try {
    await pushSpeakerNames(rec, nextNames, nextSegs, updatedAt, nextSpans);
    await store.putRecords([rec]).catch(() => {});
    toast((segIndex == null ? "화자 이름을 저장했습니다" : "이 문장의 화자를 저장했습니다") + typeNote, 2600);
    return true;
  } catch (e) {
    toast("기기에는 저장했습니다 · 연결되면 드라이브에도 반영합니다", 3600);
    return false;
  }
}

async function fetchAudioBlob(fileId) {
  await drive.ensureToken();
  const res = await fetch(`${CONFIG.driveApi}/files/${fileId}?alt=media`, {
    headers: { Authorization: "Bearer " + drive.token },
  });
  if (!res.ok) throw new Error("오디오를 내려받지 못했습니다 (" + res.status + ")");
  return res.blob();
}

/* ── 화자 대표 목소리 미리듣기 (v1.9 · v1.9.2 재생 엔진) ─────────────────
   David님 11/30: "화자를 클릭하면 목소리가 나와야지 … 대표목소리나 문장 들어보고 정할 수 있게".
   이름을 붙이기 전에 그 화자의 대표 문장 1~3개를 그 자리에서 재생한다.
   · 오디오는 드라이브에서 한 번만 받아 구간만 재생, 같은 버튼을 다시 누르면 정지
   · 원본 하나가 30분 단위로 나뉜 기록이라 start/end 는 그 파일 안의 시각이다

   v1.9.2 — David님 실기 지적 "다 같은 화자의 같은 부분 목소리만 나와 · 그 부분이 아니라":
   v1.9.1 은 <audio>+Blob URL 에서 currentTime 을 옮긴 뒤 play() 했다. 이 앱의 녹음은
   MediaRecorder 가 만든 **조각난 MP4(fMP4)** 라 seek 색인이 없고 길이가 0/Infinity 로 잡혀,
   iOS Safari/PWA 는 그 seek 를 조용히 무시하고 0초부터 재생했다 — 어느 화자를 눌러도
   파일 맨 앞(첫 화자) 목소리가 났다. 그래서 구간 재생을 Web Audio 로 바꿨다.
     · 재생용 AudioContext 는 **기기 기본 표본율 하나만** 두고 앱 수명 동안 닫지 않는다
       (iOS 에서 비기본 표본율 컨텍스트가 소리를 찌그러뜨린 사례가 있다)
     · 디코딩은 OfflineAudioContext(1채널, 원하는 표본율) — 용량 예산에 맞춰 표본율을 낮추고
       모노로 합쳐 메모리를 줄인다. 컨테이너 seek 지원 여부와 무관하게 통째로 푼다
     · AudioBufferSourceNode.start(0, offset, duration) — 샘플 단위로 정확한 위치·길이
     · iOS 는 'suspended' 뿐 아니라 'interrupted'(통화·Siri·복귀) 도 resume 해야 소리가 난다
     · 무음 스위치: navigator.audioSession.type = "playback" (Safari 16.4+), 끝나면 auto
     · 끝나면 컨텍스트를 suspend 해 하드웨어·배터리를 놓고, 시트를 닫거나 앱을 떠나면 버퍼를 놓는다
     · 디코딩이 안 되거나 길이가 모자라면(fMP4 일부만 풀린 경우) <audio> 폴백 */
const vp = {
  ctx: null,                 // 재생용(기본 표본율) — 앱 수명 동안 1개
  buffer: null, bufferId: null, bufferRate: 0,
  src: null, seg: null, btn: null, row: null, timer: null,
  el: null, url: null, elId: null,   // <audio> 폴백
};
let _vpToken = 0;
let _vpGen = 0;                        // 버퍼를 놓을 때마다 +1 — 늦게 끝난 디코딩이 되살리지 않게
const _vpDecoding = new Map();         // audioId → Promise<AudioBuffer> (동시 디코딩 방지)
let _vpSessionOn = false;
let _vpSuspendT = null;            // suspend 예약(연달아 누를 때 경쟁 방지)
let _vpDebug = (() => { try { return localStorage.getItem("hemory.vpdebug") === "1"; } catch { return false; } })();
let _vpTaps = 0;
const VP_PLAY_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" style="margin-left:1px"><path d="M7 4.5v15l13-7.5z" fill="currentColor"/></svg>';
const VP_PAUSE_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><rect x="6" y="5" width="4" height="14" fill="currentColor"/><rect x="14" y="5" width="4" height="14" fill="currentColor"/></svg>';

function paintVoicePreview(mode) {
  const { btn, row } = vp;
  const playing = mode === "playing";
  if (btn) {
    btn.dataset.state = mode;
    btn.innerHTML = mode === "loading" ? '<span class="spinner"></span>' : playing ? VP_PAUSE_ICON : VP_PLAY_ICON;
    btn.setAttribute("aria-pressed", playing ? "true" : "false");
    btn.setAttribute("aria-busy", mode === "loading" ? "true" : "false");
  }
  if (row) {
    row.dataset.playing = playing ? "1" : "0";
    row.setAttribute("aria-pressed", playing ? "true" : "false");
    row.setAttribute("aria-busy", mode === "loading" ? "true" : "false");
    const ic = $(".vr-ic", row);
    if (ic) ic.innerHTML = playing ? "❚❚" : "▶";
  }
}

/* 실기 진단 — 설정 화면의 '버전' 글씨를 5번 두드리면 켜진다.
   아이폰에서 어느 엔진으로(WA/<audio>) 어디서(초) 얼마나 났는지 토스트로 보여 준다. */
function vpLog(msg) {
  try { console.info("[vp]", msg); } catch {}
  if (_vpDebug) toast(String(msg), 2600);
}
function vpDebugToggle() {
  _vpDebug = !_vpDebug;
  try { localStorage.setItem("hemory.vpdebug", _vpDebug ? "1" : "0"); } catch {}
  toast(_vpDebug ? "미리듣기 진단 켜짐 · 이제 ▶ 마다 재생 정보를 보여 줍니다" : "미리듣기 진단 꺼짐", 2600);
}

function vpStopSource() {
  const s = vp.src;
  vp.src = null;
  if (!s) return;
  try { s.onended = null; } catch {}
  try { s.stop(); } catch {}
  try { s.disconnect(); } catch {}
}

function stopVoicePreview() {
  _vpToken++;
  clearTimeout(vp.timer);
  vp.timer = null;
  vpStopSource();
  const a = vp.el;
  if (a) {
    try { a.pause(); } catch {}
    a.onended = null; a.ontimeupdate = null; a.onerror = null;
    try { a.removeAttribute("src"); a.load(); } catch {}
  }
  if (vp.url) { try { URL.revokeObjectURL(vp.url); } catch {} }
  vp.url = null; vp.elId = null; vp.seg = null;
  paintVoicePreview("idle");
  vp.btn = null; vp.row = null;
}

function vpReleaseBuffer() {
  _vpGen++;
  vp.buffer = null; vp.bufferId = null; vp.bufferRate = 0;
}

function vpEl() { return vp.el || (vp.el = new Audio()); }

/* 무음 스위치가 켜져 있어도 Web Audio 가 들리게 (Safari 16.4+ 의 audio session API)
   · 이미 그 상태면 건드리지 않는다 — 녹음 중(record.js 는 "play-and-record")에 덮어쓰지 않기 위해서 */
function vpMicBusy() {
  /* 엎어 녹음 대기(keepMic)처럼 마이크 스트림을 들고 있는 동안에는 세션을 건드리지 않는다 —
     "playback" 으로 바꾸면 마이크가 끊기거나 소리가 수화부로 갈 수 있다(클로드 검토) */
  try { return micHeld() || !recorderIdle(); } catch { return false; }
}
function vpAudioSession(on) {
  if (on === _vpSessionOn) return;
  _vpSessionOn = on;
  if (vpMicBusy()) { vpLog(`세션 ${on ? "playback" : "auto"} 생략 · 마이크 사용 중`); return; }
  try { if (navigator.audioSession) navigator.audioSession.type = on ? "playback" : "auto"; } catch {}
}

/* 재생용 컨텍스트 — 기기 기본 표본율, 앱 수명 동안 하나. 닫지 않는다(녹음 시작 때 vpShutdown 만). */
function vpContext() {
  if (vp.ctx && vp.ctx.state !== "closed") return vp.ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) throw new Error("이 기기에서는 미리듣기를 지원하지 않습니다");
  vp.ctx = new AC();
  return vp.ctx;
}

/* 제스처 안에서(첫 await 전에) 부른다 — suspended 뿐 아니라 iOS 'interrupted' 도 깨운다.
   running 이어도 resume() 을 부른다(대기 중인 suspend 를 확실히 뒤집는다). */
function vpWake(ctx, ms = 1500) {
  clearTimeout(_vpSuspendT); _vpSuspendT = null;
  if (!ctx || ctx.state === "closed") return Promise.resolve(false);
  let p = null;
  try { p = ctx.resume(); } catch {}
  return Promise.race([
    Promise.resolve(p).catch(() => {}),
    new Promise((r) => setTimeout(r, ms)),
  ]).then(() => ctx.state === "running");
}

/* 소리가 끝났을 때 — 하드웨어·배터리를 놓고 세션을 되돌린다.
   suspend 는 비동기라 곧바로 다시 누르면 경쟁이 생긴다 → 2.5초 뒤에 재우고, 재생 시작이
   예약을 취소한다(연달아 비교할 때 '가끔 무반응' 방지, 클로드 검토) */
function vpSleep(now = false) {
  vpAudioSession(false);
  clearTimeout(_vpSuspendT);
  const go = () => {
    _vpSuspendT = null;
    const c = vp.ctx;
    if (c && c.state === "running" && !vp.src) { try { c.suspend().catch(() => {}); } catch {} }
  };
  if (now) go();
  else _vpSuspendT = setTimeout(go, 2500);
}

/* 녹음 시작 등, 미리듣기를 완전히 내려야 할 때 */
function vpShutdown() {
  stopVoicePreview();
  vpReleaseBuffer();
  clearTimeout(_vpSuspendT); _vpSuspendT = null;
  const c = vp.ctx;
  vp.ctx = null;
  if (c) { try { c.close().catch(() => {}); } catch {} }
  /* recorder.start 직전에만 불리므로 여기서 되돌려도 record.js 가 바로 뒤에 덮는다 */
  if (_vpSessionOn) {
    _vpSessionOn = false;
    try { if (navigator.audioSession?.type === "playback") navigator.audioSession.type = "auto"; } catch {}
  }
}

/* 같은 파일을 연달아 누를 때 다운로드가 겹치지 않게 한 번만 받는다(클로드·제미나이 검토) */
let _vpLoading = null;
function loadPreviewBlob(rec) {
  const cached = audioCache.get(rec.audioId);
  if (cached) return Promise.resolve(cached);
  if (_vpLoading && _vpLoading.fileId === rec.audioId) return _vpLoading.promise;
  const promise = drive.audioBlob(rec.audioId, { name: rec.audioName || "" })
    .then((b) => { rememberAudio(rec.audioId, b); return b; })
    .finally(() => { if (_vpLoading && _vpLoading.promise === promise) _vpLoading = null; });
  _vpLoading = { fileId: rec.audioId, promise };
  return promise;
}

function vpDecodeBuffer(ctx, ab) {
  return new Promise((res, rej) => {
    let done = false;
    const ok = (b) => {
      if (done) return;
      done = true;
      if (b && b.duration > 0) res(b);
      else rej(new Error("빈 오디오"));
    };
    const bad = (e) => {
      if (done) return;
      done = true;
      rej(e || new Error("오디오를 해석하지 못했습니다"));
    };
    try {
      const p = ctx.decodeAudioData(ab, ok, bad);
      if (p && typeof p.then === "function") p.then(ok, bad);
    } catch (e) { bad(e); }
  });
}

/* 원하는 표본율로 푸는 오프라인 컨텍스트 — 제스처가 필요 없고 재생 컨텍스트를 건드리지 않는다 */
function vpOffline(rate) {
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OAC) return null;
  try { return new OAC({ numberOfChannels: 1, length: Math.max(1, rate), sampleRate: rate }); } catch {}
  try { return new OAC(1, Math.max(1, rate), rate); } catch {}
  return null;
}

/* 2채널이면 모노로 합친다(아이폰 마이크 녹음은 대개 모노라 그대로 지나간다) */
function vpToMono(buf, ctx) {
  if (!buf || buf.numberOfChannels <= 1) return buf;
  try {
    const n = buf.length;
    const out = ctx.createBuffer(1, n, buf.sampleRate);
    const o = out.getChannelData(0);
    const chs = [];
    for (let c = 0; c < buf.numberOfChannels; c++) chs.push(buf.getChannelData(c));
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (let c = 0; c < chs.length; c++) v += chs[c][i];
      o[i] = v / chs.length;
    }
    return out;
  } catch { return buf; }
}

function vpLastEnd(rec) {
  let last = 0;
  for (const s of rec?.segments || []) {
    const e = Number(s?.end);
    const st = Number(s?.start);
    const v = Number.isFinite(e) && e > 0 ? e : (Number.isFinite(st) && st > 0 ? st : 0);
    if (v > last) last = v;
  }
  return last;
}

/* 예산 계산용 길이 — duration_sec 은 '마지막 문장의 끝'이라 실제 파일보다 짧다(506 vs 546초).
   전사 안 된 꼬리까지 여유를 두고, 모르면 0(→ 30분으로 본다). */
function vpEstSec(rec) {
  const base = Math.max(Number(rec?.duration_sec) || 0, vpLastEnd(rec));
  return base > 0 ? base * 1.15 + 30 : 0;
}

/* 파일 하나를 한 번만 디코딩해 캐시 — 동시에 두 번 풀지 않는다(메모리 2배 방지) */
function vpGetBuffer(rec, liveCtx) {
  if (vp.buffer && vp.bufferId === rec.audioId) return Promise.resolve(vp.buffer);
  const busy = _vpDecoding.get(rec.audioId);
  if (busy) return busy;
  if (vp.bufferId && vp.bufferId !== rec.audioId) vpReleaseBuffer();   // 두 파일을 동시에 들지 않는다
  const gen = _vpGen;
  const p = (async () => {
    const blob = await loadPreviewBlob(rec);
    const rate = previewRateFor(vpEstSec(rec), 96 * 1024 * 1024, 1, 24000);   // 목소리 확인엔 24kHz 상한
    const off = vpOffline(rate);
    const ab = await blob.arrayBuffer();
    const t0 = performance.now();
    let buf = await vpDecodeBuffer(off || liveCtx, ab);
    const chs = buf.numberOfChannels;
    buf = vpToMono(buf, liveCtx);
    vpLog(`디코딩 ${Math.round(performance.now() - t0)}ms · ${chs}ch · ${buf.sampleRate}Hz${off ? "" : " · ⚠오프라인 컨텍스트 없음"}`);
    const lastEnd = vpLastEnd(rec);
    /* fMP4 가 첫 조각까지만 풀린 경우 — 그대로 틀면 위치가 파일 끝으로 클램프돼 '같은 소리'가 된다 */
    if (lastEnd > buf.duration + 1) {
      throw new Error(`디코딩 길이 부족(${buf.duration.toFixed(1)}s < 전사 ${lastEnd.toFixed(1)}s)`);
    }
    if (gen === _vpGen) { vp.buffer = buf; vp.bufferId = rec.audioId; vp.bufferRate = buf.sampleRate; }
    return buf;
  })().finally(() => _vpDecoding.delete(rec.audioId));
  _vpDecoding.set(rec.audioId, p);
  return p;
}

/* 아주 짧은 무음 WAV — iOS 에서 '이 오디오 요소는 사용자 제스처로 열렸다'를 한 번 표시해 둔다.
   Drive 에서 Blob 을 받는 동안(수백 ms~수 초) 제스처가 끊겨 첫 play() 가 막히는 것을 막는다.
   (Web Audio 를 못 쓰는 기기의 <audio> 폴백용) */
const VP_SILENCE = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";

function primeVoiceAudio(a) {
  if (!a || a.dataset.unlocked === "1") return null;
  try {
    a.src = VP_SILENCE;
    const p = a.play();
    return new Promise((res) => {
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        try { a.pause(); } catch {}
        try { a.currentTime = 0; } catch {}
        a.dataset.unlocked = "1";
        res();
      };
      Promise.resolve(p).then(() => setTimeout(fin, 50)).catch(fin);
      setTimeout(fin, 500);
    });
  } catch { return null; }
}

/* metadata 를 기다린다 — 못 기다리면 null(그 상태로 재생하면 0초부터 트는 사고가 난다) */
function waitAudioMeta(a, ms = 5000) {
  return new Promise((res) => {
    if (a.readyState >= 1) return res(true);
    let done = false;
    const fin = (ok) => { if (done) return; done = true; a.onloadedmetadata = null; a.onerror = null; res(ok); };
    a.onloadedmetadata = () => fin(true);
    a.onerror = () => fin(false);
    setTimeout(() => fin(false), ms);
  });
}

/* currentTime 게터는 '넣은 값'을 그대로 돌려줄 수 있어 비교로는 확인이 안 된다.
   timeupdate 로 그 자리에서 시간이 실제로 흐르는지 본다. */
function vpConfirmPosition(a, at, ms = 1600) {
  return new Promise((res) => {
    let base = null, done = false;
    const fin = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      a.removeEventListener("timeupdate", on);
      res(ok);
    };
    const on = () => {
      if (a.seeking) return;
      const now = a.currentTime;
      if (base === null) { base = now; return; }
      if (now > base + 0.05) fin(now >= at - 0.6 && now <= at + 5);
    };
    const t = setTimeout(() => fin(false), ms);
    a.addEventListener("timeupdate", on);
  });
}

/* ── 폴백: Web Audio 를 못 쓰는 기기·코덱 ────────────────────────────
   iOS 는 멈춰 있는 <audio> 의 currentTime 을 무시하고 0초부터 트는 일이 있어,
   순서를 뒤집는다 — 먼저 재생을 시작하고(그 사이 음소거) 그 다음 위치를 옮긴다. */
async function playVoicePreviewElement(rec, seg, { token }) {
  const a = vpEl();
  a.preload = "auto";
  a.setAttribute("playsinline", "");
  if (vp.elId !== rec.audioId || !a.src) {
    const blob = await loadPreviewBlob(rec);
    if (token !== _vpToken) return;
    if (vp.url) { try { URL.revokeObjectURL(vp.url); } catch {} }
    vp.url = URL.createObjectURL(blob);
    vp.elId = rec.audioId;
    a.src = vp.url;
  }
  if (token !== _vpToken) return;
  const metaOk = await waitAudioMeta(a);
  if (token !== _vpToken) return;
  if (!metaOk) throw new Error("오디오를 준비하지 못했습니다 · 다시 눌러 주세요");
  const w = previewWindow(seg, { duration: isFinite(a.duration) && a.duration > 0 ? a.duration : null });
  const start = w.start, at = w.at;
  const stopAt = at + w.dur;
  const finish = () => {
    if (token !== _vpToken) return;
    clearTimeout(vp.timer); vp.timer = null;
    try { a.pause(); } catch {}
    a.ontimeupdate = null;
    vp.seg = null;
    vpSleep();
    paintVoicePreview("idle");
    vp.btn = null; vp.row = null;
  };
  vp.seg = { start, end: stopAt };
  a.muted = true;                                  // 위치를 옮기는 동안 맨 앞 소리가 새지 않게
  try { await a.play(); } catch (e) { a.muted = false; throw e; }
  if (token !== _vpToken) { try { a.pause(); } catch {} return; }
  try { a.currentTime = Math.max(0, at); } catch {}
  const landed = await vpConfirmPosition(a, Math.max(0, at));
  if (token !== _vpToken) { try { a.pause(); } catch {} return; }
  if (!landed) {
    try { a.pause(); } catch {}
    a.muted = false;
    const sk = a.seekable && a.seekable.length ? a.seekable.end(a.seekable.length - 1) : 0;
    vpLog(`<audio> seek 실패 · seekable ${Number(sk).toFixed(1)}s`);
    throw new Error("그 문장 위치로 이동하지 못했습니다 · 다시 눌러 주세요");
  }
  /* 확인하느라 음소거로 흘려보낸 앞부분을 되감는다(재생 중 seek 는 iOS 에서도 잘 먹는다) */
  try { a.currentTime = Math.max(0, at); } catch {}
  a.muted = false;
  if (a.paused) { try { await a.play(); } catch { throw new Error("소리를 켜지 못했습니다 · 한 번 더 눌러 주세요"); } }
  a.ontimeupdate = () => { if (a.currentTime >= stopAt - 0.25) finish(); };
  a.onended = finish;
  paintVoicePreview("playing");
  vpLog(`<audio> ${at.toFixed(2)}s+${w.dur.toFixed(1)} · 파일 ${(isFinite(a.duration) ? a.duration : 0).toFixed(1)}s`);
  clearTimeout(vp.timer);
  vp.timer = setTimeout(finish, Math.max(600, (stopAt - at) * 1000 + 900));
}

async function playVoicePreview(rec, seg, { btn = null, row = null } = {}) {
  const sameSeg = !!vp.seg && !!seg && Math.abs(Number(vp.seg.start) - Number(seg.start)) < 0.01;
  const sounding = !!(vp.src || (vp.el && vp.el.src && !vp.el.paused));
  const wasPlaying = sameSeg && sounding && vp.row === row && vp.btn === btn;
  const wasLoading = !sounding && vp.btn === btn && vp.row === row && (btn || row) && !sameSeg;
  stopVoicePreview();
  if (wasPlaying) { vpSleep(); return; }
  if (wasLoading) { vpSleep(); return; }         // 로딩 중 같은 버튼을 다시 누르면 취소
  if (!rec || !seg) return;
  if (S.mode !== "live" || !rec.audioId) { toast("이 기록에는 오디오 파일이 없습니다"); return; }
  /* 녹음 중에 스피커로 들으면 소리가 마이크로 다시 들어가 VAD·말한 구간·전사가 오염된다 */
  if (S.recorder.state !== "idle") {
    toast("녹음 중에는 미리듣기를 할 수 없습니다 · 녹음을 멈추고 들어보세요", 3200);
    return;
  }

  const token = ++_vpToken;
  vp.btn = btn; vp.row = row;
  paintVoicePreview("loading");
  try { S.player?.audio?.pause(); } catch {}

  /* ── 여기까지 await 없음 = 사용자 제스처 안 ── */
  vpAudioSession(true);
  primeVoiceAudio(vpEl());                       // 폴백용(디코딩 실패 시엔 제스처가 이미 끊겨 있다)
  let ctx = null, woke = Promise.resolve(false);
  try { ctx = vpContext(); woke = vpWake(ctx); } catch { ctx = null; }

  try {
    if (ctx) {
      try {
        const buffer = await vpGetBuffer(rec, ctx);
        if (token !== _vpToken) return;
        if (!(await woke) && !(await vpWake(ctx))) {
          throw Object.assign(new Error("오디오 출력을 켜지 못했습니다 · 한 번 더 눌러 주세요"), { vpFatal: true });
        }
        if (token !== _vpToken) return;
        const w = previewWindow(seg, { duration: buffer.duration });     // 실제 디코딩된 길이로 클램프
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(ctx.destination);
        vp.src = src;
        vp.seg = { start: w.start, end: w.at + w.dur };
        const done = () => {
          if (vp.src !== src) return;
          vpStopSource();
          clearTimeout(vp.timer); vp.timer = null;
          vp.seg = null;
          vpSleep();
          paintVoicePreview("idle");
          vp.btn = null; vp.row = null;
        };
        src.onended = done;
        src.start(0, w.at, w.dur);                                   // ← 샘플 단위 정확한 위치·길이
        vpLog(`WA ${w.at.toFixed(2)}s+${w.dur.toFixed(1)} · buf ${buffer.duration.toFixed(1)}s@${buffer.sampleRate} · 전사끝 ${vpLastEnd(rec).toFixed(1)}s`);
        paintVoicePreview("playing");
        clearTimeout(vp.timer);
        vp.timer = setTimeout(done, Math.max(800, w.dur * 1000 + 900));   // onended 안 오는 경우 대비
        return;
      } catch (e) {
        if (token !== _vpToken) return;
        if (e?.vpFatal) throw e;              // 디코딩은 성공 — 폴백 대신 이유를 그대로 안내
        vpLog(`WA 실패 → <audio>: ${e?.message || e}`);
      }
    }
    await playVoicePreviewElement(rec, seg, { token });
  } catch (e) {
    if (token !== _vpToken) return;
    paintVoicePreview("idle");
    vp.btn = null; vp.row = null;
    vpSleep();
    toast(e?.message || "목소리를 재생하지 못했습니다");
  }
}

/* 시트 안 '대표 목소리' 목록 — 문장 텍스트와 ▶ 를 함께 보여 준다 */
function voicePreviewHTML(rec, label, { title = "대표 목소리" } = {}) {
  if (!rec || S.mode !== "live") {
    return `<p class="vr-hint">데모 · 실제 녹음에서는 대표 문장을 듣고 화자를 고를 수 있습니다.</p>`;
  }
  if (!rec.audioId) return `<p class="vr-hint">이 기록에는 오디오 파일이 없습니다.</p>`;
  const name = speakerNameOf(label, rec.speakerNames || {});
  const reps = representativeSegments(rec.segments || [], { label: label ?? "", name, limit: 3 });
  if (!reps.length) return `<p class="vr-hint">이 화자의 문장이 아직 없습니다.</p>`;
  return `<p class="note" style="margin:2px 0 6px">${esc(title)} <span style="color:var(--muted-2)">· 눌러서 들어보세요</span></p>
    <div class="voice-reps" data-vp-label="${esc(label ?? "")}">${reps.map((r) => `<button class="vr-row" type="button" aria-pressed="false" data-vp-start="${r.start}" data-vp-end="${r.end}">
      <span class="vr-ic" aria-hidden="true">▶</span><span class="vr-t">${fmtClock(r.start)}</span><span class="vr-x">${esc(r.text)}</span>
    </button>`).join("")}</div>`;
}

function wireVoicePreview(root, rec) {
  $$(".vr-row", root).forEach((row) => row.addEventListener("click", () => {
    const seg = { start: Number(row.dataset.vpStart), end: Number(row.dataset.vpEnd) };
    playVoicePreview(rec, seg, { row }).catch(() => {});
  }));
}

/* 라벨 하나의 대표 목소리 버튼 — 상세 화자 목록의 ▶ */
function playLabelPreview(rec, label, btn) {
  const name = speakerNameOf(label, rec.speakerNames || {});
  const reps = representativeSegments(rec.segments || [], { label: label ?? "", name, limit: 1 });
  if (!reps.length) { toast("이 화자의 문장이 아직 없습니다"); return; }
  playVoicePreview(rec, reps[0], { btn }).catch(() => {});
}


function setupPlayer(rec, opts = {}) {
  const audio = new Audio();
  audio.preload = "metadata";
  audio.setAttribute("playsinline", "");
  audio.style.display = "none";
  let rate = 1;
  const nodes = {
    toggle: $("#pl-toggle"), fill: $("#pl-fill"), cur: $("#pl-cur"), dur: $("#pl-dur"),
    title: $("#pl-title"), rate: $("#pl-rate"), status: $("#pl-status"),
  };
  if (!nodes.toggle) return;

  const canLoad = !!(rec.audioId && S.mode === "live");
  let objectUrl = null;
  let loading = null;
  let ready = false;
  let durFixed = false;

  const setStatus = (text, kind = "") => {
    const el = nodes.status;
    if (!el) return;
    if (!text) { el.hidden = true; el.textContent = ""; el.className = "pl-status"; return; }
    el.hidden = false;
    el.textContent = text;
    el.className = "pl-status" + (kind ? " " + kind : "");
  };

  /* 아이폰은 <audio src> 에 Authorization 헤더를 못 붙인다 → 토큰으로 받아 Blob URL 로 재생 */
  const load = () => {
    if (!canLoad) return Promise.reject(new Error("오디오 파일이 없습니다"));
    if (ready) return Promise.resolve(objectUrl);
    if (loading) return loading;
    setStatus("오디오를 불러오는 중…", "loading");
    nodes.toggle.classList.add("busy");
    loading = (async () => {
      let blob = audioCache.get(rec.audioId);
      if (!blob) {
        blob = await drive.audioBlob(rec.audioId, { name: rec.audioName || "" });
        rememberAudio(rec.audioId, blob);
      }
      objectUrl = URL.createObjectURL(blob);
      audio.src = objectUrl;
      try { audio.load(); } catch {}
      ready = true;
      nodes.toggle.classList.remove("busy");
      setStatus("");
      return objectUrl;
    })();
    loading = loading.catch((e) => {
      nodes.toggle.classList.remove("busy");
      setStatus((e?.message || "오디오를 불러오지 못했습니다") + " · 다시 누르면 재시도합니다", "error");
      ready = false;
      loading = null;
      throw e;
    });
    return loading;
  };

  const playNow = () => {
    stopVoicePreview();                     // 메인 재생과 미리듣기는 동시에 틀지 않는다(v1.9)
    vpSleep();                              // 미리듣기 하드웨어·세션을 놓고 메인 재생으로 넘긴다(v1.9.2)
    return audio.play().then(() => setPlaying(true)).catch((e) => {
      setStatus("재생할 수 없습니다 · " + (e?.name === "NotSupportedError" ? "이 기기에서 재생할 수 없는 형식입니다" : (e?.message || "오류")), "error");
      setPlaying(false);
    });
  };

  const ensureThen = (fn) => { load().then(() => fn()).catch(() => {}); };

  const icon = (playing) => (playing
    ? '<svg viewBox="0 0 24 24" width="16" height="16"><rect x="6" y="5" width="4" height="14" fill="currentColor"/><rect x="14" y="5" width="4" height="14" fill="currentColor"/></svg>'
    : '<svg viewBox="0 0 24 24" width="16" height="16" style="margin-left:2px"><path d="M7 4.5v15l13-7.5z" fill="currentColor"/></svg>');

  nodes.toggle.parentElement.appendChild(audio);
  const setPlaying = (p) => { nodes.toggle.innerHTML = icon(p); };
  setPlaying(false);

  const seek = (t) => {
    const at = Math.max(0, Number(t) || 0);
    /* v1.9.2: iOS 는 멈춰 있는 요소의 currentTime 을 무시하고 0초부터 트는 일이 있다.
       재생을 시작한 뒤 조금 흐른 다음(seek 가 끝난 뒤) 실제 위치를 확인해 한 번 더 옮긴다.
       currentTime 게터는 '넣은 값'을 그대로 돌려줄 수 있어 바로 비교하면 확인이 안 된다. */
    const apply = () => { try { audio.currentTime = at; } catch {} };
    const recheck = () => setTimeout(() => {
      try { if (!audio.seeking && Math.abs(audio.currentTime - at) > 1.2) apply(); } catch {}
    }, 300);
    if (!audio.src) {
      if (!canLoad) { highlightSegment(at); return; }
      ensureThen(() => { apply(); Promise.resolve(playNow()).then(recheck, () => {}); highlightSegment(at); });
      return;
    }
    apply();
    if (audio.paused) Promise.resolve(playNow()).then(recheck, () => {});
  };

  nodes.toggle.addEventListener("click", () => {
    if (!audio.src) {
      if (rec.demo) return toast("데모에는 오디오가 없습니다");
      if (!canLoad) return toast("오디오 파일이 없습니다");
      ensureThen(playNow);
      return;
    }
    if (audio.paused) playNow();
    else { audio.pause(); setPlaying(false); }
  });

  $("#pl-back")?.addEventListener("click", () => { audio.currentTime = Math.max(0, audio.currentTime - 15); });
  $("#pl-fwd")?.addEventListener("click", () => { audio.currentTime = Math.min(audio.duration || 1e9, audio.currentTime + 15); });
  nodes.rate?.addEventListener("click", () => {
    rate = rate === 1 ? 1.25 : rate === 1.25 ? 1.5 : rate === 1.5 ? 0.8 : 1;
    audio.playbackRate = rate;
    nodes.rate.textContent = rate + "×";
  });

  const paintDuration = (d) => {
    if (nodes.dur) nodes.dur.textContent = fmtClock(d || rec.duration_sec || 0);
  };
  audio.addEventListener("loadedmetadata", () => {
    if (isFinite(audio.duration) && audio.duration > 0) { paintDuration(audio.duration); return; }
    // m4a 를 Blob 으로 재생할 때 duration 이 Infinity 로 나오는 iOS 버그 회피
    if (!durFixed) { durFixed = true; try { audio.currentTime = 1e7; } catch {} }
  });
  audio.addEventListener("durationchange", () => {
    if (isFinite(audio.duration) && audio.duration > 0) {
      paintDuration(audio.duration);
      if (durFixed) { try { audio.currentTime = 0; } catch {} }
    }
  });
  audio.addEventListener("timeupdate", () => {
    const d = audio.duration && isFinite(audio.duration) ? audio.duration : (rec.duration_sec || 1);
    nodes.fill.style.width = Math.min(100, (audio.currentTime / d) * 100) + "%";
    nodes.cur.textContent = fmtClock(audio.currentTime);
    highlightSegment(audio.currentTime);
  });
  audio.addEventListener("ended", () => setPlaying(false));
  audio.addEventListener("pause", () => setPlaying(false));
  audio.addEventListener("play", () => setPlaying(true));
  audio.addEventListener("error", () => {
    if (!audio.src) return;
    ready = false;
    setStatus("오디오 재생 오류 · 다시 누르면 재시도합니다", "error");
  });

  let segNodes = [];
  function collectSegNodes() { segNodes = $$("#transcript .tr"); }
  collectSegNodes();

  function highlightSegment(t) {
    if (!segNodes.length) return;
    let active = null;
    for (const n of segNodes) {
      if (Number(n.dataset.t) <= t + 0.15) active = n; else break;
    }
    if (active && !active.classList.contains("on")) {
      segNodes.forEach((n) => n.classList.remove("on"));
      active.classList.add("on");
    }
  }

  segNodes.forEach((n) => n.addEventListener("click", () => {
    const t = Number(n.dataset.t);
    if (rec.demo && !audio.src) return toast("데모에는 오디오가 없습니다");
    seek(t);
  }));

  if (opts.seek != null) {
    setTimeout(() => {
      seek(opts.seek);
      const n = segNodes.find((x) => Number(x.dataset.t) <= opts.seek && Number(x.dataset.t) + 8 > opts.seek);
      n?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 260);
  } else if (opts.query) {
    setTimeout(() => {
      const n = segNodes.find((x) => x.textContent.includes(opts.query));
      n?.scrollIntoView({ block: "center" });
      n?.classList.add("on");
    }, 260);
  }

  S.player = {
    audio, rec,
    stop: () => {
      try { audio.pause(); audio.src = ""; } catch {}
      if (objectUrl) { try { URL.revokeObjectURL(objectUrl); } catch {} objectUrl = null; }
    },
  };
}

/* ────────────────────────────────── 시트 ── */
function openSheet({ title = "", sub = "", body = "", foot = "", tall = false, onClose = null, noClose = false } = {}) {
  closeSheet(true);
  const root = $("#sheet-root");
  const backdrop = document.createElement("div");
  backdrop.className = "sheet-backdrop";
  const sheet = document.createElement("div");
  sheet.className = "sheet" + (tall ? " tall" : "");
  sheet.innerHTML = `
    <div class="sheet-head">
      <div class="grab"></div>
      ${title ? `<h2 class="sheet-title">${esc(title)}</h2>` : ""}
      ${sub ? `<div class="sheet-sub">${sub}</div>` : ""}
      ${noClose ? "" : '<button class="sheet-close" aria-label="닫기">✕</button>'}
    </div>
    <div class="sheet-body">${body}</div>
    ${foot ? `<div class="sheet-foot">${foot}</div>` : ""}`;
  root.append(backdrop, sheet);
  syncSheetOpen();                                  // 떠 있는 배너·칩을 시트 아래로 내린다(v1.9)
  requestAnimationFrame(() => { backdrop.classList.add("show"); sheet.classList.add("show"); });

  const close = () => closeSheet();
  backdrop.addEventListener("click", close);
  $(".sheet-close", sheet)?.addEventListener("click", close);
  sheet._onClose = onClose;
  S.sheet = sheet;

  // 아래로 드래그해 닫기
  const head = $(".sheet-head", sheet);
  let startY = null, delta = 0;
  head.addEventListener("touchstart", (e) => { startY = e.touches[0].clientY; }, { passive: true });
  head.addEventListener("touchmove", (e) => {
    if (startY == null) return;
    delta = Math.max(0, e.touches[0].clientY - startY);
    sheet.style.transform = `translateY(${delta}px)`;
  }, { passive: true });
  head.addEventListener("touchend", () => {
    if (delta > 90) close();
    else sheet.style.transform = "";
    startY = null; delta = 0;
  });
  return sheet;
}

let _sheetClearTimer = null;
function closeSheet(immediate = false) {
  S.player?.stop?.();
  S.player = null;
  stopVoicePreview();
  vpSleep();                                 // 오디오 세션·하드웨어도 놓는다
  /* 시트를 완전히 닫을 때는 디코딩 버퍼(수십 MB)도 놓는다 —
     openSheet 가 새 시트를 열기 전에 부르는 즉시 닫기(immediate)에서는 유지한다(v1.9.2) */
  if (!immediate) vpReleaseBuffer();
  const root = $("#sheet-root");
  const sheet = root.querySelector(".sheet");
  const backdrop = root.querySelector(".sheet-backdrop");
  clearTimeout(_sheetClearTimer);
  if (sheet) { try { sheet._onClose?.(); } catch (e) { console.warn(e); } }
  // 닫힌 시트를 계속 '열려 있는 시트'로 참조하면 엎어 녹음·예약 녹음이 영영 막힌다
  S.sheet = null;
  if (!sheet) { if (immediate) root.innerHTML = ""; syncSheetOpen(); return; }
  if (immediate) { root.innerHTML = ""; syncSheetOpen(); return; }
  sheet.style.transform = "";
  sheet.classList.remove("show");
  backdrop?.classList.remove("show");
  _sheetClearTimer = setTimeout(() => { root.innerHTML = ""; syncSheetOpen(); }, 260);
}

/* 시트가 실제로 떠 있는지로 '떠 있는 바 숨김'을 정한다 —
   시트가 겹쳐 열리거나 닫힘 애니메이션 중이어도 클래스가 어긋나지 않게(v1.9, 클로드 검토) */
function syncSheetOpen() {
  const root = $("#sheet-root");
  document.body.classList.toggle("sheet-open", !!(root && root.querySelector(".sheet")));
}

/* ── v1.9.5: 목소리 색인 표본 현황(경량 status) ─────────────────────
   파이프라인이 `_state/voiceprint_status.json` 에 남긴 사람별 표본 수·누적 초를 읽는다.
   자동 호명 기준(녹음 2개·합계 30초, 한 녹음 10초 이상)에 못 미치는 사람을
   인물·설정 화면에 보여 주어 '한 번만 더 지정하면 끝'을 알 수 있게 한다. */
const VOICE_STATUS_KEY = "hemory.voiceStatus";
const VOICE_STATUS_REFRESH_MS = 3 * 60 * 1000;

function loadCachedVoiceStatus() {
  try {
    const x = JSON.parse(localStorage.getItem(VOICE_STATUS_KEY) || "null");
    if (x?.status && typeof x.status === "object") {
      S.voice = { status: x.status, fetchedAt: Number(x.fetchedAt) || 0, sig: JSON.stringify(x.status) };
    }
  } catch {}
}

async function refreshVoiceStatus({ force = false } = {}) {
  if (S.mode !== "live" || !drive.hasSession) return false;
  if (!force && S.voice.fetchedAt && Date.now() - S.voice.fetchedAt < VOICE_STATUS_REFRESH_MS) return false;
  try {
    /* v2.0.0 — 맥 파이프라인이 올린 개인 분류 규칙(가족 화자 명단 등)을 기기에 반영한다.
       공개 저장소엔 이름이 없고, 개인 드라이브 `_state/type_rules.json` 에서만 내려온다. */
    try {
      const trTxt = await drive.stateText("type_rules.json");
      if (trTxt) {
        const tr = JSON.parse(trTxt);
        const nextTr = {
          familySpeakers: Array.isArray(tr?.family_speakers) ? tr.family_speakers : [],
          workSpeakers: Array.isArray(tr?.work_speakers) ? tr.work_speakers : [],
          familyShareMin: tr?.family_share_min, minScore: tr?.min_score, defaultFallback: tr?.fallback || "daily",
        };
        if (JSON.stringify(nextTr) !== JSON.stringify(localSettings().typeRules || {})) saveSettings({ typeRules: nextTr });
      }
    } catch (e) { console.warn("type rules", e); }
    const txt = await drive.stateText("voiceprint_status.json");
    S.voice.fetchedAt = Date.now();
    if (!txt) return false;
    const data = JSON.parse(txt);
    const sig = JSON.stringify(data);
    if (sig === S.voice.sig) return false;
    S.voice = { status: data, fetchedAt: Date.now(), sig };
    try { localStorage.setItem(VOICE_STATUS_KEY, JSON.stringify({ status: data, fetchedAt: S.voice.fetchedAt })); } catch {}
    paintVoiceStatus();
    return true;
  } catch (e) {
    console.warn("voice status", e);
    return false;
  }
}

function voiceStatusSummaryHtml(view) {
  if (!view?.hasData) return `<span class="voice-dim">아직 상태 없음</span>`;
  const ready = view.ready.length, need = view.need.length;
  return `<b>${ready}</b>명 준비 · <b>${need}</b>명 표본 부족`;
}

function voiceNeedListHtml(view) {
  if (!view?.hasData) return `<p class="note">맥 파이프라인이 목소리 색인 현황을 올리면 여기에 표시됩니다.</p>`;
  if (!view.need.length) return `<p class="note">${view.rows.length}명 모두 자동 호명 준비가 됐습니다.</p>`;
  return `<div class="vneed-list">${view.need.map((r) => `<button class="vneed" data-vname="${esc(r.name)}">
    <span class="vn-main"><b>${esc(r.name)}</b><span>${esc(voiceProgressText(r))}</span></span>
    <span class="vn-gap">${esc(voiceNeedText(r))}</span>
  </button>`).join("")}</div>`;
}

function bindVoiceNeedButtons(root = document) {
  $$(".vneed", root).forEach((b) => b.addEventListener("click", () => openVoicePerson(b.dataset.vname)));
}

function paintVoiceStatus() {
  if (S.mode !== "live") return;
  const view = voiceStatusView(S.voice.status);
  const sum = $("#s-voice-sum");
  if (sum) sum.innerHTML = voiceStatusSummaryHtml(view);
  const need = $("#s-voice-need");
  if (need) { need.innerHTML = voiceNeedListHtml(view); bindVoiceNeedButtons(need); }
  if (S.tab === "people" && S.mode) renderPeople();
}

/* ────────────────────────────────── 설정 ── */
function connState() {
  if (!drive.hasSession) return "—";
  if (drive.tokenValid) return "자동 유지 중";
  if (drive.needsReconnect) return "다시 연결 필요";
  return "자동 갱신 중";
}

async function renderSettings() {
  const body = $("#settings-body");
  const s = localSettings();
  const lastSync = S.lastSync ? new Date(S.lastSync) : null;
  const email = localStorage.getItem("hemory.email") || "";
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  const sch = getSchedule();
  const _now = new Date();
  const schedNow = {
    d: DAY_LABELS[_now.getDay()],
    hm: `${String(_now.getHours()).padStart(2, "0")}:${String(_now.getMinutes()).padStart(2, "0")}`,
    inside: !!scheduleActiveNow(_now),
  };

  body.innerHTML = `
  <div class="sgroup" id="sgroup-account">
    <h2>계정</h2>
    <div class="srow"><span class="k">${S.mode === "live" ? "Google 드라이브 연결됨" : "연결 안 됨"}</span>
      <span class="v">${esc(email || (drive.signedIn ? "연결됨" : "—"))}</span></div>
    <div class="srow"><span class="k">로그인 유지</span><span class="v">${connState()}</span></div>
    <div class="srow"><span class="k">마지막 동기화</span><span class="v">${lastSync ? lastSync.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" }) : "—"}</span></div>
    <div class="srow"><span class="k">저장 위치</span><span class="v">내 드라이브 / ${esc(CONFIG.rootFolder)}</span></div>
    <div class="srow"><span class="k">자동 삭제</span><span class="v">없음 · 직접 지울 때만 지워집니다</span></div>
    <button class="btn btn-line btn-block" id="s-sync">지금 동기화</button>
    ${S.mode === "live" && !drive.tokenValid ? '<button class="btn btn-line btn-block" id="s-reconnect">다시 연결</button>' : ""}
    ${S.mode === "live" ? '<button class="btn btn-ghost btn-block" id="s-out">연결 해제</button>' : '<button class="btn btn-ghost btn-block" id="s-login">Google 연결</button>'}
  </div>

  <div class="sgroup" id="sgroup-ai">
    <h2>AI</h2>
    <div class="srow"><span class="k">Gemini API 키</span><span class="v">${hasGemini() ? "설정됨" : "없음"}</span></div>
    <p class="note">키가 있으면 ① 기록에 질문해 답을 만들고 ② 짧은 녹음을 폰에서 바로 전사합니다. 키는 이 기기에만 저장되고 드라이브에 올라가지 않습니다.</p>
    <div class="field"><label>API 키 (AI Studio에서 발급)</label>
      <input id="s-key" type="password" inputmode="text" autocomplete="off" spellcheck="false" placeholder="AQ... 또는 AIza..." value="${esc(s.geminiKey || "")}">
      <div class="hint">비워 두면 검색·재생만 하고, 전사·요약은 맥이 담당합니다.</div></div>
    <button class="btn btn-line btn-block" id="s-key-save">키 저장</button>
  </div>

  <div class="sgroup" id="sgroup-tiny">
    <h2>즉시 미리보기 (로컬 0원 · 베타)</h2>
    <div class="srow"><span class="k">로컬 미리보기 사용</span>
      <button class="sw" id="s-tiny-on" role="switch" aria-checked="${localSettings().tinyPreview === true ? "true" : "false"}" aria-label="즉시 미리보기"><i></i></button></div>
    <p class="note">켜면 녹음 상세 화면에 <b>이 녹음을 기기에서 미리 전사</b> 버튼이 생깁니다. 작은 한국어 모델(TinyASR, ${fmtMiB(TINYASR.totalBytes)})을 이 기기(WebAssembly)에서 돌려 <b>초안</b>을 바로 보여 줍니다. 모델은 버튼을 처음 누를 때 한 번만 내려받아 기기에 캐시하고, <b>녹음 소리는 어디로도 보내지 않습니다</b>. 기본은 꺼짐(옵트인)입니다.</p>
    <div class="srow"><span class="k">모델 캐시</span><span class="v" id="s-tiny-cache">확인 중…</span></div>
    <button class="btn btn-ghost btn-block" id="s-tiny-clear">모델 캐시 지우기</button>
    <a class="btn btn-ghost btn-block" href="demo/tinyasr-lab.html" target="_blank" rel="noopener">오디오 파일로 미리보기 시험해 보기</a>
    <p class="note">초안은 저장되지 않으며 맥이 전사한 정식 기록을 대신하지 않습니다. 조용한 다화자 녹음에서는 말을 빠뜨릴 수 있습니다(2027-01-01 실측: 조용한 대화 41~87% 누락, 맑은 회의 26%).<br>
    엔진 <b>TinyASR</b> — ${esc(TINYASR.license)} · <a href="${esc(TINYASR.source)}" target="_blank" rel="noopener" style="color:var(--muted);text-decoration:underline;text-underline-offset:3px">dkaraush/tinyasr</a> · 고지 전문 <a href="wasm/LICENSE-tinyasr.txt" target="_blank" rel="noopener" style="color:var(--muted);text-decoration:underline;text-underline-offset:3px">LICENSE</a></p>
  </div>

  <div class="sgroup" id="sgroup-voice">
    <h2>목소리 색인</h2>
    <div class="srow"><span class="k">자동 호명 준비</span><span class="v" id="s-voice-sum">${voiceStatusSummaryHtml(voiceStatusView(S.voice.status))}</span></div>
    <div id="s-voice-need">${voiceNeedListHtml(voiceStatusView(S.voice.status))}</div>
    <p class="note">녹음에서 화자 이름을 지정하면 그 목소리가 색인에 쌓입니다. <b>서로 다른 녹음 2개·합계 30초</b>(한 녹음에서 10초 이상)를 넘으면 다음부터 이름이 자동으로 붙습니다. 부족한 사람은 <b>인물</b> 탭에서도 볼 수 있고, 누르면 바로 지정할 녹음을 고를 수 있습니다.</p>
  </div>

  <div class="sgroup">
    <h2>인증 설정 · 최초 1회</h2>
    <div class="srow"><span class="k">Client ID</span><span class="v">${drive.configured ? "설정됨" : "없음"}</span></div>
    <p class="note">Google Cloud Console에서 OAuth 클라이언트 ID(웹)를 만들고, 승인된 JavaScript 출처에 이 주소를 추가한 뒤 아래에 붙여 넣습니다. 자세한 순서는 저장소 docs/setup-oauth.md.</p>
    <div class="field"><label>OAuth Client ID</label>
      <input id="s-client" type="text" inputmode="text" autocomplete="off" spellcheck="false" placeholder="....apps.googleusercontent.com" value="${esc(drive.clientId)}"></div>
    <button class="btn btn-line btn-block" id="s-client-save">Client ID 저장</button>
  </div>

  <div class="sgroup">
    <h2>아이폰에서 쓰기</h2>
    <div class="srow"><span class="k">홈 화면 앱</span><span class="v">${standalone ? "앱 모드로 실행 중" : "Safari 공유 → 홈 화면에 추가"}</span></div>
    <p class="note">① Safari로 이 페이지를 연 뒤 <b>공유 → 홈 화면에 추가</b>하면 주소창 없는 앱처럼 열립니다.<br>
    ② <b>화면이 꺼져도 계속 녹음</b>하려면 동작 버튼·뒷면 탭으로 <b>음성 메모</b>를 녹음하고 단축어가 <b>${esc(CONFIG.rootFolder)} / ${esc(CONFIG.inboxFolder)}</b>에 자동 저장하게 하세요. 맥이 전사합니다.<br>
    ③ 짧은 메모는 이 앱의 녹음 버튼으로 바로 남길 수 있습니다.</p>
    <button class="btn btn-line btn-block" id="s-guide">화면 꺼짐 녹음 · 단축어 가이드</button>
  </div>

  <div class="sgroup" id="sgroup-schedule">
    <h2>예약 녹음</h2>
    <div class="srow"><span class="k">예약 녹음 모드</span>
      <button class="sw" id="s-sch-on" role="switch" aria-checked="${sch.enabled ? "true" : "false"}" aria-label="예약 녹음 모드"><i></i></button></div>
    <p class="note">앱이 열려 있을 때, 정한 요일·시간이 되면 <b>자동으로 녹음을 시작</b>하고 끝나는 시각에 <b>자동 저장</b>합니다. 화면 꺼짐 방지·침묵 건너뛰기도 함께 켜집니다. 종일 녹음은 충전기에 꼽아 두세요.</p>
    <div class="chips" style="padding:0 0 6px">
      ${Object.entries(TYPES).map(([k, v]) => `<button class="chip ${sch.type === k ? "on" : ""}" data-stype="${k}">${v.label}</button>`).join("")}
    </div>
    <div class="sch">
      ${DAY_KEYS.map((k, i) => {
        const d = sch.days[k];
        return `<div class="sch-row">
          <button class="sch-day ${d.on ? "on" : ""}" data-day="${k}" aria-pressed="${d.on}" aria-label="${DAY_LABELS[i]}요일 ${d.on ? "켜짐" : "꺼짐"}">${DAY_LABELS[i]}</button>
          <input type="time" data-day="${k}" data-k="start" value="${d.start}" step="60" aria-label="${DAY_LABELS[i]} 시작 시간"${d.on ? "" : " disabled"}>
          <span class="sch-dash">~</span>
          <input type="time" data-day="${k}" data-k="end" value="${d.end}" step="60" aria-label="${DAY_LABELS[i]} 종료 시간"${d.on ? "" : " disabled"}>
        </div>`;
      }).join("")}
    </div>
    <div class="sch-hint"><span>지금 ${schedNow.d}요일 ${schedNow.hm} · ${schedNow.inside ? "녹음 시간 안" : "녹음 시간 밖"}</span></div>
    <p class="note">월~일 각각 켜고 끄고, 자정을 넘기는 구간(예: 22:00~06:00)도 됩니다. 아이폰은 앱을 한 번 탭해야 마이크가 열리므로, 자동 시작이 막히면 화면을 한 번 탭해 주세요.</p>
  </div>

  <div class="sgroup" id="sgroup-flip">
    <h2>뒤집어서 자동 녹음</h2>
    <div class="srow"><span class="k">뒤집어 녹음</span>
      <button class="sw" id="s-flip-on" role="switch" aria-checked="${faceDownPref() ? "true" : "false"}" aria-label="뒤집어서 자동 녹음"${flip.supported ? "" : " disabled"}><i></i></button></div>
    <div class="srow"><span class="k">센서 권한</span><span class="v" id="s-flip-perm-state">${flip.perm === "denied" ? "차단됨" : flip.granted ? (flip.hasSignal ? "허용됨 · 신호 정상" : "허용됨") : "확인 필요"}</span></div>
    <div class="srow"><span class="k">마이크 연결</span><span class="v" id="s-flip-mic" data-mic="lost">${micStatus().live ? "연결됨 · 대기 중에도 열어 둠" : "아직 열지 않음"}</span></div>
    <div class="flip-test">
      <div class="flip-now" id="s-flip-now">—</div>
      <div class="flip-verdict" id="s-flip-verdict" data-pose="${flip.pose}">${flip.active ? "녹음 중입니다" : "폰을 엎으면 이 칸이 검게 바뀝니다"}</div>
    </div>
    <button class="btn btn-primary btn-block" id="s-flip-perm">탭 한 번으로 연결 · 센서 + 마이크</button>
    <button class="btn btn-ghost btn-block" id="s-flip-mic-btn">마이크만 다시 연결</button>
    <a class="btn btn-ghost btn-block" href="demo/flip-lab.html" target="_blank" rel="noopener">센서 테스트 열기 (녹음 없이 확인)</a>
    <p class="note">켜 두면 <b>어느 화면에 있든</b> 폰을 엎기만 하면 1.5초 뒤 녹음이 시작되고 화면은 검게 절전합니다. 다시 들면 자동 저장.<br>
    아이폰은 앱을 새로 열 때마다 센서·마이크 권한을 한 번 더 묻습니다(브라우저 보안 규칙). 이제 <b>화면 아무 곳이나 첫 1탭</b>에서 센서 권한 → 마이크·오디오 순서로 한꺼번에 연결합니다. 상태 칩의 <b>탭 한 번으로 연결</b>을 눌러도 됩니다.<br>
    <b>마이크는 한 번 열면 계속 들고 있습니다</b> — 그래서 두 번째·세 번째 엎기에도 다시 세팅할 필요가 없습니다. 앱을 잠깐 <b>나갔다 돌아와도</b> 마이크·센서를 다시 묻지 않고 이어 씁니다(트랙이 살아 있으면 그대로, iOS가 끊었으면 조용히 다시 연결). 대기 중에는 아이폰 상단에 <b>주황색 마이크 표시</b>가 남습니다(소리를 담고 있지는 않습니다). 전화·화면 잠금으로 끊겨 상태가 바뀌면 이 화면의 <b>마이크 다시 연결</b>을 누르거나 화면을 한 번 탭하면 됩니다.</p>
  </div>

  <div class="sgroup" id="sgroup-loc">
    <h2>녹음 위치</h2>
    <div class="srow"><span class="k">녹음 시작 시 현재 위치 기록</span>
      <button class="sw" id="s-loc-on" role="switch" aria-checked="${locationPref() ? "true" : "false"}" aria-label="녹음 위치 기록"><i></i></button></div>
    <p class="note">켜 두면 녹음 시작 순간의 위치를 한 번 잡아 타임라인 카드·상세에 <b>📍 장소명</b>(예: 송도동)으로 보여 줍니다. 좌표 숫자는 화면에 표시하지 않고, 배지를 탭하면 지도가 열립니다. 권한을 거부하거나 위치를 못 잡아도 녹음은 그대로 진행됩니다. 아이폰 음성 메모는 단축어에서 위치를 함께 저장해야 붙습니다.</p>
  </div>

  <div class="sgroup">
    <h2>데이터</h2>
    <div class="srow"><span class="k">기록</span><span class="v">${S.records.length}건 (이 기기 캐시)</span></div>
    <button class="btn btn-line btn-block" id="s-clear">이 기기 캐시 비우기</button>
    ${S.mode === "demo" ? '<button class="btn btn-ghost btn-block" id="s-demo-exit">데모 종료</button>' : ""}
    <p class="note">캐시를 비워도 드라이브의 원본은 그대로입니다. 공개 저장소에는 어떤 녹음·전사도 올라가지 않습니다.</p>
  </div>

  <div class="sgroup">
    <h2>정보</h2>
    <div class="srow"><span class="k">버전</span><span class="v" id="s-version">${CONFIG.version}</span></div>
    <div class="srow"><span class="k">캐시 키</span><span class="v">hemory-v${esc(CONFIG.version)}</span></div>
    <div class="srow"><span class="k">전사 파이프라인</span><span class="v">맥 자동 처리</span></div>
    <button class="btn btn-line btn-block" id="s-update">업데이트 확인</button>
    <p class="note">새 버전이 나오면 이 버튼을 누르거나, 앱을 다시 열었을 때 자동으로 확인해 <b>캐시를 지우고 새로 엽니다</b>. 그래도 예전 화면이 보이면 아래 캐시 비우기를 한 번 눌러 주세요.</p>
  </div>`;

  /* 미리듣기 진단: 설정의 '버전' 글씨를 5번 두드리면 켜진다 — 아이폰 실기에서 엔진·위치를 토스트로 본다 */
  $("#s-version")?.addEventListener("click", () => {
    if (++_vpTaps < 5) return;
    _vpTaps = 0;
    vpDebugToggle();
  });
  $("#s-sync").addEventListener("click", () => syncNow({ manual: true }));
  $("#s-reconnect")?.addEventListener("click", reconnect);
  $("#s-out")?.addEventListener("click", () => {
    drive.signOut();
    S.mode = null; S.records = [];
    toast("연결을 해제했습니다");
    location.reload();
  });
  $("#s-login")?.addEventListener("click", async () => {
    try { await drive.signIn({ interactive: true }); enterLive(); } catch (e) { toast(e.message); }
  });
  $("#s-key-save").addEventListener("click", () => {
    saveSettings({ geminiKey: $("#s-key").value.trim() });
    toast("저장했습니다");
    renderSettings();
  });
  $("#s-client-save").addEventListener("click", () => {
    const v = $("#s-client").value.trim();
    if (v && !v.endsWith(".apps.googleusercontent.com")) return toast("Client ID 형식이 아닙니다");
    drive.setClientId(v);
    toast(v ? "Client ID를 저장했습니다" : "Client ID를 지웠습니다");
    renderSettings();
  });
  $("#s-clear").addEventListener("click", async () => {
    await store.clearAll();
    S.records = []; reindex(); renderTimeline(); renderSettings();
    toast("이 기기 캐시를 비웠습니다");
  });
  $("#s-update")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = "확인 중…";
    const r = await checkForUpdate({ force: true });
    btn.disabled = false; btn.textContent = "업데이트 확인";
    if (!r.updated && !r.error) toast(`최신 버전입니다 (v${CONFIG.version})`);
  });
  $("#s-demo-exit")?.addEventListener("click", () => { S.mode = null; S.records = []; location.reload(); });
  $("#s-guide")?.addEventListener("click", openShortcutGuide);
  bindVoiceNeedButtons(body);

  /* v2.1.0 — 즉시 미리보기(로컬 0원 · 베타): 옵트인 토글 + 모델 캐시 현황/비우기 */
  $("#s-tiny-on")?.addEventListener("click", () => {
    const next = !(localSettings().tinyPreview === true);
    saveSettings({ tinyPreview: next });
    renderSettings();
    toast(next ? "즉시 미리보기를 켰습니다 · 처음 전사 때 모델을 한 번만 받습니다" : "즉시 미리보기를 껐습니다", 3000);
  });
  $("#s-tiny-clear")?.addEventListener("click", async () => {
    const had = await tinyModelStatus();
    const ok = had.cached > 0 ? await tinyClearModelCache() : false;
    tinyReset();
    renderSettings();
    toast(ok ? "모델 캐시를 지웠습니다" : "지울 모델 캐시가 없습니다");
  });
  tinyModelStatus().then((st) => {
    const el = $("#s-tiny-cache"); if (!el) return;
    el.textContent = !st.supported ? "이 브라우저는 지원 안 함"
      : st.cached ? `${st.cached}/3 · ${fmtMiB(st.bytes)} 캐시됨${st.ready ? "" : " (일부)"}`
      : "없음 · 처음 전사 때 한 번만 내려받아 캐시";
  }).catch(() => {});

  /* 녹음 위치 토글(v2.0.0) */
  $("#s-loc-on")?.addEventListener("click", () => {
    const next = !locationPref();
    saveSettings({ location: next });
    renderSettings();
    toast(next ? "녹음 위치 기록을 켰습니다" : "녹음 위치 기록을 껐습니다");
  });

  /* 예약 녹음 */
  $("#s-sch-on").addEventListener("click", () => {
    const next = saveSchedule({ enabled: !getSchedule().enabled });
    clearAutoMute();                     // 설정을 바꾸면 '이 슬롯은 꺼 둠'도 풀린다
    renderSettings();
    toast(next.enabled ? "예약 녹음 모드를 켰습니다" : "예약 녹음 모드를 껐습니다");
    schedTick();
  });
  $$("#settings-body .sch-day").forEach((btn) => btn.addEventListener("click", () => {
    const k = btn.dataset.day;
    const cur = getSchedule();
    const days = { ...cur.days, [k]: { ...cur.days[k], on: !cur.days[k].on } };
    saveSchedule({ days });
    clearAutoMute();
    renderSettings();
    schedTick();
  }));
  $$("#settings-body .sch-row input[type=time]").forEach((inp) => inp.addEventListener("change", () => {
    const k = inp.dataset.day, field = inp.dataset.k, val = inp.value;
    const cur = getSchedule();
    if (!/^\d{2}:\d{2}$/.test(val)) {
      inp.value = cur.days[k][field]; // 형식이 아닌 값은 되돌린다
      return;
    }
    const days = { ...cur.days, [k]: { ...cur.days[k], [field]: val } };
    saveSchedule({ days });
    clearAutoMute();
    toast("예약 시간을 저장했습니다");
    schedTick();
  }));
  $$("#settings-body [data-stype]").forEach((b) => b.addEventListener("click", () => {
    saveSchedule({ type: b.dataset.stype });
    renderSettings();
  }));

  /* 뒤집어 녹음 — 켤 때 탭 안에서 센서 권한 + 마이크 예열까지 */
  $("#s-flip-on")?.addEventListener("click", async () => {
    if (faceDownPref()) {
      setFaceDown(false);
      renderSettings();
      toast("뒤집어서 자동 녹음을 껐습니다");
      return;
    }
    const r = await flip.enable();
    const usable = r.ok || r.reason === "timeout" || r.reason === "unknown";
    if (usable) { unlockAudio(); ensureMicStandby({ gesture: true }).catch?.(() => {}); }
    setFaceDown(usable);
    renderSettings();
    toast(
      r.ok ? "뒤집어 녹음을 켰습니다 · 앱을 켜 둔 채 폰을 엎어 보세요"
        : usable ? "켰습니다 · 권한 확인이 늦어지고 있어요(상태를 확인해 주세요)"
        : r.reason === "unsupported" ? "이 브라우저는 센서를 지원하지 않습니다"
        : "센서 권한이 거부되었습니다 · 아이폰 설정 → 앱 → 동작 및 방향 접근", 3600);
  });
  $("#s-flip-perm")?.addEventListener("click", async () => {
    const r = await connectAllInGesture({ forceMotion: true });
    if (r.motion?.ok) {
      if (!faceDownPref()) setFaceDown(true);
      else flip.setArmed(true);
    }
    renderSettings();
    toast(
      r.motion?.ok && r.mic ? "센서와 마이크를 연결했습니다 · 폰을 엎어 보세요"
        : r.motion?.ok ? "센서를 연결했습니다 · 마이크는 한 번 더 탭해 주세요"
        : r.motion?.reason === "denied" ? "권한이 거부되었습니다 · 아이폰 설정 → 앱 → 동작 및 방향 접근"
        : "권한 창이 응답하지 않았습니다 · 한 번 더 눌러 주세요", 3600);
  });
  $("#s-flip-mic-btn")?.addEventListener("click", async () => {
    const ok = await ensureMicStandby({ gesture: true });
    renderSettings();
    toast(ok ? "마이크를 연결했습니다 · 폰을 엎으면 바로 녹음됩니다"
      : S.mic.denied ? "마이크 권한이 막혀 있습니다 · 아이폰 설정 → 앱 → 마이크"
      : "마이크를 열지 못했습니다 · 잠시 뒤 다시 눌러 주세요", 3200);
  });

  flip.setProbe(true);          // 설정 화면에서는 녹음 없이 센서 값만 보여 준다
  paintFlipReadout(true);
}

/* ────────────────────────────────── 아이폰 단축어 가이드 ── */
async function openShortcutGuide() {
  const inbox = `${CONFIG.rootFolder} / ${CONFIG.inboxFolder}`;
  let inboxUrl = "";
  if (S.mode === "live" && drive.hasSession) {
    try { inboxUrl = await drive.inboxUrl(); } catch {}
  }
  if (!inboxUrl) inboxUrl = `https://drive.google.com/drive/search?q=${encodeURIComponent(`${CONFIG.rootFolder}/${CONFIG.inboxFolder}`)}`;
  const copyText = [
    "[Hemory 화면 꺼짐 녹음 · 한 번만 설정]",
    `1) 동작 버튼: 설정 > 동작 버튼 > 음성 메모 (또는 뒷면 탭: 설정 > 손쉬운 사용 > 터치 > 뒷면 탭 > 이중 탭 > 'Hemory 녹음 시작')`,
    "2) 단축어 앱 > + > 'Hemory 녹음 시작' > 새 음성 메모 녹음 (실행 시 보이기 끔)",
    "3) 단축어 앱 > + > 'Hemory에 저장' > 음성 녹음 찾기(최신 1개) > 파일 저장(Google 드라이브 > " + inbox + ")",
    "4) 단축어 앱 > 자동화 > + > 앱 > 음성 메모 > 닫힐 때 > 실행 전 확인 끔 > 'Hemory에 저장'",
    "5) 녹음 끝: 음성 메모를 닫으면 _inbox로 자동 저장 → 맥이 전사",
    "6) (위치·선택) 단축어에 '현재 위치 가져오기' → 텍스트로 ‘위도, 경도’(또는 장소명) 만들기 → iCloud Drive/hemory 폴더에 녹음과 같은 이름의 <녹음이름>.loc.txt 로 저장하면 맥이 위치를 붙입니다. 없어도 녹음은 그대로 저장됩니다.",
    "폴더: " + inboxUrl,
  ].join("\n");
  const sheet = openSheet({
    title: "아이폰 단축어 · 화면 꺼짐 녹음 가이드",
    sub: "한 번만 만들면 동작 버튼·뒷면 탭으로 잠금 상태에서 녹음",
    body: `<div style="padding:2px 2px 0">
      <div class="guide-block guide-main">
        <h3>① 진짜 노터치 · 화면 꺼짐 녹음 (동작 버튼 / 뒷면 탭)</h3>
        <a class="btn btn-primary btn-block" id="guide-open-inbox" href="${esc(inboxUrl)}" target="_blank" rel="noopener">드라이브 _inbox 폴더 열기</a>
        <p class="note" style="margin:8px 0 10px">위 링크는 <b>${esc(inbox)}</b> 폴더입니다. 파일이 여기 들어오면 맥이 15초 안에 집어 전사합니다.</p>
        <div class="guide-step"><b>1</b><span><b>동작 버튼</b>: 설정 → 동작 버튼 → 옆으로 넘겨 <b>음성 메모</b> 선택. 한 번 누르면 잠금 상태·화면이 꺼져도 녹음 시작/정지합니다.</span></div>
        <div class="guide-step"><b>2</b><span><b>뒷면 탭</b>: 설정 → 손쉬운 사용 → 터치 → 뒷면 탭 → <b>이중 탭</b> → 아래 ③에서 만든 <b>Hemory 녹음 시작</b> 선택.</span></div>
        <div class="guide-step"><b>3</b><span>단축어 앱 → <b>+</b> → 이름 <b>Hemory 녹음 시작</b> → 검색에서 <b>새 음성 메모 녹음</b> 추가 → 펼쳐서 <b>실행 시 보이기</b> 끄기.</span></div>
        <p class="note">Apple 제약으로 단축어의 <b>오디오 녹음</b> 액션은 화면이 잠기면 멈춥니다. 그래서 화면 꺼짐 녹음은 반드시 <b>음성 메모</b>로 합니다.</p>
      </div>

      <div class="guide-block">
        <h3>② 음성 메모 → 드라이브 _inbox 자동 저장</h3>
        <div class="guide-step"><b>1</b><span>단축어 앱 → <b>+</b> → 이름 <b>Hemory에 저장</b> → 검색에서 <b>음성 녹음 찾기</b>(Find Voice Recording, iOS 26+) 추가. 옵션은 <b>최근 항목 1개 · 최신순</b>으로.</span></div>
        <div class="guide-step"><b>2</b><span>(선택) <b>이름 설정</b>을 붙여 파일 이름 앞에 날짜·시간을 넣어도 됩니다. 안 해도 맥이 m4a의 녹음 시각을 읽습니다.</span></div>
        <div class="guide-step"><b>3</b><span><b>파일 저장</b> 추가 → <b>저장 위치 묻기</b> 끄기 → 서비스 위치 <b>Google 드라이브</b> → 경로 <b>${esc(inbox)}</b> 선택 → <b>덮어쓰기 확인</b> 끄기.</span></div>
        <div class="guide-step"><b>4</b><span>단축어 앱 → 하단 <b>자동화</b> → <b>+</b> → <b>앱</b> → <b>음성 메모</b> → <b>닫힐 때</b>(종료될 때) → <b>실행 전 확인</b> 끄기 → 다음 동작 <b>Hemory에 저장</b>.</span></div>
        <p class="note"><b>녹음 위치(선택 · v2.0.0)</b> — 오디오 파일 자체에는 GPS 가 없어서, 단축어에 <b>현재 위치 가져오기</b>를 한 번 더하면 위치가 붙습니다. 방법: 단축어에 <b>현재 위치 가져오기</b> → <b>텍스트</b>에 위도·경도(예: <b>37.4118, 126.6115</b>) 또는 장소명(예: <b>송도동</b>)을 넣고 → <b>파일 저장</b>(iCloud Drive → hemory) 이름을 <b>&lt;녹음 파일 이름&gt;.loc.txt</b>(예: <b>20261228-1530_work_abc.loc.txt</b>)로 하면 맥이 짝지어 읽습니다. 위치가 없어도 녹음·전사는 그대로 진행됩니다.</p>
        <p class="note">이제 동작 버튼으로 녹음 → 멈춤 → 음성 메모를 닫으면 파일이 자동으로 <b>_inbox</b>에 올라갑니다. 화면은 계속 꺼져 있어도 됩니다.<br>
        <b>음성 녹음 찾기</b>가 단축어 목록에 없으면: 단축어 수정 → ⓘ(정보) → <b>공유 시트에 표시</b>를 켜고 입력 유형을 <b>오디오·파일</b>로 둔 다음, 음성 메모에서 녹음 선택 → <b>공유</b> → <b>Hemory에 저장</b>을 누르세요(2탭).<br>
        <b>파일 저장</b>에 Google 드라이브가 안 보이면 파일 앱 → 둘러보기 → <b>편집</b>에서 Google 드라이브를 켜 주세요.</p>
      </div>

      <div class="guide-block">
        <h3>③ 앱이 받은 파일을 처리하는 순서</h3>
        <div class="guide-step"><b>1</b><span>파일이 <b>_inbox</b>에 올라오면 맥 파이프라인이 15초 안에 집어 전사·요약·화자 구분을 합니다.</span></div>
        <div class="guide-step"><b>2</b><span>끝나면 <b>YYYY-MM</b> 월 폴더로 옮기고 전사 JSON을 만들며, 앱 타임라인에는 자동으로 나타납니다.</span></div>
        <div class="guide-step"><b>3</b><span>녹음 시작 시각은 파일 이름 스탬프 → m4a 녹음 시각 → (인박스면) 업로드 시각 − 길이 순서로 잡습니다.</span></div>
        <div class="guide-step"><b>4</b><span>예전 녹음은 음성 메모 → 공유 → <b>Hemory에 저장</b>으로 같은 폴더에 넣을 수 있습니다.</span></div>
      </div>

      <div class="guide-block">
        <h3>④ 정한 요일·시간에 자동 알림(또는 앱 열기)</h3>
        <div class="guide-step"><b>1</b><span>단축어 앱 → 하단 <b>자동화</b> → <b>+</b> → <b>특정 시간</b>.</span></div>
        <div class="guide-step"><b>2</b><span>시간(예: 09:00), 반복은 <b>매일</b> 또는 요일 지정에서 필요한 요일만.</span></div>
        <div class="guide-step"><b>3</b><span>동작: <b>알림 표시</b> 또는 <b>앱 열기 → 음성 메모</b>.</span></div>
        <div class="guide-step"><b>4</b><span><b>실행 전 확인</b>을 끄면 잠금을 풀지 않아도 알림이 뜨고, 켜면 실행 전에 한 번 물어봅니다.</span></div>
        <p class="note">이 앱으로 받으려면 자동화의 앱 열기를 <b>Hemory 홈 화면 앱</b>으로 두고, 설정 → <b>예약 녹음</b>에서 요일·시간을 켜 두세요.</p>
      </div>

      <div class="guide-block">
        <h3>복붙용 요약</h3>
        <pre class="guide-copy" id="guide-copy-text">${esc(copyText)}</pre>
        <button class="btn btn-line btn-block" id="guide-copy">단계 복사</button>
      </div>

      <p class="note">더 자세한 내용은 저장소 <b>docs/iphone.md</b> 에도 있습니다.</p>
    </div>`,
    tall: true,
  });
  $("#guide-copy", sheet)?.addEventListener("click", async () => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(copyText);
      else {
        const ta = document.createElement("textarea");
        ta.value = copyText; document.body.appendChild(ta); ta.select();
        document.execCommand?.("copy"); ta.remove();
      }
      toast("단축어 단계를 복사했습니다");
    } catch { toast("복사가 막혔습니다 · 위 요약을 길게 눌러 복사해 주세요", 2800); }
  });
}

function openSetupSheet() {
  const sheet = openSheet({
    title: "처음 설정",
    sub: "Google Cloud에서 5분이면 끝납니다",
    body: `<div style="padding:4px 4px 0">
      <ol style="padding-left:18px;font-size:13.5px;line-height:1.85;color:var(--ink-2);margin:8px 0 14px">
        <li>console.cloud.google.com → 새 프로젝트 <b>hemory-personal</b></li>
        <li>API 및 서비스 → 라이브러리 → <b>Google Drive API</b> 사용 설정</li>
        <li>OAuth 동의 화면 → 외부 → 테스트 사용자에 <b>본인 계정</b> 추가</li>
        <li>사용자 인증 정보 → OAuth 클라이언트 ID → <b>웹 애플리케이션</b></li>
        <li>승인된 JavaScript 출처: <code>https://tessios.github.io</code><br>
            승인된 리디렉션 URI: <code>https://tessios.github.io/my-hemory/</code></li>
        <li>발급된 ID를 아래에 붙여 넣기</li>
      </ol>
      <div class="field"><label>OAuth Client ID</label>
        <input id="setup-client" type="text" autocomplete="off" spellcheck="false" placeholder="....apps.googleusercontent.com" value="${esc(drive.clientId)}"></div>
      <button class="btn btn-primary btn-block" id="setup-save">저장하고 계속</button>
      <p class="note">Client ID는 비밀이 아닙니다(브라우저에 노출되는 공개 값). 개인 기록은 오직 내 드라이브에만 저장되고, 이 저장소에는 코드만 있습니다.</p>
    </div>`,
  });
  $("#setup-save", sheet).addEventListener("click", () => {
    const v = $("#setup-client", sheet).value.trim();
    if (!v.endsWith(".apps.googleusercontent.com")) return toast("Client ID 형식이 아닙니다");
    drive.setClientId(v);
    closeSheet();
    $("#btn-signin").textContent = "Google 계정으로 시작";
    toast("저장했습니다 · 이제 Google 계정으로 시작하세요");
  });
}

/* ────────────────────────────────── 녹음 ── */
function openRecorder({ autoStart = false } = {}) {
  const R = S.recorder;
  if (S.auto.on || S.res.on || S.face.active) {
    return toast("예약·뒤집어·이어서 녹음이 진행 중입니다. 먼저 종료해 주세요");
  }
  if (R.state !== "idle" && R.state !== "done") { R.cancel(); }
  let saved = null;
  let vad = localSettings().vad !== false; // 기본 ON
  let faceOn = faceDownPref();
  const wakeOK = Recorder.wakeSupported;
  const vadOK = Recorder.vadSupported;

  const sheet = openSheet({
    title: "녹음",
    sub: "짧은 메모는 여기서, 긴 회의는 아이폰 음성 메모로",
    body: `<div class="rec-wrap">
      <div class="rec-timer" id="rec-timer">00:00</div>
      <div class="rec-state" id="rec-state">대기 중</div>
      <div class="rec-badges" id="rec-badges"></div>
      <div class="wave" id="rec-wave">${Array.from({ length: 32 }, () => '<i></i>').join("")}</div>
      <div class="rec-controls" id="rec-controls">
        <button class="rec-side" id="rec-file" title="파일 가져오기" aria-label="파일 가져오기">파일</button>
        <button class="rec-main" id="rec-main">시작</button>
        <button class="rec-side" id="rec-pause" title="일시정지" aria-label="일시정지" disabled>일시</button>
      </div>
      <div class="rec-opt">
        <div class="rec-opt-txt"><b>침묵 구간 자동 건너뛰기</b>
          <span>${vadOK ? "말하지 않는 동안의 침묵은 전사에서 걸러냅니다 · 소리는 그대로 담깁니다" : "이 브라우저에서는 사용할 수 없습니다"}</span></div>
        <button class="sw" id="rec-vad" role="switch" aria-checked="${vad && vadOK ? "true" : "false"}" aria-label="침묵 구간 자동 건너뛰기"${vadOK ? "" : " disabled"}><i></i></button>
      </div>
      <div class="rec-opt">
        <div class="rec-opt-txt"><b>뒤집어서 자동 녹음</b>
          <span>폰을 엎어 두면 1.5초 뒤 녹음이 시작되고 화면은 검게 절전합니다. 다시 들면 자동 저장</span></div>
        <button class="sw" id="rec-face" role="switch" aria-checked="${faceOn ? "true" : "false"}" aria-label="뒤집어서 자동 녹음"${window.DeviceOrientationEvent ? "" : " disabled"}><i></i></button>
      </div>
      <div id="rec-save-area"></div>
      <div class="rec-note" id="rec-note">${wakeOK
        ? "녹음 중에는 화면이 저절로 꺼지지 않도록 화면 잠금을 걸어 둡니다(iOS 16.4+). 다만 직접 화면을 잠그거나 전화가 오면 Safari가 마이크를 끊습니다 — 종일 녹음은 충전기에 꽂고 화면을 켜 둔 채 쓰세요."
        : "이 브라우저는 녹음 중 화면 꺼짐 방지를 지원하지 않습니다(iOS 16.4+ Safari 필요). 화면이 꺼지거나 전화가 오면 녹음이 멈춥니다. 긴 회의·강의는 <b>아이폰 음성 메모</b>로 녹음해 공유 → Google 드라이브 → <b>" + esc(CONFIG.inboxFolder) + "</b>에 저장하면 맥이 전사합니다."}</div>
    </div>`,
    tall: false,
  });
  sheet._rec = true;
  S.recSheet = sheet;

  const timerEl = $("#rec-timer", sheet);
  const stateEl = $("#rec-state", sheet);
  const waveEl = $("#rec-wave", sheet);
  const mainBtn = $("#rec-main", sheet);
  const pauseBtn = $("#rec-pause", sheet);
  const fileBtn = $("#rec-file", sheet);
  const saveArea = $("#rec-save-area", sheet);
  const badgesEl = $("#rec-badges", sheet);
  const vadBtn = $("#rec-vad", sheet);
  let tick = null, raf = null;

  const recording = () => R.state === "recording" || R.state === "paused";

  /* 상태 배지 — 화면 꺼짐 방지·VAD */
  function paint() {
    const bits = [];
    if (R.wake === "held") bits.push(`<span class="rec-badge on">화면 꺼짐 방지 켜짐</span>`);
    else if (recording() && (R.wake === "denied" || R.wake === "released")) bits.push(`<span class="rec-badge">화면 꺼짐 방지 안 됨 · 화면이 꺼지면 끊깁니다</span>`);
    else if (recording()) bits.push(`<span class="rec-badge">화면 꺼짐 방지 대기</span>`);
    else if (!wakeOK) bits.push(`<span class="rec-badge">화면 꺼짐 방지 미지원</span>`);
    if (recording() && R.wantVad && (R.tapState === "dead" || R.signalDead)) {
      // v1.8.9: 탭이 죽었으면 0초 대신 정직하게 적는다
      bits.push(`<span class="rec-badge">${R.signalDead ? "말한 구간 — · 마이크 신호 없음" : "말한 구간 확인 중 · 화면을 탭하세요"}</span>`);
    } else if (R.vad || (vad && vadOK && !recording() && R.state === "idle")) {
      const t = recording() || R.state === "done" ? ` · 말한 구간 ${fmtClock(R.speechSec || 0)}` : "";
      bits.push(`<span class="rec-badge${recording() && R.speaking ? " on" : ""}">VAD${t}</span>`);
    } else if (recording() && R.wantVad && (R.stalledSec || 0) >= 6) {
      /* v1.9.4: 측정이 오래 멈춰 있으면(오디오 컨텍스트 굳음) 조용한 '확인 중' 대신 행동을 적는다 */
      bits.push(`<span class="rec-badge">측정 멈춤 · 탭하면 재개</span>`);
    } else if (recording() && R.wantVad) {
      // v1.6.1: iOS 가 AudioContext 를 잠가 아직 못 재고 있음 — 0초로 단정하지 않는다
      bits.push(`<span class="rec-badge">말한 구간 확인 중</span>`);
    }
    if (!bits.length) bits.push(`<span class="rec-badge">말한 구간만 담기 · 화면 꺼짐 방지</span>`);
    badgesEl.innerHTML = bits.join("");
  }

  vadBtn.addEventListener("click", () => {
    if (recording()) return;
    vad = !vad;
    saveSettings({ vad });
    vadBtn.setAttribute("aria-checked", vad ? "true" : "false");
    paint();
  });

  const faceBtn = $("#rec-face", sheet);
  faceBtn?.addEventListener("click", async () => {
    if (faceOn) {
      faceOn = false;
      setFaceDown(false);
      faceBtn.setAttribute("aria-checked", "false");
      toast("뒤집어서 자동 녹음을 껐습니다");
      return;
    }
    faceBtn.disabled = true;
    const r = await flip.enable();            // 탭 안에서 곧바로 센서 권한 요청
    const usable = r.ok || r.reason === "timeout" || r.reason === "unknown";
    if (usable) { unlockAudio(); ensureMicStandby({ gesture: true }).catch?.(() => {}); } // 마이크·오디오도 미리 열어 둔다(제스처가 있을 때)
    faceBtn.disabled = false;
    if (!usable) {
      return toast(r.reason === "unsupported" ? "이 브라우저는 센서를 지원하지 않습니다" : "아이폰 설정 → 앱 → 동작 및 방향 접근을 허용해야 쓸 수 있습니다");
    }
    faceOn = true;
    setFaceDown(true);
    faceBtn.setAttribute("aria-checked", "true");
    toast("폰을 엎어 두면 1.5초 뒤 녹음이 시작되고, 들면 자동 저장됩니다");
  });

  addRecListener(paint);
  paint();

  const bars = $$("i", waveEl);
  function draw() {
    if (R.state === "recording") {
      const lv = R.level();
      const h = 6 + lv * 52;
      const i = Math.floor(Date.now() / 90) % bars.length;
      bars[i].style.height = h.toFixed(1) + "px";
      for (let k = 0; k < bars.length; k++) {
        const cur = parseFloat(bars[k].style.height) || 6;
        bars[k].style.height = Math.max(6, cur * 0.92).toFixed(1) + "px";
      }
    }
    raf = requestAnimationFrame(draw);
  }

  function stopTimers() { clearInterval(tick); cancelAnimationFrame(raf); tick = null; raf = null; }

  function updateTimer() { timerEl.textContent = fmtClock(R.elapsedSec()); }

  mainBtn.addEventListener("click", async () => {
    if (R.state === "idle") {
      try {
        await R.start({ vad, keepMic: faceDownPref() });
      } catch (e) {
        return toast("마이크를 사용할 수 없습니다: " + (e.message || "권한 확인"));
      }
      haptic(12);
      // 30분마다 끊어 저장 + 기기 선저장 (수동 녹음도 동일하게)
      noteRecordingStart();
      beginLocalSession({ title: `새 녹음 ${fmtTime(new Date().toISOString())}`, type: localSettings().lastType || "daily" });
      startSegTimer(localSettings().lastType || "daily", Date.now());
      mainBtn.textContent = "정지";
      mainBtn.classList.add("stop");
      pauseBtn.disabled = false;
      vadBtn.disabled = true;
      stateEl.textContent = "녹음 중";
      if (vad && !R.vad) toast("이 브라우저에서는 침묵 건너뛰기를 켤 수 없습니다");
      paint();
      tick = setInterval(() => { updateTimer(); paint(); }, 250);
      draw();
      return;
    }
    if (R.state === "recording" || R.state === "paused") {
      const out = await R.stop();
      S.resume.armed = false;        // 직접 멈췄다 → 이어서 녹음 대기 없음
      stopSegTimer();
      stopTimers();
      haptic([10, 40, 10]);
      mainBtn.textContent = "다시";
      mainBtn.classList.remove("stop");
      pauseBtn.disabled = true;
      vadBtn.disabled = !vadOK;
      stateEl.textContent = "녹음 완료 · 저장하세요";
      saved = out;
      timerEl.textContent = fmtClock(R.elapsedSec());
      paint();
      showSaveForm(sheet, out, saveArea, () => { endLocalSession(); closeSheet(); });
      return;
    }
    // 다시
    saved = null;
    saveArea.innerHTML = "";
    timerEl.textContent = "00:00";
    stateEl.textContent = "대기 중";
    mainBtn.textContent = "시작";
    vadBtn.disabled = !vadOK;
    bars.forEach((b) => (b.style.height = "6px"));
    paint();
  });

  pauseBtn.addEventListener("click", () => {
    if (R.state === "recording") { R.pause(); pauseBtn.textContent = "재개"; stateEl.textContent = "일시정지"; }
    else if (R.state === "paused") { R.resume(); pauseBtn.textContent = "일시"; stateEl.textContent = "녹음 중"; }
    paint();
  });

  fileBtn.addEventListener("click", async () => {
    const f = await pickAudioFile();
    if (!f) return;
    if (f.size > 200 * 1024 * 1024) return toast("200MB 이하 파일만 올릴 수 있습니다");
    const dur = await probeDuration(f);
    saved = { blob: f, duration: dur, mime: f.type, name: f.name };
    stateEl.textContent = "파일 선택됨";
    timerEl.textContent = fmtClock(dur);
    showSaveForm(sheet, saved, saveArea, () => closeSheet());
  });

  // 시트 닫힐 때 정리 — 녹음 중이면 **버리지 않고 담긴 데까지 저장**한다(v1.5.1)
  sheet._onClose = () => {
    stopTimers();
    delRecListener(paint);
    S.recSheet = null;
    S.recStop = null;
    if (R.state === "recording" || R.state === "paused") quickSaveFromSheet();
    stopSegTimer();
  };

  // 상단 바·FAB 에서 이 시트의 녹음을 정지할 때
  S.recStop = () => { if (R.state === "recording" || R.state === "paused") mainBtn.click(); };

  // 탭 하나로 바로 녹음 시작(v1.5.1) — 마이크는 호출한 쪽이 제스처 안에서 이미 열었다
  if (autoStart) {
    try { mainBtn.click(); }
    catch (e) { console.warn("auto start", e); toast("녹음을 시작하지 못했습니다 · 아래 시작 버튼을 눌러 주세요"); }
  }
}

/* 시트를 내리거나 앱을 떠날 때 — 담긴 데까지 저장 */
async function quickSaveFromSheet() {
  const segIndex = S.seg.index;
  const segStart = S.seg.startAt || Date.now();
  const out = await S.recorder.stop();
  stopSegTimer();
  if (!out || !out.blob?.size) { endLocalSession({ saved: false }); return; }   // 빈 결과 = parts 가 유일한 사본
  const endAt = Date.now();
  const label = segmentRangeLabel(segStart, endAt);
  try {
    await saveRecordedOut(out, {
      title: segIndex === 0 ? `새 녹음 ${fmtTime(new Date(segStart).toISOString())}` : `${label} 녹음`,
      type: localSettings().lastType || "daily",
      startedAt: new Date(segStart).toISOString(),
      segment: { index: segIndex, start: new Date(segStart).toISOString(), end: new Date(endAt).toISOString(), label },
    });
    endLocalSession();
    toast("녹음을 저장했습니다");
  } catch {
    settleLocalSession();
    toast("기기에 보관했습니다 · 연결되면 올라갑니다");
  }
}

function showSaveForm(sheet, out, area, done) {
  const now = new Date();
  const defaultTitle = `새 녹음 ${fmtTime(now.toISOString())}`;
  area.innerHTML = `<div class="rec-save">
    <div class="field"><label>제목</label>
      <input id="rec-title" type="text" value="${esc(defaultTitle)}" placeholder="예: 현장 회의 메모"></div>
    <div class="field"><label>유형</label>
      <div class="chips" id="rec-types" style="padding:0">
        ${Object.entries(TYPES).map(([k, v], i) => `<button class="chip ${i === 0 ? "" : ""}" data-t="${k}">${v.label}</button>`).join("")}
      </div></div>
    <button class="btn btn-primary btn-block" id="rec-save">드라이브에 저장</button>
    <div style="font-size:11.5px;color:var(--muted-2);margin-top:8px;text-align:center">${recInfo(out)}</div>
  </div>`;

  let type = "daily";
  const chips = $$("#rec-types .chip", area);
  const setType = (t) => { type = t; chips.forEach((c) => c.classList.toggle("on", c.dataset.t === t)); };
  chips.forEach((c) => c.addEventListener("click", () => setType(c.dataset.t)));
  setType("daily");

  $("#rec-save", area).addEventListener("click", async (e) => {
    const btn = e.currentTarget;
        const title = ($("#rec-title", area).value || "").trim() || defaultTitle;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>';
    try {
      saveSettings({ lastType: type });   // 다음 30분 세그먼트의 유형으로 기억
      await saveRecording({ blob: out.blob, duration: out.duration, mime: out.mime, name: out.name, title, type, speechSec: out.speechSec, speechFromSec: out.speechFromSec });
      toast("저장했습니다");
      done();
    } catch (err) {
      console.error(err);
      btn.disabled = false;
      btn.textContent = "다시 저장";
      if (S.lastSave?.durable) endLocalSession();   // 큐에 들어갔으니 임시 적립은 사본(v1.8)
      toast("저장 실패: " + (err.message || "오류"));
    }
  });
}

function recInfo(out) {
  const bits = [];
  if (out?.vad && out.speechSec != null) {
    bits.push(`말한 구간 ${fmtClock(out.speechSec)} / 전체 ${fmtClock(out.duration || 0)}`);
  }
  bits.push(hasGemini() ? "Gemini 키가 있어 이 기기에서 바로 전사합니다" : "저장 후 맥이 전사합니다 (보통 몇 분~다음 실행)");
  return bits.join(" · ");
}

async function saveRecording({ blob, duration, mime, name, title, type, speechSec, speechFromSec }) {
  const ext = extFor(mime || blob.type, name || "");
  /* v1.8: 파일 이름 스탬프는 녹음 시작 시각 — 복구·수동 저장 모두 타임라인에 제자리로 들어간다. */
  const startDate = new Date(Date.now() - (duration || 0) * 1000);
  const base = recordingBase({ startedAt: startDate.toISOString(), type, tag: uid(6) });
  const fileName = `${base}.${ext}`;
  const meta = {
    schema: "hemory.transcript.v1",
    id: base,
    title,
    type,
    started_at: new Date(Date.now() - (duration || 0) * 1000).toISOString(),
    duration_sec: Math.round(duration || 0),
    speech_sec: speechSec != null ? Math.round(speechSec) : undefined,
    speech_from_sec: speechSec != null && speechFromSec ? Math.round(speechFromSec) : undefined,
    speech_sec_live: speechSec != null ? Math.round(speechSec) : undefined,
    gaps: (S.recorder.gaps || []).length ? S.recorder.gaps.slice() : undefined,
    source: "web",
    status: "pending",
    language: "ko",
    summary: {},
    speakers: [],
    segments: [],
    created_at: new Date().toISOString(),
  };
  const legacyLoc = currentLocation();            // v2.0.0 — 녹음 시작에 잡아 둔 현재 위치(없으면 안 넣음)
  if (legacyLoc) meta.location = legacyLoc;

  if (S.mode !== "live") {
    toast("데모에서는 저장되지 않습니다");
    return;
  }

  // 1) 즉시 전사 (Gemini 키 + 18MB 이하)
  if (hasGemini() && blob.size < 18 * 1024 * 1024) {
    try {
      const data = await geminiTranscribe(blob, { hint: `제목: ${title} / 유형: ${type}` });
      Object.assign(meta, {
        title: data.title || title,
        type: TYPES[data.type] ? data.type : type,
        summary: {
          one_line: data.one_line || "",
          bullets: data.bullets || [],
          agenda: data.agenda || [],
          decisions: data.decisions || [],
          actions: data.actions || [],
          keywords: data.keywords || [],
        },
        speakers: data.speakers || [],
        segments: data.segments || [],
        status: "done",
        engine: { asr: "gemini", model: CONFIG.geminiModel, summarized_by: "gemini" },
      });
      /* v2.0.0: 유형은 LLM 값을 그대로 쓰지 않고 화자·주제 규칙으로 한 번 더 정한다(근거 없으면 work 아님) */
      const cls = classifyType({
        segments: meta.segments, summary: meta.summary,
        speakerNames: {}, rules: localSettings().typeRules || {}, llmType: data.type, title: meta.title,
      });
      if (TYPES[cls.type]) meta.type = cls.type;
    } catch (e) {
      console.warn("quick transcribe failed", e);
      toast("기기 전사 실패 → 맥 전사로 넘깁니다");
    }
  }

  const parent = meta.status === "done" ? await drive.monthFolder() : await drive.inbox();

  // 0) 기기에 먼저 안전 저장 (업로드가 중간에 끊겨도 살아남게)
  S.lastSave = { durable: false, base };
  try {
    await store.pendingPut({ id: fileName, blob, name: fileName, parent, mime: mimeFor(ext), at: Date.now(), title, type, duration, speechSec, meta });
    S.lastSave = { durable: true, base };
  } catch (e) { console.warn("local first save failed", e); }

  let audioFile;
  try {
    audioFile = await uploadWithRetry(blob, fileName, parent, mimeFor(ext));
  } catch (e) {
    // pending 큐에 이미 있다 — 다음 동기화에서 다시 올라간다
    toast("기기에 보관했습니다 · 연결되면 올라갑니다", 3200);
    throw e;
  }
  meta.audio = { file_id: audioFile.id, file_name: fileName, size: blob.size };

  await drive.upload(new Blob([JSON.stringify(meta, null, 2)], { type: "application/json" }), `${base}.json`, parent, { mimeType: "application/json" });
  await store.pendingDel(fileName).catch(() => {});

  S.records.unshift(normalizeRecord(meta, { id: audioFile.id + "-json", name: `${base}.json`, modifiedTime: new Date().toISOString(), base, folderName: "" }, { id: audioFile.id, name: fileName }));
  reindex();
  renderTimeline();
  setTimeout(() => syncNow(), 800);
}

async function uploadWithRetry(blob, fileName, parent, mime) {
  try {
    /* 이름만으로 중복 확인 — 파이프라인이 _inbox 에서 월 폴더로 옮긴 사본도 잡는다. */
    const dup = await drive.findByName(fileName).catch(() => null);
    if (dup && (!dup.size || Number(dup.size) === blob.size)) return dup;
    return await drive.upload(blob, fileName, parent, { mimeType: mime });
  } catch (e) {
    /* 여기서 pendingPut 으로 덮어쓰지 않는다 — 호출부가 넣어 둔 meta(전사·제목·길이)가 사라진다. */
    throw new Error("네트워크 문제로 기기에 보관했습니다. 연결되면 다시 올라갑니다.");
  }
}

async function uploadTranscriptForExisting(rec, data, blob) {
  const root = await drive.ensureRoot();
  const parent = await drive.monthFolder();
  const base = rec.base || rec.id;
  const cls = classifyType({
    segments: data.segments || [], summary: data,
    speakerNames: rec.speakerNames || {}, rules: localSettings().typeRules || {}, llmType: data.type, title: data.title || rec.title,
  });
  const meta = {
    schema: "hemory.transcript.v1",
    id: base,
    title: data.title || rec.title,
    type: TYPES[cls.type] ? cls.type : "etc",
    started_at: rec.started_at,
    duration_sec: Math.round(data.segments?.length ? Math.max(...data.segments.map((s) => s.end || s.start)) : rec.duration_sec || 0),
    source: rec.source,
    status: "done",
    language: "ko",
    summary: {
      one_line: data.one_line || "", bullets: data.bullets || [], agenda: data.agenda || [],
      decisions: data.decisions || [], actions: data.actions || [], keywords: data.keywords || [],
    },
    speakers: data.speakers || [],
    segments: data.segments || [],
    audio: { file_id: rec.audioId, file_name: rec.audioName },
    engine: { asr: "gemini", model: CONFIG.geminiModel, device: "browser" },
  };
  await drive.upload(new Blob([JSON.stringify(meta, null, 2)], { type: "application/json" }), `${base}.json`, parent, { mimeType: "application/json" });
  // 원본이 _inbox 에 있으면 월 폴더로 이동
  if (rec.folderName === CONFIG.inboxFolder && rec.audioId) {
    await drive.req(`/files/${rec.audioId}?addParents=${parent}&removeParents=${rec.folderId || ""}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
  }
}

/* ────────────────────────────────── 예약 녹음 · 유실 방지 ──
   v1.6.2: 예약 바를 매초 innerHTML 로 통째로 다시 그리면 종료 버튼 노드가 손가락이 닿는
   순간 교체되어 click 이벤트가 아예 사라진다("종료를 눌러도 안 꺼짐"). 그래서 골격은
   상태가 바뀔 때 한 번만 만들고, 매초 시간 글자만 갈아끼운다. 클릭은 바 하나에 위임한다. */
function renderAutoBar() {
  const bar = $("#auto-bar");
  if (!bar) return;
  const now = new Date();
  const day = scheduleActiveNow(now);
  const slot = scheduleSlotOf(now, day);
  const muted = !!slot && mutedAutoSlot(autoMute(), slot.id, now.getTime());
  const mode = S.mode === "live" ? (S.auto.on ? "rec" : muted ? "muted" : "") : "";
  if (!mode) {
    document.body.classList.remove("autobar-on");
    if (bar.dataset.mode) { bar.hidden = true; bar.innerHTML = ""; delete bar.dataset.mode; bar.classList.remove("show"); }
    return;
  }
  bar.hidden = false;
  bar.classList.add("show");
  /* v1.9.4 — 배너가 타임라인 마지막 카드를 가리지 않게 화면 아래 여백을 늘린다(app.css) */
  document.body.classList.toggle("autobar-on", mode === "rec");
  if (bar.dataset.mode !== mode) {
    bar.dataset.mode = mode;
    bar.innerHTML = mode === "rec"
      ? `<span class="ab-dot"></span>
    <div class="ab-main"><b>예약 녹음 중</b><span id="ab-info"></span></div>
    <span class="ab-wave" id="ab-wave" aria-hidden="true"></span>
    <button class="ab-stop" id="ab-stop" type="button">종료</button>`
      : `<span class="ab-dot muted"></span>
    <div class="ab-main"><b>이번 예약 녹음은 꺼 두었습니다</b><span id="ab-info"></span></div>
    <button class="ab-again" id="ab-again" type="button">다시 켜기</button>`;
    paintWaveBars($("#ab-wave", bar), 11);
  }
  const info = $("#ab-info", bar);
  if (!info) return;
  if (mode === "rec") {
    const el = (Date.now() - S.auto.startedAt) / 1000;
    /* v1.8.9: 말한 구간은 '측정이 살아 있을 때만' 숫자로 적는다.
       탭(analyser)이 죽어 있으면 00:00 이 아니라 '확인 중 · 화면을 탭하세요'.
       배너 오른쪽에는 목소리를 따라 움직이는 실시간 그래프가 함께 선다. */
    const label = speechLabel({
      ready: S.recorder.speechReady,
      tapState: S.recorder.tapState,
      signalDead: S.recorder.signalDead,
      ctxRunning: !S.recorder.ctx || S.recorder.ctx.state === "running",
      speechSec: S.recorder.speechSec || 0,
      speechFromSec: S.recorder.speechFromSec || 0,
      stalledSec: S.recorder.stalledSec || 0,
      elapsedSec: el,
    });
    const speech = S.recorder.speechSec || 0;
    const total = (S.seg.speechTotal || 0) + speech;
    const extra = S.recorder.speechReady && S.seg.index > 0 ? ` · 합계 ${fmtClock(total)}` : "";
    info.textContent = `${day?.start || ""}~${day?.end || ""} · ${fmtClock(el)} · ${label}${extra}`;
  } else {
    const end = new Date(slot.until);
    info.textContent = `${hhmm(slot.startMin)}~${hhmm(slot.endMin)} 예약 · ${hhmm(end.getHours() * 60 + end.getMinutes())}까지 자동 시작 안 함`;
  }
}

/* 예약 바 클릭 — 바가 매초 다시 그려져도 핸들러는 한 번만 걸린다 */
function onAutoBarClick(e) {
  if (e.target.closest(".ab-stop")) { stopAutoRecording({ reason: "manual" }); return; }
  if (e.target.closest(".ab-again")) { resumeAutoSlot(); }
}

/* "다시 켜기" — 억제를 풀고 이 제스처 안에서 바로 시작한다 */
async function resumeAutoSlot() {
  const day = scheduleActiveNow();
  clearAutoMute();
  if (!day) { renderAutoBar(); return; }
  const ok = await startAutoRecording(day);
  renderAutoBar();
  if (!ok) toast("예약 녹음을 다시 켜지 못했습니다 · 화면을 한 번 탭해 주세요", 3200);
}

async function startAutoRecording(day) {
  if (S.mode !== "live" || S.auto.on || S.auto.pending || S.auto.stopping) return false;
  if (S.sheet?._rec) return false;
  if (!recorderIdle()) return false;
  const now = new Date();
  const slot = scheduleSlotOf(now, day || scheduleActiveNow(now));
  if (slot && mutedAutoSlot(autoMute(), slot.id, now.getTime())) return false;   // 사용자가 끈 슬롯
  S.auto.pending = true;
  try {
    // 뒤집어 녹음 대기 중이면 마이크를 계속 들고 있다(다음 엎기에도 바로 시작)
    vpShutdown();                       // 녹음 시작 전에 미리듣기 엔진·세션을 완전히 내린다(v1.9.2)
    await S.recorder.start({ vad: localSettings().vad !== false, keepMic: faceDownPref() });
  } catch (e) {
    // iOS 는 사용자 조작 없이는 마이크를 열지 못할 때가 있다 → 화면을 한 번 탭하면 다시 시도
    console.warn("auto start blocked", e);
    S.auto.pending = false;
    S.auto.failAt = Date.now();
    armGestureRetry();
    return false;
  }
  S.auto.pending = false;
  S.auto.failAt = 0;
  S.auto.on = true;
  S.auto.startedAt = Date.now();
  S.auto.type = getSchedule().type || "daily";
  noteRecordingStart(new Date(S.auto.startedAt).toISOString());
  beginLocalSession({ title: `예약 녹음 ${fmtTime(new Date().toISOString())}`, type: S.auto.type });
  startSegTimer(S.auto.type, S.auto.startedAt);
  haptic(12);
  clearInterval(S.auto.timer);
  S.auto.timer = setInterval(renderAutoBar, 1000);
  renderAutoBar();
  toast(`예약 녹음을 시작했습니다${day?.start ? ` (${day.start}~${day.end})` : ""}`);
  return true;
}

/* ── 마이크 스트림이 무음이 됐을 때 다시 연결 (v1.8.9) ─────────────
   탭을 다시 붙여도 정확히 0 이면 iOS 쪽 캡처가 실제로 죽은 것이다.
   순서(검토 반영): 새 스트림 열기 → 녹음을 새 스트림으로 옮기고 지금 파일 마감 → 그 뒤에 옛 트랙 정리.
   옛 트랙을 먼저 stop 하면 MediaRecorder 가 스스로 멈춰 마지막 청크를 잃는다.
   실패할수록 간격을 늘리고(2→5->15분), 제스처에서는 바로 시도한다. */
let _micRecoverBusy = false;
let _micRecoverAt = 0;
let _micRecoverGap = 30 * 1000;
const MIC_RECOVER_MAX_GAP = 15 * 60 * 1000;
/* 실기 진단 — 설정의 '버전' 글씨 5번(미리듣기 진단)을 켜 둔 때만 토스트로 보인다.
   아이폰에서 복귀 뒤 마이크가 안 살아나면 이 줄들이 원인을 가른다. */
function micLog(msg) {
  try { console.info("[mic]", msg); } catch {}
  if (_vpDebug) toast(String(msg), 3000);
}
function stopTracks(stream) { try { stream?.getTracks?.().forEach((x) => x.stop()); } catch {} }
async function recoverMicStream(reason = "", { gesture = false } = {}) {
  if (S.mode !== "live" || _micRecoverBusy) return false;
  if (S.recorder.state !== "recording" || S.auto.stopping) return false;
  if (!gesture && document.visibilityState !== "visible") return false;
  if (!gesture && Date.now() - _micRecoverAt < _micRecoverGap) return false;
  _micRecoverAt = Date.now();
  _micRecoverBusy = true;
  try {
    if (S.seg.rotating) { try { await S.seg.rotating; } catch {} }
    const R = S.recorder;
    /* v1.9.3 (클로드 검토) — 판정을 둘로 나눈다: ‘마이크가 죽었다’와 ‘측정이 죽었다’.
       ① 컨텍스트가 running 이 아니면 마이크를 건드리지 않고 컨텍스트만 살린다. */
    if (R.ctx && R.ctx.state !== "running" && repairAudio({ gesture })) {
      R.verifyTap?.();
      micLog(`오디오 재시작 · ctx=${R.ctx?.state}`);
      toast("녹음 측정을 다시 연결했습니다", 2400);
      renderAutoBar();
      return true;
    }
    /* ② 대여가 살아 있으면 그 스트림을 그대로 쓴다(권한 창 재노출·기존 트랙 끊김 방지).
       예전에는 항상 getUserMedia 를 다시 불렀는데, 방금 허용한 스트림을 버리는 셈이었다. */
    const lease = micStatus().live ? micStream() : null;
    if (lease && lease !== S.recorder.stream) {
      const old = S.recorder.stream;
      await segRotate({ stream: lease });
      if (old && old !== lease) stopTracks(old);
      try { S.recorder.verifyTap(); } catch {}
      _micRecoverGap = 2 * 60 * 1000;
      micLog(`스트림 교체(대여) · ${reason}`);
      toast("마이크를 다시 연결했습니다 · 녹음을 이어 갑니다", 3200);
      renderAutoBar();
      if (S.res.on) renderResBar();
      console.info("mic stream adopted", reason);
      return true;
    }
    /* ③ 같은 스트림이 살아 있는데도 0 이면, 마이크를 다시 열기 전에 컨텍스트를 새로 만든다
       (running 이지만 당기지 않는 그래프·샘플레이트 불일치).
       v1.9.9: 다만 컨텍스트 시계가 살아 있으면(state running + currentTime 진행 = ctxClockOk true)
       컨텍스트 문제가 아니라 스트림이 무음인 것 — 그때 repairAudio 는 첫 분기에서 rebuildTap 만
       하고 true 를 돌려줘, '녹음 측정을 다시 연결했습니다' 토스트만 반복하고 reopenMic() 로
       승격하지 못했다(트랙 live·ctx 건강·분석값 정확히 0 인 '살아 있는데 무음인 트랙'에서 영구
       루프). 컨텍스트가 건강하면 ③ 을 건너뛰고 ④ 마이크를 새로 연다. */
    const ctxHealthy = R.ctx?.state === "running" && R.ctxClockOk?.() === true;
    if (lease && !ctxHealthy && repairAudio({ gesture, force: true })) {
      R.verifyTap?.();
      _micRecoverGap = 2 * 60 * 1000;
      micLog(`오디오 컨텍스트 재생성 · ${reason}`);
      toast("녹음 측정을 다시 연결했습니다", 2400);
      renderAutoBar();
      return true;
    }
    const r = await reopenMic();
    if (!r?.ok || !r.stream) {
      _micRecoverGap = Math.min(MIC_RECOVER_MAX_GAP, _micRecoverGap * 2);
      toast("마이크를 다시 열지 못했습니다 · 화면을 한 번 탭해 주세요", 3800);
      return false;
    }
    if (S.recorder.state !== "recording" || S.auto.stopping) {   // [종료] 와의 경합
      stopTracks(r.stream);
      return false;
    }
    const prevStream = S.recorder.stream;
    await segRotate({ stream: r.stream });                        // 새 스트림으로 교체 + 옛 파일 마감
    const prev = r.old || null;
    if (prev && prev !== r.stream) stopTracks(prev);               // 이제야 옛 트랙 정리
    if (prevStream && prevStream !== r.stream && prevStream !== prev) stopTracks(prevStream);
    try { S.recorder.verifyTap(); } catch {}
    _micRecoverGap = 2 * 60 * 1000;                                // 성공하면 간격 초기화
    toast("마이크를 다시 연결했습니다 · 녹음을 이어 갑니다", 3200);
    renderAutoBar();
    if (S.res.on) renderResBar();
    console.info("mic stream recovered", reason);
    return true;
  } catch (e) {
    _micRecoverGap = Math.min(MIC_RECOVER_MAX_GAP, _micRecoverGap * 2);
    console.warn("mic recover failed", e);
    return false;
  } finally {
    _micRecoverBusy = false;
  }
}

async function stopAutoRecording({ reason = "end" } = {}) {
  if (!S.auto.on || S.auto.stopping) return;
  S.auto.stopping = true;
  /* 사용자가 직접 껐다면 저장보다 먼저 억제를 걸어 둔다 — 저장이 늦거나 실패해도
     틱·화면 복귀가 다시 켜지 못하게 (이 순서가 "안 꺼짐"의 핵심 방어선) */
  if (reason === "manual") setAutoMute(scheduleSlotOf(new Date(), scheduleActiveNow()));
  S.resume.armed = false;            // 예약 녹음을 멈추면 '이어서 녹음' 대기도 끝난다
  clearInterval(S.auto.timer);
  S.auto.timer = null;
  stopSegTimer();
  const type = S.auto.type || "daily";
  let out = null;
  try {
    // 진행 중인 30분 회전이 있으면 끝나기를 기다린다(그러지 않으면 새 recorder 가 고아로 남는다)
    if (S.seg.rotating) { try { await S.seg.rotating; } catch {} }
    out = await S.recorder.stop();
  } catch (e) {
    console.warn("auto stop failed", e);
    try { S.recorder.cancel(); } catch {}     // 그래도 사용자에게는 확실히 꺼진 상태로
  } finally {
    S.auto.on = false;
    renderAutoBar();
  }
  const segIndex = S.seg.index;
  const segStart = S.seg.startAt || S.auto.startedAt;
  if (!out || !out.blob?.size) { endLocalSession({ saved: false }); S.auto.stopping = false; return; }
  const endAt = Date.now();
  const label = segmentRangeLabel(segStart, endAt);
  const title = segIndex === 0
    ? `예약 녹음 ${fmtTime(new Date(segStart).toISOString())}`
    : `${label} 녹음`;
  try {
    await saveRecordedOut(out, {
      title, type,
      startedAt: new Date(segStart).toISOString(),
      segment: { index: segIndex, start: new Date(segStart).toISOString(), end: new Date(endAt).toISOString(), label },
    });
    endLocalSession();
    toast(reason === "end" ? "예약 시간이 끝나 자동 저장했습니다" : "예약 녹음을 저장했습니다 · 이 시간대에는 다시 켜지 않습니다", 3600);
  } catch (e) {
    settleLocalSession();
    toast("기기에 보관했습니다 · 연결되면 올라갑니다");
  } finally {
    /* v1.8: stopping 은 저장·임시버퍼 정리가 끝난 뒤에 풀어야 한다. 저장이 끝나기 전에
       풀면 그 사이의 복귀·틱이 같은 세션을 다시 건드릴 수 있다. */
    S.auto.stopping = false;
  }
}

function schedTick() {
  if (S.mode !== "live") return;
  const now = new Date();
  const day = scheduleActiveNow(now);
  const slot = scheduleSlotOf(now, day);
  const act = nextAutoAction({
    active: !!day, slotId: slot?.id || "", now: now.getTime(),
    on: S.auto.on, pending: S.auto.pending, stopping: S.auto.stopping,
    busy: !recorderIdle(), failAt: S.auto.failAt, mute: autoMute(),
  });
  if (act === "start") startAutoRecording(day);
  else if (act === "stop") stopAutoRecording({ reason: "end" });
  else renderAutoBar();          // 꺼 둔 슬롯 표시를 새로 그리고, 창이 끝나면 내린다
}

function armGestureRetry() {
  if (S.auto.gestureBound) return;
  S.auto.gestureBound = true;
  /* v1.9.9: pointerdown 은 iOS 가 사용자 동작(제스처)으로 인정하지 않는다 — 미디어 요청이
     묶여 예약 시작이 막혔을 때 이 탭으로 다시 열도록 pointerup·touchend·click·keydown 을 기다린다. */
  const events = ["pointerup", "touchend", "click", "keydown"];
  const retry = () => {
    events.forEach((t) => document.removeEventListener(t, retry, true));
    S.auto.gestureBound = false;
    S.auto.failAt = 0;
    schedTick();
  };
  events.forEach((t) => document.addEventListener(t, retry, true));
}

/* 화면이 가려지기 직전까지 모인 오디오를 잃지 않게 저장한다 */
let _rescueBusy = false;
async function rescueRecording(reason = "hidden") {
  const R = S.recorder;
  if (R.state !== "recording" && R.state !== "paused") return;
  if (_rescueBusy || S.auto.stopping) return;   // 예약 종료 저장과 겹치지 않게(v1.8)
  _rescueBusy = true;
  try {
    const wasAuto = S.auto.on;
    const wasFace = S.face.active || S.face.pending;
    const wasRes = S.res.on;
    const kindType = wasAuto ? (S.auto.type || "daily") : wasRes ? (S.res.type || "daily") : (localSettings().lastType || "daily");
    clearInterval(S.auto.timer);
    S.auto.timer = null;
    clearInterval(S.res.timer);
    S.res.timer = null;
    stopSegTimer();
    const segIndex = S.seg.index;
    const segStart = S.seg.startAt || Date.now();
    const out = await R.stop();
    S.auto.on = false;
    S.res.on = false;
    renderResBar();
    /* 떠날 때 녹음 중이었다면 돌아왔을 때 이어서 녹음한다(v1.5.1) —
       앱 전환으로 iOS 가 캡처를 멈추므로 그때까지는 반드시 저장하되, 세션은 이어진다. */
    S.resume = { armed: true, kind: wasFace ? "face" : wasAuto ? "auto" : wasRes ? "resume" : "manual", type: kindType, at: Date.now() };
    S.face.active = false;
    S.face.pending = false;
    clearInterval(S.face.timer);
    S.face.timer = null;
    hideSleepOverlay();
    flip.markStopped();
    renderAutoBar();
    if (S.sheet?._rec) closeSheet();
    if (!out || !out.blob?.size) { endLocalSession({ saved: false }); return; }   // 빈 결과 = parts 가 유일한 사본
    const endAt = Date.now();
    const label = segmentRangeLabel(segStart, endAt);
    const title = wasAuto
      ? `예약 녹음 ${fmtTime(new Date(segStart).toISOString())}`
      : `자동 저장 ${fmtTime(new Date(segStart).toISOString())}`;
    await saveRecordingFast({
      blob: out.blob, duration: out.duration, mime: out.mime, title,
      type: wasAuto ? S.auto.type : kindType, speechSec: out.speechSec, recTag: out.tag || null,
      started_at: new Date(segStart).toISOString(), loc: await segmentLocation(),
      segment: { index: segIndex, start: new Date(segStart).toISOString(), end: new Date(endAt).toISOString(), label },
    });
    endLocalSession();
  } catch (e) {
    console.warn("rescue save failed", reason, e);
    settleLocalSession();          // 큐에 들어갔으면 임시 적립은 사본이다(v1.8)
  } finally {
    _rescueBusy = false;
  }
}

/* 업로드는 앱 안에서 한 번에 하나 — PWA 창과 탭, 큐 재전송과 직접 업로드가 겹치면
   같은 파일이 2초 간격으로 두 번 올라간다(11/29 실제 사례).
   v1.8 수정: 잠금 콜백 안에서 난 오류를 잠금 실패로 오해해 **한 번 더 실행**하면
   바로 그 중복 업로드가 된다. 시작 여부를 기억해 다시 돌리지 않는다. */
let _uploadChain = Promise.resolve();
function withUploadLock(fn) {
  const locks = navigator.locks;
  if (locks?.request) {
    let started = false;
    const wrapped = locks.request("hemory-upload", async (lock) => { started = true; return await fn(lock); });
    return wrapped.catch((e) => {
      if (started) throw e;                 // fn 안의 오류 — 재실행 금지
      /* 잠금 자체를 못 쓰는 환경만 아래 폴백으로 */
      const p = _uploadChain.then(() => fn(), () => fn());
      _uploadChain = p.catch(() => {});
      return p;
    });
  }
  const p = _uploadChain.then(() => fn(), () => fn());
  _uploadChain = p.catch(() => {});
  return p;
}

/* 기기 큐에 먼저 넣고, 이어서 드라이브 업로드를 시도한다(성공하면 큐에서 제거) */
async function saveRecordingFast({ blob, duration, mime, title, type = "daily", speechSec, started_at = null, segment = null, source = "web", nameTag = null, sid = null, recTag = null, loc = undefined }) {
  if (S.mode !== "live") throw new Error("데모에서는 저장되지 않습니다");
  const ext = extFor(mime || blob.type, "");
  /* v1.8 — 파일 이름의 스탬프는 '녹음 시작 시각'이다.
     파일 이름이 유일한 시작 시각 근거라서(파이프라인 parse_stamp, 앱의 pendingRecord),
     저장 시점(복구를 누른 오늘)으로 만들면 11/26 녹음이 오늘로 들어가 버렸다.
     세션 id 가 있으면 그 태그로 이름을 결정적으로 만들어, 같은 녹음을 다시 저장해도
     이름이 같아 진다(중복 사본 방지). */
  const startMs = started_at ? Date.parse(started_at) : NaN;
  const startDate = Number.isFinite(startMs) && startMs > 0 ? new Date(startMs) : new Date();
  const startedIso = startDate.toISOString();
  /* sid 를 인자로 받는다 — 복구(recoverPartGroup)가 녹음 중인 세션의 parts 를
     실수로 지우지 않게. 기본값만 지금 세션을 쓴다. */
  const sessionId = sid === null ? (S.segSession?.id || "") : sid;
  const rtag = recTag == null ? (S.recorder?._recTag || 1) : recTag;
  const tag = nameTag || (sessionId ? (recTagName(sessionId, rtag) || uid(6)) : uid(6));
  const base = recordingBase({ startedAt: startedIso, type, tag });
  const fileName = `${base}.${ext}`;
  const mimeType = mimeFor(ext);
  /* v2.0.0 — 이 녹음의 위치(best-effort). 복구본처럼 loc=null 을 명시하면 붙이지 않는다. */
  const location = freshLocation(loc === undefined ? (S.seg.loc || S.geo.loc) : loc);
  let parent = null;
  try { parent = await drive.inbox(); } catch {}
  S.lastSave = { durable: false, base };
  // 1) 로컬 큐(IndexedDB)에 먼저 보관 — 화면이 가려져도 유실되지 않게.
  //    같은 트랜젝션에서 parts(임시 적립)도 지운다 — 이중으로 남기지 않기 위해서.
  try {
    await store.commitPending({ id: fileName, blob, name: fileName, parent, mime: mimeType, at: Date.now(), title, type, duration, speechSec, started_at: startedIso, segment, loc: location }, sessionId, { keepTag: S.recorder.state === "recording" ? S.recorder._recTag : 0 });
    S.lastSave = { durable: true, base };     // 이 시점부터 오디오는 기기에 안전하다
  } catch (e) {
    console.warn("queue failed", e);
    try {
      await store.pendingPut({ id: fileName, blob, name: fileName, parent, mime: mimeType, at: Date.now(), title, type, duration, speechSec, started_at: startedIso, segment, loc: location });
      S.lastSave = { durable: true, base };
    } catch {}
  }
  // 2) 드라이브 업로드 시도 — 실패해도 로컬 큐에 남으므로 배지를 갱신하고 다시 알린다
  if (parent) {
    try {
      await withUploadLock(async () => {
        const still = await store.pendingGet(fileName).catch(() => null);
        if (!still) return;                                      // 다른 경로가 이미 올렸다
        const dup = await drive.findByName(fileName).catch(() => null);
        /* 이름이 같아도 크기가 다르면 다른 파일이다 — 있으면 올리지 않고, 크기가 어긋나면 올린다. */
        if (!dup || (dup.size && Number(dup.size) !== blob.size)) await drive.upload(blob, fileName, parent, { mimeType });
        /* 위치 sidecar(`<base>.loc.json`)도 같은 `_inbox` 에 올린다. 실패하면 큐에 남겨 다시 시도한다. */
        let locOk = true;
        if (location) locOk = await uploadLocationSidecar(base, parent, location);
        if (locOk) await store.pendingDel(fileName).catch(() => {});
      });
    } catch (e) {
      refreshQueue({ force: true });
      throw e;
    }
  } else {
    refreshQueue({ force: true });
    throw new Error("연결되지 않아 기기에만 보관했습니다");
  }
  refreshQueue({ force: true });
  syncNow().catch(() => {});
  return fileName;
}

/* 대기 중 업로드 재시도 (v1.7)
   오프라인이거나 토큰이 만료되어 드라이브에 못 올린 녹음은 IndexedDB(pending)에 남는다.
   예전에는 동기화가 성공했을 때만 재전송해서, 비행기모드에서 저장한 녹음이 계속 방치됐다.
   이제 온라인·화면 복귀·앱 시작·30초 틱에서 조건을 보고(실패할수록 간격을 늘려) 보낸다. */
let _queueRefreshAt = 0;
async function refreshQueue({ force = false } = {}) {
  if (Date.now() - _queueRefreshAt < 2000 && !force) return;
  _queueRefreshAt = Date.now();
  try {
    S.queue.count = await store.pendingCount();   // Blob 을 읽지 않고 개수만 — 30초마다 불러도 가볍다
  } catch { return; }
  renderQueueDot();
}

function renderQueueDot() {
  const el = $("#queue-dot");
  if (!el) return;
  const n = S.queue.count || 0;
  el.hidden = n === 0;
  el.dataset.fails = S.queue.fails ? "1" : "0";
  const num = $("#queue-n", el);
  if (num) num.textContent = n > 9 ? "9+" : String(n);
  el.title = n ? `업로드 대기 ${n}건 · 탭해서 지금 올리기` : "";
  el.setAttribute("aria-label", n ? `업로드 대기 ${n}건` : "업로드 대기 없음");
}

function queueTick(force = false) {
  if (S.mode !== "live") return;
  if (S.queue.busy) return;
  const due = force || queueDue({
    now: Date.now(), lastTry: S.queue.lastTry, fails: S.queue.fails, count: S.queue.count,
    online: navigator.onLine !== false, visible: document.visibilityState === "visible",
  });
  if (due && S.queue.count > 0) { S.queue.lastTry = Date.now(); flushPending().catch(() => {}); }
  else refreshQueue();
}

async function flushPending({ manual = false } = {}) {
  if (S.mode !== "live" || S.queue.busy) return { sent: 0 };
  let items = [];
  try { items = await store.pendingAll(); } catch { return { sent: 0 }; }
  S.queue.count = items.length;
  renderQueueDot();
  if (!items.length) { S.queue.fails = 0; if (manual) toast("대기 중인 업로드가 없습니다"); return { sent: 0 }; }
  S.queue.busy = true;
  let sent = 0, failed = 0;
  try {
    /* v1.8: 업로드는 앱 안에서 한 번에 하나만(Web Lock). 직접 업로드·큐 재전송·다른 탭이
       겹치면 같은 파일이 두 번 올라간다. */
    await withUploadLock(async () => {
      for (const it of items) {
        try {
          const cur = await store.pendingGet(it.id).catch(() => null);
          if (!cur) { sent++; continue; }                   // 다른 경로가 이미 올렸다
          const parent = cur.parent || await drive.inbox();
          /* 재시도 항목(또는 복구본)은 이미 올라갔는지 먼저 본다 — 이름 기준이라
             파이프라인이 월 폴더로 옮긴 뒤에도 찾는다. */
          /* 항상 이름으로 먼저 확인한다(항목당 조회 1회) — "응답을 못 받았지만 실제로는 올라간" 경우의
             중복을 막는 유일한 방어선이다. 크기가 다르면 다른 파일이므로 올린다. */
          const found = await drive.findByName(cur.name).catch(() => null);
          const clean = found && (!found.size || Number(found.size) === cur.blob.size);
          if (!clean) await drive.upload(cur.blob, cur.name, parent, { mimeType: cur.mime });
          /* v2.0.0 — 위치 sidecar 도 함께 재전송(있는 항목만). 실패하면 큐에 남겨 다시 시도한다. */
          let locOk = true;
          if (cur.loc) locOk = await uploadLocationSidecar(String(cur.name).replace(/\.[a-z0-9]+$/i, ""), parent, cur.loc);
          if (locOk) await store.pendingDel(cur.id);
          sent++;
        } catch {
          /* 실패는 절대 자동 폐기하지 않는다 — 횟수만 올려 두고 **다음 항목으로 계속**.
             (break 로 두면 400 같은 한 항목이 큐 전체를 막는다) */
          try {
            const cur = await store.pendingGet(it.id);
            if (cur) await store.pendingPut({ ...cur, attempts: (cur.attempts || 0) + 1, lastError: String(Date.now()) });
          } catch {}
          failed++;
        }
      }
    });
  } finally { S.queue.busy = false; }
  S.queue.lastTry = Date.now();
  S.queue.fails = sent ? 0 : (S.queue.fails || 0) + 1;
  await refreshQueue({ force: true });
  if (sent) syncNow().catch(() => {});
  if (manual) toast(sent ? `${sent}건을 드라이브에 올렸습니다` : "지금은 올리지 못했습니다 · 연결을 확인해 주세요", 3000);
  return { sent };
}

/* 업로드 대기 목록 — 탭하면 지금 올리기 */
async function openQueueSheet() {
  let items = [];
  try { items = await store.pendingAll(); } catch { items = []; }
  const rows = items.slice(0, 20).map((it) => `<div class="del-row"><span class="dr-t">${esc(fmtDay(it.at))} ${esc(fmtTime(it.at))}</span><span class="dr-n">${esc(it.title || it.name || "녹음")} · ${Math.max(1, Math.round((it.blob?.size || 0) / 1024))}KB</span></div>`).join("");
  const sheet = openSheet({
    title: "업로드 대기",
    sub: items.length ? `${items.length}건이 기기에 보관되어 있습니다 · 연결되면 자동으로 올라갑니다` : "대기 중인 녹음이 없습니다",
    body: `<div class="del-list">${rows || '<div class="del-row muted"><span>없음</span></div>'}</div>
      <p class="note" style="margin-top:12px">녹음은 이미 기기(IndexedDB)에 안전하게 저장되어 있습니다. 지금 올리기를 눌러도 되고, 앱이 알아서 다시 시도합니다.</p>`,
    foot: `<div style="display:flex;gap:8px"><button class="btn btn-ghost btn-block" id="q-close">닫기</button><button class="btn btn-primary btn-block" id="q-retry" ${items.length ? "" : "disabled"}>지금 올리기</button></div>`,
  });
  $("#q-close", sheet).addEventListener("click", () => closeSheet());
  $("#q-retry", sheet).addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
    await flushPending({ manual: true });
    closeSheet();
  });
}

/* ── 기기에 남은 녹음 복구 ──────────────────────────────
   녹음 중 청크를 IndexedDB 에 적립해 두었으므로, 앱이 강제 종료되거나
   업로드가 실패해도 다음 실행에서 '복구'로 되살릴 수 있다.

   v1.8 — 배너가 오래된 녹음을 계속 보여 주던 원인과 대응
     ① 오디오가 이미 기기 큐(pending)에 들어갔는데도 parts 를 남겨 두어 '미저장'으로 계속 떴다
        → 저장할 때마다 같은 트랜젝션에서 parts 를 지우고 저장 마커를 남긴다.
     ② 예전 버전이 남긴 그룹은 이미 저장된 기록과 지문(스탬프≈시작+길이, 길이·type 일치)이
        맞으면 조용히 정리한다 — 11/26 17분 녹음이 11/29까지 배너에 남던 것.
     ③ 복구를 누를 때 중복을 확인하지 않아 사본을 또 올렸다 → 복구 전에 한 번 더 확인.
     ④ 30분 회전 구간은 m4a 헤더(init)가 구간마다 따로라 통째로 붙이면 재생이 깨진다
        → 회전 태그별로 따로 저장한다. */
const RECOVERY_DUP_AGE_MS = 10 * 60 * 1000;   // 이보다 오래된 그룹만 지문으로 자동 정리

function groupStartMs(g, meta) {
  if (meta && meta.id === g.key && meta.startedAt) return meta.startedAt;
  const fromKey = sessionStartMs(g.key);          // s<ts> 의 ts
  if (fromKey) return fromKey;
  return g.parts?.[0]?.at || g.at || Date.now();
}
/* 날짜를 화면에 찍기 전 검증 — 이상한 값 하나로 배너 전체가 사라지지 않게 */
function safeIso(ms, fallback = Date.now()) {
  const d = new Date(Number(ms) || 0);
  return (Number.isFinite(d.getTime()) ? d : new Date(fallback)).toISOString();
}
function groupTitle(g, meta) {
  return (meta && meta.id === g.key ? meta.title : "") || "녹음";
}
function groupType(g, meta) {
  const t = meta && meta.id === g.key ? meta.type : "";
  return TYPES[t] ? t : "daily";
}
function groupPartsByRecorder(g) { return groupPartsByTag(g.parts || []); }

/* 그룹 하나를 복구한다. 회전 구간이 여러 개면 각각 따로 저장한다(m4a 헤더 보존). */
async function recoverPartGroup(g, meta) {
  const sidTag = sessionTag(g.key);
  const dup = matchedRecordForGroup({ ...g, type: groupType(g, meta) }, S.records, { sidTag });
  if (dup) {
    await store.partClearGroup(g.key).catch(() => {});
    if (meta && meta.id === g.key) await store.sessionDel().catch(() => {});
    return { duplicate: true, rec: dup, saved: [] };
  }
  const startMs = groupStartMs(g, meta);
  const title = groupTitle(g, meta);
  const type = groupType(g, meta);
  const chunks = groupPartsByRecorder(g);
  const saved = [];
  let offsetSec = 0;
  for (let i = 0; i < chunks.length; i++) {
    const [tag, list] = chunks[i];
    const mime0 = list[0]?.blob?.type || "audio/mp4";
    const blob = new Blob(list.map((p) => p.blob), { type: mime0 });
    if (!blob.size) continue;
    const duration = await probeDuration(blob);
    const atMs = startMs + offsetSec * 1000;
    const many = chunks.length > 1;
    const name = many ? `${title} (복구 ${i + 1}/${chunks.length})` : `${title} (복구)`;
    try {
      await saveRecordingFast({
        blob, duration, mime: mime0, title: name, type,
        started_at: new Date(atMs).toISOString(),
        nameTag: recTagName(g.key, tag) || sidTag,
        sid: "", loc: null,
        segment: many
          ? { index: i, start: new Date(atMs).toISOString(), end: new Date(atMs + (duration || 0) * 1000).toISOString(), label: segmentRangeLabel(atMs, atMs + (duration || 0) * 1000) }
          : null,
      });
      saved.push({ title: name, atMs });
    } catch (e) {
      if (!S.lastSave?.durable) throw e;      // 기기에도 못 넣었다 → parts 를 남긴다
      saved.push({ title: name, atMs, queued: true });
    }
    offsetSec += Math.max(1, Math.round(duration || approxSecFromBytes(blob.size)));
  }
  await store.partClearGroup(g.key).catch(() => {});
  if (meta && meta.id === g.key) await store.sessionDel().catch(() => {});
  return { duplicate: false, saved };
}

async function discardPartGroup(g, meta) {
  await store.partClearGroup(g.key).catch(() => {});
  if (meta && meta.id === g.key) await store.sessionDel().catch(() => {});
}

let _recoveryBusy = false;
async function checkLocalRecovery() {
  if (S.mode !== "live") return;
  const box = $("#recovery");
  if (!box) return;
  if (_recoveryBusy) return;            // 동기화·복귀·복구가 겹쳐도 한 번만
  _recoveryBusy = true;
  try { await checkLocalRecoveryOnce(box); } finally { _recoveryBusy = false; }
}
async function checkLocalRecoveryOnce(box) {
  let groups = [], meta = null, saved = {};
  try {
    groups = await store.partGroups();
    meta = await store.sessionGet();
    saved = await store.savedSessionsGet();
  } catch { return; }
  const curKey = S.segSession?.id || "";

  /* ① 저장을 마친 세션의 parts 는 사본이다 — 조용히 정리.
     단, 마커보다 **나중에** 들어온 청크가 있으면 그건 아직 저장 안 된 구간(회전 2번째 등)이므로
     건드리지 않는다. (세션 단위 마커 하나로 뒤 구간을 지워 버리던 유실 경로 — 클로드 검토) */
  const stale = groups.filter((g) => {
    const mark = saved[g.key];
    if (!mark || g.key === curKey) return false;
    const newest = g.parts?.[g.parts.length - 1]?.at || 0;
    return newest <= (Number(mark.at) || 0) + 5000;
  });
  for (const g of stale) {
    await store.partClearGroup(g.key).catch(() => {});
    await store.forgetSessionSaved(g.key).catch(() => {});
  }
  if (stale.length) groups = groups.filter((g) => !stale.includes(g));

  /* ② 예전 버전이 남긴 그룹 — 이미 저장된 기록과 지문이 맞으면 정리(오래된 것만) */
  const dupKeys = new Set();
  for (const g of groups) {
    if (g.key === curKey) continue;
    const newestAt = g.parts?.[g.parts.length - 1]?.at || g.at || 0;
    if (Date.now() - newestAt < RECOVERY_DUP_AGE_MS) continue;   // 방금 저장 중일 수 있다
    const hit = matchedRecordForGroup({ ...g, type: groupType(g, meta) }, S.records, { sidTag: sessionTag(g.key) });
    if (hit) {
      await store.partClearGroup(g.key).catch(() => {});
      if (meta && meta.id === g.key) await store.sessionDel().catch(() => {});
      dupKeys.add(g.key);
    }
  }
  if (dupKeys.size) {
    toast(`이미 저장된 녹음 ${dupKeys.size}건의 임시 데이터를 정리했습니다`, 3200);
    groups = groups.filter((g) => !dupKeys.has(g.key));
  }

  const cands = openPartGroups(groups, { currentKey: curKey, minBytes: 2000 });
  if (!cands.length) { box.hidden = true; box.innerHTML = ""; delete box.dataset.sig; return; }

  /* 배너는 내용이 바뀔 때만 다시 그린다 — 동기화(30초)·복귀마다 innerHTML 을 갈아끼우면
     손가락이 닿는 순간 버튼 노드가 교체되어 '복구' 클릭이 사라진다(v1.6.2 예약 바와 같은 함정). */
  const sig = cands.map((g) => g.key).join(",") + "|" + (meta?.id || "");
  if (!box.hidden && box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  const shown = cands[0];
  const latestAt = shown.parts?.[shown.parts.length - 1]?.at || shown.at;
  const startedAt = groupStartMs(shown, meta);
  const title = groupTitle(shown, meta);
  const dur = approxSecFromBytes(shown.bytes);
  const extra = cands.length - 1;
  box.hidden = false;
  box.innerHTML = `<div class="rec-card">
      <div class="rc-main"><b>저장되지 않은 녹음이 있습니다</b><span>${esc(title)} · 약 ${fmtClock(dur)} · ${esc(fmtDay(safeIso(startedAt)))} ${esc(fmtTime(safeIso(startedAt)))}</span>
        ${extra > 0 ? `<button class="rc-more" id="rec-more">외 ${extra}건 더 보기</button>` : ""}</div>
      <button class="db-btn" id="rec-ok">복구</button>
      <button class="db-btn" id="rec-no">버리기</button>
    </div>`;

  const finish = () => { box.hidden = true; box.innerHTML = ""; delete box.dataset.sig; checkLocalRecovery().catch(() => {}); };

  $("#rec-ok", box).addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = "복구 중…";
    try {
      const r = await recoverPartGroup(shown, meta);
      if (r.duplicate) {
        toast(`${fmtDay(r.rec.started_at)} 기록으로 이미 저장되어 있습니다`, 3600);
      } else if (r.saved.length) {
        const s0 = r.saved[0];
        const queued = r.saved.some((x) => x.queued);
        toast(queued
          ? `${fmtDay(safeIso(s0.atMs))} ${fmtTime(safeIso(s0.atMs))} 기록으로 기기에 보관했습니다 · 연결되면 올라갑니다`
          : `${fmtDay(safeIso(s0.atMs))} ${fmtTime(safeIso(s0.atMs))} 기록으로 저장했습니다`, 4200);
      }
      finish();
    } catch (err) {
      btn.disabled = false; btn.textContent = "복구";
      toast("복구하지 못했습니다: " + (err.message || err));
    }
  });
  $("#rec-no", box).addEventListener("click", async () => {
    await discardPartGroup(shown, meta);
    toast("임시 저장을 지웠습니다");
    finish();
  });
  $("#rec-more", box)?.addEventListener("click", () => openRecoverySheet(cands, meta));
}

/* 미저장 녹음 전체 목록 — 건별 복구·버리기 */
function openRecoverySheet(cands, meta) {
  const row = (g) => {
    const start = groupStartMs(g, meta);
    const isCur = meta && meta.id === g.key;
    return `<div class="del-row rc-row" data-key="${esc(g.key)}">
      <span class="rc-info">
        <span class="dr-t">${esc(fmtDay(safeIso(start)))} ${esc(fmtTime(safeIso(start)))}</span>
        <span class="dr-n">${esc(groupTitle(g, meta))} · 약 ${fmtClock(approxSecFromBytes(g.bytes))}${(g.parts || []).length > 1 ? ` · ${g.parts.length}청크` : ""}${isCur ? " · 진행 중" : ""}</span>
      </span>
      <span class="rc-act"><button class="db-btn" data-ok="${esc(g.key)}">복구</button><button class="db-btn" data-no="${esc(g.key)}">버리기</button></span>
    </div>`;
  };
  const sheet = openSheet({
    title: "미저장 녹음",
    sub: `${cands.length}건 · 기기에만 남아 있는 녹음입니다`,
    body: `<div class="del-list">${cands.map(row).join("")}</div>
      <div style="padding:10px 16px 0">
        <p class="note" style="margin:0">복구하면 원래 녹음한 날짜·시각으로 타임라인에 들어갑니다. 이미 저장된 녹음이면 올리지 않고 정리합니다.</p>
        <button class="btn btn-ghost btn-block" id="rec-all-no" style="margin-top:10px">모두 버리기</button>
      </div>`,
    tall: true,
  });
  const work = async (key, fn) => {
    const g = cands.find((x) => x.key === key);
    if (!g) return;
    try { await fn(g); } catch (e) { toast(e.message || "처리하지 못했습니다"); }
    closeSheet();
    checkLocalRecovery().catch(() => {});
  };
  $$("[data-ok]", sheet).forEach((b) => b.addEventListener("click", () => work(b.dataset.ok, async (g) => {
    const r = await recoverPartGroup(g, meta);
    toast(r.duplicate ? "이미 저장된 녹음이라 정리했습니다" : "복구했습니다", 3200);
  })));
  $$("[data-no]", sheet).forEach((b) => b.addEventListener("click", () => work(b.dataset.no, async (g) => {
    await discardPartGroup(g, meta);
    toast("임시 저장을 지웠습니다");
  })));
  $("#rec-all-no", sheet).addEventListener("click", async () => {
    for (const g of cands) await discardPartGroup(g, meta);
    closeSheet();
    toast("미저장 녹음을 모두 지웠습니다");
    checkLocalRecovery().catch(() => {});
  });
}

/* ────────────────────────────────── 홈 화면 추가 안내 ── */
function maybeShowInstallTip() {
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  const box = $("#tl-tip");
  if (!box || standalone || localStorage.getItem("hemory.installTip") === "1") return;
  box.innerHTML = `<div class="install-tip">
      <div style="flex:1">홈 화면에 추가하면 앱처럼 열립니다.<span>Safari 공유 → 홈 화면에 추가</span></div>
      <button class="x" id="tip-x" aria-label="닫기">✕</button>
    </div>`;
  $("#tip-x", box).addEventListener("click", () => { localStorage.setItem("hemory.installTip", "1"); box.innerHTML = ""; });
}

/* ── 실행 ── */
boot().catch((e) => {
  console.error(e);
  showScreen("gate");
  toast("시작 중 오류: " + (e.message || e));
});
