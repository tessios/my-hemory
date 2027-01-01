/* Hemory 개인용 · 설정
   clientId 는 Google Cloud Console > API 및 서비스 > 사용자 인증 정보 >
   OAuth 클라이언트 ID(웹 애플리케이션) 에서 만든 값입니다.
   (2026-11-24: 개인 모드 프로젝트 personal-mode-app 의 "Hemory Web (personal)" 클라이언트 — 공개 식별자라 저장소에 넣어도 안전)
   비워 두면 앱 첫 화면의 "처음 설정"에서 직접 입력할 수 있습니다(폰에만 저장). */
export const CONFIG = {
  version: "2.1.0",
  clientId: "746533653611-s8keromh27u55lptk5l05guldvhiq7lo.apps.googleusercontent.com",
  rootFolder: "Hemory-개인녹음",       // 내 드라이브 안의 전용 폴더
  inboxFolder: "_inbox",             // 아이폰 음성메모·단축어가 올리는 곳
  trashFolder: "_trash",             // 사용자가 직접 지운 파일을 모아 두는 곳(자동 삭제 없음)
  stateFolder: "_state",             // 파이프라인 상태·목소리 색인(전사 기록이 아님)
  scopes: "https://www.googleapis.com/auth/drive",
  driveApi: "https://www.googleapis.com/drive/v3",
  uploadApi: "https://www.googleapis.com/upload/drive/v3",
  geminiModel: "gemini-3.6-flash",   // 2026-11-24: 2.5-flash는 신규 키에서 404(더 이상 제공 안 함) → 3.6-flash로 교체
};

export const TYPES = {
  meeting: { label: "회의", short: "회의" },
  work:    { label: "업무", short: "업무" },
  family:  { label: "가족", short: "가족" },
  meal:    { label: "식사", short: "식사" },
  daily:   { label: "일상", short: "일상" },
  study:   { label: "학습", short: "학습" },
  etc:     { label: "기타", short: "기타" },
};

/* v2.1.0 — 즉시 미리보기(로컬 0원 · 베타): 브라우저 안 TinyASR 한국어 WASM(단일 스레드)
   · GitHub Pages 는 COOP/COEP 헤더를 못 보내 crossOriginIsolated=false → SharedArrayBuffer 불가
     → 멀티스레드 wasm(-mt)은 쓰지 않고 단일 스레드 tinyasr.wasm 만 쓴다(iOS 27.3+ relaxed SIMD 있으면 그 빌드).
   · 모델 3종(합계 38.55 MiB)은 사용자가 버튼을 눌렀을 때만 같은 출처에서 내려받아
     CacheStorage(TINYASR.cacheName)에 캐시한다. 오디오는 기기 밖으로 나가지 않는다.
   · 라이선스: TinyASR — Apache-2.0 (github.com/dkaraush/tinyasr, 2027-01-01 커밋 388ffb2). 자세한 고지는 wasm/LICENSE-tinyasr.txt · models/tinyasr/NOTICE.md. */
export const TINYASR = {
  cacheName: "hemory-tinyasr-v1",      // 앱 셸 캐시(hemory-v*)와 분리 — 앱 업데이트로 지워지지 않는다
  base: "models/tinyasr/",            // 같은 출처(GitHub Pages) 정적 자산 — 모델 gz 3종
  files: [
    { key: "ko", name: "ko.tzf.gz", bytes: 37771646, label: "한국어 인식 모델" },
    { key: "vad", name: "silero_vad.onnx.gz", bytes: 1936861, label: "무음 구간" },
    { key: "para", name: "tinypar.tpar.gz", bytes: 714848, label: "문단 분리" },
  ],
  wasm: ["wasm/tinyasr-relaxed.wasm", "wasm/tinyasr.wasm"],
  worker: "js/tinyasr-worker.js",
  totalBytes: 40423355,               // 38.55 MiB(내려받는 gz 합계)
  lang: "ko",
  beam: 4,
  maxSec: 600,                        // 긴 녹음은 앞 10분만 초안으로 보여 준다(기기 메모리 보호)
  license: "Apache-2.0",
  source: "https://github.com/dkaraush/tinyasr",
};
