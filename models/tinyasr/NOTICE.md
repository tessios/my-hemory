# TinyASR 자산 고지 (즉시 미리보기 · 로컬 0원 · 베타)

Hemory 의 **즉시 미리보기(로컬 0원 · 베타)** 기능은 브라우저 안에서 TinyASR 을 돌리기 위해
아래 공개 파일을 **수정 없이 그대로** 이 저장소에 두고, 사용자가 버튼을 눌렀을 때만 내려받는다.

- 원본 프로젝트: tinyasr — https://github.com/dkaraush/tinyasr
- 기준 커밋: `388ffb2eb7d3ba39d9c6b39272f2d6a47b1dc454` (2027-01-01)
- 모델 배포: https://huggingface.co/TelegramMessenger/TinyASR
- 라이선스: **Apache License 2.0** — tinyasr 는 `models/` 의 모델 파일까지 Apache-2.0 이다(원본 README "License" 절).
  전문은 `wasm/LICENSE-tinyasr.txt` 에 그대로 포함했다.
- 모델 학습 데이터: 주로 YODAS v3 (ESPnet, CC BY 3.0). 음성 구간 검출(VAD)은 Silero VAD (MIT) 를 쓴다.

## 포함 파일

| 저장소 경로 | 원본 경로 | 크기 | sha256 |
|---|---|---:|---|
| `models/tinyasr/ko.tzf.gz` | `models/ko.tzf.gz` | 37,771,646 B | `90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0` |
| `models/tinyasr/silero_vad.onnx.gz` | `models/silero_vad.onnx.gz` | 1,936,861 B | `4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13` |
| `models/tinyasr/tinypar.tpar.gz` | `models/tinypar.tpar.gz` | 714,848 B | `e8b35212b43fd673de7fd86ced813fe44a2b126132a52b1c394d227e04917f4c` |
| `wasm/tinyasr.wasm` | `web/tinyasr.wasm` (단일 스레드 빌드) | 885,977 B | `feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7` |
| `wasm/tinyasr-relaxed.wasm` | `web/tinyasr-relaxed.wasm` (relaxed SIMD) | 881,201 B | `02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d` |
| `wasm/LICENSE-tinyasr.txt` | `LICENSE` | 11,358 B | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` |

합계(내려받는 gz 3종) 40,423,355 B = **38.55 MiB**.

## 쓰는 방식

- 단일 스레드 `tinyasr.wasm`(relaxed SIMD 지원 기기는 `tinyasr-relaxed.wasm`)만 쓴다.
  GitHub Pages 는 COOP/COEP 헤더를 못 보내 `SharedArrayBuffer` 가 없으므로 멀티스레드 빌드는 쓰지 않는다.
- 모델은 **사용자가 미리보기 버튼을 처음 누를 때만** 받아 `CacheStorage("hemory-tinyasr-v1")` 에 캐시한다.
- 오디오·전사문은 기기 밖으로 나가지 않는다(디코딩 → WASM → 화면 표시).
