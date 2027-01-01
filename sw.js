/* Hemory 개인용 서비스 워커 — 앱 껍데기만 캐시. 드라이브/제미나이 응답은 절대 캐시하지 않는다.
   v2.1.0: 즉시 미리보기(로컬 0원 · 베타) — 녹음 상세의 버튼을 누를 때만 같은 출처의 TinyASR WASM +
           한국어 모델 gz 3종(38.55 MiB)을 내려받아 별도 캐시(hemory-tinyasr-v1)에 둔다. 앱 셸 캐시와 분리되어
           앱 업데이트(VERSION 변경·activate 정리)에서도 살아남고, 이 워커의 fetch 도 모델·wasm 경로는 건드리지 않는다.
   v2.0.0: 녹음 위치(geolocation → `_inbox` `.loc.json` sidecar → 카드·상세 📍 배지·지도 링크) +
           화자·주제별 메인 유형(type) 자동 분류(가족(family) 유형 추가, work 기본 탈피, 상세 시트 수동 유형 칩·type_locked).
   v1.9.9: 마이크 '소리가 들어오지 않습니다' 오탐 토스트 수정(디지털 무음 8초+말소리 미관측일 때만) +
           [살아 있는데 무음인 트랙]에서 Mic 재오픈으로 승격하지 못하던 복구 루프 수정.
   v1.9.8: (파이프라인만 변경 — VAD 슬라이싱·환각 필터·요약 품질, 앱 UI 변경 없음)
   v1.9.7: 설정 화면 '탭 한 번으로 연결 · 센서 + 마이크' 버튼 수정 — 중복 id="s-flip-perm"
           (상태 span 을 s-flip-perm-state 로 분리, 버튼 클릭 핸들러·paintFlipReadout 연결 정상화).
   v1.9.6: (파이프라인만 변경 — iCloud Drive hemory 우체통 수거·검증 후 삭제, 31분 초과 녹음 30분 자동 분할)
   v1.9.5: 1탭 통합 연결(센서+마이크+오디오), 화면 꺼짐 녹음 단축어 가이드,
           mlx-whisper 전사 속도(mps 안전 폴백), 목소리 색인 표본 부족 현황.
   v1.9.4: 예약 배너 '말한 구간 확인 중' 고착(34분) — 컨텍스트 시계 기준 stall 추적·복구,
           '측정 멈춤 · 탭하면 재개' 문구, repairAudio 시계 검사·복귀 시 상한 리셋,
           커버리지 메타, 짧은 카드 축약, 배너가 마지막 카드를 가리지 않게 여백.
   v1.9.3: 앱을 다녀온 뒤 마이크가 다시 안 살아나고 레드 막대가 남던 문제 — 녹음기 스트림을
           대여 스트림으로 원자적 교체(rotateTo), 굳은 AudioContext 재생성, 탭 복구 판정 분리.
   v1.9.2: 화자 미리듣기 구간 재생을 Web Audio 로(디코딩 버퍼 캐시·정확한 샘플 위치).
   v1.8.0: 복구 날짜(파일명=녹음 시작 시각)·화자 이름·미저장 배너/중복 업로드 정리·회전 태그.
   v1.7.0: 나갔다 들어와도 마이크 access 없이 자동 재연결(권한 granted·이전 허용 근거로 조용히
           재획득, 첫 터치에서도 자동), 마이크 작업 단일화로 스트림 중복 방지, 복귀 처리 한 번만,
           업로드 재전송 큐(배지·수동 재시도), 대기 중 마이크 레벨 미터.
   v1.6.2: 예약 녹음 종료가 안 먹히던 문제(바 재생성으로 click 소실 + 20초 재시작 + 저장 실패 시 상태 잔존).
   v1.6.1: 예약녹음 '말한 구간' 측정 복구(AudioContext 잠금 → 탭·복귀 시 깨움).
   v1.6.0: 전사 완료 자동 반영(화면 복귀·포커스·20~30초 주기 자동 동기화).
   v1.5.1: 버전·캐시 키를 올리고, 설치 즉시 활성화(skipWaiting) + version.json 은 캐시 금지.
           아이폰 홈화면 앱에 구버전 화면·구버전 코드가 남지 않게 하는 것이 목적이다.
           (앱 js/app.js 도 version.json 과 대조해 다르면 캐시를 지우고 새로 연다)
   v1.5.0: 다크 타임라인 UI(4탭) + 백그라운드 복귀 시 마이크·센서 재요청 제거(js/lifecycle.js 추가).
   v1.4.1: 뒤집어 녹음 마이크 연결 유지(스트림 재사용·keepMic) — 엎을 때마다 재세팅하지 않는다.
   v1.4.0: 30분 세그먼트·선택 삭제·Blob 재생·무음 감지(js/pure.js 추가).
   v1.3.2: 네트워크 우선으로 바꿔 새 버전이 다음 실행에 바로 반영되게 했다. */
const VERSION = "hemory-v2.1.0";
const SHELL = [
  "./",
  "./index.html",
  "./app.css",
  "./manifest.webmanifest",
  "./js/app.js",
  "./js/config.js",
  "./js/drive.js",
  "./js/store.js",
  "./js/search.js",
  "./js/qa.js",
  "./js/record.js",
  "./js/flip.js",
  "./js/lifecycle.js",
  "./js/flow.js",
  "./js/pure.js",
  "./js/util.js",
  "./js/tinyasr.js",
  "./js/tinyasr-worker.js",
  "./icons/icon-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./demo/demo-transcripts.json",
];

self.addEventListener("message", (e) => {
  if (e.data && e.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("install", (e) => {
  // 새 워커를 곧바로 대기열에서 꺼내 활성화한다(구버전이 계속 잡고 있지 않게)
  self.skipWaiting();
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).catch(() => {}));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys
      // v2.1.0: 즉시 미리보기 모델 캐시(hemory-tinyasr-*)는 앱 업데이트로 지우지 않는다(38.55 MiB 재다운로드 방지)
      .filter((k) => k !== VERSION && !k.startsWith("hemory-tinyasr-"))
      .map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const NETWORK_FIRST = /\.(?:html|js|css|webmanifest)$/i;

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET") return;
  // 개인 데이터·API 는 서비스 워커를 거치지 않는다
  if (url.hostname.includes("googleapis.com") || url.hostname.includes("accounts.google.com") ||
      url.hostname.includes("generativelanguage.googleapis.com")) return;

  if (url.origin !== location.origin) return;

  // v2.1.0: 즉시 미리보기 자산(WASM·모델 gz)은 서비스 워커를 거치지 않는다 — tinyasr.js 가 직접 받아
  //         자기 CacheStorage(hemory-tinyasr-v1)에 넣고 그 캐시에서 읽는다(앱 셸 캐시와 중복 저장 금지).
  if (url.pathname.includes("/models/tinyasr/") || url.pathname.includes("/wasm/")) return;

  // 버전 확인 파일은 항상 네트워크에서 새로 받는다(캐시에 남으면 업데이트 판정이 틀어진다)
  if (url.pathname.endsWith("/version.json")) {
    e.respondWith(fetch(req, { cache: "no-store" }).catch(() => new Response("{}", { headers: { "Content-Type": "application/json" } })));
    return;
  }

  const isDoc = req.mode === "navigate" || url.pathname.endsWith("/") || !url.pathname.split("/").pop().includes(".");
  const networkFirst = isDoc || NETWORK_FIRST.test(url.pathname);

  if (networkFirst) {
    // 새 버전이 바로 반영되도록 네트워크부터, 실패하면 캐시.
    //   cache:'no-cache' — 브라우저 HTTP 캐시(깃허브 페이지는 max-age=600)에 남은
    //   옛 config.js·app.js 를 그대로 쓰지 않고 서버에 재검사를 받는다.
    //   (이게 없으면 새 index 를 받아도 안쪽 모듈이 옛 버전이라 버전 판정이 어긋난다)
    e.respondWith(
      fetch(req, { cache: "no-cache" }).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match("./index.html")))
    );
    return;
  }

  // 아이콘 같은 고정 자산은 캐시 먼저
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      if (hit) return hit;
      return fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      });
    })
  );
});
