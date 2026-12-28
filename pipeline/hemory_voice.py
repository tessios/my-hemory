#!/usr/bin/env python3
"""
Hemory 개인용 — 목소리 색인(voiceprint)으로 화자 자동 구분·이름 붙이기
====================================================================

David님 지시(2026-11-29): "화자를 지정하면 비슷한 목소리는 색인돼서 다음부터 자동으로 들어가야지"

하는 일
  1) 전사 직후: faster-whisper 세그먼트마다 오디오 구간의 화자 임베딩을 뽑아 **클러스터링**한다.
     → '화자 미확인' 대신 `화자 1`, `화자 2` … 로 자동 구분.
  2) 목소리 색인(`voiceprints.json`)과 코사인 유사도로 비교해, 임계값 이상이면
     **실제 이름(김윤찬·서진 등)을 자동으로 붙인다.**
  3) 앱에서 이름을 붙인 기록의 `speaker_assignments`(이름 + start~end 구간)를 읽어
     그 구간의 임베딩으로 색인을 **갱신**한다(이름을 한 문장만 붙여도 학습된다).

임베딩 방법
  · 기본 `resemblyzer` — d-vector 계열(256차원). pip install resemblyzer (torch 포함, 1회 설치).
  · 없으면 `mfcc` 폴백 — 의존성 없이 numpy 만으로 만든 저차원 음색 특징.
    폴백은 **같은 녹음 안의 구분(클러스터링)** 에만 쓰고, 다른 녹음과의 이름 매칭에는 쓰지 않는다
    (방법이 다르면 벡터 공간이 달라 비교가 무의미하다).
  · 색인 파일에는 `method` 를 함께 저장하고, 같은 method 의 색인끼리만 비교한다.

색인 파일
  `<루트>/_state/voiceprints.json`
  {
    "method": "resemblyzer",
    "updated_at": "...",
    "people": {
      "김윤찬": {"vec": [0.1, ...], "n": 37, "updated_at": "…", "sources": ["20261126-1143_work_…"]}
    }
  }

손으로 돌려 보기
  python3 hemory_voice.py --config ~/.config/hemory/config.json --harvest   # 앱 지정으로 색인 갱신
  python3 hemory_voice.py --self-test                                       # numpy 만으로 로직 검사
"""
from __future__ import annotations

import datetime as dt
import json
import math
import sys
from pathlib import Path

import numpy as np

SAMPLE_RATE = 16000
VOICEPRINT_FILE = "voiceprints.json"          # v1.8.5 이전 단일 파일(읽기만)
VOICEPRINT_STATUS_FILE = "voiceprint_status.json"  # 앱 표시용 경량 현황(벡터 없음, v1.9.5)


def VOICEPRINT_FILE_BY_METHOD(method: str) -> str:
    """방법별 색인 파일 — sherpa 색인과 mfcc 색인이 서로를 덮어쓰지 않게."""
    return f"voiceprints.{(method or 'auto')}.json"

# ── 이름 매칭 기본값 ────────────────────────────────────────────────
#   맥 실측(CAM++ 192차원, 2026-11-29): 한 사람의 10초 창끼리 0.51~0.88(평균 0.69),
#   다른 녹음(같은 사람·다른 상황) 0.45~0.69. 다른 사람은 보통 0.2~0.45 로 갈린다.
#   · 같은 녹음 안 클러스터링은 0.50 — 같은 사람을 쪼개지 않으면서 다른 사람은 나눈다.
#   · 이름 자동 부여는 0.62 — 잘못 붙는 것보다 안 붙는 편이 낫다(앱에서 고칠 수 있으므로).
MATCH_THRESHOLD = 0.60       # 클러스터 '중심' 단위 — 2026-11-30 실측: 같은 사람 다른 녹음 0.56~0.63(혼자 메모 0.81),
                             #   다른 사람 0.33~0.55. 0.68 은 같은 사람도 놓쳐 0.60 으로 낮췄다(여유는 MATCH_MARGIN 이 맡는다)
MATCH_MARGIN = 0.08          # 1등과 2등(또는 비교군)의 차이가 이보다 작으면 붙이지 않는다
MIN_NAME_SEC = 15.0          # 이름을 붙이려면 그 화자의 말소리가 이만큼은 있어야 한다
MIN_INDEX_RECORDS = 2        # 색인 자격: 서로 다른 기록 2개 이상
MIN_INDEX_SEC = 30.0         # 색인 자격: 합계 30초 이상
COHORT_MAX = 50              # 비교군(이름 없는 과거 클러스터 중심) 보관 수
CLUSTER_THRESHOLD = 0.50     # 같은 녹음 안에서 같은 화자로 묶는 기준
MIN_SPAN_SEC = 1.0           # 너무 짧은 문장은 임베딩이 불안정 → 클러스터링에서 제외

# ── 화자 수 정리(v1.8.8) ─────────────────────────────────────────────
#   회의 녹음은 2~6초짜리 짧은 문장이 많아 CAM++ 임베딩이 흔들린다. 그 결과 그리디 클러스터링이
#   117문장을 84조각으로 쪼개 '화자 84명'처럼 보이는 일이 있었다(2026-11-30 실측).
#   조각을 유사도 없이 큰 화자에 합치면 사람이 섞이므로(순도 0.905 → 0.571),
#   **말을 많이 한 핵심 k명만 화자로 남기고 나머지는 '화자 미확인'으로 둔다.**
MAX_CORE_SPEAKERS = 4        # 한 녹음에서 화자로 세울 최대 인원
CORE_MIN_SEC = 6.0           # 핵심 화자 자격: 이만큼은 말해야 한다
CORE_MIN_SEGMENTS = 2        # 한 문장짜리 파편은 화자로 세우지 않는다
CORE_MIN_SHARE = 0.03        # 전체 말소리의 3% 이상
SPLIT_MIN_MEMBERS = 4        # 섞임 검사: 문장이 이만큼 모인 클러스터만 들여다본다
SPLIT_COHESION = 0.70        # 클러스터 안 평균 코사인이 이보다 낮으면 한 사람으로 보기 어렵다(→ 2-means 로 쪼갠다)
UNKNOWN_SPEAKER = ""         # 화자 미확인 — 앱이 이 빈 라벨을 '화자 미확인'으로 보여 준다
MIN_LEARN_SEC = 2.0          # 학습(색인 갱신)에 쓰는 최소 구간
MIN_LEARN_TOTAL_SEC = 10.0   # 기록 하나가 색인에 기여하려면 그 이름으로 이만큼은 말했어야 한다
MIN_LEARN_COS = 0.30         # 한 이름의 구간들 중 그 이름 평균과 이보다 덜 닮은 구간은 뺀다
                             #   (라벨 하나에 두 사람이 섞인 클러스터에 이름을 붙였을 때 오염 방지 — 클로드 검토)
MAX_ASSIGNMENTS = 400


# ── 오디오 읽기/구간 자르기 ────────────────────────────────────────
def load_wav(path: str | Path, sr: int = SAMPLE_RATE) -> np.ndarray:
    """오디오 파일 → 16kHz mono float32. PyAV(faster-whisper 의존성) 우선, 없으면 librosa."""
    try:
        import av  # type: ignore
        with av.open(str(path)) as container:
            stream = next((s for s in container.streams if s.type == "audio"), None)
            if stream is None:
                return np.zeros(0, dtype=np.float32)
            resampler = av.AudioResampler(format="flt", layout="mono", rate=sr)
            chunks = []
            for frame in container.decode(stream):
                for out in resampler.resample(frame):
                    chunks.append(np.asarray(out.to_ndarray(), dtype=np.float32).reshape(-1))
            for out in resampler.resample(None):
                chunks.append(np.asarray(out.to_ndarray(), dtype=np.float32).reshape(-1))
        return np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)
    except Exception:
        pass
    try:
        import librosa  # type: ignore
        wav, _ = librosa.load(str(path), sr=sr, mono=True)
        return np.asarray(wav, dtype=np.float32)
    except Exception as e:  # noqa: BLE001
        raise RuntimeError(f"오디오를 읽지 못했습니다: {path} ({e})") from e


def slice_span(wav: np.ndarray, start: float, end: float | None, sr: int = SAMPLE_RATE) -> np.ndarray:
    a = max(0, int(float(start or 0) * sr))
    b = int(float(end) * sr) if end is not None else min(len(wav), a + 10 * sr)
    b = min(len(wav), max(a + int(0.2 * sr), b))
    return wav[a:b]


# ── 임베딩 ────────────────────────────────────────────────────────
def l2(v: np.ndarray) -> np.ndarray:
    n = float(np.linalg.norm(v))
    return v / n if n > 1e-9 else v


def cosine(a, b) -> float:
    a = np.asarray(a, dtype=np.float32)
    b = np.asarray(b, dtype=np.float32)
    if a.size == 0 or b.size == 0 or a.size != b.size:
        return -1.0
    d = float(np.linalg.norm(a) * np.linalg.norm(b))
    return float(np.dot(a, b) / d) if d > 1e-9 else -1.0


def _mel_filterbank(n_mels=40, n_fft=512, sr=SAMPLE_RATE) -> np.ndarray:
    def hz2mel(f):
        return 2595.0 * math.log10(1.0 + f / 700.0)

    def mel2hz(m):
        return 700.0 * (10 ** (m / 2595.0) - 1.0)

    mels = np.linspace(hz2mel(50), hz2mel(sr / 2), n_mels + 2)
    hz = np.array([mel2hz(m) for m in mels])
    bins = np.floor((n_fft + 1) * hz / sr).astype(int)
    fb = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for i in range(n_mels):
        l, c, r = bins[i], bins[i + 1], bins[i + 2]
        if c == l:
            c = l + 1
        if r == c:
            r = c + 1
        for k in range(l, min(c, fb.shape[1])):
            fb[i, k] = (k - l) / max(1, c - l)
        for k in range(c, min(r, fb.shape[1])):
            fb[i, k] = (r - k) / max(1, r - c)
    return fb


_FB = None


def mfcc_embedding(wav: np.ndarray, sr: int = SAMPLE_RATE) -> np.ndarray:
    """의존성 없는 폴백 — MFCC 평균/표준편차(40차원). numpy 만 쓴다."""
    global _FB
    if wav.size == 0:
        return np.zeros(0, dtype=np.float32)
    if _FB is None:
        _FB = _mel_filterbank()
    n_fft, hop = 512, 160
    if wav.size < n_fft:
        wav = np.pad(wav, (0, n_fft - wav.size))
    frames = 1 + (wav.size - n_fft) // hop
    frames = min(frames, 4000)                       # 긴 구간은 앞부분만(계산량 제한)
    idx = np.arange(n_fft)[None, :] + hop * np.arange(frames)[:, None]
    win = np.hamming(n_fft).astype(np.float32)
    spec = np.abs(np.fft.rfft(wav[idx] * win, n=n_fft)) ** 2
    mel = np.log(np.maximum(spec @ _FB.T, 1e-10))
    # DCT-II (직접)
    n = mel.shape[1]
    k = np.arange(20)[:, None]
    dct = np.cos(np.pi * k * (2 * np.arange(n)[None, :] + 1) / (2 * n)) * math.sqrt(2.0 / n)
    ceps = mel @ dct.T
    feat = np.concatenate([ceps.mean(axis=0), ceps.std(axis=0)])
    return l2(feat.astype(np.float32))


VOICE_MODEL_NAME = "3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"
VOICE_MODEL_URL = ("https://github.com/k2-fsa/sherpa-onnx/releases/download/"
                   "speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx")


def default_model_dir() -> Path:
    return Path(__file__).resolve().parent / "models"


class Embedder:
    """sherpa-onnx(CAM++ 화자 임베딩) 우선 → resemblyzer(d-vector) → MFCC 폴백.

    모델은 프레임워크와 무관한 ONNX 라서 애플 실리콘·Python 3.14 에서도 그대로 돈다.
    (torch/resemblyzer 는 3.14 휠이 없어 설치가 막힐 수 있다 — 2026-11-29 맥 실측.)
    """

    def __init__(self, method: str | None = None, model: str | None = None):
        self.method = method or "auto"
        self._enc = None
        self._ext = None
        self.model_path = Path(model) if model else default_model_dir() / VOICE_MODEL_NAME
        if self.method in ("auto", "sherpa"):
            if self._try_sherpa():
                self.method = "sherpa"
            elif self.method == "sherpa":
                raise RuntimeError(f"sherpa-onnx 임베딩을 열지 못했습니다: {self.model_path}")
        if self.method in ("auto", "resemblyzer"):
            try:
                from resemblyzer import VoiceEncoder  # type: ignore
                self._enc = VoiceEncoder("cpu")
                self.method = "resemblyzer"
            except Exception:
                if self.method == "resemblyzer":
                    raise
                self.method = "mfcc"

    def _try_sherpa(self) -> bool:
        if not self.model_path.exists():
            return False
        try:
            import sherpa_onnx  # type: ignore
            cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(self.model_path))
            self._ext = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
            # 실제로 한 번 돌려 봐야 한다 — 2.0.x 는 compute(), 1.x 는 compute_embedding() 이다.
            probe = self._sherpa_embed(np.sin(np.arange(SAMPLE_RATE) * 0.05).astype(np.float32) * 0.3)
            if probe.size == 0:
                self._ext = None
                return False
            return True
        except Exception:
            self._ext = None
            return False

    def _sherpa_embed(self, wav: np.ndarray) -> np.ndarray:
        """sherpa-onnx 화자 임베딩(버전별 API 차이 흡수)."""
        if self._ext is None:
            return np.zeros(0, dtype=np.float32)
        try:
            stream = self._ext.create_stream()
            stream.accept_waveform(SAMPLE_RATE, np.ascontiguousarray(wav, dtype=np.float32))
            stream.input_finished()
            fn = getattr(self._ext, "compute", None) or getattr(self._ext, "compute_embedding", None)
            if fn is None:
                return np.zeros(0, dtype=np.float32)
            v = np.asarray(fn(stream), dtype=np.float32)
            return l2(v) if v.size else np.zeros(0, dtype=np.float32)
        except Exception:
            return np.zeros(0, dtype=np.float32)

    @property
    def name(self) -> str:
        return self.method

    def embed(self, wav: np.ndarray) -> np.ndarray:
        if wav.size < int(0.3 * SAMPLE_RATE):
            return np.zeros(0, dtype=np.float32)
        if self._ext is not None:
            # v1.8.5: 주 방법(sherpa)이 실패하면 빈 벡터를 돌려준다 — MFCC(40차원)로 조용히
            # 대체하면 192차원 색인과 섞여 학습 전체가 깨진다(클로드 검토 B8).
            return self._sherpa_embed(wav)
        if self._enc is not None:
            try:
                from resemblyzer import preprocess_wav  # type: ignore
                w = preprocess_wav(wav, source_sr=SAMPLE_RATE)
                v = np.asarray(self._enc.embed_utterance(w), dtype=np.float32)
                return l2(v)
            except Exception:
                return np.zeros(0, dtype=np.float32)   # 방법을 섞지 않는다
        return mfcc_embedding(wav)


# ── 녹음 정규화 — 같은 방·같은 폰에서 공통으로 남는 채널 성분을 걷어낸다
def center_vectors(vectors: list[np.ndarray]) -> list[np.ndarray]:
    good = [i for i, v in enumerate(vectors) if v is not None and np.size(v)]
    if len(good) < 3:
        return [l2(v) if np.size(v) else v for v in vectors]
    M = np.array([vectors[i] for i in good], dtype=np.float32)
    mean = M.mean(axis=0)
    out = []
    for v in vectors:
        if v is None or not np.size(v):
            out.append(np.zeros(0, dtype=np.float32))
        else:
            out.append(l2(v - mean))
    return out


# ── 클러스터링 (같은 녹음 안에서 화자 나누기) ────────────────────────
def cluster_embeddings(vectors: list[np.ndarray], threshold: float = CLUSTER_THRESHOLD) -> list[int]:
    """그리디 중심 클러스터링 — 반환: 각 벡터의 클러스터 번호(0부터, 등장 순).

    짧은 문장(빈 벡터)은 -1 을 돌려주고, 부르는 쪽이 '앞 문장 화자' 또는 '미확인'으로 처리한다.
    """
    labels: list[int] = []
    centroids: list[np.ndarray] = []
    counts: list[int] = []
    for v in vectors:
        if v is None or np.size(v) == 0:
            labels.append(-1)
            continue
        best, best_sim = -1, -1.0
        for i, c in enumerate(centroids):
            sim = cosine(v, c)
            if sim > best_sim:
                best, best_sim = i, sim
        if best >= 0 and best_sim >= threshold:
            counts[best] += 1
            centroids[best] = l2((centroids[best] * (counts[best] - 1) + v) / counts[best])
            labels.append(best)
        else:
            centroids.append(l2(np.asarray(v, dtype=np.float32)))
            counts.append(1)
            labels.append(len(centroids) - 1)
    return labels


def pick_core_speakers(sec_by_cluster: dict[int, float], n_by_cluster: dict[int, int],
                       must: set[int] | None = None, max_core: int = MAX_CORE_SPEAKERS,
                       min_sec: float = CORE_MIN_SEC, min_segments: int = CORE_MIN_SEGMENTS,
                       min_share: float = CORE_MIN_SHARE) -> set[int]:
    """화자로 남길 '핵심 k명'을 고른다 — 나머지 조각은 '화자 미확인'이 된다(v1.8.8).

    · `must`(목소리 색인으로 이름이 확인된 화자)는 언제나 남긴다.
    · 말한 시간이 max(CORE_MIN_SEC, 전체의 min_share) 이상이고 문장이 min_segments 이상인
      화자만, 많이 말한 순서로 max_core 명까지.
    · 아무도 기준을 못 넘으면 가장 큰 화자 하나만 남긴다(전부 미확인은 도움이 안 된다).

    조각을 큰 화자에 유사도 없이 합치던 예전 방식(merge_small_clusters)은 2명짜리 회의를
    3덩어리로 합치면서 순도를 0.905 → 0.571 로 떨어뜨렸다(2026-11-30 실측). 합치는 대신
    '미확인'으로 두면 남긴 화자의 순도는 그대로 유지된다.
    """
    if not sec_by_cluster:
        return set()
    must = set(must or ())
    total = sum(sec_by_cluster.values()) or 1.0
    ranked = sorted(sec_by_cluster, key=lambda k: (-sec_by_cluster[k], -n_by_cluster.get(k, 0)))
    core = [k for k in ranked if k in must]
    for k in ranked:
        if k in core:
            continue
        if len(core) >= max_core:
            break
        if sec_by_cluster[k] >= max(min_sec, min_share * total) and n_by_cluster.get(k, 0) >= min_segments:
            core.append(k)
    if not core and ranked and n_by_cluster.get(ranked[0], 0) >= min_segments:
        core = [ranked[0]]
    return set(core)


def cluster_centroids(vectors: list[np.ndarray], labels: list[int]) -> dict[int, np.ndarray]:
    out: dict[int, list[np.ndarray]] = {}
    for v, lab in zip(vectors, labels):
        if lab < 0 or np.size(v) == 0:
            continue
        out.setdefault(lab, []).append(np.asarray(v, dtype=np.float32))
    return {k: l2(np.mean(vs, axis=0)) for k, vs in out.items()}


def cluster_cohesion(vectors: list[np.ndarray]) -> float:
    """클러스터 안 문장끼리의 평균 코사인 — 높을수록 '한 사람'으로 믿을 만하다."""
    good = [np.asarray(v, dtype=np.float32) for v in vectors if np.size(v)]
    if len(good) < 2:
        return 1.0
    sims = [cosine(good[i], good[j]) for i in range(len(good)) for j in range(i + 1, len(good))]
    return float(np.mean(sims)) if sims else 1.0


def _two_means(vectors: list[np.ndarray], iters: int = 20) -> list[int]:
    """2-means(유클리드) — 가장 먼 두 문장에서 시작해 결정적으로 나는 분할."""
    X = np.array([np.asarray(v, dtype=np.float32) for v in vectors])
    n = len(X)
    if n < 2:
        return [0] * n
    d = ((X[:, None, :] - X[None, :, :]) ** 2).sum(axis=2)
    i, j = np.unravel_index(int(np.argmax(d)), d.shape)
    C = np.stack([X[i], X[j]])
    lab = np.zeros(n, dtype=int)
    for _ in range(iters):
        lab = ((X[:, None, :] - C[None, :, :]) ** 2).sum(axis=2).argmin(axis=1)
        for k in (0, 1):
            if (lab == k).any():
                C[k] = X[lab == k].mean(axis=0)
    return [int(x) for x in lab]


def split_mixed_clusters(vectors: list[np.ndarray], labels: list[int],
                         min_members: int = SPLIT_MIN_MEMBERS,
                         max_cohesion: float = SPLIT_COHESION) -> list[int]:
    """그리디 클러스터링은 뒤에 온 문장을 기존 중심으로 흡수해 두 사람을 한 덩어리로
    만들 수 있다(2026-11-30 실측: 4명이 섞인 6문장 클러스터). 문장이 충분히 모였는데
    안쪽 응집도가 낮으면 2-means 로 한 번 쪼개 본다 — 라벨이 붙은 문장의 순도를 지키는 쪽.

    맥 실측(17:52, 정답 2명): 쪼개지 않으면 상위 화자 순도 0.722, 쪼개면 0.923.
    """
    groups: dict[int, list[int]] = {}
    for pos, lab in enumerate(labels):
        if lab >= 0:
            groups.setdefault(lab, []).append(pos)
    out = list(labels)
    next_lab = (max(groups) + 1) if groups else 0
    for lab, members in groups.items():
        if len(members) < min_members:
            continue
        if cluster_cohesion([vectors[p] for p in members]) >= max_cohesion:
            continue
        sub = _two_means([vectors[p] for p in members])
        if len(set(sub)) < 2:
            continue
        halves = {k: [members[q] for q in range(len(members)) if sub[q] == k] for k in (0, 1)}
        if not all(halves.values()):
            continue
        for p in halves[0]:
            out[p] = lab
        for p in halves[1]:
            out[p] = next_lab
        next_lab += 1
    order: dict[int, int] = {}
    for lab in out:
        if lab >= 0 and lab not in order:
            order[lab] = len(order)
    return [order.get(lab, -1) if lab >= 0 else -1 for lab in out]


# ── 목소리 색인 ──────────────────────────────────────────────────
def empty_voiceprints(method: str) -> dict:
    return {"schema": "hemory.voiceprints.v1", "method": method, "updated_at": None, "people": {}}


def upsert_sample(vp: dict, name: str, base: str, vecs: list[np.ndarray], sec: float = 0.0) -> dict:
    """(이름, 기록) 단위 표본을 덮어쓴다 — 같은 기록을 여러 번 학습해도 결과가 같다(멱등).

    EMA 와 달리 잘못 붙인 이름을 지우면(키 삭제) 색인에서 그대로 빠진다.
    """
    name = norm_name(name)
    if not name or not base or not vecs:
        return vp
    good = [np.asarray(v, dtype=np.float32) for v in vecs if v is not None and np.size(v)]
    if not good:
        return vp
    vec = l2(np.mean(good, axis=0))
    people = vp.setdefault("people", {})
    rec = people.setdefault(name, {"samples": {}})
    rec.setdefault("samples", {})[base] = {
        "v": [round(float(x), 6) for x in vec],
        "sec": round(float(sec), 1),
        "at": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
    }
    rec["updated_at"] = rec["samples"][base]["at"]
    vp["updated_at"] = rec["updated_at"]
    return vp


def drop_sample(vp: dict, base: str) -> int:
    """기록이 지워지거나 이름을 고쳤을 때 그 기록의 표본을 모두 뺀다."""
    n = 0
    for rec in (vp.get("people") or {}).values():
        if base in (rec.get("samples") or {}):
            rec["samples"].pop(base, None)
            n += 1
    return n


def prototype(rec: dict, k: int = 20, keep: float = 0.5) -> np.ndarray | None:
    """최근 k개 표본 → 평균 방향에서 많이 벗어난 표본 제외 → 길이 가중 평균(단위 벡터)."""
    samples = list((rec.get("samples") or {}).values())[-k:]
    if not samples:
        return None
    V = np.array([np.asarray(s["v"], dtype=np.float32) for s in samples])
    if V.size == 0:
        return None
    w = np.array([min(float(s.get("sec") or 1.0), 60.0) for s in samples], dtype=np.float32)
    c = l2(V.mean(axis=0))
    m = (V @ c) >= keep
    if m.sum() == 0:
        return None
    return l2((V[m] * w[m, None]).sum(axis=0))


def index_ready(rec: dict) -> bool:
    """자동 이름 후보 자격 — 서로 다른 기록 2개 이상, 합계 30초 이상."""
    samples = rec.get("samples") or {}
    return len(samples) >= MIN_INDEX_RECORDS and sum(float(s.get("sec") or 0) for s in samples.values()) >= MIN_INDEX_SEC


def voiceprint_status(vp: dict) -> dict:
    """앱 인물 화면에 보여 줄 경량 현황 — 성문 벡터(v)는 절대 넣지 않는다(v1.9.5).

    자동 호명 기준: 한 녹음에서 그 이름으로 **10초 이상**(MIN_LEARN_TOTAL_SEC) 말해
    표본으로 등록되고, **서로 다른 녹음 2개·합계 30초 이상**(MIN_INDEX_RECORDS·MIN_INDEX_SEC).
    아직 못 채운 사람의 부족분을 숫자로 남겨, 사용자가 녹음 하나만 더 지정하면 끝낼 수 있게 한다.
    """
    people_out = {}
    for name, rec in (vp.get("people") or {}).items():
        samples = (rec or {}).get("samples") or {}
        secs = []
        for s in samples.values():
            try:
                secs.append(max(0.0, float((s or {}).get("sec") or 0)))
            except Exception:
                secs.append(0.0)
        raw_total = sum(secs)
        total = round(raw_total, 1)
        longest = round(max(secs, default=0.0), 1)
        n = len(secs)
        qualified = sum(1 for x in secs if x >= MIN_LEARN_TOTAL_SEC)
        need_records = max(0, MIN_INDEX_RECORDS - n)
        need_raw = max(0.0, MIN_INDEX_SEC - raw_total)
        need_sec = round(need_raw, 1)
        if need_raw > 0 and need_sec <= 0:
            need_sec = 0.1                      # 원합 29.96초 같은 경계에서 '30.0/30 · 부족' 모순을 막는다
        ready = index_ready(rec)
        missing = []
        if not ready:
            if need_records > 0:
                missing.append(f"녹음 {need_records}개 더")
            if need_sec > 0:
                missing.append(f"{need_sec:g}초 더")
            if longest < MIN_LEARN_TOTAL_SEC:
                missing.append(f"한 녹음에서 {MIN_LEARN_TOTAL_SEC:g}초 이상")
        people_out[name] = {
            "ready": bool(ready),
            "records": n,
            "qualified_records": qualified,
            "total_sec": total,
            "longest_sec": longest,
            "need_records": need_records,
            "need_sec": need_sec,
            "missing": missing,
            "updated_at": rec.get("updated_at"),
        }
    return {
        "schema": "hemory.voiceprint_status.v1",
        "method": vp.get("method") or "",
        "updated_at": vp.get("updated_at"),
        "criteria": {
            "record_min_sec": MIN_LEARN_TOTAL_SEC,
            "records": MIN_INDEX_RECORDS,
            "total_sec": MIN_INDEX_SEC,
            "match_min_sec": MIN_NAME_SEC,
        },
        "people": people_out,
    }


def norm_name(s: str) -> str:
    """이름 표기 통일 — NFC + 가운데 연속 공백 하나(앱 normName 과 같은 규칙)."""
    try:
        import unicodedata
        t = " ".join(str(s or "").split())
        return unicodedata.normalize("NFC", t)
    except Exception:
        return " ".join(str(s or "").split())


def update_voiceprint(vp: dict, name: str, vecs: list[np.ndarray], sources: list[str] | None = None,
                      alpha: float = 0.35) -> dict:
    """이름 하나의 색인을 갱신 — 기존 벡터와 새 벡터를 가중 평균(새 것 35%)."""
    name = str(name or "").strip()
    if not name or not vecs:
        return vp
    good = [np.asarray(v, dtype=np.float32) for v in vecs if v is not None and np.size(v)]
    if not good:
        return vp
    new = l2(np.mean(good, axis=0))
    people = vp.setdefault("people", {})
    cur = people.get(name)
    if cur and cur.get("vec") and len(cur["vec"]) == len(new):
        old = np.asarray(cur["vec"], dtype=np.float32)
        merged = l2(old * (1 - alpha) + new * alpha)
        n = int(cur.get("n", 1)) + len(good)
    else:
        merged, n = new, len(good)
    src = list(dict.fromkeys((cur or {}).get("sources", []) + list(sources or [])))[-12:]
    people[name] = {"vec": [round(float(x), 6) for x in merged], "n": n,
                    "updated_at": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
                    "sources": src}
    vp["updated_at"] = people[name]["updated_at"]
    return vp


def match_names(centroids: dict[int, np.ndarray], vp: dict, threshold: float = MATCH_THRESHOLD,
                margin: float = MATCH_MARGIN, sec_by_cluster: dict[int, float] | None = None,
                cohort: list[np.ndarray] | None = None) -> dict[int, tuple[str, float]]:
    """클러스터 중심 → (이름, 유사도). 한 녹음 안에서 이름은 1:1, 애매하면 붙이지 않는다.

    · 색인 자격(기록 2개·30초)을 못 채운 이름은 후보에서 뺀다.
    · 2등(다른 이름)과 '비교군'(이름 없는 과거 클러스터)보다 margin 이상 앞서야 한다.
      색인에 사람이 한 명뿐일 때 margin 이 무의미해지는 구멍을 비교군이 막는다.
    · 그 화자의 말소리가 MIN_NAME_SEC 미만이면 붙이지 않는다.
    """
    out: dict[int, tuple[str, float]] = {}
    people = (vp or {}).get("people") or {}
    protos = {}
    for name, rec in people.items():
        if not index_ready(rec):
            continue
        v = prototype(rec)
        if v is not None:
            protos[name] = v
    if not protos:
        return out
    sec_by_cluster = sec_by_cluster or {}
    cand = []
    for lab, c in centroids.items():
        for name, pv in protos.items():
            if len(pv) != len(c):
                continue
            cand.append((cosine(c, pv), lab, name))
    cand.sort(reverse=True)
    used_c, used_n = set(), set()
    for score, lab, name in cand:
        if lab in used_c or name in used_n:
            continue
        if score < threshold:
            continue
        if sec_by_cluster and sec_by_cluster.get(lab, 0.0) < MIN_NAME_SEC:
            continue
        rivals = [cosine(centroids[lab], pv) for nm, pv in protos.items() if nm != name]
        rivals += [cosine(centroids[lab], q) for q in (cohort or [])]
        second = max(rivals) if rivals else -1.0
        if score - second < margin:
            continue
        out[lab] = (name, round(score, 4))
        used_c.add(lab)
        used_n.add(name)
    return out


def label_for_cluster(cluster: int) -> str:
    return f"화자 {cluster + 1}"


# ── 색인 저장/불러오기 (백엔드 공통) ───────────────────────────────
def _state_folder(be):
    return be.folder("_state")


def load_voiceprints(be, method: str) -> dict:
    """방법별 색인 파일을 읽는다(v1.8.5). 예전 단일 파일(voiceprints.json)도 같은 방법이면 읽어 온다."""
    folder = _state_folder(be)
    try:
        items = {it.get("name"): it for it in be.list_json(folder)}
    except Exception:
        items = {}
    for fname in (VOICEPRINT_FILE_BY_METHOD(method), VOICEPRINT_FILE):
        item = items.get(fname)
        if not item:
            continue
        try:
            vp = json.loads(be.read_bytes(item).decode("utf-8"))
        except Exception:
            continue
        if vp.get("method") and vp["method"] != method:
            continue                                    # 다른 방법의 색인과는 비교하지 않는다
        return vp
    return empty_voiceprints(method)


def save_voiceprints(be, vp: dict) -> None:
    """방법별 파일로 저장한다. MFCC 는 같은 녹음 안 클러스터링 전용이라 색인으로 저장하지 않는다
    (저장하면 sherpa 색인을 빈 mfcc 색인으로 덮어쓸 수 있었다 — 클로드 검토 B9)."""
    method = (vp or {}).get("method") or ""
    if not method or method == "mfcc":
        return
    folder = _state_folder(be)
    try:
        be.write_json(folder, VOICEPRINT_FILE_BY_METHOD(method), vp)
    except Exception:
        pass
    save_voiceprint_status(be, vp)


def save_voiceprint_status(be, vp: dict) -> bool:
    """앱이 읽을 경량 현황(벡터 없음)을 `_state/voiceprint_status.json`에 쓴다."""
    method = (vp or {}).get("method") or ""
    if not method or method == "mfcc":
        return False
    try:
        folder = _state_folder(be)
        be.write_json(folder, VOICEPRINT_STATUS_FILE, voiceprint_status(vp))
        return True
    except Exception:
        return False


# ── 앱 지정(speaker_assignments)으로 색인 학습 ────────────────────
def _parse_ts(s):
    """앱(UTC Z)과 파이프라인(+09:00) 시각 문자열을 모두 datetime 으로."""
    try:
        return dt.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except Exception:
        return None


def _seen_at(data: dict, vp: dict, base: str):
    """이 기록을 마지막으로 학습한 시각 — 색인 파일(learned)과 옛 기록 표시 중 최신."""
    vals = [_parse_ts(data.get("_voiceprint_learned_at")),
            _parse_ts((vp.get("learned") or {}).get(base))]
    vals = [v for v in vals if v is not None]
    return max(vals) if vals else None


def learn_from_assignments(be, cfg: dict, embedder: Embedder, vp: dict, limit: int = 12) -> int:
    """최근 JSON 들의 speaker_assignments 를 읽어 목소리 색인을 갱신한다. 반환: 학습한 기록 수."""
    from hemory_pipeline import list_month_folders, log   # 순환 import 회피

    if embedder.name == "mfcc":
        # MFCC 폴백은 같은 녹음 안 클러스터링 전용 — 다른 녹음과 비교할 수 없어 색인을 만들지 않는다
        return 0
    pairs = []                                   # (folder, json_item)
    try:
        for folder, _name in list_month_folders(be):
            for item in be.list_json(folder):
                pairs.append((folder, item))
    except Exception as e:  # noqa: BLE001
        log(f"  ! 색인 학습 폴더 확인 실패: {e}")
        return 0
    pairs.sort(key=lambda x: x[1].get("modifiedTime", ""), reverse=True)
    audios: dict[str, list] = {}
    learned = 0
    for folder, item in pairs[: max(limit * 4, 40)]:
        if learned >= limit:
            break
        try:
            data = json.loads(be.read_bytes(item).decode("utf-8"))
        except Exception:
            continue
        assigns = data.get("speaker_assignments") or []
        if not assigns:
            continue
        updated = str(data.get("speaker_assignments_updated_at") or "")
        base = item.get("name", "").rsplit(".", 1)[0]
        # v1.8.5: 문자열 비교 대신 시각으로 비교한다 — 앱은 UTC(Z), 파이프라인은 +09:00 이라
        # 문자열로는 9시간 안에 고친 이름이 다시 학습되지 않았다(클로드 검토 B4).
        up_dt = _parse_ts(updated)
        seen_dt = _seen_at(data, vp, base)
        if up_dt and seen_dt and seen_dt >= up_dt:
            continue
        # v2.0.0 — 화자 이름이 새로 확정된(성문 매칭 학습이 도는) 녹음은 유형(type)을 다시 평가한다.
        #   사용자가 직접 고정한 type_locked 는 reclassify_record_dict 가 건드리지 않는다.
        try:
            import hemory_pipeline as _hp
            new_type = _hp.reclassify_record_dict(data, cfg, apply=True)
            if new_type:
                be.write_json(folder, item.get("name") or f"{base}.json", data)
                log(f"  · 유형 재분류: {base} → [{new_type}] (화자 이름 확정)")
        except Exception as e:  # noqa: BLE001
            log(f"  · 유형 재분류 건너뜀 {base}: {e}")
        def _mark_seen():
            # 학습 완료 표시는 기록 JSON 이 아니라 색인 파일에 남긴다 — 학습이 사용자 이름을
            # 옛 JSON 으로 되돌리는 경합을 없앤다(클로드 검토 O3/B10).
            vp.setdefault("learned", {})[base] = updated or dt.datetime.now().astimezone().isoformat(timespec="seconds")
        if folder not in audios:
            try:
                audios[folder] = be.list_audio(folder)
            except Exception:
                audios[folder] = []
        audio = next((a for a in audios[folder] if a.get("name", "").rsplit(".", 1)[0] == base), None)
        if not audio:
            continue
        try:
            wav = load_wav_bytes(be, audio)
        except Exception:
            continue
        per_name: dict[str, list[np.ndarray]] = {}
        sec_by_name: dict[str, float] = {}
        for a in assigns[:MAX_ASSIGNMENTS]:
            try:
                span = slice_span(wav, a.get("start", 0), a.get("end"))
            except Exception:
                continue
            if span.size < MIN_LEARN_SEC * SAMPLE_RATE:      # 2초 미만은 학습 제외(클로드 검토)
                continue
            vec = embedder.embed(span)
            if vec.size:
                nm = norm_name(a.get("name"))
                per_name.setdefault(nm, []).append(vec)
                sec_by_name[nm] = sec_by_name.get(nm, 0.0) + span.size / SAMPLE_RATE
        if not per_name:
            _mark_seen()
            continue
        learned_any = False
        for name, vecs in per_name.items():
            if not name or sec_by_name.get(name, 0.0) < MIN_LEARN_TOTAL_SEC:   # 기록당 합계 10초
                continue
            sec = sec_by_name.get(name, 0.0)
            # 이름 하나의 구간 중 그 이름 평균과 너무 다른 구간은 뺀다(섞인 클러스터 오염 방지)
            if len(vecs) >= 3:
                m = l2(np.mean(vecs, axis=0))
                good = [v for v in vecs if cosine(v, m) >= MIN_LEARN_COS]
                if len(good) >= 2:
                    sec = sec * len(good) / len(vecs)
                    vecs = good
            upsert_sample(vp, name, base, vecs, sec)
            learned_any = True
        # 이름을 바꾸거나 지운 기록의 옛 표본은 지운다 — 고친 이름이 색인에 실제로 반영되게(클로드 검토 B7)
        keep = set(per_name) | {norm_name(v) for v in (data.get("speaker_names") or {}).values() if v}
        for person in list((vp.get("people") or {}).keys()):
            samples = (vp["people"][person].get("samples") or {})
            if base in samples and person not in keep:
                samples.pop(base, None)
                if not samples:
                    vp["people"].pop(person, None)
        _mark_seen()
        if not learned_any:
            continue
        learned += 1
    if learned:
        save_voiceprints(be, vp)
        log(f"  · 목소리 색인 갱신 {learned}건 · 사람 {(vp.get('people') or {}) and len(vp['people'])}명")
    else:
        save_voiceprint_status(be, vp)      # 표본 변화가 없어도 앱이 볼 현황은 최신으로
    return learned


def load_wav_bytes(be, item: dict) -> np.ndarray:
    import io
    import tempfile

    data = be.read_bytes(item)
    with tempfile.NamedTemporaryFile(suffix=Path(item.get("name", "a.m4a")).suffix, delete=True) as fh:
        fh.write(data)
        fh.flush()
        return load_wav(fh.name)


# ── 전사 결과에 화자 자동 배정 ────────────────────────────────────
SOLO_MEAN_COS = 0.62       # 평균을 빼기 전 벡터들의 평균 쌍별 코사인이 이보다 높으면 '혼자 말한 메모'로 본다
                           #   (혼자 메모는 평균을 빼면 화자 성분까지 지워져 문장마다 갈라진다 — 클로드 검토, 값은 실측 필요)


def _likely_multi(vectors: list[np.ndarray]) -> bool:
    """같은 녹음 안에 화자가 둘 이상인지 — 평균을 빼도 되는지 판단한다."""
    good = [v for v in vectors if v is not None and np.size(v)]
    if len(good) < 3:
        return False
    sel = [good[i] for i in np.linspace(0, len(good) - 1, min(len(good), 20)).astype(int)]
    sims = [cosine(sel[i], sel[j]) for i in range(len(sel)) for j in range(i + 1, len(sel))]
    return bool(sims) and float(np.mean(sims)) < SOLO_MEAN_COS


def _cohort_vectors(vp: dict) -> list[np.ndarray]:
    """이름 없는 과거 화자 중심(비교군)."""
    out = []
    for c in (vp.get("cohort") or []):
        v = c.get("v") if isinstance(c, dict) else c
        if v:
            out.append(np.asarray(v, dtype=np.float32))
    return out


def _remember_cohort(vp: dict, centroids: dict[int, np.ndarray], matched: dict) -> int:
    """이름이 붙지 않은 화자 중심을 비교군으로 쌓는다 — 색인에 사람이 하나뿐일 때
    margin 이 무의미해지는 것을 막는다(클로드 검토). 색인에 사람이 있을 때만 쌓는다."""
    if len((vp.get("people") or {})) != 1:
        return 0
    lst = vp.setdefault("cohort", [])
    added = 0
    for lab, c in centroids.items():
        if lab in matched or not np.size(c):
            continue
        lst.append({"v": [round(float(x), 6) for x in c],
                    "at": dt.datetime.now().astimezone().isoformat(timespec="seconds")})
        added += 1
    if len(lst) > COHORT_MAX:
        vp["cohort"] = lst[-COHORT_MAX:]
    return added


def assign_speakers(segs: list[dict], wav: np.ndarray, embedder: Embedder, vp: dict,
                    threshold: float = MATCH_THRESHOLD,
                    cluster_threshold: float = CLUSTER_THRESHOLD,
                    max_speakers: int = MAX_CORE_SPEAKERS) -> dict:
    """세그먼트 목록 → {speakers, speaker_names, segments(speaker 채움), clusters, matched}

    v1.8.8 — 말을 많이 한 핵심 화자 몇 명만 남기고 나머지 조각은 speaker=""(화자 미확인).
    """
    vecs, idxs = [], []
    for i, s in enumerate(segs):
        try:
            span = slice_span(wav, s.get("start", 0), s.get("end"))
        except Exception:
            span = np.zeros(0, dtype=np.float32)
        if span.size < MIN_SPAN_SEC * SAMPLE_RATE:
            vecs.append(np.zeros(0, dtype=np.float32))
            idxs.append(i)
            continue
        vecs.append(embedder.embed(span))
        idxs.append(i)
    # 혼자 말한 메모면 평균 빼기를 건너뛴다(빼면 화자 성분까지 지워져 과분할된다 — v1.8.5)
    multi = _likely_multi(vecs)
    cen = center_vectors(vecs) if multi else vecs
    labels = cluster_embeddings(cen, threshold=cluster_threshold)
    labels = split_mixed_clusters(cen, labels)        # 두 사람이 섞인 덩어리 한 번 쪼개기(순도 방어)
    centroids = cluster_centroids(vecs, labels)       # ★ 매칭은 색인 표본(평균을 빼지 않은 벡터)과 같은 공간에서
    sec_by_cluster: dict[int, float] = {}
    n_by_cluster: dict[int, int] = {}
    for i, lab in zip(idxs, labels):
        if lab < 0:
            continue
        seg = segs[i]
        try:
            d = max(0.0, float(seg.get("end", 0)) - float(seg.get("start", 0)))
        except Exception:
            d = 2.0
        sec_by_cluster[lab] = sec_by_cluster.get(lab, 0.0) + d
        n_by_cluster[lab] = n_by_cluster.get(lab, 0) + 1
    # 비교군은 색인에 사람이 한 명뿐일 때만 쓴다 — 둘 이상이면 margin 이 이름끼리 비교하므로
    #   같은 사람의 조각(cluster)들이 비교군으로 쌓여 진짜 이름을 막는 부작용이 있다(2026-11-30 실측).
    single = len((vp.get("people") or {})) == 1
    matched = match_names(centroids, vp, threshold=threshold, sec_by_cluster=sec_by_cluster,
                          cohort=_cohort_vectors(vp) if single else [])
    # ── 핵심 화자만 남긴다(v1.8.8) — 84조각 같은 과분할을 '화자 k명 + 미확인'으로 정리
    kept = pick_core_speakers(sec_by_cluster, n_by_cluster, must=set(matched),
                              max_core=max_speakers)
    order: dict[int, int] = {}                        # 등장 순 번호 — 화자 1, 화자 2 …
    for lab in labels:
        if lab >= 0 and lab in kept and lab not in order:
            order[lab] = len(order)
    kept_centroids = {lab: centroids[lab] for lab in order if lab in centroids}
    cohort_added = _remember_cohort(vp, kept_centroids, matched) if single else 0

    def _speaker(lab: int) -> str:
        if lab in matched:
            return matched[lab][0]
        return label_for_cluster(order[lab])

    first_lab = next((lab for lab in labels if lab in order), None)
    out_segs = []
    last_speaker: str | None = None
    for i, lab in zip(idxs, labels):
        s = dict(segs[i])
        if lab >= 0 and lab in order:
            s["speaker"] = _speaker(lab)
            last_speaker = s["speaker"]
        elif lab < 0:
            # 1초 미만 구간은 앞 화자를 이어받는다. 녹음 첫머리처럼 앞 화자가 없으면
            # 무조건 화자 1 이 아니라 뒤에 나오는 첫 화자를 쓴다(v1.8.5).
            s["speaker"] = last_speaker if last_speaker is not None else (_speaker(first_lab) if first_lab is not None else UNKNOWN_SPEAKER)
        else:
            s["speaker"] = UNKNOWN_SPEAKER            # 조각 클러스터 → 화자 미확인
        out_segs.append(s)
    speaker_list: list[str] = []
    for s in out_segs:
        if s["speaker"] and s["speaker"] not in speaker_list:
            speaker_list.append(s["speaker"])
    matched_by_label = {label_for_cluster(order[lab]): v for lab, v in matched.items() if lab in order}
    return {
        "segments": out_segs,
        "speakers": speaker_list,
        "speaker_names": {lab: v[0] for lab, v in matched_by_label.items()},
        "clusters": {label_for_cluster(order[k]): n_by_cluster[k] for k in order},
        "clusters_all": len(sec_by_cluster),
        "unknown_segments": sum(1 for s in out_segs if not s["speaker"]),
        "matched": {lab: v[0] for lab, v in matched_by_label.items()},
        "matched_score": {lab: v[1] for lab, v in matched_by_label.items()},
        "centroids": {label_for_cluster(order[k]): [round(float(x), 5) for x in c] for k, c in kept_centroids.items()},
        "method": embedder.name,
        "centered": bool(multi),
        "cohort_added": cohort_added,
    }


# ── 자체 검사(모델 없이) ─────────────────────────────────────────
def self_test() -> int:
    rng = np.random.default_rng(7)
    a = l2(rng.normal(size=16).astype(np.float32))
    b = l2(a + rng.normal(scale=0.15, size=16).astype(np.float32))   # 같은 목소리(잡음)
    c = l2(rng.normal(size=16).astype(np.float32))                    # 다른 목소리
    assert cosine(a, b) > cosine(a, c), "같은 목소리 유사도가 더 높아야 한다"
    labels = cluster_embeddings([a, b, c], threshold=0.6)
    assert labels[0] == labels[1] != labels[2], f"클러스터링 실패: {labels}"
    vp = empty_voiceprints("test")
    upsert_sample(vp, "김윤찬", "rec-1", [a, b], sec=30)
    upsert_sample(vp, "김윤찬", "rec-2", [a], sec=20)
    assert index_ready(vp["people"]["김윤찬"]), "색인 자격(기록 2개·30초)"
    m = match_names({0: a, 1: c}, vp, threshold=0.9, sec_by_cluster={0: 30, 1: 30})
    assert 0 in m and m[0][0] == "김윤찬", f"이름 매칭 실패: {m}"
    assert 1 not in m, "다른 목소리에 이름이 붙으면 안 된다"
    # 멱등: 같은 기록을 두 번 학습해도 표본은 하나
    upsert_sample(vp, "김윤찬", "rec-1", [a], sec=30)
    assert len(vp["people"]["김윤찬"]["samples"]) == 2
    drop_sample(vp, "rec-1")
    assert "rec-1" not in vp["people"]["김윤찬"]["samples"]
    # 화자 수 정리(v1.8.8) — 큰 화자 몇 명만 남기고 조각은 미확인
    core = pick_core_speakers({0: 60.0, 1: 30.0, 2: 4.0, 3: 2.0}, {0: 12, 1: 6, 2: 1, 3: 1})
    assert core == {0, 1}, f"큰 화자만 남겨야 한다: {core}"
    assert pick_core_speakers({0: 3.0, 1: 2.0}, {0: 1, 1: 1}) == set(), "한 문장짜리 파편은 화자로 세우지 않는다"
    assert pick_core_speakers({0: 40.0, 1: 5.0}, {0: 9, 1: 2}, must={1}) == {0, 1}, "이름이 붙은 화자는 남긴다"
    # 2명이 번갈아 말한 12문장 — 화자 2명, 미확인 없음 (임베딩은 가짜로 넣는다)
    class _SeqEmb:
        """구간마다 정해진 벡터를 돌려주는 가짜 임베더 — 클러스터링·화자 수 정리만 검사한다."""
        name = "test"

        def __init__(self, vs):
            self.vs, self.i = list(vs), 0

        def embed(self, wav):
            if wav.size == 0:
                return np.zeros(0, dtype=np.float32)
            v = self.vs[min(self.i, len(self.vs) - 1)]
            self.i += 1
            return v

    a1, b1 = l2(rng.normal(size=16).astype(np.float32)), l2(rng.normal(size=16).astype(np.float32))
    segs = [{"i": i, "start": i * 4.0, "end": i * 4.0 + 4.0, "text": "x"} for i in range(12)]
    wav = np.ones(int(SAMPLE_RATE * 4 * 12), dtype=np.float32) * 0.1
    res = assign_speakers(segs, wav, _SeqEmb([a1, b1] * 6), empty_voiceprints("test"))
    assert len(res["speakers"]) == 2, f"화자 2명으로 나와야 한다: {res['speakers']}"
    assert res["unknown_segments"] == 0, f"미확인 {res['unknown_segments']}문장"
    # 조각투성이 입력 — 큰 화자 2명만 남고 한 문장짜리 조각은 '화자 미확인'
    frag = [a1, a1, a1, a1, b1, b1, b1, b1] + [l2(rng.normal(size=16).astype(np.float32)) for _ in range(4)]
    segs = [{"i": i, "start": i * 4.0, "end": i * 4.0 + 4.0, "text": "x"} for i in range(len(frag))]
    wav = np.ones(int(SAMPLE_RATE * 4 * len(frag)), dtype=np.float32) * 0.1
    res = assign_speakers(segs, wav, _SeqEmb(frag), empty_voiceprints("test"))
    assert len(res["speakers"]) == 2, f"화자 2명 + 미확인: {res['speakers']}"
    assert res["unknown_segments"] >= 1, "한 문장짜리 조각은 화자로 세우지 않는다"
    assert any(s["speaker"] == UNKNOWN_SPEAKER for s in res["segments"]), res["segments"]
    # 짧은 문장은 앞 문장 화자를 이어 받는다
    segs = [{"i": 0, "start": 0, "end": 4, "text": "a"}, {"i": 1, "start": 4, "end": 4.3, "text": "b"}]
    wav = np.concatenate([np.ones(int(SAMPLE_RATE * 4), dtype=np.float32) * 0.1, np.zeros(int(0.3 * SAMPLE_RATE), dtype=np.float32)])
    res = assign_speakers(segs, wav, Embedder("mfcc"), empty_voiceprints("mfcc"))
    assert res["segments"][0]["speaker"] == res["segments"][1]["speaker"], res["segments"]
    # 짧은 문장은 앞 문장 화자를 이어 받는다
    segs = [{"i": 0, "start": 0, "end": 4, "text": "a"}, {"i": 1, "start": 4, "end": 4.3, "text": "b"}]
    wav = np.concatenate([np.ones(int(SAMPLE_RATE * 4), dtype=np.float32) * 0.1, np.zeros(int(0.3 * SAMPLE_RATE), dtype=np.float32)])
    res = assign_speakers(segs, wav, Embedder("mfcc"), empty_voiceprints("mfcc"))
    assert res["segments"][0]["speaker"] == res["segments"][1]["speaker"], res["segments"]
    print("voice self-test ok · method:", Embedder("mfcc").name)
    try:
        probe = Embedder("auto")
        print("임베딩 방법:", probe.name, "· 모델:", getattr(probe, "model_path", "-"))
    except Exception as e:  # noqa: BLE001
        print("임베딩 준비 실패:", e)
    return 0


def main() -> int:
    import argparse
    ap = argparse.ArgumentParser(description="Hemory 목소리 색인(voiceprint) 도구")
    ap.add_argument("--config", type=Path, default=None)
    ap.add_argument("--harvest", action="store_true", help="앱에서 붙인 이름으로 색인 갱신")
    ap.add_argument("--report", action="store_true", help="색인 현황 출력")
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("--method", default="auto", choices=["auto", "sherpa", "resemblyzer", "mfcc"])
    ap.add_argument("--model", default=None, help="화자 임베딩 ONNX 모델 경로(기본 pipeline/models/)")
    args = ap.parse_args()

    if args.self_test:
        return self_test()

    from hemory_pipeline import load_config, log, make_backend  # 지연 import

    cfg = load_config(args.config)
    be = make_backend(cfg)
    emb = Embedder(args.method, args.model)
    vp = load_voiceprints(be, emb.name)
    if args.harvest:
        n = learn_from_assignments(be, cfg, emb, vp)
        log(f"목소리 색인 갱신: {n}건 · 사람 {len(vp.get('people') or {})}명 · 방법 {emb.name}")
    if args.report:
        people = (vp.get("people") or {})
        status = voiceprint_status(vp)
        log(f"색인 방법={vp.get('method')} · 사람 {len(people)}명 · 갱신 {vp.get('updated_at')}")
        for name, rec in people.items():
            st = status["people"].get(name) or {}
            miss = "준비됨" if st.get("ready") else " · ".join(st.get("missing") or [])
            log(f"  · {name}: 표본 {len(rec.get('samples') or {})}개 · {st.get('total_sec')}초 · {miss} · 최근 {rec.get('updated_at')}")
        save_voiceprint_status(be, vp)
    return 0


if __name__ == "__main__":
    sys.exit(main())
