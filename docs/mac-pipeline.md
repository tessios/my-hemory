# 맥(Sophias-iMac) 전사 파이프라인 설치·예약

> **2026-11-24 이 맥에 설치·가동 완료.** 상태: `~/hemory-pipeline` 설치, Python 3.14.7 가상환경에 faster-whisper 1.2.1, 백엔드 **drive**(드라이브 데스크톱 앱이 없어서 API 경로), `~/.config/hemory/token.json` 발급, launchd `com.hemory.pipeline` 30분 간격 등록·실행 확인. 아래는 같은 일을 다시 하거나 다른 맥에 설치할 때의 절차입니다.

## 이 맥에서 실측한 값 (2026-11-24)

| 항목 | 값 |
|---|---|
| 설치 경로 | `/Users/sophiakim/hemory-pipeline` (소스 사본 `~/hemory-src`) |
| 백엔드 | `drive` — `~/Library/CloudStorage` 에 iCloudDrive만 있고 Google Drive 데스크톱 없음 |
| 자격 | `~/.config/hemory/client_secret.json`(데스크톱 앱 클라이언트) · `token.json`(refresh token, mode 600) |
| 실행 | `launchctl list \| grep hemory` → `com.hemory.pipeline`, 30분(1800초)·로그인 시 1회 |
| 로그 | `~/Library/Logs/hemory-pipeline.log` |
| whisper | `medium`, CPU int8 — 13초 음성을 약 11초에 전사(모델 최초 다운로드 약 2.5분) |
| 요약 | **미설정(Gemini 키 없음)** — 전사만 저장되고 `요약 실패(...)` 로그가 남습니다 |

### 이 맥에서 반드시 필요한 두 가지 (설치본에 반영됨)

1. **SSL 인증서** — macOS 프레임워크 파이썬은 루트 인증서가 없어 Google API 호출이 `CERTIFICATE_VERIFY_FAILED` 로 죽습니다.
   → `requirements.txt` 에 `certifi` 를 넣고, `run-hemory.sh` 가 `SSL_CERT_FILE` 을 certifi 번들로 지정합니다.
2. **PyAV 19 호환** — `av.open(metadata_errors=...)` 인자가 PyAV 19 에서 사라져 faster-whisper 1.2.x 전사가 `TypeError` 로 실패합니다.
   → `hemory_pipeline.py` 의 `_patch_pyav_compat()` 가 그 인자만 걸러 호출합니다.

녹음 파일은 드라이브에만 있고, 맥이 주기적으로 훑어 **전사 → 화자 추정 → 유형 분류 → 요약** 후 JSON을 만들어 앱이 읽습니다.
맥이 꺼져 있으면 전사만 밀리고(녹음은 그대로 드라이브에 있음), 켜지면 다음 실행에 처리됩니다.

## 0. 준비물

| 항목 | 확인 |
|---|---|
| Python 3.10+ | `python3 -V` (맥에 3.14 설치되어 있음) |
| 드라이브 접근 | 아래 A(데스크톱 동기화) 또는 B(API) 중 하나 |
| 전사 엔진 | **A: faster-whisper**(무료·로컬) 또는 **B: Gemini API 키** |
| 요약 | Gemini API 키(권장) 또는 Gemini CLI 로그인 |

## 1. 파일 설치

가장 빠른 길(권장) — 저장소에서 스크립트를 받아 설치합니다:

```bash
cd ~/Downloads
git clone --depth 1 https://github.com/tessios/my-hemory.git my-hemory-src
zsh my-hemory-src/pipeline/install-mac.sh          # ~/hemory-pipeline 에 설치
# Gemini 전사만 쓸 경우: HEMORY_SKIP_WHISPER=1 zsh my-hemory-src/pipeline/install-mac.sh
```

수동 설치:

```bash
mkdir -p ~/hemory-pipeline && cd ~/hemory-pipeline
# 저장소에서 pipeline 폴더 복사
#   git clone --depth 1 https://github.com/tessios/my-hemory.git /tmp/my-hemory
#   cp /tmp/my-hemory/pipeline/* ~/hemory-pipeline/
python3 -m venv .venv && source .venv/bin/activate
pip install -U pip
pip install -r requirements.txt          # faster-whisper (약 5분, 모델은 첫 실행 때 자동 다운로드)
```

`faster-whisper` 를 쓰지 않고 Gemini로만 전사하려면 `requirements.txt` 설치를 건너뛰어도 됩니다(표준 라이브러리만 사용).

## 2. 드라이브 연결 — 둘 중 하나

### A. 구글 드라이브 데스크톱 앱 (가장 단순, 권장)
1. **Google 드라이브** 앱 설치 → 평소 쓰는 본인 계정 로그인 → **내 드라이브 스트리밍** 선택
2. 동기화 위치: `~/Library/CloudStorage/GoogleDrive-<내계정>/내 드라이브/Hemory-개인녹음`
3. 설정에서 `backend: "local"`, `local_root` 를 위 경로로 지정

### B. Drive API (앱 설치 없이)
```bash
python3 hemory_auth.py --client-secret ~/Downloads/client_secret_hemory-mac.json
```
→ `~/.config/hemory/token.json` 생성. 설정에서 `backend: "drive"`.

## 3. 설정 파일

```bash
mkdir -p ~/.config/hemory
cp hemory_config.example.json ~/.config/hemory/config.json
chmod 600 ~/.config/hemory/config.json
# Gemini 키를 쓸 경우
printf 'export GEMINI_API_KEY="AIza..."\n' > ~/.config/hemory/env && chmod 600 ~/.config/hemory/env
```

`config.json` 에서 손볼 값:

| 키 | 의미 | 권장 |
|---|---|---|
| `backend` | `local` / `drive` | 2번에서 고른 것 |
| `local_root` | A 방식 경로 | 위 경로 |
| `asr.engine` | `auto` / `whisper` / `gemini` | `auto`(whisper 있으면 whisper) |
| `asr.whisper_model` | `small` `medium` `large-v3-turbo` | Apple Silicon: `medium`(정확도·속도 균형), 느리면 `small` |
| `asr.vad` | `{ "enabled": true, "min_silence_ms": 600, "threshold": 0.5, "padding_ms": 250, "merge_gap_ms": 300, "min_speech_sec": 0.02, "short_route_sec": 15.0 }` — 침묵 구간을 빼고 말한 구간만 전사 | 기본값 그대로(켜기) 권장 |
| `asr.temperature` | `[0.0, 0.2, 0.4]` — 실패 시 재시도 온도(0.6 이상 샘플링은 환각을 키워 제한) | 기본값 |
| `asr.min_avg_logprob` / `ambiguous_avg_logprob` / `ambiguous_no_speech` / `max_compression_ratio` | 세그먼트 품질·환각 필터 기준 | 기본값(실측) |
| `diarization.method` | `auto` / `pyannote` / `gemini` / `none` | `auto` |
| `summary.model` | Gemini 모델 | `gemini-3.6-flash` |
| `retention_days` | 보관 일수 | `0` (0 = 자동 정리 안 함) |

### 침묵 구간 자동 건너뛰기 (VAD, 기본 켜짐)

- **faster-whisper**: `vad_filter=True` 가 기본으로 걸려, 말이 없는 구간은 전사에서 빼고 실제 말한 구간만 처리합니다(기본 `min_silence_ms: 600`).
- **mlx-whisper (v1.9.8)**: Silero VAD 로 찾은 말 구간만 앞뒤 `padding_ms`(250ms) 여백을 붙여 잘라 이어붙인 오디오를 전사하고, 세그먼트 시각을 원본 시각으로 되돌립니다. 말 구간 합이 `min_speech_sec`(0.02초) 미만이면 무음으로 보고 빈 결과로 넘깁니다(→ `_trash`). 말 구간이 `short_route_sec`(15초) 미만인 짧은 발화는 mlx medium 이 약해 faster-whisper 로 전사합니다. 흩어진 짧은 소리 조각(여러 토막·각 0.8초 미만·합 5초 미만)은 잡음으로 보고 빈 결과로 넘깁니다. 침묵 스킵으로 30초 창이 통째로 날아가 말 구간 커버리지가 절반 미만이면 스킵을 끄고 한 번 더 전사해 나은 쪽을 씁니다.
- **세그먼트 품질·환각 필터(공통)**: `avg_logprob` 하한(`min_avg_logprob`), `no_speech_prob` 가 높을 때의 모호 구간(`ambiguous_avg_logprob`), `compression_ratio`(`max_compression_ratio`), 기호뿐인 세그먼트, 한국어 환각 상투어(신뢰 지표가 약할 때만), 연속 동일문 반복 루프를 거릅니다. 정상 영문 약어(API 510·WPS·PQR·PWHT·UT·PAUT·RT·NDT 등)는 거르지 않습니다.
- `asr.initial_prompt` 는 비워 두는 게 안전합니다(짧은 클립에서 환각을 키움 — 실측).

- 더 긴 침묵만 건너뛰고 싶으면 `min_silence_ms` 를 올립니다(예: `1000`).
- 조용한 회의실에서 말끝이 잘리면 `threshold` 를 낮춥니다(0.5 → 0.35).
- 전사를 그대로(무음 포함) 받고 싶으면 `"enabled": false`.
- 이 설정은 `asr.engine: gemini` 에는 적용되지 않습니다(제미나이는 파일 전체를 보고 전사).

## 4. 첫 실행

```bash
cd ~/hemory-pipeline && source .venv/bin/activate
python3 hemory_pipeline.py --once --dry-run     # 무엇을 처리할지 미리 확인
python3 hemory_pipeline.py --once               # 실제 처리
python3 hemory_prune.py --dry-run               # (수동 전용) 무엇이 정리될지 미리 확인
```

로직만 검사하고 싶으면(모델·키 없이): `python3 hemory_pipeline.py --self-test`

처리 결과는 `Hemory-개인녹음/YYYY-MM/*.json` 로 떨어지고, 앱에서 동기화하면 바로 보입니다.

## 5. 예약 실행 (launchd, 30분마다)

```bash
cp com.hemory.pipeline.plist ~/Library/LaunchAgents/
# __USER__ → sophiakim, __HEMORY_DIR__ → /Users/sophiakim/hemory-pipeline 로 바꾼 뒤
launchctl load ~/Library/LaunchAgents/com.hemory.pipeline.plist
launchctl list | grep hemory
tail -f ~/Library/Logs/hemory-pipeline.log
```

- `run-hemory.sh` 는 **전사만** 수행합니다(자동 정리 없음).
- 맥이 잠자기 상태면 깨어날 때 실행됩니다(놓친 주기는 1회).
- 정지: `launchctl unload ~/Library/LaunchAgents/com.hemory.pipeline.plist`

### 대안: Pickle 예약 작업 + 맥 러너
이미 `tessios/pickle-mac-control` 러너가 있다면, Pickle 예약 작업이
`gh api --method POST repos/tessios/pickle-mac-control/actions/workflows/mac-commander.yml/dispatches -f ref=main -f 'inputs[command]=zsh ~/hemory-pipeline/run-hemory.sh'`
를 실행하도록 걸 수 있습니다. 단, 러너가 다른 작업(무신사 응모 등)과 겹치면 대기하므로 launchd 쪽이 더 확실합니다.

## 6. 성능·비용 참고 (Apple Silicon iMac)

| 모드 | 1시간 회의 처리 시간(대략) | 비용 |
|---|---|---|
| whisper `small` (int8, CPU) | 6~12분 | 0원 |
| whisper `medium` (int8, CPU) | 15~30분 | 0원 |
| Gemini `gemini-3.6-flash` (Files API) | 1~3분 | 오디오 분당 과금(무료 한도 내면 0원) |

`diarization: gemini` 는 전사문 텍스트만 보내므로 추가 비용이 작습니다. `pyannote` 는 정확하지만 HuggingFace 토큰과 모델 다운로드(~1GB)가 필요합니다.

## 7. 장애 대응

| 로그 | 원인 / 조치 |
|---|---|
| `faster-whisper 가 설치되어 있지 않습니다` | `pip install faster-whisper` 또는 `asr.engine: gemini` |
| `Gemini API 키가 없습니다` | `~/.config/hemory/env` 확인(launchd는 셸 설정을 읽지 않음) |
| `긴 오디오 전사에는 Gemini API 키가 필요합니다` | 18MB 초과 → Files API 경로. 키 필요 |
| `Drive 403` | 토큰 만료/권한 → `python3 hemory_auth.py` 재실행 |
| `폴더가 없습니다` | 드라이브 동기화 경로 오타, 또는 드라이브 앱이 로그아웃됨 |
| 전사는 되는데 요약이 빔 | 요약 단계 실패(키/쿼터). 전사 JSON은 저장되므로 나중에 `--force` 로 재처리 |

## 8. 오래된 녹음 정리 정책 — 자동 삭제 없음 (2026-11-29 변경)

> 사용자 지시로 **자동 삭제를 완전히 껐습니다**. 녹음은 사용자가 앱에서 직접 지울 때만 지워집니다.
> 파이프라인(`--watch`)·`run-hemory.sh`·launchd 어디에서도 정리(prune)를 부르지 않고,
> `retention_days` 기본값은 `0`(자동 정리 안 함)입니다. `hemory_prune.py` 는 수동 실행 전용 도구로만 남아 있으며
> `--yes` 없이는 미리보기만 합니다.

아래는 2026-11-29 이전 정책의 기록입니다.

- `hemory_prune.py`: 만든 지 365일 지난 오디오+JSON 을 `_trash/YYYY-MM/` 로 이동(삭제 아님).
- `--purge`: `_trash` 에서 30일 지난 것만 실제 삭제. `run-hemory.sh` 는 이 옵션으로 돌므로 **총 395일 뒤 완전 삭제**.
- 드라이브 백엔드에서는 실제 삭제 대신 드라이브 **휴지통**으로 보냅니다(30일 후 자동 삭제).
- 기록: `Hemory-개인녹음/_state/prune-log.jsonl`, 실행 로그: `~/Library/Logs/hemory-pipeline.log`

## 드라이브 백엔드에서의 365일 정리 (실측)

`backend: drive` 이면 365일 지난 오디오+JSON 을 `_trash/` 폴더로 옮기는 대신 **드라이브 휴지통으로 보냅니다**(휴지통은 30일 뒤 Google이 자동 삭제). 실측 로그:

```
[12:29:35] 정리 시작 · 백엔드=drive · 보관 365일 · dry_run=False
[12:29:38]  드라이브 휴지통은 30일 뒤 자동 삭제됩니다(추가 조치 없음)
[12:29:38] 이동 0건 · 삭제 0건 · 보존 0건
```

(로컬 백엔드는 `_trash/YYYY-MM/` 로 이동 → 30일 뒤 `--purge` 로 실제 삭제. `_trash` 폴더는 drive 백엔드에서 쓰지 않습니다.)

## 검증 기록 (2026-11-24)

- 한국어 TTS 샘플(13초)을 `_inbox` 에 올려 전 구간 확인: `inbox 오디오 1개` → whisper 전사 4문장 → `Hemory-개인녹음/2026-11/*.json` 저장(`schema: hemory.transcript.v1`) → 오디오를 월 폴더로 이동 → 앱에서 동기화해 표시·재생 확인.
- 정리 경로: `retention_days` 를 잠시 0으로 두고 실행 → 월 폴더의 오디오+JSON 이 정리되고(드라이브 백엔드는 휴지통) 원래 365로 복구.
- launchd 경로: `launchctl start com.hemory.pipeline` → 전사·정리 둘 다 exit 0, 로그 정상.

## 상주 감시(준실시간) 모드 — v1.6 (2026-11-26)

30분 원샷(`--once`)은 매번 파이썬을 새로 띄우고 whisper 모델을 다시 메모리에 올린다(3~10초).
v1.6 은 **데몬 하나가 계속 살아 있으면서 15초마다 `_inbox` 를 훑는** `--watch` 모드를 쓴다.

```zsh
# 직접 실행(디버그)
cd ~/hemory-pipeline
./.venv/bin/python hemory_pipeline.py --watch --interval 15 --config ~/.config/hemory/config.json

# launchd 상주 데몬으로 등록(KeepAlive)
cp pipeline/com.hemory.pipeline.plist ~/Library/LaunchAgents/
launchctl bootout gui/$(id -u)/com.hemory.pipeline 2>/dev/null
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.hemory.pipeline.plist
launchctl print gui/$(id -u)/com.hemory.pipeline | grep -E "state|pid"
```

- `run-hemory.sh` 는 `HEMORY_WATCH=1` 이면 `--watch` 로, 아니면 예전처럼 `--once` + prune 으로 돈다.
- 상주 모드에서 365일 정리(prune)는 **감시 프로세스가 1시간마다** 스스로 실행한다(`PRUNE_INTERVAL_SEC`).
- **새 파일 대기 시간**: 예전 `GROWING_SKIP_SEC=90`(업로드 중인 파일을 집지 않으려고)이 90초 지연을 만들었다.
  지금은 10초 + "크기가 지난 폴링과 같아야 처리" 확인으로 바꿔, 올라온 뒤 보통 **15~25초**에 전사가 시작된다.
- **`_inbox` 고착 정리**: 월 폴더에 같은 이름 JSON 이 이미 있으면 그 오디오는 `_inbox` 에 영구히 남던 버그를 고쳤다.
  월 폴더에 같은 이름 오디오가 없으면 월 폴더로 옮기고, 이미 있으면 중복 사본이므로 `_trash` 로 보낸다(휴지통 30일 복원).
- **다시 요약**: Gemini 503/429 로 요약만 실패해 제목이 "11월 26일 기록" 으로 남은 기록은
  `--resummarize --since YYYY-MM-DD [--diarize]` 로 전사문은 그대로 두고 제목·요약만 다시 만든다.
  상주 감시는 **30분마다 오늘 기록 중 요약이 빈 것을 최대 5건** 스스로 다시 채운다(무료 티어 429/503 대비, 모델 재시도에
  간격을 두고 **한 바퀴 더** 시도).
- **상태 확인**: `~/.config/hemory/status.json` 에 `watch_pid`·`watch_cycles`·`watch_heartbeat_at`(10분마다)·`watch_processed_total` 이 남는다.
- **락**: 회차마다 `~/.config/hemory/pipeline.lock` 을 잡았다 놓으므로, 수동 `--once` 나 다른 실행과 겹쳐도 한쪽만 처리한다. 3시간 넘은 락은 죽은 실행으로 보고 지운다.
- **맥 잠자기**: 잠들면 프로세스도 멈춘다(깨어나면 launchd 가 다시 띄운다 — `KeepAlive`). 잠자기를 막으려면
  `sudo pmset -a sleep 0` 또는 `caffeinate -s` 를 함께 둔다. (디스플레이는 꺼져도 됨 — `displaysleep 0` 은 취향)
- **전사 속도가 진짜 병목**: medium/CPU(int8) 실측으로 실시간의 0.5~1배다. 1,100초 회의는 여전히 10~17분 걸린다.
  체감 준실시간은 `small`/`base` 모델이나 `whisper_device: "mps"`(Apple Silicon, 로그가 2배 이상 빠르다고 권고)로 바꿔야 한다.

## 9. 목소리 색인 — 화자 자동 구분·이름 (2026-11-29 추가)

David님 지시: "화자를 지정하면 비슷한 목소리는 색인돼서 다음부터 자동으로 들어가야지 여러명이라도".

### 무엇을 하는가
1. 전사 직후 세그먼트마다 **화자 임베딩**을 뽑아 클러스터링 → `화자 미확인` 대신 `화자 1·2·3…`.
2. `_state/voiceprints.json`(이름별 목소리 벡터)과 코사인 유사도로 비교해 **실제 이름을 자동 부여**
   (`speaker_names` 에 `화자 1 → 김윤찬` 처럼 남는다).
3. 앱에서 이름을 붙인 기록의 `speaker_assignments`(이름 + start~end 구간)를 읽어 색인을 **갱신**한다.
   한 문장만 지정해도 그 구간으로 학습한다. 감시 모드에서 기본 10분마다 자동 실행.

### 임베딩
- `pipeline/hemory_voice.py` — **sherpa-onnx + CAM++ ONNX**(192차원) 우선.
  모델: `pipeline/models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx` (28MB)
  받는 곳: `https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/`
- 없으면 `resemblyzer`, 그것도 없으면 numpy MFCC(같은 녹음 안 구분용). 색인에는 `method` 를 함께 저장하고 같은 방법끼리만 비교한다.
- 맥(Python 3.14)에서는 torch/resemblyzer 휠이 없어 **sherpa-onnx 경로가 기본**이다(실측 2.0.3).

### 임계값 (맥 실측 2026-11-29~30)
| 값 | 기본 | 뜻 |
|---|---|---|
| `cluster_threshold` | 0.50 | 같은 녹음 안에서 같은 화자로 묶는 기준 (0.55·0.60 은 순도가 오히려 떨어져 0.50 유지) |
| `match_threshold` | 0.60 | 색인과 비교해 이름을 붙이는 기준(1·2등 차이 0.08 이상 필요) |
| `MAX_CORE_SPEAKERS` | 4 | 한 녹음에서 화자로 세울 최대 인원 (v1.8.8) |
| `CORE_MIN_SEC` / `CORE_MIN_SEGMENTS` / `CORE_MIN_SHARE` | 6초 / 2문장 / 3% | 핵심 화자 자격 — 못 넘는 조각은 `화자 미확인` |
| `SPLIT_MIN_MEMBERS` / `SPLIT_COHESION` | 4문장 / 0.70 | 응집도가 이보다 낮은 덩어리는 2-means 로 한 번 쪼갠다(v1.8.8) |

### 과분할 정리 (v1.8.8, 2026-11-30)
회의 녹음은 2~6초 문장이 많아 CAM++ 임베딩이 흔들리고, 그리디 클러스터링이 117문장을
**84조각**으로 쪼개 `화자 84명`처럼 보였다. 조각을 유사도 없이 큰 화자에 합치면 사람이
섞이므로(17:52 메모 순도 0.905 → 0.571), **많이 말한 핵심 k명만 화자로 남기고 나머지는
`화자 미확인`(speaker 빈 값)** 으로 둔다. 그리디 흡수로 두 사람이 한 덩어리가 된 경우는
응집도 검사 후 2-means 로 쪼갠다.

| 녹음 | v1.8.7 표시 | v1.8.8 표시 | 라벨 순도 |
|---|---|---|---|
| 11/29 17:52 (46문장, 정답 2명) | 화자 3명 (병합) | **화자 3명 + 미확인 31문장** | 0.571 → **0.867** |
| 11/27 08:27 (117문장) | 화자 84명 | **화자 3명 + 미확인 99문장** | — |
| 11/26 15:02 (90문장) | 화자 79명 | **화자 3명 + 미확인 82문장** | — |

이름 매칭은 그대로 — 11/27 0.6135, 11/26 0.6214 로 둘 다 김윤찬이 붙었다.
남은 문장은 앱에서 문장 배지를 탭해 지정하면 그 구간이 학습된다.

### 명령
```
python3 hemory_pipeline.py --harvest-voice      # 앱 지정으로 색인 갱신(수동)
python3 hemory_voice.py --report                # 색인 현황
python3 hemory_voice.py --self-test             # 모델 없이 로직만 검사
python3 pipeline/test_voice.py                  # 단위 테스트 37건
```

### 실측
- 1,801초 녹음 → 클러스터 1 · 1,205초 → 3 · 1,203초 → 3 · 1,184초 → 1
- 380문장 기록에 `_apply_voice` 적용: `sherpa · 클러스터 4개`, 문장별 화자가 번갈아 붙음(0.3초)
- 같은 사람 10초 창 유사도 0.51~0.88(평균 0.69), 다른 녹음끼리 0.45~0.69 → 임계값 근거

## 10. iCloud Drive 임시 우체통(hemory) 자동 수거 — v1.9.6 (2026-12-22)

아이폰 단축어가 iCloud Drive의 `hemory` 폴더에 녹음을 저장하면, 집 맥 상주 파이프라인(15초 주기)이 훑어 Google Drive `Hemory-개인녹음/_inbox` 로 올리고, **업로드 결과를 이중 검증한 뒤에만** iCloud 임시본을 지운다(아이폰·iCloud 에서도 비워짐).

### 감시 경로 (실제로 존재하는 폴더만)
1. `~/Library/Mobile Documents/com~apple~CloudDocs/hemory` — iCloud Drive 루트의 `hemory` (아이폰 파일앱에서 만든 폴더)
2. `~/Library/Mobile Documents/iCloud~is~workflow~my~workflows/Documents/hemory` — Shortcuts 앱 컨테이너의 `hemory` (단축어가 `Shortcuts/hemory` 에 저장한 경우)

> 폴더가 없으면 **아무 일도 하지 않는다**(폴더를 자동으로 만들지 않음). `icloud.enabled`·`icloud.dirs` 로 바꾼다.
> ⚠️ 2026-12-22 집 맥 실측: 맥 iCloud 는 가족(다른) Apple ID 계정으로 로그인돼 있고 남은 저장 공간 ~10KB, `com~apple~CloudDocs` 에는 `Downloads` 뿐 — 사용자 아이폰의 iCloud(715MB 여유)와 **다른 계정**이라 아이폰의 `hemory` 폴더가 맥으로 내려오지 않는다. 이 상태에서는 `icloud.enabled=false` 로 두며(2026-12-22 맥 설정 반영), 같은 계정이거나 공유 폴더로 받아 맥 iCloud Drive 에 `hemory` 가 실제로 보이게 된 뒤에만 켤 것.

### 하는 일 (15초 틱마다)
1. `.icloud` 플레이스홀더·미다운로드(dataless) 파일은 건드리지 않고 `brctl download <path>` 만 걸고 다음 틱에 처리(재요청 60초 간격).
2. 숨김파일(`.*`)·미지원 확장자 무시. 지원: `.m4a .mp3 .wav .caf .aac .mp4 .ogg .flac .webm`
3. 파일 크기·수정 시각이 **15초 이상 그대로**인 파일만 수거(`icloud.min_age_sec`·`icloud.stable_sec`). 크기·mtime 이 바뀌면 관찰을 리셋(쓰는 중 파일 보호).
4. Google Drive `_inbox` 업로드 → 그 파일 메타를 다시 조회해 **`id` 존재 + `size == 로컬 size` (+ `md5Checksum` 이 있으면 md5 까지)** 통과할 때만 삭제 진행.
   · 실패(크기·md5 불일치, id 없음, 오류) → 방금 올린 불완전 사본만 드라이브 휴지통으로 치우고 **iCloud 원본은 절대 지우지 않는다** → 다음 틱 재시도.
5. 같은 이름·같은 md5(size 도 같음) 파일이 이미 `_inbox`·월 폴더에 있으면 다시 올리지 않고(중복) 검증 통과로 보아 iCloud 임시본만 삭제. 이름이 같고 내용이 다르면 `이름-<md5 6자>` 로 올려 기존 파일을 덮지 않는다.
6. 삭제 직전 크기·mtime 이 그대로인지 다시 보고, 설정한 iCloud 폴더의 **바로 그 파일 하나만** `unlink` → iCloud·아이폰에서도 사라진다(아이폰 음성 메모 원본과 Google Drive 사본은 안전).
7. 다음 회차(보통 15~30초 뒤)에 평소대로 `_inbox` 전사가 이어지고, 31분을 넘으면 아래 11번 30분 분할로 들어간다.

설정(`~/.config/hemory/config.json`):
```json
"icloud": {
  "enabled": true,
  "dirs": ["~/Library/Mobile Documents/com~apple~CloudDocs/hemory",
           "~/Library/Mobile Documents/iCloud~is~workflow~my~workflows/Documents/hemory"],
  "min_age_sec": 15, "stable_sec": 15, "download_retry_sec": 60, "delete_after_verify": true
}
```
- `delete_after_verify: false` → 업로드만 하고 iCloud 원본은 남긴다(시험용).
- 상태: `~/.config/hemory/status.json` 의 `icloud_last_pick_at`·`icloud_last_stats`.
- 로그(`~/Library/Logs/hemory-pipeline.log`): `iCloud 수거 업로드 완료: …` / `iCloud 임시본 삭제 완료: …` / `iCloud 수거 검증 실패 — 원본 유지, 다음 틱 재시도: …`

## 11. 긴 녹음 30분 단위 자동 분할 — v1.9.6

음성 메모처럼 통파일 1개(> 31분)로 올라온 오디오를 30분(1800초) 조각으로 나눠, 조각마다 전사·요약·타임라인 카드를 따로 만든다.

- **기준**: 길이 > `split.threshold_sec`(기본 1860초 = 31분) → 1800초 조각. 30분 이하는 통파일 1개 그대로.
- **조각 이름**: 원본 시작 시각 기준 `YYYYMMDD-HHMMSS_memo_partN.m4a` (예: 11:30:45 시작 1시간 → `20261222-113045_memo_part1.m4a`, `20261222-120045_memo_part2.m4a`).
  · `parse_stamp` 가 초까지 붙은 압축 시각(`20261222-113045`)을 읽도록 확장 → 조각마다 타임라인 30분 칸에 정확한 시작 시각이 찍힌다.
  · 원본 시작 시각 순서: 오디오 메타데이터(`creationdate`/`creation_time`) → 파일명 스탬프 → 업로드 시각 − 전체 길이 → 업로드 시각.
- **5초 미만 끝자투리**: 버리지 않고 직전 조각 끝을 몇 초 당겨 마지막 조각이 정확히 5초가 되게 한다(예: 3601초 → 1800+1796+5). 내용 유실 없고 30분 초과 조각도 없다.
- **ffmpeg 탐색**: `split.ffmpeg` → `PATH` → `~/hemory-pipeline/bin/ffmpeg` → `~/pickle-tools/bin/ffmpeg` → `/opt/homebrew|/usr/local|/usr/bin` → `imageio-ffmpeg` 번들 → `~/robotics-env` 번들.
  - 스트림 복사 우선: `ffmpeg -ss S -i IN -t D -vn -map 0:a:0 -c:a copy -avoid_negative_ts make_zero [-movflags +faststart] OUT`
  - 조각 존재·길이(오차 1.5초) 검증 실패 시에만 재인코딩: `-vn -map 0:a:0 -c:a aac -b:a 128k -movflags +faststart OUT.m4a`
  - 실패하면 원본 그대로 두고 `TransientError` → 다음 회차 재시도(실패 횟수로 휴지통에 보내지 않음). ffmpeg 가 없으면 분할을 건너뛰고 통파일로 처리.
- **저장**: 조각은 원래 월 폴더(`YYYY-MM/`)에 오디오+JSON 으로 저장되고 JSON 의 `split` 에 `{part, parts, source_name, part_start, part_end, mode}` 가 남는다. 모든 조각이 저장된 뒤에만 원본을 `Hemory-개인녹음/_trash` 폴더로 옮긴다(복원 가능, 삭제 아님). 임시 분할 폴더(`/tmp/hemory-split-*`)는 즉시 삭제.
- **설정**: `"split": {"enabled": true, "part_sec": 1800, "threshold_sec": 1860, "min_tail_sec": 5, "ffmpeg": ""}`
- **집 맥 설치 메모**: Homebrew·시스템 ffmpeg 가 없다 → `~/robotics-env/.../imageio_ffmpeg/binaries/ffmpeg-macos-aarch64-v9.0` 을 `~/hemory-pipeline/bin/ffmpeg` 로 복사해 쓴다(자동 탐색 대상).
- **테스트**: `python3 pipeline/test_icloud_split.py` 28건 + `python3 pipeline/test_voice.py` 41건 = 69건.

## 12. 녹음 위치(location) · 화자/주제별 유형 자동 분류 — v2.0.0 (2026-12-28)

### 녹음 위치
- 앱은 녹음 시작(및 30분 회전) 순간 `navigator.geolocation.getCurrentPosition`(설정 탭 **녹음 위치** 토글, 기본 ON·실패/거부는 조용히 스킵)으로 위치를 한 번 잡아, 드라이브 `_inbox` 의 오디오 옆 `<base>.loc.json` sidecar 로 올린다(오프라인이면 IndexedDB 대기열 항목의 `loc` 에 남아 재전송 때 함께 올라간다).
- 파이프라인은 새 오디오마다 ① `<base>.loc.json` → ② 같은 폴더의 대기 JSON(`<base>.json`)의 `location` → ③ 파일 이름 좌표(`@37.4118,126.6115`·`_loc-…`) 순서로 위치를 읽고, 좌표가 있으면 OpenStreetMap **Nominatim** (`location.nominatim_url`, `User-Agent` 명시, 요청 간 `min_gap_sec` 1.1초, 좌표 4자리 라운드 캐시 `~/.config/hemory/geocode_cache.json`)으로 `place_name`(동 이름 우선 예: `송도동`, 없으면 `인천 연수구`)을 채운다. 실패·오프라인이어도 좌표만 저장한다.
- 기록 JSON 에 `location: {lat, lng, accuracy_m, place_name, source, captured_at}` 을 남기고(위치가 없으면 `location: null`), sidecar 도 오디오와 함께 월 폴더로 옮긴다.
- iCloud 우체통(아이폰 음성 메모)은 오디오와 같은 이름의 `.loc.json`/`.loc.txt`/`.txt`(예: `37.4118, 126.6115` 또는 `📍 송도동`)가 있으면 오디오 검증 뒤 함께 올리고 검증 후 iCloud 쪽 sidecar 만 지운다. 없으면 아무 일도 하지 않는다.
- 설정: `"location": {"enabled": true, "reverse_geocode": true, "geocode_cache": true, "timeout_sec": 8, "min_gap_sec": 1.1, "cache_path": ""}`.

### 화자·주제별 메인 유형(type) 자동 분류
- `TYPES = (meeting, work, family, meal, daily, study, etc)` — `family` 추가.
- `classify_type(segs, summary, speaker_names, auto_names, rules, llm_type)` 규칙: 키워드 히트 + 화자 비중(가족 화자 35% 이상 → family 우선, 직장 화자는 work 가중) + 다수 화자·회의 키워드(meeting) + LLM 제안은 근거가 있을 때만 가중. **근거가 약하면 work 대신 daily(텍스트 없으면 etc)** 이며 파일 이름의 유형 토큰은 강제하지 않는다.
- 가족·직장 화자 명단은 로컬 `~/.config/hemory/config.json` 의 `type_rules.family_speakers` / `work_speakers` 로만 준다(공개 저장소 예제는 빈 목록).
- 화자 이름이 새로 확정되면(목소리 색인 학습 `learn_from_assignments`, 앱의 이름 저장) 유형을 다시 평가한다. 사용자가 직접 고른 `type_locked: true` 녹음은 건드리지 않는다.
- 기존 녹음 재분류 드라이런:
  ```
  cd ~/hemory-pipeline
  .venv/bin/python reclassify_dry_run.py --config ~/.config/hemory/config.json          # 읽기 전용(수정 없음)
  .venv/bin/python reclassify_dry_run.py --config ~/.config/hemory/config.json --apply  # 반영(type_locked 보호)
  ```

## TinyASR 초안 전사 — `--fast-draft` (2027-01-01, 비파괴 선택 옵션)

기본 전사 경로(`mlx-whisper medium` → `faster-whisper` 폴백)는 **그대로** 두고, 오디오 파일·폴더의 **초안**만 몇 초 만에 뽑는 선택 옵션입니다. 드라이브·inbox·전사 JSON 은 건드리지 않습니다.

```sh
cd ~/hemory-pipeline
.venv/bin/python hemory_pipeline.py --fast-draft ~/.config/hemory/tmp/20261215-1059_work_xxx.m4a
.venv/bin/python hemory_pipeline.py --fast-draft ~/some/folder --out /tmp/drafts
.venv/bin/python hemory_pipeline.py --fast-draft a.m4a --hot SMR --hot API --hot WPS --hot-score 3.0
```

- 자산(바이너리·모델)은 `~/hemory-pipeline/tinyasr/` 에 둡니다 — 만드는 법은 [pipeline/tinyasr/README.md](../pipeline/tinyasr/README.md). 경로는 `~/.config/hemory/config.json` 의 `tinyasr` 블록으로 바꿀 수 있습니다.
- 파일 모드 beam=4 + `tinypar` 문단 분리, 16 kHz 모노 WAV 로 풀어서 투입(`faster_whisper.decode_audio`).
- **핫워드 가드**: `--hot-score` 는 **3.0 이 상한**입니다(초과하면 3.0 으로 자르고 로그). 실측 6.0 이상은 출력 붕괴(`ut ut ut…`).
- **한계**: 2027-01-01 실녹음 s1~s3 재검증에서 조용한 다화자 녹음은 발화 누락이 큽니다(s1 41%·s2 87%, 회의 s3 26%). 초안 참고용이며 최종 전사는 기본 경로가 합니다.
