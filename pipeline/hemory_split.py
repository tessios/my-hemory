#!/usr/bin/env python3
"""Hemory 파이프라인 — 긴 녹음 30분 분할 도우미 (v1.9.6).

음성 메모처럼 통파일 1개(예: 1시간)로 올라온 오디오를 30분(1800초) 조각으로 나눈다.
 · 조각 이름: `YYYYMMDD-HHMMSS_memo_partN.<ext>` — parse_stamp 가 시작 시각을 초까지 읽는다.
   → 조각마다 타임라인의 30분 칸에 정확히 찍힌다.
 · ffmpeg 스트림 복사(-c copy) 우선 → 길이 검증에 실패할 때만 AAC 재인코딩(-vn -c:a aac).
 · 5초 미만의 끝자투리는 버리지 않는다 — 직전 조각 끝을 몇 초 당겨 마지막 조각이 5초가 되게 하고
   원본 내용은 조각 전체에 그대로 남긴다(무음·내용 유실 없음).
 · 분할·검증에 실패하면 예외(SplitError)를 내고, 호출부가 원본을 그대로 둔 채 다음 회차에 재시도한다.
"""
from __future__ import annotations

import datetime as dt
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

SPLIT_PART_SEC = 1800.0        # 조각 길이 30분
SPLIT_THRESHOLD_SEC = 1860.0   # 이보다 길면(=31분 이상) 분할한다
SPLIT_MIN_TAIL_SEC = 5.0       # 끝자투리 최소 길이
PART_TAG = "memo"


class SplitError(RuntimeError):
    """ffmpeg 분할/검증 실패 — 원본은 그대로 두고 다음 회차에 다시 시도한다."""


# ─────────────────────────────────────────── 분할 계획·이름
def plan_split_bounds(total_sec, part_sec: float = SPLIT_PART_SEC,
                      threshold_sec: float = SPLIT_THRESHOLD_SEC,
                      min_tail_sec: float = SPLIT_MIN_TAIL_SEC) -> list[tuple[float, float]]:
    """총 길이(초) → [(start, end), ...] (분할하지 않으면 []).

    · threshold 이하(기본 31분 미만)면 [] — 통파일 그대로.
    · part_sec 단위로 자르고, 끝자투리가 min_tail 미만이면 직전 조각에서 몇 초를 떼어
      마지막 조각도 min_tail 이상이 되게 한다(무음 유실 방지).
    """
    try:
        total = float(total_sec)
    except (TypeError, ValueError):
        return []
    part = float(part_sec or 0)
    if total <= 0 or part <= 0 or total <= float(threshold_sec or 0):
        return []
    bounds: list[list[float]] = []
    start = 0.0
    while total - start > part:
        bounds.append([start, start + part])
        start += part
    tail = total - start          # 위 while 의 '>' 조건 덕분에 0 < tail <= part 이다
    if tail <= 1e-6:
        pass
    elif tail < float(min_tail_sec or 0) and bounds:
        # 끝자투리가 5초 미만 — 버리지도, 5초짜리 조각으로 억지로 남기지도 않게 직전 조각 끝을 당긴다
        cut = max(0.001, total - float(min_tail_sec))
        bounds[-1][1] = cut
        bounds.append([cut, total])
    else:
        bounds.append([start, total])
    # 겹치거나 0 길이인 조각이 있으면 정리한다
    out: list[tuple[float, float]] = []
    for a, b in bounds:
        if b - a > 1e-6:
            out.append((round(a, 3), round(b, 3)))
    return out


def part_started(started: dt.datetime, offset_sec: float) -> dt.datetime:
    return started + dt.timedelta(seconds=float(offset_sec))


def part_base(started: dt.datetime, offset_sec: float, index: int) -> str:
    """조각의 base 이름 — 예: `20261222-113045_memo_part1`."""
    return f"{part_started(started, offset_sec):%Y%m%d-%H%M%S}_{PART_TAG}_part{index}"


# ─────────────────────────────────────────── ffmpeg 찾기·길이 재기
def find_ffmpeg(cfg: dict | None = None) -> str | None:
    """쓸 수 있는 ffmpeg 실행 파일 경로. (설정 → PATH → 흔한 설치 경로 → imageio-ffmpeg 번들)"""
    cands: list[str] = []
    sp = (cfg or {}).get("split") or {}
    if sp.get("ffmpeg"):
        cands.append(os.path.expanduser(str(sp["ffmpeg"])))
    w = shutil.which("ffmpeg")
    if w:
        cands.append(w)
    cands += [
        os.path.expanduser("~/hemory-pipeline/bin/ffmpeg"),
        os.path.expanduser("~/pickle-tools/bin/ffmpeg"),
        "/opt/homebrew/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
        "/usr/bin/ffmpeg",
    ]
    try:  # pip 로 설치한 imageio-ffmpeg 번들 바이너리
        import imageio_ffmpeg  # type: ignore
        cands.append(imageio_ffmpeg.get_ffmpeg_exe())
    except Exception:
        pass
    # robotics-env 등 다른 가상환경에 있는 imageio_ffmpeg 번들도 찾아본다
    for pat in (os.path.expanduser("~/robotics-env/lib/python*/site-packages/imageio_ffmpeg/binaries/ffmpeg-*"),
                os.path.expanduser("~/.venv*/lib/python*/site-packages/imageio_ffmpeg/binaries/ffmpeg-*")):
        import glob as _glob
        cands += sorted(_glob.glob(pat))
    for c in cands:
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    return None


def _av_duration(path: str) -> float | None:
    """PyAV 로 오디오 길이(초). 읽지 못하면 None."""
    try:
        import av  # type: ignore
    except Exception:
        return None
    try:
        with av.open(str(path)) as c:
            if c.duration is not None and c.duration > 0:
                return float(c.duration) / 1_000_000.0
            for s in c.streams:
                if s.type == "audio" and s.duration is not None and s.time_base:
                    return float(s.duration * s.time_base)
    except Exception:
        return None
    return None


def probe_duration(data: bytes | None = None, name: str = "audio.m4a", path: str | None = None) -> float | None:
    """오디오 길이(초). 바이트열이면 임시파일에 잠깐 써서 헤더를 읽는다."""
    if path is not None:
        return _av_duration(path)
    suffix = Path(name).suffix.lower()
    if not suffix or len(suffix) > 8:
        suffix = ".m4a"
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=True) as fh:
            fh.write(data or b"")
            fh.flush()
            return _av_duration(fh.name)
    except Exception:
        return None


# ─────────────────────────────────────────── 실제 분할
def _run_ff(ffmpeg: str, args: list[str], timeout: int = 1800) -> None:
    p = subprocess.run([ffmpeg] + args, capture_output=True, text=True, timeout=timeout)
    if p.returncode != 0:
        raise SplitError((p.stderr or p.stdout or f"ffmpeg rc={p.returncode}")[-400:].strip())


def _split_once(ffmpeg: str, src: Path, out_dir: Path, bounds, started: dt.datetime,
                mode: str, suffix: str, tol: float) -> list[dict]:
    parts: list[dict] = []
    for i, (a, b) in enumerate(bounds, start=1):
        base = part_base(started, a, i)
        out = out_dir / f"{base}{suffix}"
        dur = max(0.001, float(b) - float(a))
        if mode == "copy":
            # 스트림 복사: 오디오 패킷은 모두 키프레임이라 입력 시크(-ss 가 -i 앞)가 빠르고 정확하다
            cmd = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                   "-ss", f"{a:.3f}", "-i", str(src), "-t", f"{dur:.3f}",
                   "-vn", "-map", "0:a:0", "-c:a", "copy", "-avoid_negative_ts", "make_zero"]
            if suffix in (".m4a", ".mp4"):       # -movflags 는 MP4/M4A muxer 전용(raw .aac 등에는 붙이지 않음)
                cmd += ["-movflags", "+faststart"]
        else:
            # 재인코딩은 정확도를 위해 출력 시크(-i 뒤의 -ss) — VBR 등 입력 시크 오차를 피한다
            cmd = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                   "-i", str(src), "-ss", f"{a:.3f}", "-t", f"{dur:.3f}",
                   "-vn", "-map", "0:a:0", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"]
        _run_ff(ffmpeg, cmd + [str(out)])
        if not out.exists() or out.stat().st_size <= 0:
            raise SplitError(f"조각 {i} 파일이 비었습니다")
        got = _av_duration(str(out))
        if got is None or abs(got - dur) > tol:
            raise SplitError(f"조각 {i} 길이 불일치: 기대 {dur:.2f}초, 실제 {got}")
        parts.append({
            "index": i, "path": out, "name": out.name, "base": base,
            "start": float(a), "end": float(b), "duration": float(got),
            "started": part_started(started, a), "mode": mode,
        })
    return parts


def split_audio(ffmpeg: str, src: Path | str, out_dir: Path | str, bounds,
                started: dt.datetime, *, copy_suffix: str | None = None,
                verify_tol: float = 1.5, log=None) -> list[dict]:
    """bounds 대로 조각 파일을 만든다.

    스트림 복사(-c copy)를 먼저 시도하고, 조각 확인(존재·길이)에 실패하면 AAC 재인코딩으로 다시 한다.
    반환: [{"index","path","name","base","start","end","duration","started","mode"}, ...]
    실패하면 SplitError.
    """
    src = Path(src)
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    cs = (copy_suffix or src.suffix or ".m4a").lower()
    if cs not in (".m4a", ".mp4", ".aac", ".mp3", ".wav", ".caf", ".flac", ".ogg", ".webm"):
        cs = ".m4a"
    attempts = [("copy", cs), ("aac", ".m4a")]
    last_err: Exception | None = None
    for mode, suffix in attempts:
        for p in out_dir.iterdir():
            try:
                if p.is_file():
                    p.unlink()
            except Exception:
                pass
        try:
            parts = _split_once(ffmpeg, src, out_dir, bounds, started, mode, suffix, verify_tol)
            if log:
                log(f"  · 분할 완료({mode}) {len(parts)}조각")
            return parts
        except Exception as e:  # noqa: BLE001
            last_err = e
            if log:
                log(f"  · 분할 모드 {mode} 실패: {str(e)[:160]}")
    raise SplitError(str(last_err) if last_err else "분할 실패")
