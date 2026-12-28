/* Hemory 개인용 · 설정
   clientId 는 Google Cloud Console > API 및 서비스 > 사용자 인증 정보 >
   OAuth 클라이언트 ID(웹 애플리케이션) 에서 만든 값입니다.
   (2026-11-24: 개인 모드 프로젝트 personal-mode-app 의 "Hemory Web (personal)" 클라이언트 — 공개 식별자라 저장소에 넣어도 안전)
   비워 두면 앱 첫 화면의 "처음 설정"에서 직접 입력할 수 있습니다(폰에만 저장). */
export const CONFIG = {
  version: "2.0.0",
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
