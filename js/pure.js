/* Hemory v1.4 — 순수 계산 모음 (DOM 없이 단위 테스트)
   타임라인 요약 미리보기, 30분 구간 계산, 전사 구간 묶기, 오디오 MIME 판정 등. */

export const SEGMENT_SEC = 1800; // 30분

const clip = (s, n) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

/* 타임라인 카드에 보여 줄 1~2줄 요약.
   우선순위: summary.one_line → summary.bullets[0] → 전사 첫 문장 → 상태 문구 */
export function previewLine(rec, { max = 90 } = {}) {
  if (!rec) return "";
  const sum = rec.summary || {};
  const one = (sum.one_line || "").trim();
  if (one) return clip(one, max);
  const b = Array.isArray(sum.bullets) ? (sum.bullets.find((x) => String(x || "").trim()) || "") : "";
  if (b) return clip(b, max);
  const first = (rec.segments || []).map((s) => String(s?.text || "").trim()).find(Boolean);
  if (first) return clip(first, max);
  if (rec.status === "pending") return "맥에서 전사하면 요약이 표시됩니다";
  return "";
}

/* "14:00~14:30" — 초 단위 두 시각을 30분 경계로 표시 */
export function segmentRangeLabel(startMs, endMs) {
  const f = (ms) => {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  return `${f(startMs)}~${f(endMs)}`;
}

/* 녹음 중 다음 30분 블록으로 넘어갈 시점인가 */
export function segmentDue(startedAtMs, nowMs = Date.now(), limitSec = SEGMENT_SEC) {
  if (!startedAtMs) return false;
  return nowMs - startedAtMs >= limitSec * 1000;
}

/* 전사를 30분 단위 블록으로 묶는다 (기존 긴 녹음 상세 표시용)
   blocks: [{ start: 0, end: 1800, label: "0:00–30:00", segments: [...] }] */
export function groupTranscript(segments = [], blockSec = SEGMENT_SEC) {
  const list = (segments || []).filter((s) => String(s?.text || "").trim());
  if (!list.length) return [];
  const blocks = [];
  for (const s of list) {
    const t = Number(s.start) || 0;
    const k = Math.floor(t / blockSec);
    let b = blocks[blocks.length - 1];
    if (!b || b.k !== k) {
      b = { k, start: k * blockSec, end: (k + 1) * blockSec, segments: [] };
      blocks.push(b);
    }
    b.segments.push(s);
  }
  for (const b of blocks) {
    const a = fmtClockShort(b.start), z = fmtClockShort(b.end);
    b.label = blockSec >= 1800 ? `${a}~${z}` : `${a}~${z}`;
  }
  return blocks;
}

function fmtClockShort(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60), r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

/* 파일 이름/HTTP Content-Type 으로 재생용 MIME 결정 (iOS 는 audio/mp4 만 확실히 재생) */
export function audioMimeFor(name = "", contentType = "") {
  const n = String(name).toLowerCase();
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (/\.(m4a|mp4|aac)$/.test(n) || /mp4|aac/.test(ct)) return "audio/mp4";
  if (/\.mp3$/.test(n) || /mpeg/.test(ct)) return "audio/mpeg";
  if (/\.wav$/.test(n) || /wav/.test(ct)) return "audio/wav";
  if (/\.(ogg|opus)$/.test(n) || /ogg|opus/.test(ct)) return "audio/ogg";
  if (/\.webm$/.test(n) || /webm/.test(ct)) return "audio/webm";
  if (/\.caf$/.test(n) || /caf|x-caf/.test(ct)) return "audio/x-caf";
  return "audio/mp4";
}

/* 녹음이 사실상 무음이었는지 판정
   maxRms 가 null 이면 '레벨을 재지 못했다'는 뜻(AudioContext 가 잠들어 있음)이라
   무음이라고 단정하지 않는다 — 멀쩡한 녹음에 '무음' 딱지를 붙이지 않기 위해서다. */
export function silentVerdict({ maxRms = 0, durationSec = 0, speechSec = null, vad = false, coverage = 1 } = {}) {
  const dur = Number(durationSec) || 0;
  if (dur < 1) return { silent: true, reason: "too_short" };
  if (maxRms == null) return { silent: false, reason: "unknown" };
  const peak = Number(maxRms) || 0;
  /* v1.9.4: 측정이 반품만 살아 있던 구간의 speechSec 로 '무음'을 단정하지 않는다.
     (오디오 컨텍스가 굳은 채 녹음된 구간이 정상 녹음인데도 '무음'으로 표시되던 문제) */
  if (vad && speechSec != null && Number(coverage) >= 0.5) {
    if (Number(speechSec) < Math.max(0.6, dur * 0.01)) return { silent: true, reason: "no_speech" };
    return { silent: false, reason: "ok" };
  }
  if (peak < 0.012) return { silent: true, reason: "no_signal" };
  return { silent: false, reason: "ok" };
}

/* ── v1.5: 하루 타임라인 배치 ────────────────────────────────
   기록을 실제 시작 시각 순서로 놓고, 길이에 비례하는 높이를 준다.
   기록 사이의 빈 시간은 압축해(시간 눈금은 그 안에 비례 배치) 하루가 한 화면 흐름에 담기게 한다.
   반환: { height, blocks:[{id,top,height,startMin,endMin}], gaps:[{top,height,minutes}], ticks:[{min,top}] } */
export const FLOW = { minHeight: 132, pxPerMin: 1.5, gapMin: 8, gapPx: 18, gapMax: 96, lead: 26, tail: 34, compactHeight: 70 };

export function minutesOf(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return d.getHours() * 60 + d.getMinutes();
}

export function hhmm(min) {
  const m = ((Math.round(Number(min) || 0) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

export function durationWords(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}초`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}분`;
  const h = Math.floor(m / 60), mm = m % 60;
  return mm ? `${h}시간 ${mm}분` : `${h}시간`;
}

/* 블록 머리글: "10:34 – 11:11 · 37분" (0초면 시작 시각만) */
export function blockRangeLabel(startIso, durationSec) {
  const start = minutesOf(startIso);
  if (start == null) return "";
  const dur = Math.max(0, Math.round(Number(durationSec) || 0));
  if (!dur) return hhmm(start);
  return `${hhmm(start)} – ${hhmm(start + Math.round(dur / 60))} · ${durationWords(dur)}`;
}

export function timelineFlow(items = [], opts = {}) {
  const o = { ...FLOW, ...opts };
  const list = (items || [])
    .map((it) => {
      const startMin = Number.isFinite(it.startMin) ? it.startMin : minutesOf(it.start);
      const rawEnd = Number.isFinite(it.endMin)
        ? it.endMin
        : startMin + Math.round(Number(it.durationSec || 0) / 60);
      return { id: it.id, startMin, endMin: Math.max((startMin ?? 0) + 1, rawEnd || (startMin ?? 0) + 1), compact: !!it.compact };
    })
    .filter((it) => it.startMin != null && Number.isFinite(it.startMin))
    .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);

  const blocks = [], gaps = [], ticks = [];
  if (!list.length) return { height: 0, blocks, gaps, ticks };

  const first = list[0];
  let y = o.lead;
  // 앞쪽 빈 시간: 첫 기록이 있는 정시 3시간 전부터 압축 표시(최대 200px)
  const leadFrom = Math.max(0, Math.floor(first.startMin / 60) * 60 - 180);
  const leadSpan = first.startMin - leadFrom;
  if (leadSpan >= 30) {
    const leadH = Math.min(200, Math.round((leadSpan / 60) * 20));
    for (let m = leadFrom; m < first.startMin; m += 60) {
      ticks.push({ min: m, top: o.lead + ((m - leadFrom) / leadSpan) * leadH });
    }
    y = o.lead + leadH;
  }

  let prev = null;
  for (const it of list) {
    if (prev) {
      const gapMin = Math.max(0, it.startMin - prev.endMin);
      const gapH = gapMin <= 0 ? o.gapMin : Math.min(o.gapMax, o.gapPx + gapMin * 0.7);
      const top = y;
      if (gapMin > 0) {
        // 빈 시간이 길어 압축되면 정시 눈금이 겹친다 → 눈금 간격이 20px 이상 되도록 건너뛴다
        const hours = [];
        for (let m = Math.ceil(prev.endMin / 60) * 60; m < it.startMin; m += 60) hours.push(m);
        const perHour = (gapH / Math.max(1, gapMin / 60));
        const step = perHour < 20 ? Math.max(1, Math.ceil(20 / Math.max(0.1, perHour))) : 1;
        hours.forEach((m, i) => {
          if (i % step) return;
          ticks.push({ min: m, top: top + ((m - prev.endMin) / gapMin) * gapH });
        });
      }
      gaps.push({ top, height: gapH, minutes: gapMin });
      y += gapH;
    }
    /* v1.9.4: 15초 미만·1문장 째짧은 메모는 카드 최소 높이(132px) 대신 한 줄 짜리로 —
       4초 째리 카드가 타임라인을 다 채우면 앞뒤 엄무 기록이 밀려난다(12/01 IMG_7477). */
    const h = it.compact
      ? Math.max(o.compactHeight, Math.round((it.endMin - it.startMin) * o.pxPerMin))
      : Math.max(o.minHeight, Math.round((it.endMin - it.startMin) * o.pxPerMin));
    blocks.push({ ...it, top: y, height: h });
    y += h;
    prev = it;
  }

  // 뒤쪽: 마지막 기록이 끝난 뒤 정시 2개까지
  const lastH = Math.ceil(prev.endMin / 60) * 60;
  let ty = y;
  for (let k = 1; k <= 2; k++) {
    const m = lastH + k * 60;
    if (m >= 1440) break;
    ty += 20;
    ticks.push({ min: m, top: ty });
  }
  const height = Math.max(ty, y) + o.tail;
  return { height, blocks, gaps, ticks: ticks.sort((a, b) => a.top - b.top) };
}

/* 선택한 날을 끝으로 하는 7일(기본) — { key, dow, day, month } */
export function weekDays(anchorKey, count = 7) {
  const [yy, mm, dd] = String(anchorKey || "").split("-").map(Number);
  const anchor = new Date(yy, (mm || 1) - 1, dd || 1);
  if (isNaN(anchor)) return [];
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - i);
    out.push({
      key: dateKeyOf(d),
      dow: d.getDay(),
      day: d.getDate(),
      month: d.getMonth() + 1,
    });
  }
  return out;
}

export function dateKeyOf(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/* 카테고리 워터마크 — 화면에 크게 깔리는 영문 표기 */
export const CATEGORY_WORD = {
  meeting: "MEETING", work: "WORK", family: "FAMILY", meal: "MEAL", daily: "DAILY", study: "STUDY", etc: "ETC",
};

/* 카드에 붙일 구간 표시 — segment 메타가 있으면 그 라벨, 없으면 빈 문자열 */
export function recordSegmentLabel(rec) {
  const seg = rec?.segment;
  if (!seg) return "";
  if (seg.label) return seg.label;
  if (seg.start && seg.end) {
    const a = Date.parse(seg.start), b = Date.parse(seg.end);
    if (Number.isFinite(a) && Number.isFinite(b)) return segmentRangeLabel(a, b);
  }
  return "";
}

/* ── 자동 동기화 (v1.6) ────────────────────────────────────────────────
   맥 파이프라인이 상주 감시(15초)로 _inbox 를 전사·요약하기 때문에,
   앱이 가만히 있어도 "전사 대기" 항목이 곧 채워진다. 화면을 다시 열었을 때와
   타임라인을 보고 있는 동안 드라이브 변경분을 다시 읽어 자동으로 반영한다.
   (녹음 중·화면 가려짐·동기화 중에는 건드리지 않는다) */
export const AUTO_SYNC_MS = 30000;          // 타임라인을 보고 있을 때 확인 주기
export const AUTO_SYNC_PENDING_MS = 20000;  // 전사·요약 대기 항목이 있을 때
export const AUTO_SYNC_TICK_MS = 5000;      // 위 조건을 판단하는 주기
export const AUTO_SYNC_FORCE_GAP_MS = 8000; // 복귀 직후 즉시 동기화의 최소 간격

/* 아직 전사 JSON 이 없는(전사 대기) 기록 수 */
export function awaitingTranscription(records = []) {
  return (records || []).filter((r) => r && (r.status === "pending")).length;
}

/* 전사는 됐지만 요약·제목이 비어 있는 기록 수 (Gemini 장애로 전사만 저장된 경우) */
export function missingSummary(records = []) {
  return (records || []).filter((r) => {
    if (!r || r.status === "pending") return false;
    const s = r.summary || {};
    const one = String(s.one_line || "").trim();
    return !one;
  }).length;
}

/* 지금 확인해야 하는 주기(ms) — 대기 중인 작업이 있으면 더 자주 */
export function autoSyncInterval(records = []) {
  return (awaitingTranscription(records) || missingSummary(records)) ? AUTO_SYNC_PENDING_MS : AUTO_SYNC_MS;
}

/* 지금 드라이브를 다시 읽어도 되는가 */
export function autoSyncDue({
  now = 0, lastSync = 0, syncState = "idle", mode = "", visibility = "visible",
  recording = false, records = [], force = false, intervalMs = null,
} = {}) {
  if (mode !== "live") return false;
  if (visibility !== "visible") return false;
  if (syncState === "syncing") return false;
  if (recording) return false;
  const gap = now - (lastSync || 0);
  if (force) return gap >= AUTO_SYNC_FORCE_GAP_MS;
  const iv = intervalMs == null ? autoSyncInterval(records) : intervalMs;
  return gap >= iv;
}

/* 기록 목록이 실제로 바뀌었는지 비교하는 지문 — 같으면 다시 그리지 않는다 */
export function recordSignature(records = []) {
  return (records || [])
    .map((r) => `${r.id || r.base || ""}|${r.modifiedTime || ""}|${r.status || ""}`)
    .sort()
    .join(",");
}

/* ── 예약 슬롯 (v1.6.2) ───────────────────────────────────────────────
   "사용자가 이 예약 시간대에서 직접 껐다"를 기억하려면 '어느 슬롯인지'가 필요하다.
   슬롯 = 창이 시작된 날짜 + 시작·끝 시각. 자정을 넘기는 구간(22:00~06:00)은
   00시~끝 시각대가 전날 시작한 창에 속하므로 시작 날짜를 하루 앞으로 잡는다.
   until 은 그 창이 끝나는 절대 시각(ms)이다. */
export function scheduleSlotOf(now = new Date(), d = null) {
  if (!d || !d.on) return null;
  const toMin = (s) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ""));
    if (!m) return null;
    const h = Number(m[1]), mm = Number(m[2]);
    if (h > 24 || mm > 59) return null;
    return (h % 24) * 60 + mm;
  };
  const a = toMin(d.start), b = toMin(d.end);
  if (a == null || b == null || a === b) return null;
  const cur = now.getHours() * 60 + now.getMinutes();
  const crosses = a > b;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  if (crosses && cur < b) start.setDate(start.getDate() - 1);
  let until = start.getTime() + b * 60000;
  while (until <= now.getTime()) until += 86400000;   // 자정을 넘겨 오늘 끝나는 창
  return { id: `${dateKeyOf(start)}|${d.start}|${d.end}`, start: start.getTime(), until, startMin: a, endMin: b };
}

/* 사용자가 껐던 슬롯인가 — 슬롯 id 가 같고 그 창이 아직 끝나지 않았을 때만 */
export function mutedAutoSlot(mute = null, slotId = "", now = Date.now()) {
  if (!mute || !mute.slot || !slotId) return false;
  if (mute.slot !== slotId) return false;
  return !(Number.isFinite(mute.until) && now >= mute.until);
}

/* 예약 녹음 재시도 간격(마이크가 막혔을 때) */
export const AUTO_RETRY_MS = 60000;

/* ── 기기에 남은 녹음(parts) 정리 규칙 (v1.8) ─────────────────────────
   복구 배너가 오래된 녹음을 계속 보여 주던 원인은 두 가지였다.
     ① 업로드가 실패해도 오디오는 이미 pending(업로드 대기)에 안전하게 들어가는데
        parts 를 지우지 않아, 같은 녹음이 '큐'와 '미저장' 두 곳에 남았다.
     ② 복구를 눌러도 이미 저장된 녹음인지 확인하지 않아 같은 오디오를 또 올렸다.
   아래 판단을 js/pure.js 에 두어 시간·길이 경계까지 테스트로 고정한다. */

/* 64kbps(8,000 B/s) 기준 대략 길이 — 예전 화면과 같은 어림값 */
export function approxSecFromBytes(bytes) {
  return Math.max(0, Math.round((Number(bytes) || 0) / 8000));
}

/* 배너에 올릴 후보: 아직 정리되지 않았고, 지금 녹음 중인 세션이 아닌 그룹
   savedKeys: 이미 저장을 마친 세션 id 집합(문자열 배열) */
export function openPartGroups(groups = [], { currentKey = "", savedKeys = [], minBytes = 2000 } = {}) {
  const saved = new Set((savedKeys || []).map(String));
  return (groups || [])
    .filter((g) => g && (g.bytes || 0) >= minBytes)
    .filter((g) => String(g.key) !== String(currentKey || ""))
    .filter((g) => !saved.has(String(g.key)))
    .sort((a, b) => (b.at || 0) - (a.at || 0));
}

/* 이미 저장된 녹음인가 — 복구 전에 확인해 중복 업로드를 막는다.
   과거 버그 때문에 기록의 파일명 스탬프와 started_at 이 '정지 시점'으로 들어가 있다
   (예: 11:26 녹음 17:12 → 스탬프 11:43). 그래서 시작 시각만 보면 놓친다.
   기존 기록은 (a) 스탬프 ≈ 그룹 시작 + 길이, (b) 길이 차이 ≤ max(5초, 3%), (c) type 일치
   세 가지를 **모두** 만족할 때만 중복으로 본다. 하나라도 애매하면 중복이 아니다(자동 폐기 금지).
   새 기록(결정적 파일명)은 base(세션 태그)가 같으면 그 자체로 중복이다. */
export function matchedRecordForGroup(group, records = [], { sidTag = "", durTol = 0.03, stampTolMs = 120000 } = {}) {
  if (!group || !(group.bytes > 0)) return null;
  const startMs = Number(group.at) || 0;
  if (!startMs) return null;
  const sec = approxSecFromBytes(group.bytes);
  if (sec < 3) return null;
  const endMs = startMs + sec * 1000;
  for (const r of records || []) {
    if (!r || r.demo) continue;
    /* 새 방식으로 저장된 같은 세션 — 이름에 세션 태그가 들어 있다 */
    if (sidTag && (String(r.base || "").endsWith("_" + sidTag) || String(r.base || "").includes("_" + sidTag + "r"))) return r;
    const dur = Number(r.duration_sec) || 0;
    if (dur < 3) continue;                       // 길이를 모르면 판정하지 않는다
    const t = Date.parse(r.started_at);
    if (!Number.isFinite(t)) continue;
    if (Math.abs(t - endMs) > stampTolMs) continue;      // 스탬프 = 정지 시점이었던 과거 기록
    if (Math.abs(dur - sec) > Math.max(5, sec * durTol)) continue;
    if (group.type && r.type && group.type !== r.type) continue;
    return r;
  }
  return null;
}

/* 세션 id(s<base36>) → 파일 이름 태그. 같은 세션은 언제 저장해도 같은 이름이 되게 한다. */
export function sessionTag(sid = "") {
  const s = String(sid || "");
  const raw = s.startsWith("s") ? s.slice(1) : s;
  const n = Number.parseInt(raw, 36);
  if (!Number.isFinite(n) || n <= 0) return "";
  return n.toString(36).slice(-6).padStart(6, "0");
}

/* 세션 id 에 들어 있던 시작 시각(ms). 키 s<ts> 의 ts 가 없거나 이상하면 0.
   주의: base36 문자열을 그냥 parseInt 하면 엉뚱한 큰 수가 나온다(예: 고장난 id
   "s1000000000000" → 36^12). 그런 값으로 new Date().toISOString() 을 하면 RangeError 로
   복구 배너 전체가 조용히 사라진다(v1.8 테스트에서 발견). 그래서 현실적인 범위만 받는다. */
export function sessionStartMs(sid = "") {
  const s = String(sid || "");
  const raw = s.startsWith("s") ? s.slice(1) : s;
  if (!/^[0-9a-z]{1,10}$/i.test(raw)) return 0;
  const n = Number.parseInt(raw, 36);
  if (!Number.isFinite(n)) return 0;
  if (n < 1_000_000_000_000 || n > 4_000_000_000_000) return 0;   // 2001 ~ 2096
  return n;
}

/* 파일 이름에 쓰는 로컬 스탬프(YYYYMMDD-HHMM). 파이프라인 parse_stamp 와 같은 형식. */
export function fileStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/* 녹음 파일의 기본 이름(확장자 제외) — 스탬프는 '녹음 시작 시각'이다.
   같은 세션(tag)은 언제 저장해도 같은 이름이 되어 중복 사본을 막는다. */
export function recordingBase({ startedAt = null, type = "daily", tag = "" } = {}) {
  const ms = startedAt ? Date.parse(startedAt) : NaN;
  const d = Number.isFinite(ms) && ms > 0 ? new Date(ms) : new Date();
  return `${fileStamp(d)}_${type}_${tag || ""}`;
}

/* part id "s<sid>:<tag>:<index>" → 태그(녹음기 회전 번호).
   v1.7 의 2단 id(s<sid>:00001)는 태그가 없으므로 "01" 로 본다 — 그걸 인덱스로 오해하면
   복구할 때 청크 하나가 파일 하나(수백 개)로 나뉜다(클로드 원본 검토 지적). */
export function partTag(id = "") {
  const parts = String(id).split(":");
  return parts.length >= 3 ? parts[1] : "01";
}

/* 청크를 녹음기 회전 태그별로 묶는다 — m4a 헤더가 구간마다 따로라 합치면 깨진다. */
export function groupPartsByTag(parts = []) {
  const map = new Map();
  for (const p of parts || []) {
    const tag = partTag(p?.id);
    if (!map.has(tag)) map.set(tag, []);
    map.get(tag).push(p);
  }
  /* 태그 안에서는 id 순서(= 청크 번호). at 은 늦게 쓰인 값으로 뒤집힐 수 있다. */
  for (const list of map.values()) list.sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
  return [...map.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

/* 녹음 파일 이름 태그 — 세션 태그 + 회전 번호. 정상 저장과 복구가 **같은 이름**을 쓰게 해
   findByName 중복 방지와 지문 판정이 한 가지 규칙으로 동작한다(클로드 원본 검토 지적). */
export function recTagName(sid = "", recTag = 1) {
  const t = sessionTag(sid);
  if (!t) return "";
  return `${t}r${String(recTag || 1).padStart(2, "0")}`;
}

/* 이름이 이 세션의 태그(회전 포함)를 담고 있는가 */
export function baseHasSession(base = "", sidTag = "") {
  if (!sidTag) return false;
  const b = String(base || "");
  return b.endsWith("_" + sidTag) || b.includes("_" + sidTag + "r");
}

/* ── 화자 이름 (v1.8) ─────────────────────────────────────────────
   전사 JSON 의 speakers/세그먼트 speaker 는 '화자 1' 같은 라벨이거나 비어 있다.
   사용자가 붙인 이름은 라벨→이름 표(speaker_names)로 두고, 화면에는 이름으로 보여 준다.
   세그먼트의 원래 라벨은 건드리지 않는다(이름을 다시 바꿀 수 있어야 하므로). */
export const UNKNOWN_SPEAKER = "*";   // 라벨 없는(화자 미확인) 세그먼트의 키

/* 타임라인 카드 하단 문구 — 화자 수 + 이름 + '화자 미확인' 문장 수(v1.8.8).
   파이프라인이 과분할된 조각을 미확인으로 두므로, 몇 명인지와 몇 문장이 미확인인지 함께 보여 준다. */
export function speakerSummary(speakers = [], segments = []) {
  const list = [...new Set((speakers || []).map((s) => String(s || "").trim()).filter(Boolean))];
  const segs = (segments || []).length;
  const unknown = (segments || []).filter((s) => !String(s?.speaker ?? "").trim()).length;
  if (list.length) {
    const head = `화자 ${list.length}명 · ${list.slice(0, 3).join(" · ")}${list.length > 3 ? ` 외 ${list.length - 3}명` : ""}`;
    return unknown ? `${head} · 미확인 ${unknown}문장` : head;
  }
  if (segs) return unknown === segs ? `화자 미확인 · 문장 ${segs}개` : `화자 미확인 ${unknown}문장`;
  return "";
}

export function normName(s = "") {
  /* 파이프라인 norm_name 과 같은 규칙 — NFC + 가운데 연속 공백 하나로.
     (앞뒤만 자르면 "김 윤찬"과 "김윤찬"이 다른 키가 되어 색인이 갈라진다 — 클로드 검토) */
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  try { return t.normalize("NFC"); } catch { return t; }
}

export function speakerNameOf(label, names = {}) {
  const key = String(label ?? "");
  const v = names && Object.prototype.hasOwnProperty.call(names, key) ? normName(names[key]) : "";
  return v;
}

/* 화면에 보여 줄 화자 목록: [{ label(원래 라벨), name(표시 이름), count }] — 문장 수 많은 순 */
export function speakerRows(segments = [], speakers = [], names = {}) {
  const rows = new Map();
  const touch = (label) => {
    const key = String(label ?? "");
    if (!rows.has(key)) rows.set(key, { label: key, name: speakerNameOf(key === "" ? UNKNOWN_SPEAKER : key, names), count: 0, order: rows.size });
    return rows.get(key);
  };
  for (const s of segments || []) {
    const key = String(s?.speakerLabel ?? s?.speaker ?? "");
    const row = touch(key);
    row.count += 1;
  }
  for (const sp of speakers || []) {
    const key = String(sp ?? "");
    if (!key) continue;
    const hit = [...rows.values()].find((r) => r.label === key);
    if (!hit) touch(key);
  }
  return [...rows.values()].sort((a, b) => b.count - a.count || a.order - b.order);
}

/* ── 대표 목소리 미리듣기 (v1.9) ────────────────────────────────
   화자 이름을 붙이기 전에 '화자 1'이 누구인지 귀으로 확인할 수 있게,
   그 화자의 문장 중 듣기 좋은 것 1~3개를 고른다.
   · 너무 짧은 문장(1.5초 미만)은 목소리를 알아보기 어렵다
   · 너무 긴 문장(20초 초과)은 확인하기에 지루하다 — 점수를 깎는다
   · 말이 끝난 문장(마침표·물음표)을 살짝 우대한다
   반환: [{ i, start, end, dur, text, score }] — start 오름차순 */
/* ── 대표 목소리 미리듣기 (v1.9) ────────────────────────────────
   화자 이름을 붙이기 전에 '화자 1'이 누구인지 귀으로 확인할 수 있게,
   그 화자의 문장 중 듣기 좋은 것 1~3개를 고른다.
   · 3~10초를 가장 좋게 본다. 너무 짧으면 목소리를 알아보기 어렵고,
     너무 길면 화자 경계가 섞였을 가능성이 크다(클로드 검토).
   · 말이 끝난 문장(마침표·물음표)과 글자 수가 충분한 문장을 살짝 우대한다.
   · 문장 하나만 다른 이름으로 지정된 문장(speakerPinned)은 그 라벨의 대표에서 뺀다
     — 엉뚱한 사람의 목소리가 나오지 않게(클로드 검토).
   · 3개를 고를 때는 시간대가 붙어 있지 않게 고른다(연속된 짧은 주고받음 방지).
   반환: [{ i, start, end, dur, text, score }] — start 오름차순 */
export function representativeSegments(segments = [], { label = null, name = "", limit = 3 } = {}) {
  const want = label == null ? null : String(label);
  const wantName = normName(name || "");
  const list = Array.isArray(segments) ? segments : [];
  const starts = list.map((x) => Number(x?.start)).filter((v) => Number.isFinite(v));
  const out = [];
  list.forEach((s, n) => {
    const text = String(s?.text || "").replace(/\s+/g, " ").trim();
    if (!text) return;
    const start = Number(s?.start);
    if (!Number.isFinite(start) || start < 0) return;
    if (want != null) {
      const lb = String(s?.speakerLabel ?? s?.speaker ?? "");
      if (lb !== want) return;
      /* 이 문장만 다른 이름으로 지정돼 있으면 라벨 대표가 아니다 */
      if (s?.speakerPinned && normName(s.speaker || "") !== wantName) return;
    }
    let end = Number(s?.end);
    if (!Number.isFinite(end) || end <= start) {
      const next = starts.filter((v) => v > start).sort((a, b) => a - b)[0];
      end = next != null ? next : start + Math.min(12, Math.max(3, text.length / 7));
    }
    const dur = Math.max(0.2, end - start);
    let score = Math.min(dur, 8);
    if (dur > 10) score -= (dur - 10) * 0.6;       // 긴 구간은 경계가 섞였을 수 있다
    if (dur < 2.5) score *= 0.45;                   // 짧은 감탄사는 목소리를 알기 어렵다
    if (dur < 1.5) score *= 0.5;
    score += Math.min(text.length, 60) / 20;         // 말이 충분한 문장
    if (text.length < 6) score *= 0.45;
    const cps = text.length / dur;
    if (cps < 0.8) score *= 0.7;                     // 거의 무음이거나 환각 문장
    if (/[?!.。？！]$/.test(text)) score += 0.3;
    out.push({ i: s?.i ?? n, start, end, dur, text, score });
  });
  /* 같은 말이 여러 번 나오면 한 번만 */
  const seen = new Set();
  const uniq = out.filter((x) => {
    const k = x.text.slice(0, 40);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  uniq.sort((a, b) => b.score - a.score || a.start - b.start);
  /* 점수 순으로 고르되, 이미 고른 문장과 3초 안에 붙은 후보는 뒤로 미룬다 */
  const picked = [];
  const far = [];
  for (const c of uniq) {
    if (picked.length >= Math.max(1, limit)) break;
    if (picked.some((p) => Math.abs(p.start - c.start) < 3)) { far.push(c); continue; }
    picked.push(c);
  }
  for (const c of far) {
    if (picked.length >= Math.max(1, limit)) break;
    picked.push(c);
  }
  return picked.sort((a, b) => a.start - b.start);
}

/* ── 화자 미리듣기 구간 (v1.9.2) ────────────────────────────────────────
   David님 11/30: "그 부분이 아니라 다른 목소리가 나와" — 재생 구간을 계산하는 부분을
   화면에서 떼어 순수 함수로 두고 테스트로 고정한다.
   · at: 살짝 앞(lead 0.2초)에서 시작해 첫 음절이 잘리지 않게
   · dur: 문장 끝까지, 최대 maxSec(12초), 파일 길이를 넘지 않게
   · end/start: 문장의 [start, end] (end 가 없으면 최소 5초로 본다) */
export function previewWindow(seg, { duration = null, maxSec = 12, lead = 0.2 } = {}) {
  const start = Math.max(0, Number(seg?.start) || 0);
  const rawEnd = Number(seg?.end);
  const spokenEnd = Math.max(start + 0.6, Number.isFinite(rawEnd) && rawEnd > start ? rawEnd : start + 5);
  const total = Number.isFinite(duration) && duration > 0 ? duration : null;
  const at = total ? Math.min(Math.max(0, start - lead), Math.max(0, total - 0.3)) : Math.max(0, start - lead);
  const limit = total ? Math.min(total, start + maxSec) : start + maxSec;
  const end = Math.min(spokenEnd, limit);
  const dur = Math.max(0.5, Math.min(Math.max(0.6, end - at), maxSec, total ? total - at : Infinity));
  return { start, at, end, dur };
}

/* 디코딩해 들고 있을 오디오의 표본율 — 디코딩 결과(Float32)를 예산 안으로.
   30분 기록이면 8kHz(전화 품질), 8분이면 16~24kHz 로 떨어져 메모리를 지킨다.
   · 길이를 모르면(0·NaN) 30분으로 보수적으로 본다 — 48kHz 로 통째로 풀면 690MB 가 된다
   · 기본 채널 수는 모노(아이폰 마이크 녹음은 대개 모노) */
export const PREVIEW_RATES = [48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];
export function previewRateFor(durSec, budgetBytes = 96 * 1024 * 1024, channels = 1, maxRate = 48000) {
  const n = Number(durSec);
  const d = Number.isFinite(n) && n > 0 ? n : 1800;    // 모르면 30분으로 본다
  const max = Math.floor(budgetBytes / (d * 4 * Math.max(1, Math.min(2, channels))));
  for (const r of PREVIEW_RATES) if (r <= maxRate && max >= r) return r;
  return 8000;
}

/* 앱이 붙인 이름 → 파이프라인 학습용 구간 목록 (v1.9에서 pure 로 분리)
   · 라벨 단위(화자 1 전체)든 문장 단위(이 문장만)든, applySpeakerNames 를 거친 세그먼트는
     같은 모양(speaker=이름, speakerAuto=false)이므로 둘 다 여기로 들어온다.
   · 목소리 색인이 자동으로 붙인 이름(speakerAuto)은 제외 — 자동 추정이 색인에 다시 학습되면
     틀린 이름이 스스로 강화된다. */
export function speakerAssignmentsOf(segments = [], { limit = 400 } = {}) {
  const rows = (segments || [])
    .filter((s) => s && s.speaker && !s.speakerAuto && !/^화자\s*\d*$/.test(s.speaker) && Number.isFinite(Number(s.start)))
    .slice(0, limit);
  return rows.map((s, n, arr) => {
    const start = Number(s.start) || 0;
    /* 끝 시각이 없으면 다음 문장 시작(없으면 +15초)까지를 그 사람의 목소리 구간으로 본다 */
    const nextStart = arr.slice(n + 1).map((x) => Number(x.start)).filter((v) => Number.isFinite(v) && v > start).sort((a, b) => a - b)[0];
    const end = s.end != null ? Number(s.end) : (nextStart != null ? nextStart : start + 15);
    return { i: s.i, start, end, name: s.speaker, label: s.speakerLabel || "" };
  });
}

/* 표시용 매핑 적용 — 세그먼트의 speaker 를 표시 이름으로 바꾼 사본과 화자 목록을 돌려준다.
   ★ 문장별 지정(segMap)이 라벨 이름보다 우선한다 — 다자 대화를 문장마다 나눠 붙일 수 있게. */
export function applySpeakerNames(segments = [], names = {}, segMap = {}, spans = null, auto = null) {
  const out = (segments || []).map((s) => {
    const label = String(s?.speakerLabel ?? s?.speaker ?? "");
    const per = segmentNameOf(s, segMap) || spanNameOf(s, spans);
    /* 라벨이 있으면 라벨→이름, 라벨이 없으면 '*' 지정(녹음 전체 한 사람) */
    const user = per || (label ? speakerNameOf(label, names) : speakerNameOf(UNKNOWN_SPEAKER, names));
    /* 목소리 색인이 자동으로 붙인 '제안' — 사용자가 붙인 이름이 없을 때만, 그리고 학습에는 쓰지 않는다 */
    const guess = !user && label ? autoNameOf(label, auto) : (!user && !label ? autoNameOf(UNKNOWN_SPEAKER, auto) : "");
    const name = user || guess;
    return { ...s, speaker: name || label || "", speakerLabel: label, speakerPinned: !!per, speakerAuto: !user && !!guess };
  });
  const seen = [];
  for (const s of out) {
    const v = normName(s.speaker || "");
    if (v && !seen.includes(v)) seen.push(v);
  }
  return { segments: out, speakers: seen };
}

/* 문장(세그먼트)별 이름 — 키는 세그먼트 i(없으면 문장 순서). JSON 은 문자열 키를 쓴다. */
export function segmentNameOf(seg, segMap = {}) {
  if (!segMap || typeof segMap !== "object") return "";
  const keys = [seg?.i, seg?.idx].filter((k) => k != null && k !== "").map(String);
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(segMap, k)) {
      const v = normName(segMap[k]);
      if (v) return v;
    }
  }
  return "";
}

/* 자동 이름(제안) 조회 — {라벨: {name, score}} 또는 {라벨: 이름} 둘 다 받는다 */
export function autoNameOf(label, auto = null) {
  if (!auto || typeof auto !== "object") return "";
  const key = String(label ?? "");
  const v = Object.prototype.hasOwnProperty.call(auto, key) ? auto[key] : null;
  if (!v) return "";
  const nm = typeof v === "string" ? v : (v.name || "");
  return normName(nm);
}

/* 시간대(span) 기준 이름 — 전사가 다시 돌아 문장 번호(i)가 밀려도 같은 시각의 문장에 이름이 붙는다.
   파이프라인이 재전사하면 i 가 달라진다. 그래서 start 로 되찾는 두 번째 열쇠를 둔다. */
export function spanNameOf(seg, spans = null) {
  if (!Array.isArray(spans) || !spans.length) return "";
  const start = Number(seg?.start);
  if (!Number.isFinite(start)) return "";
  let best = null, bestD = Infinity;
  /* v1.8.5: 시작점 거리 대신 시간 겹침으로 찾는다 — 짧은 문장이 이웃에 붙는 것을 막는다(클로드 검토 U2).
     지정 구간과 겹치는 비율이 큰 쪽, 겹침이 없으면 1.5초 안에서 가장 가까운 시작점. */
  const end = Number(seg?.end);
  let bestOverlap = 0, bestOverlapSpan = null;
  for (const sp of spans) {
    const a = Number(sp?.start), b = Number(sp?.end);
    if (!Number.isFinite(a)) continue;
    const d = Math.abs(a - start);
    if (Number.isFinite(d) && d < bestD) { bestD = d; best = sp; }
    if (!Number.isFinite(b) || !Number.isFinite(end)) continue;
    const ov = Math.min(b, end) - Math.max(a, start);
    const spanLen = Math.max(0.001, Math.min(b - a, end - start));
    const ratio = ov > 0 ? ov / spanLen : 0;
    if (ratio > bestOverlap) { bestOverlap = ratio; bestOverlapSpan = sp; }
  }
  if (bestOverlapSpan && bestOverlap >= 0.3) return normName(bestOverlapSpan.name || "");
  if (!best || bestD > 1.5) return "";          // 1.5초 안의 가장 가까운 문장
  return normName(best?.name || "");
}

/* 문장별 지정 표에서 한 문장을 바꾼다(빈 값 = 지정 해제). */
export function setSegmentSpan(spans = [], start = null, end = null, name = "", segMapKey = null) {
  /* v1.8.5: 같은 지정(같은 i 또는 시작 0.25초 이내)만 교체한다 —
     1.5초 허용은 빠르게 주고받는 대화에서 이웃 문장 지정을 지웠다(클로드 검토 U1). */
  const out = (Array.isArray(spans) ? spans : []).filter((s) => {
    if (segMapKey != null && String(s?.i) === String(segMapKey)) return false;
    return Math.abs(Number(s?.start) - Number(start)) > 0.25;
  });
  const v = normName(name);
  if (v && Number.isFinite(Number(start))) out.push({ i: segMapKey, start: Number(start), end: end == null ? null : Number(end), name: v });
  out.sort((a, b) => Number(a.start) - Number(b.start));
  return out;
}

export function setSegmentSpeaker(segMap = {}, index = 0, name = "") {
  const next = { ...(segMap || {}) };
  const key = String(index ?? "");
  const v = normName(name);
  if (v) next[key] = v; else delete next[key];
  return next;
}

/* 요약·액션 같은 글 속의 "화자 1" 을 이름으로 바꿔 보여 준다("화자 10" 을 건드리지 않게 경계). */
export function replaceSpeakerRefs(text, names = {}) {
  const src = String(text ?? "");
  if (!src) return src;
  return src.replace(/화자\s?(\d+)(?!\d)/g, (m, d) => {
    const n = speakerNameOf(`화자 ${d}`, names);
    return n || m;
  });
}

/* 이름 표에서 빈 값은 '지우기'다 — 라벨을 원래대로(화자 1) 되돌린다. */
export function setSpeakerName(names = {}, label = "", name = "") {
  const next = { ...(names || {}) };
  const key = String(label ?? "");
  const v = normName(name);
  if (v) next[key] = v; else delete next[key];
  return next;
}

/* ── v1.9.5: 목소리 색인 표본 현황 ───────────────────────────────────
   파이프라인이 `_state/voiceprint_status.json` 에 성문 벡터 없이 남긴 경량 현황을
   인물·설정 화면용으로 읽는다. 자동 호명 기준은 한 녹음 10초 이상으로 등록된 표본이
   서로 다른 녹음 2개·합계 30초 이상. 사람별 부족분을 계산해 '한 번 더 지정하면 끝'을 보여 준다. */
export const VOICE_STATUS_CRITERIA = { record_min_sec: 10, records: 2, total_sec: 30, match_min_sec: 15 };

export function voiceStatusView(status = {}) {
  const src = status && typeof status === "object" ? status : {};
  const cc = src.criteria && typeof src.criteria === "object" ? src.criteria : {};
  const criteria = {
    record_min_sec: Number(cc.record_min_sec ?? VOICE_STATUS_CRITERIA.record_min_sec) || VOICE_STATUS_CRITERIA.record_min_sec,
    records: Number(cc.records ?? VOICE_STATUS_CRITERIA.records) || VOICE_STATUS_CRITERIA.records,
    total_sec: Number(cc.total_sec ?? VOICE_STATUS_CRITERIA.total_sec) || VOICE_STATUS_CRITERIA.total_sec,
    match_min_sec: Number(cc.match_min_sec ?? VOICE_STATUS_CRITERIA.match_min_sec) || VOICE_STATUS_CRITERIA.match_min_sec,
  };
  const map = src.people && typeof src.people === "object" ? src.people : {};
  const rows = Object.entries(map).map(([name, p]) => {
    const o = p && typeof p === "object" ? p : {};
    const records = Math.max(0, Number(o.records ?? o.samples ?? 0) || 0);
    const totalSec = Math.max(0, Number(o.total_sec ?? o.sec ?? 0) || 0);
    const longestSec = Math.max(0, Number(o.longest_sec ?? 0) || 0);
    const needRecords = Math.max(0, Number(o.need_records ?? Math.max(0, criteria.records - records)) || 0);
    let needSec = Math.max(0, Number(o.need_sec ?? Math.max(0, criteria.total_sec - totalSec)) || 0);
    const ready = o.ready != null ? !!o.ready : (records >= criteria.records && totalSec >= criteria.total_sec);
    if (!ready && records >= criteria.records && totalSec < criteria.total_sec && needSec <= 0.05) needSec = 0.1;
    const missing = Array.isArray(o.missing) && o.missing.length ? o.missing.map(String) : null;
    return {
      name: String(name || "").trim(), ready, records, totalSec, longestSec,
      needRecords, needSec, missing,
      updatedAt: String(o.updated_at || o.updatedAt || ""), criteria,
    };
  }).filter((r) => r.name);
  rows.sort((a, b) => (Number(a.ready) - Number(b.ready)) || (b.needSec - a.needSec) || (b.totalSec - a.totalSec) || a.name.localeCompare(b.name, "ko"));
  const ready = rows.filter((r) => r.ready);
  const need = rows.filter((r) => !r.ready);
  const updatedAt = String(src.updated_at || rows.reduce((m, r) => (r.updatedAt > m ? r.updatedAt : m), "") || "");
  return { rows, ready, need, criteria, updatedAt, method: String(src.method || ""), hasData: rows.length > 0 };
}

/* "녹음 1개 · 11초 더 필요" — 표본이 찬 사람은 "자동 호명 준비됨" */
export function voiceNeedText(row = null) {
  if (!row) return "";
  if (row.ready) return "자동 호명 준비됨";
  const parts = [];
  if (row.needRecords > 0) parts.push(`녹음 ${row.needRecords}개`);
  if (row.needSec > 0.05) {
    const n = Math.ceil(row.needSec * 10) / 10;
    parts.push(`${Number.isInteger(n) ? n : n.toFixed(1)}초`);
  }
  let text = parts.length ? `${parts.join(" · ")} 더 필요` : "표본 부족";
  const minRec = Number(row.criteria?.record_min_sec ?? VOICE_STATUS_CRITERIA.record_min_sec);
  if (row.longestSec > 0 && row.longestSec < minRec) text += ` · 한 녹음 ${minRec}초 이상`;
  return text;
}

/* "19.1초 / 30초 · 녹음 1/2개" */
export function voiceProgressText(row = null) {
  if (!row) return "";
  const c = row.criteria || VOICE_STATUS_CRITERIA;
  const sec = Math.round((row.totalSec || 0) * 10) / 10;
  return `${sec}초 / ${Number(c.total_sec)}초 · 녹음 ${row.records}/${Number(c.records)}개`;
}

/* 예약 녹음 틱이 지금 해야 할 일: "start" | "stop" | null
   startAutoRecording/stopAutoRecording 을 직접 부르지 않고 이 판단만 테스트한다. */
export function nextAutoAction({
  active = false, slotId = "", now = Date.now(), on = false, pending = false,
  stopping = false, busy = false, failAt = 0, mute = null, retryMs = AUTO_RETRY_MS,
} = {}) {
  if (!active) return on ? "stop" : null;
  if (on || pending) return null;
  if (stopping) return null;
  if (mutedAutoSlot(mute, slotId, now)) return null;
  if (busy) return null;
  if (now - (failAt || 0) <= (retryMs || 0)) return null;
  return "start";
}

/* ──────────────────────────── v2.0.0 유형 자동 분류(화자·주제) ────────────────────────────
   맥 파이프라인 hemory_pipeline.classify_type 과 같은 규칙·어휘를 쓴다.
   가족·직장 화자 명단은 공개 기본값이 비어 있고, 기기 설정(localSettings().typeRules)으로만 준다. */
export const TYPE_KEYWORDS = {
  family: [
    "가족", "우리집", "우리 집", "집에서", "집으로", "학원", "학교", "아이", "아들", "딸",
    "엄마", "아빠", "할머니", "할아버지", "숙제", "준비물", "생일", "여행", "방학",
    "등원", "하원", "학부모", "나들이", "캠핑", "놀이공원", "동생", "언니", "오빠", "누나",
    "삼촌", "이모", "가족끼리", "주말에 다 같이",
  ],
  meeting: [
    "회의", "미팅", "안건", "아젠다", "결재", "검토", "일정", "보고", "결정", "공유",
    "담당", "기한", "마감", "조율", "협의", "진행상황", "킥오프", "회의록", "논의",
    "참석", "주간회의", "검토회의", "정리해서 공유", "확정",
  ],
  work: [
    "품질", "검사", "용접", "도면", "현장", "wps", "pqr", "pwht", "paut", "ndt",
    "api 510", "api 570", "api510", "api570", "asme", "비파괴", "절차서", "시공", "설계",
    "플랜트", "배관", "용기", "열처리", "구조물", "공정", "시험", "교정", "검측", "ncr",
    "시정조치", "검사성적서", "재질", "압력", "수압", "기밀", "누설", "보온", "도장",
    "철골", "콘크리트", "시방서", "표준", "절차", "점검", "정비", "보수", "교체",
    "발주", "견적", "계약", "보고서", "출장", "회사", "사무실", "부서", "협력사",
    "도급", "안전", "품의", "공정률", "기성", "원가", "매출", "엔지니어링", "시운전",
    "구조", "기계", "전기", "계장",
  ],
  meal: [
    "식사", "점심", "저녁", "아침", "밥", "카페", "맛집", "메뉴", "커피", "브런치",
    "디저트", "배달", "외식", "식당", "찻집", "먹방", "런치", "디너", "예약", "주문",
    "맛있", "배고",
  ],
  study: [
    "공부", "강의", "자격증", "시험", "교재", "문제집", "학습", "인강", "과제", "복습",
    "예습", "모의고사", "독서", "세미나", "교육", "특강", "면접", "필기", "실기", "인증",
    "스터디",
  ],
  daily: [
    "일상", "기분", "날씨", "운동", "산책", "약속", "쇼핑", "취미", "드라마", "영화",
    "뉴스", "기사", "다이어리", "생각", "메모", "친구", "동네", "장보기",
  ],
};

export const TYPE_RULE_DEFAULTS = {
  familySpeakers: [], workSpeakers: [], familyShareMin: 0.35, minScore: 1.5, defaultFallback: "daily",
};

const KW_ASCII_RE = /^[0-9a-z .+\-]+$/;
const LABEL_SPEAKER_RE = /^화자\s*\d*$/;
const TYPE_ORDER = ["meeting", "work", "family", "meal", "daily", "study", "etc"];

function normPerson(s) { return String(s ?? "").replace(/\s+/g, "").trim().toLowerCase(); }

/* 화자 이름이 명단에 있나 — 정확히 같거나(공백 무시), 성이 앞에 붙은 `김하늘`처럼 명단 이름으로 끝나거나 시작하면 같은 사람으로 본다. */
function inPeople(name, set) {
  const n = normPerson(name);
  if (!n || !set || !set.size) return false;
  if (set.has(n)) return true;
  for (const p of set) {
    if (p.length >= 2 && (n.endsWith(p) || n.startsWith(p))) return true;
  }
  return false;
}

function kwPresent(text, term) {
  const t = String(term || "").toLowerCase().trim();
  if (!t) return false;
  if (KW_ASCII_RE.test(t)) {
    const esc = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![0-9a-z])${esc}(?![0-9a-z])`).test(text);
  }
  return text.includes(t);
}

function typeText(segments = [], summary = {}, title = "") {
  const parts = [];
  if (title) parts.push(String(title));
  for (const s of segments || []) if (s?.text) parts.push(String(s.text));
  if (summary && typeof summary === "object") {
    parts.push(summary.title || "", summary.one_line || "");
    for (const k of ["bullets", "agenda", "decisions", "keywords"]) {
      for (const x of summary[k] || []) parts.push(String(x || ""));
    }
    for (const a of summary.actions || []) {
      parts.push(a && typeof a === "object" ? `${a.owner || ""} ${a.task || ""}` : String(a || ""));
    }
  }
  return parts.filter(Boolean).join("\n").toLowerCase();
}

function speakerRowsOf(segments = [], speakerNames = {}, autoNames = {}) {
  const rows = [];
  const sn = speakerNames && typeof speakerNames === "object" ? speakerNames : {};
  const an = autoNames && typeof autoNames === "object" ? autoNames : {};
  for (const s of segments || []) {
    const lab = String(s?.speaker ?? s?.speakerLabel ?? "").trim();
    let name = "";
    let cand = sn[lab];
    if (cand == null && !lab) cand = Object.prototype.hasOwnProperty.call(sn, "*") ? sn["*"] : sn[""];
    if (typeof cand === "string" && cand.trim()) name = cand.trim();
    if (!name) {
      let a = an[lab];
      if (a == null && !lab) a = Object.prototype.hasOwnProperty.call(an, "*") ? an["*"] : an[""];
      if (typeof a === "string") name = a.trim();
      else if (a && typeof a === "object") name = String(a.name || "").trim();
    }
    if (!name && lab && !LABEL_SPEAKER_RE.test(lab) && lab !== "화자") name = lab;
    const st = Number(s?.start || 0);
    const en = s?.end != null ? Number(s.end) : null;
    const dur = en != null && Number.isFinite(en) ? Math.max(0.5, en - st) : 2.0;
    rows.push({ name, dur, lab });
  }
  return rows;
}

/* 전사문·요약·화자(사용자 지정 + 자동 매칭) 로 메인 유형(type)을 정한다.
   근거가 약하면 work 를 기본값으로 쓰지 않고 daily(또는 텍스트가 없으면 etc)로 둔다. */
export function classifyType({ segments = [], summary = {}, speakerNames = {}, autoNames = {}, rules = {}, llmType = "", title = "" } = {}) {
  const r = { ...TYPE_RULE_DEFAULTS };
  if (rules && typeof rules === "object") {
    if (rules.familySpeakers != null) r.familySpeakers = rules.familySpeakers;
    if (rules.workSpeakers != null) r.workSpeakers = rules.workSpeakers;
    if (rules.familyShareMin != null) r.familyShareMin = rules.familyShareMin;
    if (rules.minScore != null) r.minScore = rules.minScore;
    if (rules.defaultFallback != null) r.defaultFallback = rules.defaultFallback;
    if (rules.family_speakers != null) r.familySpeakers = rules.family_speakers;
    if (rules.work_speakers != null) r.workSpeakers = rules.work_speakers;
    if (rules.family_share_min != null) r.familyShareMin = rules.family_share_min;
    if (rules.min_score != null) r.minScore = rules.min_score;
    if (rules.default_fallback != null) r.defaultFallback = rules.default_fallback;
  }
  const famSet = new Set((r.familySpeakers || []).map(normPerson).filter(Boolean));
  const workSet = new Set((r.workSpeakers || []).map(normPerson).filter(Boolean));
  const text = typeText(segments, summary, title);
  const hits = {};
  for (const k of Object.keys(TYPE_KEYWORDS)) hits[k] = TYPE_KEYWORDS[k].filter((w) => kwPresent(text, w)).length;
  const rows = speakerRowsOf(segments, speakerNames, autoNames);
  const totalDur = rows.reduce((a, b) => a + b.dur, 0);
  const share = (set) => {
    if (!set.size || totalDur <= 0) return 0;
    return rows.filter((x) => inPeople(x.name, set)).reduce((a, b) => a + b.dur, 0) / totalDur;
  };
  const familyShare = share(famSet);
  const workShare = share(workSet);
  const named = new Set(rows.filter((x) => x.name || x.lab).map((x) => normPerson(x.name) || `lab:${x.lab}`));
  const speakerCount = named.size;
  const minScore = Number(r.minScore ?? 1.5) || 1.5;
  const famMin = Number(r.familyShareMin ?? 0.35) || 0.35;
  const scores = {};
  for (const k of TYPE_ORDER) scores[k] = Number(hits[k] || 0);
  if (familyShare > 0) scores.family += 3.0 * familyShare + (familyShare >= 0.5 ? 1.0 : 0);
  if (workShare > 0) scores.work += 2.0 * workShare;
  if ((hits.meeting || 0) >= 1 && speakerCount >= 2) scores.meeting += 1.5;
  if (speakerCount >= 3 && ((hits.meeting || 0) + (hits.work || 0)) >= 2) scores.meeting += 1.0;
  const lt = String(llmType || "").trim().toLowerCase();
  if (TYPE_ORDER.includes(lt) && (lt !== "work" || (hits.work || 0) > 0 || workShare >= 0.4)) scores[lt] += 0.75;
  let best = TYPE_ORDER[0];
  for (const k of TYPE_ORDER) {
    if (scores[k] > scores[best] || (scores[k] === scores[best] && TYPE_ORDER.indexOf(k) < TYPE_ORDER.indexOf(best))) best = k;
  }
  const bestScore = scores[best] || 0;
  let chosen = null, reason = "";
  if (bestScore >= minScore && best !== "work") { chosen = best; reason = `rules:${best}`; }
  else if (best === "work" && bestScore >= minScore && ((hits.work || 0) > 0 || workShare > 0)) { chosen = "work"; reason = "rules:work"; }
  if (!chosen && familyShare >= famMin) { chosen = "family"; reason = `family_speaker_share=${familyShare.toFixed(2)}`; }
  if (!chosen && TYPE_ORDER.includes(lt) && lt !== "work" && lt !== "etc") { chosen = lt; reason = "llm_prior"; }
  if (!chosen && (hits.work || 0) > 0) { chosen = "work"; reason = "work_keyword"; }
  if (!chosen) {
    if (text.trim().length < 8) { chosen = "etc"; reason = "no_text"; }
    else {
      const fb = String(r.defaultFallback || "daily");
      chosen = TYPE_ORDER.includes(fb) && fb !== "work" ? fb : "daily";
      reason = "fallback";
    }
  }
  return {
    type: chosen, scores, hits, familyShare: Number(familyShare.toFixed(3)), workShare: Number(workShare.toFixed(3)),
    speakerCount, reason,
  };
}

/* 기록 하나의 유형을 다시 평가한다 — 사용자가 직접 고른(typeLocked) 녹음은 그대로 둔다. */
export function reclassifyRecord(rec, rules = {}, llmType = "") {
  if (!rec) return "etc";
  if (rec.typeLocked === true || rec.type_locked === true) return rec.type || "etc";
  const res = classifyType({
    segments: rec.segments || [], summary: rec.summary || {},
    speakerNames: rec.speakerNames || rec.speaker_names || {},
    autoNames: rec.speakerAuto || rec.speaker_names_auto || {},
    rules, llmType, title: rec.title || "",
  });
  return res.type;
}

/* ──────────────────────────── v2.0.0 녹음 위치(location) ────────────────────────────
   드라이브 JSON 의 location: { lat, lng, accuracy_m, place_name, source, captured_at }.
   좌표는 화면에 숫자로 노출하지 않고, 배지는 짧은 장소명(📍 송도동)만 보여 준다. */
export function normalizeLocation(loc) {
  if (!loc || typeof loc !== "object") return null;
  const lat0 = Number(loc.lat), lng0 = Number(loc.lng);
  const hasCoords = Number.isFinite(lat0) && Number.isFinite(lng0) && Math.abs(lat0) <= 90 && Math.abs(lng0) <= 180
    && !(lat0 === 0 && lng0 === 0);
  const place = String(loc.place_name || loc.place || "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!hasCoords && !place) return null;
  const acc0 = Number(loc.accuracy_m ?? loc.accuracy);
  return {
    lat: hasCoords ? lat0 : null,
    lng: hasCoords ? lng0 : null,
    accuracy_m: hasCoords && Number.isFinite(acc0) && acc0 >= 0 ? acc0 : null,
    place_name: place,
    source: String(loc.source || "").slice(0, 24),
    captured_at: loc.captured_at ? String(loc.captured_at).slice(0, 40) : null,
  };
}

/* 카드·상세에 보여 줄 짧은 위치 글자 — 장소명이 없으면 '위치'(좌표 숫자는 노출하지 않는다). */
export function placeLabelOf(loc) {
  const n = normalizeLocation(loc);
  if (!n) return "";
  if (n.place_name) return n.place_name;
  return n.lat != null ? "위치" : "";
}

/* 탭하면 여는 지도 링크 — 좌표가 있으면 좌표, 없으면 장소명 검색. */
export function mapUrlFor(loc) {
  const n = normalizeLocation(loc);
  if (!n) return "";
  if (n.lat != null) return `https://www.google.com/maps/search/?api=1&query=${n.lat.toFixed(5)},${n.lng.toFixed(5)}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(n.place_name)}`;
}
