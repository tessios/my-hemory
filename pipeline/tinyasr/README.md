# TinyASR 초안 전사용 자산 (`--fast-draft`)

`hemory_pipeline.py --fast-draft <파일|폴더>` 가 쓰는 **선택** 자산입니다. 기본 전사 경로(`mlx-whisper medium`)
는 이 자산이 없어도 그대로 동작합니다.

- 원본: <https://github.com/dkaraush/tinyasr> (커밋 `388ffb2eb7d3ba39d9c6b39272f2d6a47b1dc454`) — **Apache-2.0**
- 모델: 같은 저장소 `models/ko.tzf.gz`(36.0 MiB) · `models/silero_vad.onnx.gz` · `models/tinypar.tpar.gz`
- CLI 소스: `cli/` (Rust, `tinyasr` 라이브러리 C API 를 부르는 1.97 MB 바이너리, 16 kHz 모노 WAV 입력)
- 라이선스 고지 전문: 저장소 루트의 `wasm/LICENSE-tinyasr.txt`, `models/tinyasr/NOTICE.md`

## 설치 위치 (기본값)

```
~/hemory-pipeline/tinyasr/
  tinyasr_cli
  models/ko.tzf
  models/silero_vad.onnx
  models/tinypar.tpar
```

다른 경로면 `~/.config/hemory/config.json` 의 `tinyasr` 블록으로 바꿉니다(`hemory_config.example.json` 참고).

## macOS(Apple Silicon)에서 만들기

```sh
mkdir -p ~/hemory-pipeline/tinyasr && cd ~/hemory-pipeline/tinyasr
# 1) 모델 (gz 38.55 MiB 내려받아 풀기)
for f in ko.tzf.gz silero_vad.onnx.gz tinypar.tpar.gz; do
  curl -fsSL "https://raw.githubusercontent.com/dkaraush/tinyasr/388ffb2eb7d3ba39d9c6b39272f2d6a47b1dc454/models/$f" -o "$f"
  gzip -dc "$f" > "models/$(basename "$f" .gz)" 2>/dev/null || { mkdir -p models; gzip -dc "$f" > "models/$(basename "$f" .gz)"; }
  rm -f "$f"
done
# 2) 소스 + 빌드 (rustup 최소 설치)
curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
. "$HOME/.cargo/env"
git clone --depth 1 --filter=blob:none --no-checkout https://github.com/dkaraush/tinyasr.git repo
git -C repo sparse-checkout set src include && git -C repo checkout
mkdir -p build && cp -R cli build/cli && mv repo build/repo
(cd build/cli && cargo build --release)
cp build/cli/target/release/tinyasr_cli ./tinyasr_cli
# 3) 확인
./tinyasr_cli --asr models/ko.tzf --vad models/silero_vad.onnx --para models/tinypar.tpar \
  --audio sample16k.wav --lang ko --beam 4 --threads 4
```

(`cli/Cargo.toml` 은 `tinyasr = { path = "../repo" }` 를 봅니다 — 빌드 폴더에서 `cli/` 와 `repo/` 를 형제로 두세요.)

## 쓰는 법

```sh
cd ~/hemory-pipeline
.venv/bin/python hemory_pipeline.py --fast-draft ~/Downloads/20261215-1059_work_xxx.m4a
.venv/bin/python hemory_pipeline.py --fast-draft ~/some/audio-folder --out /tmp/drafts
.venv/bin/python hemory_pipeline.py --fast-draft a.m4a --hot SMR --hot API --hot WPS --hot-score 3.0
```

- 파일 모드 **beam=4 + tinypar(문단 분리)**. 오디오는 `faster_whisper.decode_audio` 로 16 kHz 모노로 푼다.
- 핫워드 `--hot` 은 용어마다 반복 지정, `--hot-score` 는 **3.0 이 상한**(초과하면 자동으로 3.0 으로 자르고 로그를 남김).
  실측(2027-01-01): score 6.0 이상에서 `ut ut ut…` 반복으로 출력이 붕괴.
- **비파괴**: 드라이브·inbox·전사 JSON 을 건드리지 않는다. `--out` 폴더를 주면 `<이름>.draft.txt` 로만 저장한다.

## 한계 (2027-01-01 실녹음 s1~s3 재검증)

조용한 다화자 녹음에서는 beam=4 파일 모드가 말 구간을 크게 누락한다(s1 누락률 41%·글자수 mlx 대비 50%,
s2 87%·28%, 회의 s3 26%·76%). 맑은 발화·낭독은 빠르고 쓸 만하지만(34~58× 실시간) **초안 참고용**이며,
최종 전사는 기존 `mlx-whisper medium` 경로가 담당한다.
