/* 브라우저 녹음 (MediaRecorder) + 오디오 레벨 + 화면 꺼짐 방지 + 무음(VAD) 게이트
   · Wake Lock: 녹음 중 화면이 자동으로 꺼지지 않게 잠급니다(iOS Safari 16.4+, Chrome·Edge·안드로이드).
     화면이 잠기거나 전화가 오면 브라우저가 마이크를 끊는 것은 그대로입니다(웹의 한계).
   · VAD: AnalyserNode 의 RMS 로 발화 구간을 판별해, 침묵 구간은 게인 0 으로 막아 소리를 담지 않습니다.
     (웹 API 로는 컨테이너 길이를 줄일 수 없으므로, 침묵은 '무음으로' 남기고 실제 말한 구간만 전사합니다) */
/* ── 마이크 한 벌 계속 들고 있기(mic lease) ──────────────────────
   iOS Safari / 홈 화면 앱은 **캡처가 이어지는 동안에만** 마이크 권한을 유지한다.
   녹음이 끝날 때 트랙을 stop() 하면 곧(수십 초~1분) 권한이 풀려, 사용자 터치 없이
   센서(엎기)로 시작하는 다음 녹음의 getUserMedia 가 NotAllowedError 로 막힌다.
   (WebKit bug 215884 — "capture is not ongoing 이면 prompt 가 다시 뜬다")
   그래서 앱이 화면에 떠 있는 동안은 스트림을 닫지 않고 그대로 들고 있다가,
   녹음마다 **MediaRecorder 만 새로 만든다**. */
import { micResumePlan, afterUnmuteWait, meterVerdict, TAP_DEAD_MS, TAP_CHECK_MS, TAP_RETRY_BASE_MS, signalAlertDue, SIGNAL_SILENT_RMS } from "./lifecycle.js";

const MIC_CONSTRAINTS = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } };

/* v1.8.9 — 오디오 탭(analyser) 감시
   · TAP_DEAD_MS: 정확히 0(float) 이 이만큼 이어지면 '그래프가 안 돈다'로 본다.
     바이트 값은 조용한 방에서도 0 이 되므로 판정은 float 로만 한다(검토 반영).
   · TAP_CHECK_MS: 다시 붙인 뒤 판정까지 기다리는 시간 — 새 analyser 는 첫 렌더 퀀텀 전까지 0.
   · TAP_RETRY_MS / TAP_MAX_RETRY_MS: 재시도 5→10→20→40→60→120초(배터리·노드 누수 방지). */
const TAP_RETRY_MS = TAP_RETRY_BASE_MS;
const TAP_MAX_RETRY_MS = 120000;

/* v1.9.3 — 녹음기가 물고 있는 스트림이 죽었을 때 앱에 알리는 조건.
   iOS 는 앱을 다녀오면 옛 트랙을 muted/ended 로 만들고 **새 스트림**을 준다. 그런데 녹음기가
   옛 스트림을 계속 물고 있으면 소리는 담기지 않고 레벨·말한 구간만 0(빨간 막대)이 된다.
   예전에는 이 경우 아무 것도 하지 않고 return 해서 앱이 영영 몰랐다 → onStreamLost 로 알린다.
   STREAM_LOST_GAP_MS: 알림 폭주 방지(앱이 옮기지 못하는 상황에서 1.5초마다 부르지 않게). */
const STREAM_LOST_MS = 1500;
const STREAM_LOST_GAP_MS = 8000;

/* v1.9.4 — 오디오 컨텍스트가 굳은 채로 남는 '측정 멈춤'을 다루는 시간값.
   iOS 는 복귀 뒤 **state==='running' 인데 currentTime 이 멈춘** 컨텍스트를 남기고, 그 위의
   analyser 는 정확히 0 만 돌려준다. v1.9.3 까지는 이때 tapState 가 'checking' 에 머물러
   화면이 '말한 구간 확인 중' 으로 굳었고(12/01 13:21 IMG_7477 — 34분 고착), 마이크는 살아
   있는데도 앱의 복구(repairAudio)가 state 만 보고 성공으로 판정해 컨텍스트를 새로 만들지
   못했다. 그래서 (a) 굳은 시간을 **벽시계**로 재고 (b) 일정 시간이 지나면 화면에 '측정 멈춤'을
   적고(stalledSec) (c) 앱에 컨텍스트 복구만 요청한다(onCtxStalled — 마이크는 절대 건드리지
   않는다. 제스처 없는 마이크 재오픈은 v1.9.3 이 막은 것이다). */
const STALL_LABEL_MS = 6000;         // 이만큼 이어지면 '측정 멈춤 · 탭하면 재개' 로 적는다
const STALL_REPORT_MS = 8000;        // 앱(repairAudio)에 컨텍스트 복구를 요청하는 시점
const STALL_REPORT_GAP_MS = 30000;   // 요청 최소 간격(컨텍스트 남용·배터리 방지)

const mic = { stream: null, state: "idle", boundTrack: null, listeners: new Set(), backgrounded: false, reopening: null, opening: null, epoch: 0 };

/* 이 사이트에서 마이크를 한 번이라도 연 적이 있는가 — 안내 문구 선택에만 쓴다(권한 판정 아님). */
const MIC_ALLOWED_KEY = "hemory.micAllowed";
export function micEverAllowed() {
  try { return localStorage.getItem(MIC_ALLOWED_KEY) === "1"; } catch { return false; }
}
function markMicAllowed() {
  try { localStorage.setItem(MIC_ALLOWED_KEY, "1"); } catch {}
}

/* 상태가 바뀔 때(끊김·복구·해제) 화면에 알린다 */
export function onMicChange(fn) { mic.listeners.add(fn); return () => mic.listeners.delete(fn); }

export function micTrack() { return mic.stream?.getAudioTracks?.()[0] || null; }
/** 지금 대여 중인 원본 스트림(없으면 null) — 녹음기를 새 스트림으로 옮길 때 쓴다. */
export function micStream() { return mic.stream; }
export function micHeld() { return !!mic.stream; }
export function micStatus() {
  const t = micTrack();
  return {
    state: mic.state,                        // idle | live | interrupted | lost | denied | unsupported
    held: !!mic.stream,
    live: !!t && t.readyState === "live" && !t.muted,
    readyState: t ? t.readyState : "none",
    muted: !!t?.muted,
    label: t?.label || "",
  };
}

function micNotify() {
  const s = micStatus();
  for (const fn of mic.listeners) { try { fn(s); } catch {} }
}

/* 전화·Siri·화면 잠금으로 iOS 가 오디오 세션을 끊으면 트랙에 mute/ended 가 온다 */
function bindMicTrack(stream) {
  const t = stream?.getAudioTracks?.()[0];
  if (!t || mic.boundTrack === t) return;
  mic.boundTrack = t;
  const sync = () => {
    const live = t.readyState === "live" && !t.muted;
    const next = live ? "live" : t.readyState === "ended" ? "lost" : "interrupted";
    if (next !== mic.state) { mic.state = next; micNotify(); }
  };
  try {
    t.addEventListener?.("mute", sync);
    t.addEventListener?.("unmute", sync);
    t.addEventListener?.("ended", sync);
  } catch {}
}

/* 마이크를 연다. 이미 살아 있는 스트림이 있으면 그대로 재사용한다(재사용이 핵심).
   동시에 두 번 불려도(첫 탭에서 센서·마이크 핸들러가 같이 도는 경우) getUserMedia 는 한 번만 나간다. */
let micPending = null;
export function acquireMic() {
  if (!navigator.mediaDevices?.getUserMedia) {
    mic.state = "unsupported"; micNotify();
    return Promise.resolve({ ok: false, reason: "unsupported" });
  }
  const t = micTrack();
  if (t && t.readyState === "live" && !t.muted) {
    if (mic.state !== "live") { mic.state = "live"; micNotify(); }
    return Promise.resolve({ ok: true, reused: true, stream: mic.stream });
  }
  if (micPending) return micPending;
  micPending = openMicShared();
  return micPending;
}

/* 마이크 열기는 앱 전체에서 **한 번에 하나**만 진행한다(v1.7).
   예전에는 acquireMic 의 micPending 과 resumeMicAfterBackground 의 mic.reopening 이
   따로 잠가, 두 경로가 동시에 들어오면 getUserMedia 가 두 번 나가 스트림이 둘 생길 수
   있었다(iOS 는 캡처를 하나만 허용해 녹음 중이던 트랙이 ended 되는 사고로 이어진다). */
function openMicShared(opts = {}) {
  if (mic.opening) return mic.opening;
  mic.opening = openMic(opts)
    .finally(() => { mic.opening = null; micPending = null; });
  return mic.opening;
}

async function openMic({ stopOld = true } = {}) {
  // 죽었거나 끊긴 트랙은 버리고 새로 연다.
  //   stopOld=false: muted(일시 인터럽트) 트랙은 stop() 하지 않는다 — 새 트랙을 받은 뒤에 정리한다.
  const epoch = mic.epoch;
  const old = mic.stream;
  if (old) { mic.stream = null; mic.boundTrack = null; }
  if (old && stopOld) {
    try { old.getTracks().forEach((x) => x.stop()); } catch {}
  }
  try {
    const s = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
    if (epoch !== mic.epoch) {          // 기다리는 동안 사용자가 기능을 껐다 — 받은 스트림은 바로 닫는다
      try { s.getTracks().forEach((x) => x.stop()); } catch {}
      return { ok: false, reason: "released" };
    }
    mic.stream = s;
    mic.state = "live";
    markMicAllowed();            // 다음 실행에서 '탭 없이 시도해도 되는가'의 근거
    bindMicTrack(s);
    micNotify();
    return { ok: true, reused: false, stream: s };
  } catch (e) {
    if (old && !stopOld && !mic.stream) { mic.stream = old; mic.boundTrack = null; bindMicTrack(old); }
    const denied = e?.name === "NotAllowedError" || e?.name === "SecurityError";
    mic.state = denied ? "denied" : "lost";
    micNotify();
    return { ok: false, reason: denied ? "denied" : "error", error: e?.name || "error" };
  }
}

/* ── 백그라운드 전환 (v1.5) ─────────────────────────────────────
   앱을 떠날 때 스트림을 닫지 않는다. 닫으면 iOS 가 권한을 풀어, 돌아왔을 때
   사용자 터치 없이 다시 열 수 없고 권한 창이 다시 뜰 수 있다(WebKit bug 215884). */
export function markBackgrounded() { mic.backgrounded = true; }

export function markForegrounded() { mic.backgrounded = false; }

/* 권한이 이미 'granted' 인지 확인 — 'prompt' 면 조용한 재시도 대신 제스처를 기다린다.
   (Safari 16+) 실패하거나 미지원이면 'unknown' 으로 두고, 대여 중인 트랙 복구는 시도한다. */
export async function micPermissionState() {
  try {
    const p = await navigator.permissions?.query?.({ name: "microphone" });
    return p?.state || "unknown";
  } catch { return "unknown"; }
}

export function unmuteWait(track, ms) {
  return new Promise((resolve) => {
    if (!track || track.readyState !== "live" || !track.muted) return resolve(true);
    let done = false, t = null;
    const finish = (v) => { if (done) return; done = true; if (t) clearTimeout(t); try { track.removeEventListener("unmute", onUnmute); track.removeEventListener("ended", onEnded); } catch {} resolve(v); };
    const onUnmute = () => finish(true);
    const onEnded = () => finish(false);
    try { track.addEventListener("unmute", onUnmute); track.addEventListener("ended", onEnded); } catch { finish(false); }
    t = setTimeout(() => finish(!track.muted && track.readyState === "live"), Math.max(0, ms));
  });
}

/* 앱으로 돌아왔을 때 마이크를 이어 쓴다 — 살아 있으면 아무 것도 하지 않고,
   iOS 가 끊었으면(muted) 잠깐 unmute 를 기다린 뒤, 그래도 안 되면 조용히 다시 연다.
   절대 권한을 새로 묻지 않는다(권한이 'prompt' 면 gesture 상태로 돌려준다). */
export async function resumeMicAfterBackground({ waitMs = 1200 } = {}) {
  markForegrounded();
  if (!mic.stream) return { ok: false, action: "none", reason: "no-lease" };
  if (mic.reopening) return mic.reopening;
  const permission = await micPermissionState();
  const plan = micResumePlan(micStatus(), { permission });

  if (plan.action === "none" || plan.action === "keep") {
    if (mic.stream) bindMicTrack(mic.stream);
    return { ok: plan.action === "keep", action: plan.action, reason: plan.reason };
  }
  if (plan.action === "gesture") return { ok: false, action: "gesture", reason: plan.reason };

  const track = micTrack();
  if (plan.action === "wait-unmute") {
    const unmuted = await unmuteWait(track, waitMs);
    const next = afterUnmuteWait(
      { live: !!track && track.readyState === "live" && !track.muted, muted: !!track?.muted, held: !!mic.stream },
      { permission, ended: !track || track.readyState === "ended" },
    );
    if (next.action === "keep") { if (mic.state !== "live") { mic.state = "live"; micNotify(); } return { ok: true, action: "keep", reason: "unmuted", waited: !unmuted }; }
    if (next.action === "gesture") return { ok: false, action: "gesture", reason: next.reason };
    if (next.action === "none") return { ok: false, action: "none", reason: next.reason };
  }

  // ended / 계속 muted / lost → 새로 연다(같은 권한). 새 트랙을 받은 뒤에 옛(muted) 트랙을 정리한다.
  if (mic.reopening) return mic.reopening;
  mic.reopening = (async () => {
    const old = mic.stream;
    const r = await openMicShared({ stopOld: false });
    if (r.ok && old) { try { old.getTracks().forEach((x) => x.stop()); } catch {} }
    return { ok: r.ok, action: r.ok ? "reopened" : "gesture", reason: r.reason || "ok" };
  })().finally(() => { mic.reopening = null; });
  return mic.reopening;
}

/* 마이크를 완전히 닫는다 — 뒤집어 녹음 기능을 끌 때만. 앱을 떠날 때는 닫지 않는다(v1.5). */
export function releaseMic() {
  mic.epoch++;                          // 진행 중인 getUserMedia 결과를 버리게 한다
  if (mic.stream) { try { mic.stream.getTracks().forEach((x) => x.stop()); } catch {} }
  mic.stream = null;
  mic.boundTrack = null;
  mic.reopening = null;
  mic.state = "idle";
  micNotify();
}

/* v1.8.9 복구 전용 — '살아 있는 것처럼 보이지만 소리가 없는' 트랙을 버리고 새로 받는다.
   (iOS 는 트랙이 live 인데도 캡처가 실제로 안 되는 상태가 있다 — 11/30 67분 무음 사례)
   openMicShared 로 한 번에 하나만 열고, 새 스트림을 받은 뒤에야 옛 트랙을 정리한다. */
export async function reopenMic() {
  if (mic.opening) return mic.opening;
  const old = mic.stream;
  mic.state = "lost";
  const r = await openMicShared({ stopOld: false });
  /* 옛 트랙은 여기서 stop 하지 않는다 — MediaRecorder 가 스스로 멈춰 마지막 청크를 잃는다.
     호출한 앱이 회전(파일 마감)을 끝낸 뒤에 정리한다. */
  return { ...r, old: old && old !== mic.stream ? old : null };
}

/* ── 대기 중 마이크 레벨 (v1.7) ───────────────────────────────
   대여(lease) 중인 스트림에 analyser 를 하나 붙여, 엎기 대기 상태에서도
   마이크가 실제로 소리를 받고 있는지 눈으로 확인할 수 있게 한다.
   · 컨텍스트가 running 이 아니면 '측정 대기'로 돌려준다(0 을 무음으로 단정하지 않는다).
   · 정확히 0.0 이 1초 넘게 이어지면 '신호 없음', 바닥 잡음 수준이 3초 이어지면 '무음(정상)'.
   읽기만 하며 녹음 경로에는 끼지 않는다(녹음은 원본 스트림을 그대로 담는다). */
const meter = { ctx: null, src: null, analyser: null, track: null, buf: null, floor: 0, floorN: 0, zeroMs: 0, quietMs: 0, last: 0 };

function detachMeter() {
  try { meter.src?.disconnect(); } catch {}
  try { meter.analyser?.disconnect(); } catch {}
  meter.src = null; meter.analyser = null; meter.track = null; meter.buf = null;
  meter.floor = 0; meter.floorN = 0; meter.zeroMs = 0; meter.quietMs = 0; meter.last = 0;
}

function attachMeter(track) {
  detachMeter();
  /* 제스처 없이 AudioContext 를 새로 만들지는다 — iOS 에서 어차피 suspended 로 남아
     레벨이 0 으로만 보이고, '무음' 오해를 만든다. 이미 깨어 있는 컨텍스트가 있을 때만 붙인다. */
  const ctx = audioContextIfAny();
  if (!ctx || !mic.stream) return;
  try {
    const src = ctx.createMediaStreamSource(mic.stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.4;
    src.connect(analyser);
    meter.ctx = ctx; meter.src = src; meter.analyser = analyser; meter.track = track;
    meter.buf = new Float32Array(analyser.fftSize);
  } catch {
    meter.analyser = null;
  }
}

/** 지금 대여 중인 마이크의 레벨·상태를 읽는다. 호출한 쪽이 화면이 보일 때만 주기적으로 부른다. */
export function micMeterRead() {
  const t = micTrack();
  if (!mic.stream || !t) { detachMeter(); return { state: "none", rms: 0, peak: 0, floor: 0, ctx: "none" }; }
  /* v1.9.9: 공유 컨텍스트가 새로 만들어졌으면(rebuildAudioContext) 옛 컨텍스트의 분석기는 닫혀서
     0 만 돌려준다 — 같은 트랙이어도 다시 붙인다. */
  const ctxNow = audioContextIfAny();
  if (meter.track !== t || !meter.analyser || meter.ctx !== ctxNow) attachMeter(t);
  const running = meter.ctx?.state === "running";
  let rms = null, peak = 0;
  if (running && meter.analyser) {
    try {
      const a = meter.analyser;
      const buf = meter.buf && meter.buf.length === a.fftSize ? meter.buf : (meter.buf = new Float32Array(a.fftSize));
      if (typeof a.getFloatTimeDomainData === "function") a.getFloatTimeDomainData(buf);
      else {
        const b = new Uint8Array(a.fftSize);
        a.getByteTimeDomainData(b);
        for (let i = 0; i < b.length; i++) buf[i] = (b[i] - 128) / 128;
      }
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = buf[i] || 0; if (Math.abs(v) > peak) peak = Math.abs(v); sum += v * v; }
      rms = Math.sqrt(sum / buf.length);
    } catch { rms = null; }
  }
  const now = Date.now();
  const dt = meter.last ? Math.min(500, Math.max(0, now - meter.last)) : 0;
  meter.last = now;
  if (rms != null) {
    if (rms === 0) meter.zeroMs += dt; else meter.zeroMs = 0;
    if (meter.floorN < 40) { meter.floor = (meter.floor * meter.floorN + rms) / (++meter.floorN); }
    const quietRef = Math.max(0.004, meter.floor * 2);
    if (rms > 0 && rms <= quietRef) meter.quietMs += dt; else meter.quietMs = 0;
  }
  const state = meterVerdict({
    hasStream: true, ended: t.readyState !== "live", muted: !!t.muted,
    ctxRunning: running, rms, zeroMs: meter.zeroMs, quietMs: meter.quietMs, floor: meter.floor,
  });
  return { state, rms: rms ?? 0, peak, floor: meter.floor, ctx: meter.ctx?.state || "none" };
}

export function micMeterReset() { detachMeter(); }

/* MediaRecorder 에는 대여 중인 트랙을 감싼 **별도 스트림**을 넘긴다.
   그래야 녹음기 정리 코드가 원본(대여) 트랙을 실수로 stop 하는 일이 없다. */
function recorderStream(stream) {
  if (!stream) return null;
  try {
    if (typeof MediaStream === "function") return new MediaStream(stream.getAudioTracks());
  } catch {}
  return stream;
}

/* 마이크 권한 미리 받기 — 반드시 사용자 탭 핸들러에서 호출한다.
   iOS 는 처음 한 번 허용해야 하며, 허용 전에는 센서(엎기)로 시작한 녹음이 조용히 막힌다.
   v1.4.1: 연 스트림을 **닫지 않고** 대여 상태로 남긴다(닫으면 iOS 가 권한을 푼다). */
export async function prewarmMic() {
  const r = await acquireMic();
  return r.ok ? "ok" : r.reason === "denied" ? "denied" : r.reason === "unsupported" ? "unsupported" : "error";
}

/* 오디오 컨텍스트를 제스처 안에서 깨워 둔다.
   iOS 는 제스처 밖에서 만든 AudioContext 가 'suspended' 로 남아 VAD 레벨 측정이 꺼진다.
   한 번 깨운 컨텍스트는 이후(센서·예약으로 시작한 녹음에서도) 계속 쓸 수 있다. */
let sharedCtx = null;
/** 이미 만들어진 공유 AudioContext (없으면 null — 새로 만들지 않는다) */
export function audioContextIfAny() {
  try { return sharedCtx && sharedCtx.state !== "closed" ? sharedCtx : null; } catch { return null; }
}

/* ── v1.9.3: 굳은 컨텍스트 교체 ────────────────────────────────────────
   iOS 는 백그라운드 복귀·권한 창·통화 뒤에 AudioContext 를 'interrupted' 로 두고,
   제스처 밖의 resume() 로는 돌아오지 않는 상태를 만든다. 그 컨텍스트에 붙은 analyser 는
   계속 정확히 0 만 돌려주므로, 앱은 마이크가 살아 있는데도 '신호 없음(빨간 막대)'을 보여 준다.
   예전 unlockAudio 는 closed 가 아니면 영원히 같은 컨텍스트를 재사용해 여기서 막혔다.
   이제 force 로 새 컨텍스트를 만들고(제스처 안이면 바로 running), 바뀌었음을 알린다. */
const ctxListeners = new Set();
export function onAudioCtxChange(fn) { ctxListeners.add(fn); return () => ctxListeners.delete(fn); }
function ctxNotify() { for (const fn of ctxListeners) { try { fn(sharedCtx); } catch {} } }

/* 무조건 새로 만든다 — 'state 는 running 인데 currentTime 이 안 흐르거나 분석이 0' 일 때도
   (샘플레이트 불일치·그래프가 당겨지지 않음) 이걸로 갈아탄다. */
export function rebuildAudioContext() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    const stale = sharedCtx;
    let next = null;
    try { next = new AC(); } catch { return stale; }
    sharedCtx = next;
    ctxNotify();
    /* 옛 컨텍스트는 조금 뒤에 닫는다 — 지금 닫으면 그 위의 analyser·VAD 가 오류를 낸다 */
    if (stale && stale !== next) setTimeout(() => { try { const q = stale.close?.(); q?.catch?.(() => {}); } catch {} }, 4000);
    try { next.resume?.().catch(() => {}); } catch {}
    return next;
  } catch { return null; }
}

export function unlockAudio({ force = false } = {}) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    const c = sharedCtx && sharedCtx.state !== "closed" ? sharedCtx : null;
    if (!c) { sharedCtx = new AC(); ctxNotify(); }
    const stuck = !!sharedCtx && (sharedCtx.state === "interrupted" || sharedCtx.state === "suspended");
    if (force && stuck) return rebuildAudioContext();
    try { sharedCtx.resume?.().catch(() => {}); } catch {}
    return sharedCtx;
  } catch { return null; }
}

export class Recorder {
  constructor() {
    this.media = null;
    this.rec = null;
    this.chunks = [];
    this.ctx = null;
    this._ownCtx = false;
    this.src = null;
    this.analyser = null;
    this.stream = null;
    this.startedAt = 0;
    this.elapsed = 0;
    this.state = "idle"; // idle | recording | paused | done
    this.mime = "";

    /* 화면 꺼짐 방지 */
    this.wake = "off"; // off | held | unsupported | denied | released
    this.wakeSentinel = null;
    this._onVis = null;
    this._wakeTimer = null;

    /* VAD */
    this.vad = false;
    this.gate = null;
    this.dest = null;
    this.speaking = false;
    this.speechSec = 0;
    this.wantVad = false;          // v1.6.1: 측정을 '원함'과 '지금 측정 중'을 나눈다
    this.speechFromSec = null;     // 측정을 시작한 시점(녹음 시작 이후 초) — 그 전 구간은 안 셌다
    this.gaps = [];                // 마이크가 끊긴 구간 [{from,to}] — 녹음 중 mute/복구
    this._ctxWatch = null;
    this._open = false;
    this._noise = 0.006;
    this._silentMs = 0;
    this._lastTick = 0;
    this._vadTimer = null;

    /* v1.4: 신호 감시 · 세그먼트(30분) 교체 · 청크 적립 */
    this.recStream = null;     // MediaRecorder 에 물린 스트림(회전 시 재사용)
    this.keepMic = true;       // 녹음이 끝나도 마이크 스트림을 닫지 않는다(v1.4.1)
    this.ctxRunning = true;    // AudioContext 가 실제로 돌고 있는가(아니면 레벨·VAD 를 믿지 않는다)
    this.maxRms = 0;           // 이 구간에서 측정된 최대 레벨
    this.noSignalMs = 0;       // 완전 무신호가 이어진 시간
    this._sigAlerted = false;  // 무신호 경고를 이미 띄웠는가
    this._levelTimer = null;
    this.onPart = null;        // (chunk, index, tag) => void  — 로컬 적립용
    this._recTag = 0;          // 녹음기 회전 번호(part id 충돌 방지)
    this.onSignalAlert = null; // ({ ms, track }) => void — 마이크 신호 끊김 알림

    /* 상태 알림: { wake, vad, speaking, speechSec, state, tapState, signalDead } */
    this.onStatus = null;

    /* v1.8.9: 오디오 탭(analyser) 상태 — 살아 있는지, 죽었는지
       tapState: off(탭 없음) | checking(다시 붙이고 판정 대기) | live(소리 받음) |
                 dead(정확히 0 = 그래프가 안 돎) | interrupted(전화·Siri 등으로 트랙 muted)
       signalDead: 탭을 다시 붙여도 0 이면 '마이크 스트림 자체가 무음'으로 본다 */
    this.tapState = "off";
    this.signalDead = false;
    this._tapZeroMs = 0;
    this._tapZeroMsInit = 0;
    this._tapRetryAt = 0;
    this._tapBackoff = 0;
    this._tapFails = 0;
    this._reviveCheckAt = 0;
    this._deadNotifyAt = 0;
    this._lastCt = -1;
    this._clockStallMs = 0;
    this._fbuf = null;
    this._bbuf = null;
    this._measuredOnce = false;
    this._sink = null;
    this.onSignalDead = null;      // () => void — 스트림 자체가 무음일 때(마이크 다시 열기)
    /* v1.9.3: 녹음기가 물고 있는 스트림이 끝났다/끊겼다 — 앱이 대여 스트림으로 옮기거나 새로 연다 */
    this.onStreamLost = null;      // ({reason}) => void
    this._streamDeadMs = 0;
    this._streamLostAt = 0;
    /* v1.9.4: 측정(오디오 탭)이 멈춰 있는 시간 — 틱 횟수가 아니라 벽시계로 잰다.
       백그라운드에서 타이머가 밀리면 '+200ms × 틱' 은 실제 시간과 어긋난다. */
    this._ctMovedAt = Date.now();   // currentTime 이 마지막으로 움직인 시각
    this._stallSince = 0;           // 굳기 시작한 시각 (0 = 정상)
    this._stallReleased = false;    // v1.9.9: 굳음 해제 첫 틱 유예를 이미 적용했는가
    this._stallLabeled = false;     // '측정 멈춤' 문구를 올렸는가
    this._stallReportAt = 0;        // 앱에 복구를 마지막으로 요청한 시각
    this.onCtxStalled = null;       // ({ ms, state, clockFrozen }) => void — 컨텍스트만 다룬다
    this._measuredMs = 0;           // 이번 구간에서 측정이 살아 있던 시간(커버리지 계산용)
    this._lastLvlAt = 0;
    this._lastLiveAt = 0;           // 마지막으로 '제대로 쟀던' 시각 — 문구가 '확인 중' 에 굳지 않게
    this._signalSeen = false;       // 0 이 아닌 샘플을 한 번이라도 봤는가(무음 오판 방지)
  }

  static get supported() {
    return !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  }

  static get wakeSupported() {
    return !!navigator.wakeLock?.request;
  }

  static get vadSupported() {
    return !!(window.AudioContext || window.webkitAudioContext);
  }

  _notify() {
    try {
      this.onStatus?.({
        wake: this.wake,
        vad: this.vad,
        speaking: this.speaking,
        speechSec: this.speechSec,
        state: this.state,
        tapState: this.tapState,
        signalDead: this.signalDead,
      });
    } catch {}
  }

  _pickMime() {
    const cands = ["audio/mp4", "audio/aac", "audio/webm;codecs=opus", "audio/webm", "audio/ogg"];
    for (const c of cands) if (window.MediaRecorder?.isTypeSupported?.(c)) return c;
    return "";
  }

  /* ── 화면 꺼짐 방지 (Wake Lock) ─────────────────────────── */
  async _acquireWakeLock() {
    if (!Recorder.wakeSupported) { this.wake = "unsupported"; this._notify(); return false; }
    try {
      this.wakeSentinel = await navigator.wakeLock.request("screen");
      this.wake = "held";
      this.wakeSentinel?.addEventListener?.("release", () => {
        this.wakeSentinel = null;
        if (this.state === "recording" || this.state === "paused") this.wake = "released";
        else this.wake = "off";
        this._notify();
      });
      this._notify();
      return true;
    } catch {
      // 화면을 직접 잠갔거나, 저전력 모드·탭 비활성 상태 등
      this.wake = "denied";
      this._notify();
      return false;
    }
  }

  async _releaseWakeLock() {
    const s = this.wakeSentinel;
    this.wakeSentinel = null;
    this.wake = "off";
    try { await s?.release?.(); } catch {}
    this._notify();
  }

  /* ── 소리 측정 (v1.8.9) ──────────────────────────────────
     getByteTimeDomainData 는 8비트라 한 칸이 1/128(≈0.0078)이다. 조용한 사무실·노이즈 서프레션을
     거친 소리는 그보다 작아 **모두 128(0)로 반올림**된다 — 바이트 rms 0 을 '탭이 죽었다'로 쓰면
     조용한 방에서 오탐한다(클로드·제미나이 검토 지적).
     float(getFloatTimeDomainData)는 바닥 잡음이 0.00001~0.0001 로 남고, 그래프가 실제로
     안 돌 때만 **정확히 0** 이 된다. 그래서 판정은 float 로 하고, 없으면 바이트로 물러난다. */
  _measure() {
    const a = this.analyser;
    if (!a) return { rms: null, zero: true, peak: 0, float: false };
    try {
      if (typeof a.getFloatTimeDomainData === "function") {
        const n = a.fftSize;
        let buf = this._fbuf;
        if (!buf || buf.length !== n) buf = this._fbuf = new Float32Array(n);
        a.getFloatTimeDomainData(buf);
        let sum = 0, peak = 0, zero = true;
        for (let i = 0; i < n; i++) {
          const v = buf[i];
          if (v !== 0) zero = false;
          const av = v < 0 ? -v : v;
          if (av > peak) peak = av;
          sum += v * v;
        }
        if (!zero) this._signalSeen = true;
        return { rms: Math.sqrt(sum / n), zero, peak, float: true };
      }
    } catch {}
    const a2 = this.analyser;
    if (!a2) return { rms: null, zero: true, peak: 0, float: false };
    const n = a2.fftSize;
    let buf = this._bbuf;
    if (!buf || buf.length !== n) buf = this._bbuf = new Uint8Array(n);
    a2.getByteTimeDomainData(buf);
    let sum = 0, peak = 0, zero = true;
    for (let i = 0; i < n; i++) {
      const v = (buf[i] - 128) / 128;
      if (buf[i] !== 128) zero = false;
      const av = v < 0 ? -v : v;
      if (av > peak) peak = av;
      sum += v * v;
    }
    if (!zero) this._signalSeen = true;
    return { rms: Math.sqrt(sum / n), zero, peak, float: false };
  }

  _rms() { const m = this._measure(); return m.rms || 0; }

  /* ── 오디오 탭(analyser) 만들기 (v1.8.9) ─────────────────────
     iOS 는 시스템 오디오가 끊긴 뒤(전화·Siri·잠금·다른 앱)나 제스처 없는 시작에서
     AudioContext.state 는 'running' 인데 analyser 가 **정확히 0** 만 돌려주는 상태로 남는다.
     그러면 말한 구간이 00:00 에 고정된다. 탭을 한 곳에서 만들고, 살아 있는지 확인하고,
     죽었으면 다시 붙인다.
     sink: WebKit 은 destination 까지 이어지지 않은 노드를 렌더하지 않는다. 다만 destination 에
     이으면 iOS 출력(play-and-record)을 여므로, 검토 의견대로 **MediaStreamDestination**
     (하드웨어 출력 없이 그래프만 당기는 출력)을 먼저 쓰고 없을 때만 gain(0)로 물러난다. */
  _buildTap() {
    try { this.src?.disconnect(); } catch {}
    try { this.analyser?.disconnect(); } catch {}
    try { this._sink?.disconnect?.(); } catch {}
    this.analyser = null;
    this._sink = null;
    this.src = null;
    if (!this.ctx || !this.stream) { this.tapState = "off"; return false; }
    try {
      const src = this.ctx.createMediaStreamSource(this.stream);
      const an = this.ctx.createAnalyser();
      an.fftSize = 512;
      an.smoothingTimeConstant = 0.2;
      src.connect(an);
      /* 출력 축(클로드 검토 2026-12-01, v1.9.3) — WebKit 이 MediaStreamDestination 만 물린
         그래프를 복귀 뒤에도 계속 당긴다는 보장이 없다. gain(0)→destination 이 가장 보편적으로
         당겨지는 경로이고, 이미 캡처 중이면 세션이 play-and-record 라 출력을 하나 더 연결해도
         종류가 바뀌지 않는다. 그래서 destination 을 기본으로, 실패할 때만 스트림 목적지로 물러난다. */
      try {
        const g = this.ctx.createGain();
        g.gain.value = 0;
        an.connect(g);
        g.connect(this.ctx.destination);
        this._sink = g;
      } catch {
        if (typeof this.ctx.createMediaStreamDestination === "function") {
          const msDest = this.ctx.createMediaStreamDestination();
          an.connect(msDest);
          this._sink = msDest;
        }
      }
      this.src = src;
      this.analyser = an;
      this.tapState = "checking";        // 첫 렌더 퀀텀 전에는 0 이므로 바로 live 로 두지 않는다
      this._reviveCheckAt = Date.now() + TAP_CHECK_MS;
      this._tapZeroMs = 0;
      this._checkTapSoon();              // 정상이면 120ms 안에 live 로 확정
      return true;
    } catch {
      this.tapState = "off";
      return false;
    }
  }

  /* 새 탭을 붙인 직후, 한두 렌더 퀀텀(약 120ms) 뒤에 한 번 재 본다.
     새 analyser 는 첫 프레임까지 0 이므로 즉시 재면 100% '죽음'이 된다(검토 지적) —
     그래서 짧게 기다렸다가 확인하고, 그래도 0 이면 _levelTick 의 TAP_CHECK_MS 판정으로 넘긴다. */
  _checkTapSoon() {
    clearTimeout(this._tapSoon);
    this._tapSoon = setTimeout(() => {
      if (this.state !== "recording" || this.tapState !== "checking") return;
      /* v1.9.4: 시계가 멈춘 컨텍스트에서는 analyser 버퍼가 마지막 값에 얼어 있어 0 이 아니다.
         그 값을 '살아 있다'로 받아들이면 시계가 안 돌아도 live 로 올라가 숫자가 얼어붙는다. */
      if ((this._clockStallMs || 0) >= 2000) return;
      const m = this._measure();
      if (m.rms != null && !m.zero) this._markTapLive();
    }, 120);
  }

  /* 탭이 소리를 받고 있는 것으로 확정한다(측정 시작 포함) */
  _markTapLive() {
    this._tapZeroMs = 0;
    this._tapFails = 0;
    this._stallSince = 0;               // v1.9.4: 굳음 표시도 함께 지운다
    this._stallReleased = false;
    this._stallLabeled = false;
    this._tapBackoff = TAP_RETRY_MS;
    this._tapRetryAt = 0;
    if (this.signalDead) { this.signalDead = false; this._deadNotifyAt = 0; }
    const was = this.tapState;
    this.tapState = "live";
    this.ctxRunning = true;
    if (this.wantVad && !this.vad) this._onCtxRunning({ keep: true });
    else if (was !== "live") this._notify();
  }

  /* 탭을 다시 붙인다 — 판정은 지금 하지 않는다(새 analyser 는 렌더 퀀텀 전까지 0 이라
     즉시 재면 100% 실패한다 — 클로드·제미나이 공통 지적). _levelTick 이 TAP_CHECK_MS 뒤에 판정. */
  _reopenTap(reason = "") {
    const now = Date.now();
    if (now - this._tapRetryAt < (this._tapBackoff || TAP_RETRY_MS)) return false;
    this._tapRetryAt = now;
    /* v1.9.4: suspended 에서는 렌더가 안 돌아 kick 이 소용없다 → resume 이 풀린 뒤에만 찬다.
       (매 재시도마다 buffer source 를 만들면 노드만 늘린다) */
    try {
      const c = this.ctx;
      c?.resume?.().then(() => { if (c === this.ctx && c.state === "running") this._kickCtx(); }).catch(() => {});
    } catch {}
    this._buildTap();
    return true;
  }

  /* 두 번 실패하면 '스트림 자체가 무음'으로 올린다(5분마다 다시 알린다 — 한 번 알리고 멈추면
     첫 시도가 쿨다운에 막혔을 때 영영 재시도하지 않는다 — 제미나이 지적). */
  _maybeSignalDead() {
    if ((this._tapFails || 0) < 2) return;
    const now = Date.now();
    if (!this.signalDead || now - (this._deadNotifyAt || 0) > 5 * 60 * 1000) {
      this.signalDead = true;
      this._deadNotifyAt = now;
      try { this.onSignalDead?.({ reason: "tap-zero" }); } catch {}
    }
  }

  /** 복귀 직후 등에 탭이 진짜 살아 있는지 확인한다(state==='running' 만 믿지 않는다).
      살아 있으면 true, 아니면 다시 붙이기를 걸어 두고 false. */
  verifyTap() {
    if (this.state !== "recording" && this.state !== "paused") return false;
    if (!this.analyser) this._reopenTap("verify");
    const m = this._measure();
    if (m.rms != null && !m.zero) { this._markTapLive(); return true; }
    this.tapState = "checking";
    this._reviveCheckAt = Date.now() + TAP_CHECK_MS;
    this._notify();
    return false;
  }

  /** 제스처(탭)에서 부른다 — iOS 에서 오디오를 살릴 수 있는 거의 유일한 순간이다.
      쿨다운을 무시하고 바로 다시 붙인다('화면을 탭하세요'가 실제로 동작하게). */
  wakeFromGesture() {
    if (this.state !== "recording" && this.state !== "paused") return false;
    this._tapBackoff = TAP_RETRY_MS;
    this._tapRetryAt = 0;
    this.signalDead = false;           // v1.9.3: 제스처로 다시 잡는 중에는 '신호 없음'을 풀어 둔다
    this._deadNotifyAt = 0;
    /* iOS: 제스처 밖에서 굳은 컨텍스트는 resume 으로 안 살아나는 경우가 있다.
       이 순간(제스처)이 새 컨텍스트를 만들어 깨울 수 있는 거의 유일한 기회다. */
    const stalled = (this._clockStallMs || 0) >= 2000;
    const c = stalled
      ? rebuildAudioContext()
      : unlockAudio({ force: this.ctx ? this.ctx.state !== "running" : false });
    if (c && c !== this.ctx) {
      this.ctx = c; this._ownCtx = false;
      /* v1.9.9: 새 컨텍스트의 currentTime 은 0 부터 — 옛 시계 기준(굳음)을 그대로 두면 같은 탭의
         다음 호출(repairAudio)이 아직 굳은 줄 알고 컨텍스트를 한 번 더 만든다. */
      this._lastCt = -1; this._clockStallMs = 0; this._ctMovedAt = Date.now();
      this._stallSince = 0; this._stallReleased = false;
    }
    try { this.ctx?.resume?.().catch(() => {}); } catch {}
    this._kickCtx();
    this.ctxRunning = this.ctx?.state === "running";
    this._buildTap();
    this._reviveCheckAt = Date.now() + TAP_CHECK_MS;
    this._notify();
    return true;
  }

  /** v1.9.4 — 컨텍스트의 시계가 실제로 흐르는가.
      state==='running' 만으로 '살아 있다'고 보면, iOS 가 복귀 뒤 남기는 '시계 멈춤' 컨텍스트를
      영원히 살아 있는 것으로 취급해 아무 것도 고치지 못한다(IMG_7477 34분 고착의 원인).
      판단할 수 없을 때(녹음 중이 아님·틱이 1초 넘게 안 돌아 기록이 낡음)는 undefined — 복귀 직후의
      낡은 기록으로 멀쩡한 컨텍스트를 갈아엎지 않게 한다. */
  ctxClockOk() {
    if (this.state !== "recording" || !this.ctx) return undefined;
    if (!this._lastLvlAt || Date.now() - this._lastLvlAt > 1000) return undefined;
    if (this.ctx.state !== "running") return false;
    return Date.now() - (this._ctMovedAt || 0) < 1500;
  }

  /** 측정이 멈춰 있는 시간(초). 0 이면 정상 — 화면 문구가 조용한 '확인 중' 에 굳지 않게 쓴다.
      v1.9.4: 'stall 플래그가 켜져 있는 시간' 이 아니라 **마지막으로 제대로 쟀던 시각부터의 경과**로
      잰다. 시계가 멈춘 새 컨텍스트를 계속 만들다 보면 live 와 checking 을 오가는 순간이 생기는데,
      플래그 방식이면 그때마다 0 으로 돌아가 문구가 영영 안 바뀐다(12/01 프로브에서 확인). */
  get stalledSec() {
    if (this.speechReady) return 0;
    const base = this._lastLiveAt || this.startedAt;
    if (!base) return 0;
    return Math.max(0, Math.floor((Date.now() - base) / 1000));
  }

  /** v1.9.4 — 실기기 진단(읽기 전용). 맥 Safari 웹 인스펙터에서 __hemoryDiag() 로 본다. */
  diag() {
    return {
      state: this.state, ctx: this.ctx?.state ?? "none", clockStallMs: Math.round(this._clockStallMs || 0),
      clockOk: this.ctxClockOk(), tapState: this.tapState, wantVad: this.wantVad, vad: this.vad,
      ctxRunning: this.ctxRunning, signalDead: this.signalDead, stalledSec: this.stalledSec,
      measuredSec: Math.round((this._measuredMs || 0) / 1000), sameCtx: this.ctx === this._ctOwner,
      watch: !!this._ctxWatch, stallSince: this._stallSince || 0,
    };
  }

  /* 이번 구간에서 측정이 실제로 살아 있던 시간의 비율(v1.9.4).
     측정이 반쯤 죽은 구간의 speechSec 를 그대로 저장하면 '말한 시간 0' 이라는 단정이 되어
     전사·타임라인 판정이 틀어진다 → 90% 미만이면 null(모름)으로 보낸다. */
  _coverage(duration) {
    const dur = Math.max(0, Number(duration) || 0);
    const measuredSec = Math.min(dur, (this._measuredMs || 0) / 1000);
    const coverage = dur > 0 ? Math.max(0, Math.min(1, measuredSec / dur)) : 0;
    return { measuredSec, coverage, ok: dur > 0 && coverage >= 0.9 };
  }

  /** 그래프용 레벨(0..1) — dB 매핑(−60dB→0, −15dB→1). sqrt 스케일은 말소리가 늘 꼭대기에 붙었다. */
  meterLevel() {
    const rms = this._rms();
    if (!rms) return 0;
    const db = 20 * Math.log10(rms);
    return Math.max(0, Math.min(1, (db + 60) / 45));
  }

  /* 마이크가 새로 열렸을 때 녹음을 새 스트림으로 옮긴다.
     지금 파일은 상위(앱)가 rotate() 로 마감·저장하고, 새 파일은 새 스트림으로 시작한다.
     옛 스트림 정리는 앱이 회전이 끝난 뒤에 한다(먼저 stop 하면 MediaRecorder 가 스스로
     멈춰 마지막 청크를 잃는다 — 검토 지적). */
  adoptStream(stream) {
    if (!stream) return false;
    this._unbindTrackWatch();
    this.stream = stream;
    this.recStream = recorderStream(stream);
    this._bindTrackWatch();
    /* v1.9.3: 새 스트림이 왔으면 '죽었다' 표시를 모두 지우고 탭을 새로 붙인다.
       예전에는 signalDead 가 남아 새 스트림에서도 화면이 빨간 막대("마이크 신호 없음")로 굳었다. */
    this.signalDead = false;
    this._deadNotifyAt = 0;
    this._tapFails = 0;
    this._tapBackoff = TAP_RETRY_MS;
    this._tapRetryAt = 0;
    this._tapZeroMs = 0;
    this._streamDeadMs = 0;
    this.maxRms = this.ctxRunning ? 0 : null;
    this.noSignalMs = 0;
    this._sigAlerted = false;
    if (this.state === "recording" || this.state === "paused") {
      this._lastCt = -1;
      this._clockStallMs = 0;
      this._buildTap();
      this._notify();
    }
    return true;
  }

  /* v1.9.3 — 공유 AudioContext 가 교체됐을 때 녹음기의 탭을 새 컨텍스트에 다시 붙인다.
     iOS 는 백그라운드·권한 창·통화 뒤에 컨텍스트를 'interrupted' 로 굳혀 두고, 제스처 밖
     resume() 로는 살아나지 않는 경우가 있다. 그때는 앱이 새 컨텍스트를 만들어 주고 여기서 갈아탄다. */
  retargetAudio() {
    const c = audioContextIfAny();
    if (!c || c === this.ctx) return false;
    this.ctx = c;
    this._ownCtx = false;
    this.signalDead = false;
    this._deadNotifyAt = 0;
    this._tapFails = 0;
    this._tapBackoff = TAP_RETRY_MS;
    this._tapRetryAt = 0;
    this._tapZeroMs = 0;
    try { c.resume?.().catch(() => {}); } catch {}
    if (this.state === "recording" || this.state === "paused") {
      this.ctxRunning = c.state === "running";
      this._lastCt = -1;
      this._clockStallMs = 0;
      this._buildTap();
      this._notify();
    }
    return true;
  }

  /* 탭을 지금 바로 다시 붙인다(백오프 무시) — 앱의 복구 경로가 부른다. */
  rebuildTap() {
    if (this.state !== "recording" && this.state !== "paused") return false;
    this._tapBackoff = TAP_RETRY_MS;
    this._tapRetryAt = 0;
    try { this.ctx?.resume?.().catch(() => {}); } catch {}
    const ok = this._buildTap();
    this._reviveCheckAt = Date.now() + TAP_CHECK_MS;
    return ok;
  }

  _reportStreamLost(reason = "") {
    const now = Date.now();
    if (now - (this._streamLostAt || 0) < STREAM_LOST_GAP_MS) return;
    this._streamLostAt = now;
    try { this.onStreamLost?.({ reason, stream: this.stream }); } catch {}
  }

  _setGate(open) {
    this._open = !!open;
    const g = this.gate?.gain;
    if (!g || !this.ctx) return;
    const t = this.ctx.currentTime;
    try {
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
      g.linearRampToValueAtTime(open ? 1 : 0, t + 0.02); // 클릭·튐 방지
    } catch {
      g.value = open ? 1 : 0;
    }
  }

  _vadLoop() {
    clearInterval(this._vadTimer);
    this._lastTick = Date.now();
    this._vadTimer = setInterval(() => this._vadTick(), 40);
    this._vadTick();
  }

  _vadTick() {
    const now = Date.now();
    const dt = Math.min(0.2, Math.max(0, (now - this._lastTick) / 1000));
    this._lastTick = now;
    if (this.state !== "recording") return; // 사용자가 일시정지·정지한 동안은 세지 않음
    if (!this.ctxRunning) return;           // 탭 감시·복구는 _levelTick 이 맡는다(재시도 폭주 방지)

    /* v1.8.9: 탭이 죽었으면(정확히 0) '말한 구간'을 세지 않는다 — 그 0 은 '말을 안 했다'가 아니다. */
    if (this.tapState !== "live") return;

    const rms = this._rms();
    const thr = Math.max(this._noise * 1.8, 0.006);
    const before = this.speaking;

    if (rms > thr) {
      this._silentMs = 0;
      this.speaking = true;
      if (!this._open) this._setGate(true);
    } else {
      this._silentMs += dt * 1000;
      if (this.speaking && this._silentMs > 700) this.speaking = false; // 말끝이 잘리지 않도록 0.7초 여운
      if (!this.speaking) {
        // 침묵 중에만 주변 소음 바닥을 천천히 학습(에어컨·도로 소음 적응)
        this._noise = Math.max(0.0005, Math.min(0.05, this._noise * 0.97 + rms * 0.03));
        if (this._open && this._silentMs > 700) this._setGate(false); // 여운이 끝난 침묵은 담지 않는다
      }
    }
    if (this._open) this.speechSec += dt;
    if (before !== this.speaking) this._notify();
  }

  /* ── 신호 감시 ────────────────────────────────────────────
     VAD 와 별개로 항상 레벨을 재서 (a) 최대 레벨 (b) 완전 무신호 지속 시간을 본다.
     마이크가 실제로 죽으면(화면 잠금·백그라운드 전환 등) RMS 가 0 근처에 머문다. */
  _peakRms() {
    const a = this.analyser;
    if (!a) return 0;
    const buf = new Uint8Array(a.fftSize);
    a.getByteTimeDomainData(buf);
    let sum = 0, peak = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = Math.abs((buf[i] - 128) / 128);
      if (v > peak) peak = v;
      sum += v * v;
    }
    return Math.max(Math.sqrt(sum / buf.length), peak * 0.6);
  }

  _trackHealth() {
    const t = this.stream?.getAudioTracks?.()[0];
    if (!t) return null;
    return { readyState: t.readyState, muted: !!t.muted, enabled: !!t.enabled, label: t.label || "" };
  }

  /* 전화·Siri·화면 잠금으로 iOS 가 오디오 세션을 끊으면 트랙에 mute/ended 가 온다. */
  _bindTrackWatch() {
    const t = this.stream?.getAudioTracks?.()[0];
    if (!t) return;
    // iOS 가 오디오 세션을 끊은 구간(전화·Siri·잠금)은 메타데이터로 남긴다 — 소리가 없는 구간을
    //   "말을 안 한 구간"과 구분하기 위해서다(Claude 검토 반영, v1.6.1).
    this._onTrackMute = () => {
      try { this.gaps.push({ from: Math.round(this.elapsedSec()) }); } catch {}
      try { this.onSignalAlert?.({ ms: 0, track: this._trackHealth() }); } catch {};
    };
    this._onTrackEnd = () => { try { this.onSignalAlert?.({ ms: 0, track: this._trackHealth() }); } catch {} };
    try {
      t.addEventListener("mute", this._onTrackMute);
      t.addEventListener("ended", this._onTrackEnd);
    } catch {}
  }

  _unbindTrackWatch() {
    const t = this.stream?.getAudioTracks?.()[0];
    if (!t) return;
    try { t.removeEventListener("mute", this._onTrackMute); } catch {}
    try { t.removeEventListener("ended", this._onTrackEnd); } catch {}
  }

  _startLevelLoop() {
    clearInterval(this._levelTimer);
    this._levelTimer = setInterval(() => this._levelTick(), 200);
  }

  /* ── 탭 건강·신호 경고 (200ms) ────────────────────────────────
     v1.8.9: 죽은 탭(정확히 0)을 여기서 판정·복구한다. 판정은 float 샘플로 하고,
     새로 붙인 직후에는 TAP_CHECK_MS 를 기다렸다가 본다(새 analyser 는 렌더 퀀텀 전까지 0).
     실패할수록 재시도 간격을 늘려(5→10→20→40→60→120초) 배터리·노드 누수를 막는다. */
  _levelTick() {
    if (this.state !== "recording") return;
    const now = Date.now();

    /* 렌더 시계: state 가 running 이어도 currentTime 이 멈추면 그래프가 안 도는 것이다.
       v1.9.4: 틱 횟수(+200) 대신 벽시계로 잰다 — 백그라운드에서 타이머가 밀리면 어긋난다. */
    const ct = this.ctx?.currentTime ?? 0;
    /* 컨텍스트가 바뀌면 기준을 다시 잡는다 — 새 컨텍스트의 currentTime 은 0 부터 다시 세므로
       옛 _lastCt 를 그대로 두면 새 컨텍스트가 한동안 '멈춤'으로 오판된다(클로드 지적). */
    if (this.ctx !== this._ctOwner) { this._ctOwner = this.ctx; this._lastCt = -1; this._ctMovedAt = now; }
    if (ct > (this._lastCt ?? -1) + 1e-9) { this._lastCt = ct; this._ctMovedAt = now; }
    /* v1.9.4: 이 틱이 실제로 돈 시각·간격은 **맨 앞에서** 잰다. stall 분기에서 return 해도
       '레벨 루프가 살아 있다'는 사실은 남아야 하고(안 그러면 ctxClockOk 가 계속 '모름'),
       커버리지는 이 간격으로 누적한다. */
    const lvlDt = this._lastLvlAt ? Math.min(1000, Math.max(0, now - this._lastLvlAt)) : 0;
    this._lastLvlAt = now;
    this._clockStallMs = Math.max(0, now - (this._ctMovedAt || now));

    const m = this._measure();
    const track = this._streamTrack();
    const hardStop = !track || track.readyState === "ended";
    const muted = !!track?.muted || (track ? track.enabled === false : false);
    const zero = m.rms != null && (m.zero || this._clockStallMs >= 2000);

    /* v1.9.3 (클로드 검토) — 판정을 둘로 나눈다.
       ‘마이크가 죽었다’와 ‘측정이 죽었다(컨텍스트)’를 구분한다. 스트림이 끝나거나 muted 면 ①,
       그렇지 않은데 컨텍스트가 running 이 아니거나 currentTime 이 멈췄으면 ② 이다.
       ②에서 tapFails 를 쌓아 signalDead(마이크 재오픈)로 넘기면 마이크만 버리고 같은 실패를
       반복한다 — 그래서 ②는 ‘checking’으로 두고 앱의 컨텍스트 복구(repairAudio)에 맡긴다. */
    /* MediaRecorder 가 스스로 멈춘 경우(트랙 ended)도 '스트림을 잃었다'로 본다 —
       예전에는 이걸 몰라서 시간만 흐르고 담기는 것이 없는 파일이 만들어졌다. */
    const recStopped = !!this.rec && this.rec.state === "inactive";
    if (hardStop || muted || recStopped) {
      this.tapState = hardStop || recStopped ? "dead" : "interrupted";
      this.ctxRunning = false;
      this.vad = false;
      /* v1.9.3: 예전엔 여기서 조용히 return 해 앱이 영영 몰랐다(빨간 막대가 계속 남던 원인).
         1.5초 넘게 이어지면 한 번(8초 간격) 앱에 알려 스트림을 옮기거나 다시 열게 한다. */
      this._streamDeadMs = (this._streamDeadMs || 0) + 200;
      if (this._streamDeadMs >= STREAM_LOST_MS) {
        this._streamDeadMs = 0;
        this._reportStreamLost(hardStop ? "ended" : muted ? "muted" : "recorder-stopped");
      }
      return;
    }
    this._streamDeadMs = 0;

    const ctxStalled = !this.ctx || this.ctx.state !== "running" || (this._clockStallMs || 0) >= 2000;
    if (ctxStalled) {
      this.ctxRunning = false;
      this.vad = false;
      /* v1.9.4 — v1.9.3 은 여기서 그냥 return 해 tapState 를 'checking' 에 가두었다. 그래서
         마이크는 살아 있는데도 화면이 '말한 구간 확인 중' 으로 굳고(IMG_7477 34분), 아무 것도
         복구하지 못했다. 마이크는 건드리지 않는다 — '죽음(dead)' 으로 승격하면 워치독이
         제스처 없이 마이크를 다시 열어(v1.9.3 이 막은 것) 권한·녹음까지 위험해진다. */
      if (!this._stallSince) { this._stallSince = now; this._stallLabeled = false; }
      this._stallReleased = false;
      if (this.tapState !== "checking") { this.tapState = "checking"; this._notify(); }
      const st = now - this._stallSince;
      if (st >= STALL_LABEL_MS && !this._stallLabeled) { this._stallLabeled = true; this._notify(); }
      if (st >= STALL_REPORT_MS && now - (this._stallReportAt || 0) >= STALL_REPORT_GAP_MS) {
        this._stallReportAt = now;
        try { this.onCtxStalled?.({ ms: st, state: this.ctx?.state || "none", clockFrozen: (this._clockStallMs || 0) >= 2000 }); } catch {}
      }
      this._startCtxWatch();     // 감시가 꺼져 있었으면 다시 켠다(예전엔 한 번 시도하고 껐다)
      return;
    }
    /* v1.9.4: 굳었다가 풀린 **첫 틱**은 렌더 퀀텀을 기다린다. 안 그러면 아직 0 인 버퍼를
       '죽음' 으로 판정해 tapFails·백오프·마이크 재오픈까지 번진다(클로드 검토 12/01).
       v1.9.9: 이 유예는 굳음에서 막 풀린 **첫 틱에만** 건다. 예전엔 이 블록이 매 틱 돌면서
       _reviveCheckAt = now + 1200 과 _tapFails = 0 을 계속 되돌려, 풀린 뒤에도 분석값이 0 인
       스트림은 tapState "checking" 에 영구 교착해 "dead"·onSignalDead 로 영영 넘어가지 못했다. */
    if (this._stallSince) {
      if (!this._stallReleased) {
        this._stallReleased = true;
        this._tapZeroMs = 0;
        this._tapFails = 0;
        this._tapBackoff = TAP_RETRY_MS;
        this._reviveCheckAt = now + TAP_CHECK_MS;
        if (this.tapState !== "live") { this.tapState = "checking"; this._notify(); }
      }
      /* _stallSince 는 실제로 live 가 된 순간(_markTapLive)에만 지운다 — 재판정 1.2초 동안
         문구가 '측정 멈춤'과 '확인 중' 사이에서 깜박이지 않게. */
    }

    if (this.tapState === "checking") {
      if (now < (this._reviveCheckAt || 0)) return;      // 렌더 퀀텀을 기다린다
      if (!zero) { this._markTapLive(); return; }
      this._tapFails = (this._tapFails || 0) + 1;
      this._tapBackoff = Math.min(TAP_MAX_RETRY_MS, (this._tapBackoff || TAP_RETRY_MS) * 2);
      this.tapState = "dead";
      this.ctxRunning = false;
      this.vad = false;
      this._maybeSignalDead();
      this._notify();
      return;
    }

    if (this.tapState === "dead") {
      if (!zero) { this._markTapLive(); return; }
      this._reopenTap("retry");          // backoff 가 지났을 때만 실제로 다시 붙는다
      return;
    }

    if (!zero) {
      if (this.tapState !== "live") this._markTapLive();
      else { this._tapZeroMs = 0; }
    } else if (this.tapState === "live") {
      this._tapZeroMs += 200;
      if (this._tapZeroMs >= TAP_DEAD_MS) {
        this.tapState = "dead";
        this.ctxRunning = false;
        this.vad = false;
        this._reopenTap("zero");
        this._notify();
      }
    }

    /* v1.9.4 — 탭이 살아 있는데 계수만 꺼졌으면(전이 없이) 여기서 복구한다.
       예전에는 _markTapLive 전이에서만 vad 가 돌아와, live 인데 speechReady 가 false 인
       상태가 남으면 영원히 숫자가 안 쌓였다. */
    if (this.tapState === "live" && this.wantVad && !this.vad) this._onCtxRunning({ keep: true });
    /* 측정이 실제로 살아 있던 시간을 누적한다(커버리지). */
    if (this.speechReady) { this._measuredMs += lvlDt; this._lastLiveAt = now; }

    const rms = m.rms || 0;
    this.maxRms = Math.max(this.maxRms ?? 0, rms);
    /* v1.9.9: 판정 기준을 lifecycle.js 의 signalAlertDue 로 옮겼다 — 예전 0.0022(≈ -53 dBFS)/
       3초 기준은 조용한 방의 바닥 잡음(예: 0.0017)을 '마이크 막힘'으로 오탐했다(IMG_7949). */
    if (rms <= SIGNAL_SILENT_RMS) this.noSignalMs += 200;
    else this.noSignalMs = 0;
    if (signalAlertDue({ rms, noSignalMs: this.noSignalMs, maxRms: this.maxRms, alerted: this._sigAlerted })) {
      this._sigAlerted = true;
      // 마이크가 조용한 게 아니라 죽은 경우엔 VAD 게이트를 열어 두는 편이 낫다(원음 보존).
      try { this._setGate(true); } catch {}
      try { this.onSignalAlert?.({ ms: this.noSignalMs, track: this._trackHealth() }); } catch {}
    }
  }

  _streamTrack() {
    return this.stream?.getAudioTracks?.()[0] || null;
  }

  /* ── 녹음 ───────────────────────────────────────────────── */
  async start({ vad = false, keepMic = true } = {}) {    if (!Recorder.supported) throw new Error("이 브라우저에서는 녹음을 지원하지 않습니다.");
    // v1.4.1: 새 스트림을 열지 않고 대여 중인 마이크를 그대로 쓴다.
    //   (iOS 는 트랙을 닫으면 권한을 풀어, 사용자 터치 없는 다음 시작을 막는다)
    this.keepMic = !!keepMic;
    const got = await acquireMic();
    if (!got.ok) {
      const err = new Error(got.reason === "denied" ? "마이크 권한이 필요합니다" : "마이크를 열지 못했습니다");
      err.code = got.reason || "error";
      throw err;
    }
    this.stream = got.stream;
    this.mime = this._pickMime();

    const shared = unlockAudio();           // 앱 전체에서 AudioContext 하나만 쓴다(v1.7 — iOS 동시 컨텍스트 한도·세션 종류 혼재 방지)
    if (!shared) throw new Error("오디오를 사용할 수 없습니다");
    this.ctx = shared;
    this._ownCtx = false;
    try { await this.ctx.resume?.(); } catch {}
    // 사용자 제스처 없이(엎어서) 시작하면 AudioContext 가 suspended 로 남을 수 있다.
    //   그때 레벨 측정은 0 이 되므로 '무음'이라고 단정하지 않는다(원음은 스트림에서 그대로 담긴다).
    this.ctxRunning = this.ctx.state === "running";
    /* v1.8.9: 탭 상태·측정 시계를 이번 회차 기준으로 초기화하고 그래프를 새로 만든다. */
    this._measuredOnce = false;
    this.tapState = "off";
    this.signalDead = false;
    this._tapFails = 0;
    this._tapBackoff = TAP_RETRY_MS;
    this._tapRetryAt = 0;
    this._tapZeroMs = 0;
    this._lastCt = -1;
    this._clockStallMs = 0;
    this._ctMovedAt = Date.now();     // v1.9.4: 시계 기준점·굳음 표시·커버리지를 새로 센다
    this._stallSince = 0;
    this._stallReleased = false;
    this._stallLabeled = false;
    this._measuredMs = 0;
    this._lastLvlAt = 0;
    this._lastLiveAt = Date.now();
    this._signalSeen = false;
    this._buildTap();
    // v1.6.1: 예약·엎기처럼 사용자 제스처 없이 시작하면 iOS 가 AudioContext 를
    //   suspend/'interrupted' 로 두어 레벨·VAD 가 0 이 된다(화면에 "말한 구간 00:00").
    //   wantVad 로 '원함'을 기억해 두고, 무음 버퍼 kick·2초 재시도·첫 제스처에서 깨워
    //   살아나는 순간부터 말한 구간을 세기 시작한다(그 전 구간은 speechFromSec 으로 남김).
    this.wantVad = !!vad && Recorder.vadSupported;
    if (!this.ctxRunning) this._bindCtxState();   // 'interrupted'→running 자동 복귀를 바로 잡는다

    // v1.4: 녹음은 **마이크 원본 스트림**을 그대로 담는다.
    //   예전에는 VAD 게이트(src→gain→MediaStreamDestination)를 거친 스트림을 녹음했는데,
    //   사용자 동작 없이(엎어서) 시작하면 iOS 가 AudioContext 를 suspended 로 두어
    //   destination 스트림이 **무음을 출력**했고, 그게 그대로 저장됐다(18초/6.3kbps 사고).
    //   이제 VAD 는 녹음 경로에 끼지 않고 '말한 구간(speechSec)'만 세는 참고 정보다.
    //   침묵 제거는 전사 단계(whisper VAD)에서 한다.
    this.vad = this.wantVad && this.ctxRunning;
    this.speechFromSec = this.vad ? 0 : null;
    const recStream = this.stream;
    this.speaking = false;
    this.speechSec = 0;
    this._open = true;
    this._silentMs = 0;
    this._noise = 0.006;

    this.recStream = recorderStream(recStream);
    const made = this._makeRecorder(this.recStream);
    this.rec = made.rec;
    this.chunks = made.chunks;
    this.rec.start(1000);

    this.startedAt = Date.now();
    this.elapsed = 0;
    this.maxRms = this.ctxRunning ? 0 : null;   // null = 레벨을 못 쟀다
    this.noSignalMs = 0;
    this._sigAlerted = false;
    this.state = "recording";

    // iOS 웹앱: 오디오 세션을 '재생+녹음'으로 명시해 두면 화면 전환 시 입력이 덜 끊긴다.
    try { if (navigator.audioSession) navigator.audioSession.type = "play-and-record"; } catch {}
    this._startLevelLoop();
    this._bindTrackWatch();

    await this._acquireWakeLock();
    this._onVis = () => {
      // 화면이 다시 보이면 잠금을 다시 건다(백그라운드에 들어가면 브라우저가 잠금을 푼다)
      if (document.visibilityState === "visible" && this.state !== "idle" && this.state !== "done" && this.wake !== "held") {
        this._acquireWakeLock();
      }
    };
    document.addEventListener("visibilitychange", this._onVis);
    // iOS 는 잠금 상태·메모리 압박에서 워크락을 조용히 풀기도 한다 —
    //   녹음 중인데 잠금이 풀려 있으면(자동 잠금으로 화면이 꺼지면 녹음이 끊긴다) 다시 건다.
    clearInterval(this._wakeTimer);
    this._wakeTimer = setInterval(() => {
      if (this.state !== "recording" && this.state !== "paused") return;
      if (document.visibilityState !== "visible") return;
      if (this.wake === "held" || this.wake === "unsupported") return;
      this._acquireWakeLock();
    }, 15000);
    if (this.wantVad) { this._vadLoop(); this._startCtxWatch(); }
    this._notify();
  }

  /* ── AudioContext 살리기 (v1.6.1) ─────────────────────────
     iOS 는 제스처 없이 만든/되살린 컨텍스트를 'suspended'·'interrupted' 로 둔다.
     무음 1샘플 버퍼를 재생해 보는 것이 Safari 에서 통하는 경우가 있어 먼저 시도하고,
     그래도 안 되면 2초마다 재시도한다(브라우저가 스스로 풀리는 경우도 있다). */
  _kickCtx() {
    const c = this.ctx;
    if (!c) return false;
    try {
      const b = c.createBuffer(1, 1, 22050);
      const s = c.createBufferSource();
      s.buffer = b;
      s.connect(c.destination);
      s.start(0);
    } catch {}
    try { c.resume?.().catch(() => {}); } catch {}
    return c.state === "running";
  }

  /** 지금 컨텍스트를 살려 본다. 제스처 핸들러에서 불러도 안전하다. */
  tryResumeAudio() {
    if (this.state === "idle" || this.state === "done" || !this.ctx) return this.ctxRunning;
    /* v1.8.9: state==='running' 만으로 '살아 있음'을 선언하지 않는다 — 실제 샘플이 0 이 아닐 때만.
       (iOS 는 running 인데도 레벨이 0 인 상태가 있고, 그 판정이 '말한 구간 00:00' 을 만들었다) */
    if (this.ctx.state !== "running") this._kickCtx();
    const m = this._measure();
    if (m.rms != null && !m.zero) { this._markTapLive(); return true; }
    if (this.ctx.state === "running") this._reopenTap("resume");
    return false;
  }

  /* WebKit 은 'interrupted' 가 풀리면 스스로 running 으로 돌아오는 경우가 많다 — 이벤트를 먼저 듣는다. */
  _bindCtxState() {
    try {
      this.ctx.onstatechange = () => {
        if (this.ctx?.state === "running") {
          // state 만 보고 세지 않는다 — 실제 레벨이 들어올 때(_vadTick) 측정을 시작한다
          this._vadTick();
        }
      };
    } catch {}
  }

  _startCtxWatch() {
    if (this._ctxWatch) return;
    this._ctxWatch = setInterval(() => {
      if (this.state !== "recording" && this.state !== "paused") { clearInterval(this._ctxWatch); this._ctxWatch = null; return; }
      /* v1.9.4: 해제 조건을 '시도했다'가 아니라 '시계가 살아 있고 탭이 live' 로 바꾼다.
         예전에는 _reopenTap 이 backoff 만 지나면 true 를 돌려줘, 한 번 시도하고 감시가 꺼졌다. */
      if (this.ctxClockOk() && this.tapState === "live") { clearInterval(this._ctxWatch); this._ctxWatch = null; return; }
      this.tryResumeAudio();
      this._reopenTap("watch");
    }, 2000);
  }

  /* 컨텍스트가 살아났다: 측정을 이 시점부터 시작한다(suspend 동안 쌓인 레벨은 믿지 않는다).
     keep=true 면 이미 잰 말한 구간을 지우지 않고 이어 센다(탭이 죽었다 살아난 경우). */
  _onCtxRunning({ keep = false } = {}) {
    if (this.vad) return;
    this.ctxRunning = true;
    this.vad = true;
    /* v1.8.9(검토 반영): 탭이 깜빡일 때마다 speechFromSec 을 덮어쓰면 '(측정 …부터)'가 거짓말이 되고
       말한 시간과 측정 구간 비율이 어그러진다. 측정을 처음 시작할 때만 잡는다. */
    if (!keep || !this._measuredOnce) {
      this.speechFromSec = Math.max(0, Math.round(this.elapsedSec ? this.elapsedSec() : 0));
      this.speechSec = 0;
      this._silentMs = 0;
      this._noise = 0.006;
    }
    this._measuredOnce = true;
    this._lastTick = Date.now();
    this.maxRms = Math.max(this.maxRms || 0, 0);
    // suspend 중에 connect 해 둔 analyser 는 resume 하면 그대로 동작한다(다시 만들 필요 없음).
    this._vadLoop();
    this._notify();
  }

  level() {
    if (!this.analyser) return 0;
    const buf = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
    return Math.min(1, Math.sqrt(sum / buf.length) * 3.2);
  }

  elapsedSec() {
    if (this.state === "recording") return (Date.now() - this.startedAt) / 1000;
    return this.elapsed;
  }

  pause() {
    if (this.rec?.state === "recording") {
      this.rec.pause();
      this.elapsed += (Date.now() - this.startedAt) / 1000;
      this.state = "paused";
      this.speaking = false;
      this._notify();
    }
  }

  resume() {
    if (this.rec?.state === "paused") {
      this.rec.resume();
      this.startedAt = Date.now();
      this.state = "recording";
      // 다시 시작할 때는 열어 두고 VAD 가 판단하게 한다
      this._lastTick = Date.now();
      this._silentMs = 0;
      if (this.vad) this._setGate(true);
      this._notify();
    }
  }

  _teardown() {
    clearTimeout(this._tapSoon);
    clearInterval(this._vadTimer);
    this._vadTimer = null;
    clearInterval(this._ctxWatch);
    this._ctxWatch = null;
    clearInterval(this._wakeTimer);
    this._wakeTimer = null;
    this._unbindTrackWatch();
    clearInterval(this._levelTimer);
    this._levelTimer = null;
    try { if (navigator.audioSession) navigator.audioSession.type = "auto"; } catch {}
    if (this._onVis) { document.removeEventListener("visibilitychange", this._onVis); this._onVis = null; }
    this._releaseWakeLock();
    // v1.4.1: 마이크 스트림은 '대여'가 들고 있다 — 여기서 닫지 않는다.
    //   닫으면 iOS 가 마이크 권한을 풀어, 다음 엎기에서 사용자 터치 없이 열 수 없다.
    if (!this.keepMic) releaseMic();
    try { this.src?.disconnect(); } catch {}
    try { this.analyser?.disconnect(); } catch {}
    try { this._sink?.disconnect(); } catch {}
    try { this.gate?.disconnect(); } catch {}
    try { this.dest?.disconnect?.(); } catch {}
    // 공유 컨텍스트는 닫지 않는다(다음 녹음에서 다시 쓰려고 깨워 둔 것)
    if (this._ownCtx) { try { this.ctx?.close(); } catch {} }
    this.tapState = "off"; this.signalDead = false; this._tapZeroMs = 0; this._tapFails = 0;
    this._tapBackoff = 0; this._reviveCheckAt = 0; this._lastCt = -1; this._clockStallMs = 0;
    this._stallSince = 0; this._stallReleased = false; this._stallLabeled = false; this._measuredMs = 0; this._lastLvlAt = 0;
    this._measuredOnce = false;
    this.rec = null; this.stream = null; this.analyser = null; this.ctx = null; this.gate = null; this.dest = null; this.src = null; this._sink = null; this.recStream = null;
  }

  /* MediaRecorder 하나와 그 녹음기의 청크 배열을 함께 만든다(v1.5.1).
     청크를 인스턴스 배열 하나로 공유하면, 30분 교체 직후 늦게 도착한 마지막
     dataavailable 이 새 구간 파일에 섞여 m4a 헤더가 깨질 수 있다.
     녹음기마다 자기 배열만 갖게 해 섞임을 원천적으로 막는다. */
  _makeRecorder(stream) {
    const chunks = [];
    const tag = ++this._recTag;      // v1.8: 회전마다 다른 태그 — part id 충돌 방지
    let rec;
    try {
      rec = new MediaRecorder(stream, this.mime ? { mimeType: this.mime, audioBitsPerSecond: 64000 } : undefined);
    } catch {
      rec = new MediaRecorder(stream);
    }
    try { rec._hemoryTag = tag; } catch {}
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size) {
        chunks.push(e.data);
        try { this.onPart?.(e.data, chunks.length, tag); } catch {}
      }
    };
    return { rec, chunks };
  }

  /* 30분 세그먼트 교체 — 스트림·게이트·워크락은 그대로 두고 MediaRecorder 만 새로 만든다.
     (새 스트림을 열면 사용자 제스처 없이는 막히므로 절대 닫지 않는다) */
  async rotate() {
    if (!this.rec || this.state !== "recording" || !this.recStream) return null;
    const duration = (Date.now() - this.startedAt) / 1000;
    this.elapsed += duration;
    /* v1.9.4: 측정이 90% 미만으로 살아 있던 구간은 speechSec 를 숫자로 단정하지 않는다. */
    const cov = this._coverage(duration);
    /* v1.9.4: 숫자는 그대로 보낸다(짧은 측정도 화면에 쓸 수 있다). 다만 커버리지를 함께
       보내 앱이 '무음' 판정에 이 숫자를 쓰지 않게 한다(silentVerdict 의 coverage 문턱). */
    const speech = this.vad ? Math.min(this.speechSec, duration) : null;
    const from = this.vad ? (this.speechFromSec ?? 0) : null;
    const maxRms = this._signalSeen ? this.maxRms : null;
    const silentAlerted = this._sigAlerted;
    const prev = this.rec;
    const prevTag = prev._hemoryTag || 1;
    const prevChunks = this.chunks;
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      prev.onstop = fin;
      try { if (prev.state !== "inactive") prev.stop(); else fin(); } catch { fin(); }
      setTimeout(fin, 4000);      // 꼬리 청크가 늦게 오는 경우를 조금 더 기다린다(v1.7: 1.5s→4s)
    });
    try { prev.ondataavailable = null; } catch {}
    /* v1.9.9: 기다리는 사이 stop() 이 끝났으면(회전 중 정지) 새 녹음기를 만들지 않는다. */
    if (this.state !== "recording" || !this.recStream) return null;
    const type = this.mime || "audio/mp4";
    const blob = new Blob(prevChunks, { type });

    this.chunks = [];
    this.speechSec = 0;
    this.speechFromSec = this.vad ? 0 : null;
    this._measuredMs = 0;             // v1.9.4: 새 구간의 커버리지를 새로 센다
    this._lastLvlAt = 0;
    this._lastLiveAt = Date.now();
    this.maxRms = this.ctxRunning ? 0 : null;
    this.noSignalMs = 0;
    this._sigAlerted = false;
    this.elapsed = 0;
    const made = this._makeRecorder(this.recStream);
    this.rec = made.rec;
    this.chunks = made.chunks;
    this.rec.start(1000);
    this.startedAt = Date.now();
    this.state = "recording";
    /* 새 회차 — 탭을 다시 잡고 측정 시계도 초기화한다(측정 시작 시점을 새로 잡기 위해). */
    this._measuredOnce = false;
    this._tapZeroMs = 0;
    this._lastCt = -1;
    this._clockStallMs = 0;
    this._ctMovedAt = Date.now();
    this._buildTap();          // 새 그래프 — 회전 직후 죽은 탭이 남지 않게
    this._tapRetryAt = 0;
    if (this.vad) { this._lastTick = Date.now(); this._setGate(true); }
    this._notify();
    return { blob, duration, mime: type, vad: this.vad, speechSec: speech, speechFromSec: from, maxRms, silentAlerted, tag: prevTag, speechCoverage: Number(cov.coverage.toFixed(2)), speechMeasuredSec: Math.round(cov.measuredSec) };
  }

  /** 얘기된 스트림으로 바꾸면서 지금까지의 파일을 마감한다(v1.9.3) — 한 번의 원자적 동작.
      순서(클로드 검토): 새 MediaRecorder 를 새 스트림으로 **먼저** 시작 → 옛 녹음기 requestData/stop →
      stop 이벤트(또는 2초 제한)를 기다려 파일로 묶는다. 이렇게 해야 빈틈이 생기지 않고,
      iOS 에서 ended 트랙의 stop 이벤트가 안 오더라도 모아 둔 청크를 잃지 않는다.
      옛 트랙 stop 은 호출한 앱이 파일 저장이 끝난 뒤에 한다. */
  async rotateTo(stream) {
    if (!stream) return null;
    if (this.state !== "recording" || !this.rec || !this.recStream) { this.adoptStream(stream); return null; }
    const duration = (Date.now() - this.startedAt) / 1000;
    const cov = this._coverage(duration);
    /* v1.9.4: 숫자는 그대로 보낸다(짧은 측정도 화면에 쓸 수 있다). 다만 커버리지를 함께
       보내 앱이 '무음' 판정에 이 숫자를 쓰지 않게 한다(silentVerdict 의 coverage 문턱). */
    const speech = this.vad ? Math.min(this.speechSec, duration) : null;
    const from = this.vad ? (this.speechFromSec ?? 0) : null;
    const maxRms = this._signalSeen ? this.maxRms : null;
    const silentAlerted = this._sigAlerted;
    const prev = this.rec;
    const prevTag = prev._hemoryTag || 1;
    const prevChunks = this.chunks;

    /* ① 새 스트림으로 새 녹음기를 먼저 시작 — 녹음이 끊기는 구간을 만들지 않는다 */
    this._unbindTrackWatch();
    this.stream = stream;
    this.recStream = recorderStream(stream);
    this._bindTrackWatch();
    const made = this._makeRecorder(this.recStream);
    this.rec = made.rec;
    this.chunks = made.chunks;
    try { this.rec.start(1000); } catch (e) { console.warn("rotateTo start", e); }
    this.elapsed = 0;
    this.startedAt = Date.now();
    this.state = "recording";
    this.speechSec = 0;
    this.speechFromSec = this.vad ? 0 : null;
    this._measuredMs = 0;             // v1.9.4: 새 구간의 커버리지를 새로 센다
    this._lastLvlAt = 0;
    this._lastLiveAt = Date.now();    // 새 구간은 이 시점부터 '측정 안 됨' 을 센다
    this._signalSeen = false;
    this.maxRms = this.ctxRunning ? 0 : null;
    this.noSignalMs = 0;
    this._sigAlerted = false;

    /* ② 옛 녹음기 마감 */
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      prev.onstop = fin;
      try { prev.requestData?.(); } catch {}
      try { if (prev.state !== "inactive") prev.stop(); else fin(); } catch { fin(); }
      setTimeout(fin, 2000);
    });
    try { prev.ondataavailable = null; } catch {}
    const type = this.mime || "audio/mp4";
    const blob = new Blob(prevChunks, { type });

    /* ③ 새 회차의 측정·죽음 표시 초기화 */
    this.signalDead = false;
    this._deadNotifyAt = 0;
    this._tapFails = 0;
    this._tapBackoff = TAP_RETRY_MS;
    this._tapRetryAt = 0;
    this._tapZeroMs = 0;
    this._streamDeadMs = 0;
    this._lastCt = -1;
    this._clockStallMs = 0;
    this._measuredOnce = false;
    this._buildTap();
    if (this.vad) { this._lastTick = Date.now(); this._setGate(true); }
    this._notify();
    return { blob, duration, mime: type, vad: this.vad, speechSec: speech, speechFromSec: from, maxRms, silentAlerted, tag: prevTag, speechCoverage: Number(cov.coverage.toFixed(2)), speechMeasuredSec: Math.round(cov.measuredSec) };
  }

  async stop() {
    if (!this.rec) return null;
    if (this.state === "recording") this.elapsed += (Date.now() - this.startedAt) / 1000;
    const duration = this.elapsed;
    const cov = this._coverage(duration);
    /* v1.9.4: 숫자는 그대로 보낸다(짧은 측정도 화면에 쓸 수 있다). 다만 커버리지를 함께
       보내 앱이 '무음' 판정에 이 숫자를 쓰지 않게 한다(silentVerdict 의 coverage 문턱). */
    const speech = this.vad ? Math.min(this.speechSec, duration) : null;
    const from = this.vad ? (this.speechFromSec ?? 0) : null;
    const rec = this.rec;
    const recTag = rec._hemoryTag || 1;
    /* v1.7: 꼬리 청크가 늦게 와서 잘리는 일을 줄이려고 4초까지 기다린다.
       그래도 오지 않으면 그때까지 담긴 것으로 저장하고 truncated 로 표시한다. */
    let truncated = false;
    await new Promise((resolve) => {
      let done = false;
      const fin = (late = false) => {
        if (done) return;
        done = true;
        if (late) truncated = true;
        resolve();
      };
      rec.onstop = () => fin(false);
      try { if (rec.state !== "inactive") rec.stop(); else fin(false); } catch { fin(false); }
      setTimeout(() => fin(true), 4000);
    });
    try { rec.ondataavailable = null; } catch {}     // 늦게 오는 청크는 이미 만든 Blob 뒤에 붙이지 않는다
    const type = this.mime || "audio/mp4";
    const blob = new Blob(this.chunks, { type });
    const maxRms = this._signalSeen ? this.maxRms : null;
    const silentAlerted = this._sigAlerted;
    this.state = "done";
    this._teardown();
    this._notify();
    return { blob, duration, mime: type, vad: this.vad, speechSec: speech, speechFromSec: from, maxRms, silentAlerted, truncated, tag: recTag, speechCoverage: Number(cov.coverage.toFixed(2)), speechMeasuredSec: Math.round(cov.measuredSec) };
  }

  cancel() {
    clearInterval(this._levelTimer);
    this._levelTimer = null;
    this.ctxRunning = true;
    if (this.rec) { try { this.rec.onstop = null; this.rec.stop(); } catch {} }
    this._teardown();
    this.state = "idle";
    this.elapsed = 0;
    this.speechSec = 0;
    this.speechFromSec = null;
    this.wantVad = false;
    this.speaking = false;
    this._open = false;
    this._notify();
  }

  /* VAD 배지·예약 바에서 "0초"로 단정하지 않기 위한 표시용
     tapState 가 dead 면 숫자가 아니라 '확인 중'을 보여 준다(v1.8.9). */
  get speechReady() {
    return !!(this.wantVad && this.vad && this.ctxRunning && this.tapState === "live");
  }
}

export function pickAudioFile() {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "audio/*,.m4a,.mp3,.wav,.aac,.caf,.ogg,.opus";
    input.onchange = () => resolve(input.files?.[0] || null);
    input.click();
  });
}

export function extFor(mime, name = "") {
  const m = (mime || "").toLowerCase();
  if (name.includes(".")) return name.split(".").pop().toLowerCase().replace(/[^a-z0-9]/g, "");
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return "m4a";
  if (m.includes("mpeg")) return "mp3";
  if (m.includes("wav")) return "wav";
  if (m.includes("ogg") || m.includes("opus")) return "ogg";
  if (m.includes("webm")) return "webm";
  return "m4a";
}

export function mimeFor(ext) {
  const e = (ext || "").toLowerCase();
  return ({ m4a: "audio/mp4", mp3: "audio/mpeg", wav: "audio/wav", aac: "audio/aac", caf: "audio/x-caf", ogg: "audio/ogg", opus: "audio/ogg", webm: "audio/webm" })[e] || "audio/mp4";
}

export function probeDuration(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("audio");
    let done = false;
    const finish = (v) => { if (!done) { done = true; URL.revokeObjectURL(url); resolve(v || 0); } };
    a.preload = "metadata";
    a.onloadedmetadata = () => finish(a.duration && isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => finish(0);
    setTimeout(() => finish(a.duration && isFinite(a.duration) ? a.duration : 0), 4000);
    a.src = url;
  });
}
