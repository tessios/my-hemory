#!/usr/bin/env python3
"""Hemory — iCloud Drive 임시 우체통(hemory) 자동 수거 (v1.9.6).

아이폰 단축어가 `iCloud Drive/hemory`(또는 Shortcuts 앱의 `hemory`)에 떨어뜨린 녹음을
집 맥 파이프라인이 훑어 Google Drive `Hemory-개인녹음/_inbox` 로 올리고,
 **업로드 결과를 이중 검증한 뒤에만** iCloud 임시본을 지운다(아이폰·iCloud 에서도 비워짐).

안전 장치
 · `.icloud` 플레이스홀더(아직 내려오지 않은 파일)는 건드리지 않고 `brctl download` 만 걸고 다음 틱에 처리.
 · 파일 크기·수정 시각이 최소 15초 이상 그대로인 파일만 수거한다(쓰는 중인 파일 보호).
 · 지원 확장자(.m4a .mp3 .wav .caf .aac .mp4 .ogg .flac .webm)만, 숨김파일(.)은 제외.
 · 업로드 뒤 Drive 파일 id 존재 + size == 로컬 size (+ md5Checksum 이 있으면 md5 까지) 확인.
   하나라도 어긋나면 **절대 지우지 않고** 로그만 남긴 뒤 다음 틱에 다시 시도한다.
 · 이름이 같은 파일이 이미 있으면 md5(해시)가 확실히 같을 때만 중복으로 보고 건너뛴다.
 · 지우는 대상은 설정한 iCloud 폴더 바로 아래의, 방금 올린 바로 그 파일 하나뿐이다.
   기존 Google Drive 녹음은 절대 지우거나 옮기지 않는다.
"""
from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import stat as statmod
import subprocess
import time
from pathlib import Path

ICLOUD_EXT = {".m4a", ".mp3", ".wav", ".caf", ".aac", ".mp4", ".ogg", ".flac", ".webm"}
DEFAULT_DIRS = [
    "~/Library/Mobile Documents/com~apple~CloudDocs/hemory",
    "~/Library/Mobile Documents/iCloud~is~workflow~my~workflows/Documents/hemory",
]
PLACEHOLDER_EXT = ".icloud"
STABLE_SEC = 15.0
MIN_AGE_SEC = 15.0
DOWNLOAD_RETRY_SEC = 60.0
SF_DATALESS = 0x40000000     # macOS st_flags — iCloud 에서 아직 내려오지 않은 파일
# v2.0.0 — 녹음 위치 sidecar(`<녹음이름>.loc.json` / `.loc.txt` / `.txt`). 오디오 짝이 있을 때만 올린다.
SIDECAR_SUFFIXES = (".loc.json", ".loc.txt")
SIDECAR_MAX_BYTES = 16384
SIDECAR_MIN_AGE_SEC = 2.0

_SEEN: dict[str, dict] = {}      # path → {size, mtime_ns, first}  (틱 사이의 안정성 관찰)
_DL_TRY: dict[str, float] = {}   # path → 마지막 brctl download 호출 시각


def reset_state() -> None:
    """단위 테스트용 — 관찰 기록을 비운다."""
    _SEEN.clear()
    _DL_TRY.clear()


def md5_bytes(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def md5_file(path: Path) -> str:
    h = hashlib.md5()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def icloud_dirs(cfg: dict | None) -> list[Path]:
    """설정된 iCloud 우체통 폴더들(존재 여부와 무관하게 경로만)."""
    ic = (cfg or {}).get("icloud") or {}
    raw = ic.get("dirs")
    if not raw and ic.get("dir"):
        raw = [ic["dir"]]
    if isinstance(raw, str):
        raw = [raw]
    if not raw:
        raw = DEFAULT_DIRS
    out: list[Path] = []
    for d in raw:
        if not d:
            continue
        p = Path(os.path.expanduser(str(d)))
        if p not in out:
            out.append(p)
    return out


def existing_dirs(cfg: dict | None) -> list[Path]:
    return [p for p in icloud_dirs(cfg) if p.is_dir()]


def placeholder_target(name: str) -> str | None:
    """`.20261222-1130.m4a.icloud` → `20261222-1130.m4a`. 플레이스홀더가 아니면 None."""
    if not name.endswith(PLACEHOLDER_EXT):
        return None
    inner = name[:-len(PLACEHOLDER_EXT)]
    if inner.startswith("."):
        inner = inner[1:]
    return inner or None


def is_supported(name: str) -> bool:
    if not name or name.startswith("."):
        return False
    return Path(name).suffix.lower() in ICLOUD_EXT


def is_dataless(st) -> bool:
    """iCloud 에서 아직 내려오지 않은 파일(로컬 데이터 없음)인가."""
    try:
        if getattr(st, "st_flags", 0) & SF_DATALESS:
            return True
    except Exception:
        pass
    try:
        return int(getattr(st, "st_size", 0)) <= 0
    except Exception:
        return False


def _brctl_download(path: Path, runner=None) -> bool:
    """`brctl download <path>` 로 iCloud 파일을 내려받게 한다."""
    cmd = ["brctl", "download", str(path)]
    try:
        if runner is not None:
            return bool(runner(cmd))
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        return p.returncode == 0
    except Exception:
        return False


def _can_attempt_download(path: Path, now: float, retry_sec: float) -> bool:
    key = str(path)
    last = _DL_TRY.get(key)
    if last is not None and now - last < retry_sec:
        return False
    _DL_TRY[key] = now
    return True


def stable_files(cfg: dict | None, now: float | None = None, *, log=None,
                 downloader=None) -> tuple[list[Path], list[Path]]:
    """한 틱에 '수거해도 되는' 파일 목록과 '아직 내려받는 중' 목록을 돌려준다.

    부작용: `.icloud` 플레이스홀더·dataless 파일이면 `brctl download` 를 건다(파일은 건드리지 않음).
    """
    ic = (cfg or {}).get("icloud") or {}
    min_age = float(ic.get("min_age_sec", MIN_AGE_SEC) or 0)
    stable_sec = float(ic.get("stable_sec", STABLE_SEC) or 0)
    retry = float(ic.get("download_retry_sec", DOWNLOAD_RETRY_SEC) or 0)
    now = time.time() if now is None else float(now)
    ready: list[Path] = []
    waiting: list[Path] = []
    for d in existing_dirs(cfg):
        try:
            entries = sorted(d.iterdir(), key=lambda p: p.name)
        except Exception:
            continue
        for p in entries:
            name = p.name
            # 1) `.xxx.m4a.icloud` 플레이스홀더 → 원본 이름이 지원 형식이면 다운로드만 걸고 다음 틱에
            tgt = placeholder_target(name)
            if tgt is not None:
                if is_supported(tgt) and _can_attempt_download(p, now, retry):
                    _brctl_download(p, downloader)
                    if log:
                        log(f"  · iCloud 내려받기 요청: {tgt}")
                waiting.append(p)
                continue
            if name.startswith(".") or not is_supported(name):
                continue
            try:
                if p.is_symlink() or not p.is_file():
                    continue
                st = p.stat()
            except Exception:
                continue
            # 2) dataless(내용이 아직 내려오지 않음) → 다운로드만 걸고 다음 틱
            if is_dataless(st):
                if _can_attempt_download(p, now, retry):
                    _brctl_download(p, downloader)
                    if log:
                        log(f"  · iCloud 내려받기 요청(미다운로드): {name}")
                waiting.append(p)
                continue
            # 3) 크기·수정 시각 관찰 — 바뀌면 다시 센다(아직 쓰는 중일 수 있음)
            key = str(p)
            rec = _SEEN.get(key)
            if rec and rec.get("size") == st.st_size and rec.get("mtime_ns") == st.st_mtime_ns:
                first = rec["first"]
            else:
                first = now
            _SEEN[key] = {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "first": first, "last": now}
            age = now - st.st_mtime
            if age < min_age or (now - first) < stable_sec:
                waiting.append(p)
                continue
            ready.append(p)
    return ready, waiting


def _verified(fp: dict | None, size: int, md5: str) -> tuple[bool, str]:
    """업로드 결과 메타가 로컬 파일과 같은 내용인가 — (통과, 이유)."""
    if not fp or not fp.get("id"):
        return False, "업로드된 파일 id 없음"
    if fp.get("trashed"):
        return False, "업로드된 파일이 휴지통 상태"
    fsz = fp.get("size")
    if fsz is None or int(fsz) != int(size):
        return False, f"크기 불일치(로컬 {size} / 드라이브 {fsz})"
    fmd5 = (fp.get("md5") or "").lower()
    if fmd5 and fmd5 != md5.lower():
        return False, f"md5 불일치(로컬 {md5[:8]} / 드라이브 {fmd5[:8]})"
    return True, "id·크기" + ("·md5" if fmd5 else "") + " 일치"


def _upload_name(be, name: str, md5: str) -> str:
    """같은 이름의 '다른 내용' 파일이 이미 있으면 해시 6자를 붙여 올린다(스탬프는 앞에 그대로).

    해시가 같은 파일이면 여기까지 오지 않는다(중복으로 이미 건너뜀).
    """
    try:
        if not be.has_same_name(name):
            return name
    except Exception:
        return name
    stem, suffix = os.path.splitext(name)
    return f"{stem}-{md5[:6]}{suffix}"


def pickup_once(be, cfg: dict, *, now: float | None = None, log=None,
                downloader=None) -> dict:
    """iCloud 우체통을 한 번 훑어 Drive `_inbox` 로 올리고, 검증을 통과한 것만 지운다.

    반환: {"dirs": [찾은 폴더], "uploaded": n, "duplicate": n, "deleted": n, "failed": n, "waiting": n}
    """
    ic = (cfg or {}).get("icloud") or {}
    stats = {"dirs": [str(d) for d in existing_dirs(cfg)], "uploaded": 0, "duplicate": 0,
             "deleted": 0, "failed": 0, "waiting": 0,
             "sidecar": 0, "sidecar_deleted": 0, "sidecar_failed": 0}
    if not ic.get("enabled", True):
        return stats
    if not stats["dirs"]:
        return stats
    delete_ok = bool(ic.get("delete_after_verify", True))
    now_ts = time.time() if now is None else float(now)

    ready, waiting = stable_files(cfg, now=now_ts, log=log, downloader=downloader)
    stats["waiting"] = len(waiting)

    for p in ready:
        name = p.name
        try:
            st = p.stat()
            data = p.read_bytes()
            if len(data) != st.st_size:          # 읽는 사이 또 바뀜 → 다음 틱에
                _SEEN.pop(str(p), None)
                stats["waiting"] += 1
                continue
            local_md5 = md5_bytes(data)
            local_size = len(data)

            # 1) 이미 같은 이름·같은 내용의 파일이 _inbox·월 폴더에 있나(해시가 같을 때만 중복 인정)
            #    이름 충돌로 해시 꼬리를 붙여 올린 이름(foo-<md5 6자>.m4a)도 함께 본다 —
            #    삭제되지 못하고 다음 틱에 다시 들어왔을 때 같은 파일을 또 올리지 않게.
            up_name = _upload_name(be, name, local_md5)
            dup = None
            try:
                dup = be.find_identical(name, local_md5, local_size)
                if not dup and up_name != name:
                    dup = be.find_identical(up_name, local_md5, local_size)
            except Exception as e:  # noqa: BLE001
                if log:
                    log(f"  ! iCloud 중복 확인 실패({name}): {e}")
            if dup:
                ok, why = _verified(dup, local_size, local_md5)
                if not ok:
                    stats["failed"] += 1
                    if log:
                        log(f"  ! iCloud 중복 판정 검증 실패 — 원본 유지, 다음 틱 재시도: {name} ({why})")
                    continue
                stats["duplicate"] += 1
                if log:
                    log(f"  · iCloud 수거: {name} — 동일 해시 파일이 이미 있어 건너뜀(id={dup.get('id')})")
            else:
                # 2) Drive _inbox 로 업로드 → 이중 검증
                mime = mimetypes.guess_type(name)[0] or "audio/mp4"
                fid = None
                try:
                    fid = be.upload_to_inbox(up_name, data, mime)
                    fp = be.fingerprint(fid)
                    ok, why = _verified(fp, local_size, local_md5)
                except Exception as e:  # noqa: BLE001
                    ok, why = False, f"업로드/검증 오류: {type(e).__name__}: {str(e)[:160]}"
                if not ok:
                    # 방금 올린 불완전한 사본은 치우고(있을 때만), iCloud 원본은 절대 지우지 않는다
                    if fid:
                        try:
                            be.discard_uploaded(fid)
                        except Exception:
                            pass
                    stats["failed"] += 1
                    if log:
                        log(f"  ! iCloud 수거 검증 실패 — 원본 유지, 다음 틱 재시도: {name} ({why})")
                    continue
                stats["uploaded"] += 1
                if log:
                    log(f"  · iCloud 수거 업로드 완료: {name} ({local_size/1e6:.1f}MB, {why})")

            # 2.5) v2.0.0 — 짝이 되는 위치 sidecar(.loc.json/.loc.txt)가 있으면 함께 올린다(검증 후 삭제)
            try:
                _pickup_sidecar(be, cfg, Path(name).stem, up_name, stats, log=log, now=now_ts)
            except Exception as e:  # noqa: BLE001
                if log:
                    log(f"  ! iCloud 위치 sidecar 처리 오류({name}): {type(e).__name__}: {str(e)[:120]}")

            # 3) 검증 통과 — 검증한 바로 그 파일이 그대로일 때만 지운다
            if not delete_ok:
                continue
            try:
                st2 = p.stat()
                if st2.st_size != local_size or st2.st_mtime_ns != st.st_mtime_ns:
                    stats["waiting"] += 1
                    if log:
                        log(f"  · iCloud 파일이 바뀜 — 삭제 보류: {name}")
                    continue
                if not _inside_dirs(p, cfg):
                    stats["failed"] += 1
                    if log:
                        log(f"  ! iCloud 경로 밖이라 삭제하지 않음: {p}")
                    continue
                os.unlink(p)                      # iCloud Drive 동기화 폴더 → 아이폰·iCloud 에서도 지워짐
                stats["deleted"] += 1
                _SEEN.pop(str(p), None)
                if log:
                    log(f"  · iCloud 임시본 삭제 완료: {name}")
            except FileNotFoundError:
                _SEEN.pop(str(p), None)
            except Exception as e:  # noqa: BLE001
                stats["failed"] += 1
                if log:
                    log(f"  ! iCloud 임시본 삭제 실패(다음 틱 재시도): {name}: {e}")
        except Exception as e:  # noqa: BLE001
            stats["failed"] += 1
            if log:
                log(f"  ! iCloud 수거 오류({name}): {type(e).__name__}: {str(e)[:160]}")
    return stats


def _inside_dirs(p: Path, cfg: dict) -> bool:
    """p 가 설정된 iCloud 우체통 폴더 '바로 아래'의 파일인지 확인한다."""
    try:
        rp = Path(os.path.realpath(p))
        for d in existing_dirs(cfg):
            rd = Path(os.path.realpath(d))
            if rp.parent == rd:
                return True
    except Exception:
        return False
    return False


# ── v2.0.0 위치 sidecar 수거 도우미 ──────────────────────────────────
def sidecar_base(name: str) -> str | None:
    """sidecar 이름이면 짝이 되는 오디오 base 를 돌려준다.
    예: `20261222-1130_work_abc.loc.json` · `…loc.txt` · `….txt` → `20261222-1130_work_abc`."""
    low = str(name or "").lower()
    for suf in SIDECAR_SUFFIXES:
        if low.endswith(suf):
            return name[:-len(suf)]
    if low.endswith(".txt"):
        return name[:-4]
    return None


def find_sidecar(cfg: dict | None, base: str) -> Path | None:
    """iCloud 우체통 폴더 바로 아래에서 `base` 와 짝이 되는 위치 sidecar 하나를 찾는다."""
    if not base:
        return None
    for d in existing_dirs(cfg):
        for suf in SIDECAR_SUFFIXES + (".txt",):
            p = d / f"{base}{suf}"
            try:
                if p.is_file() and not p.is_symlink():
                    return p
            except Exception:
                continue
    return None


def _pickup_sidecar(be, cfg: dict, base: str, audio_up_name: str, stats: dict, *, log=None,
                    now: float | None = None) -> None:
    """오디오 옆에 동반된 위치 sidecar 를 Drive `_inbox` 로 올리고, 검증을 통과한 그 파일만 지운다.
    sidecar 가 없으면 아무 일도 하지 않는다(location: null 로 안전 통과)."""
    p = find_sidecar(cfg, base)
    if p is None:
        return
    now_ts = time.time() if now is None else float(now)
    try:
        st = p.stat()
        if is_dataless(st) or (now_ts - st.st_mtime) < SIDECAR_MIN_AGE_SEC:
            return
        data = p.read_bytes()
    except Exception:
        return
    if not data or len(data) > SIDECAR_MAX_BYTES:
        return
    try:
        from hemory_pipeline import parse_location_payload
        loc = parse_location_payload(data)
    except Exception:
        loc = None
    if not loc:
        if log:
            log(f"  · iCloud 위치 sidecar 해석 불가 — 건너뜁니다: {p.name}")
        return
    if loc.get("source") == "text":
        loc["source"] = "icloud-text"
    elif loc.get("source") in (None, "", "sidecar"):
        loc["source"] = "icloud"
    payload = json.dumps(loc, ensure_ascii=False).encode("utf-8")
    sc_name = f"{os.path.splitext(audio_up_name)[0]}.loc.json"
    size = len(payload)
    md5 = md5_bytes(payload)
    dup = None
    try:
        dup = be.find_identical(sc_name, md5, size)
    except Exception:
        dup = None
    if dup is None:
        fid = None
        try:
            fid = be.upload_to_inbox(sc_name, payload, "application/json")
            fp = be.fingerprint(fid)
            ok, why = _verified(fp, size, md5)
        except Exception as e:  # noqa: BLE001
            ok, why = False, f"{type(e).__name__}: {str(e)[:120]}"
        if not ok:
            if fid:
                try:
                    be.discard_uploaded(fid)
                except Exception:
                    pass
            stats["sidecar_failed"] = stats.get("sidecar_failed", 0) + 1
            if log:
                log(f"  ! iCloud 위치 sidecar 검증 실패 — 원본 유지, 다음 틱 재시도: {p.name} ({why})")
            return
        stats["sidecar"] = stats.get("sidecar", 0) + 1
        if log:
            log(f"  · iCloud 위치 sidecar 업로드 완료: {sc_name} ({size}B, {why})")
    # 검증(또는 동일본 확인)을 통과한 바로 그 파일이 그대로일 때만 지운다
    try:
        st2 = p.stat()
        if st2.st_size != st.st_size or st2.st_mtime_ns != st.st_mtime_ns or not _inside_dirs(p, cfg):
            return
        os.unlink(p)
        stats["sidecar_deleted"] = stats.get("sidecar_deleted", 0) + 1
        if log:
            log(f"  · iCloud 위치 sidecar 임시본 삭제 완료: {p.name}")
    except FileNotFoundError:
        pass
    except Exception as e:  # noqa: BLE001
        if log:
            log(f"  ! iCloud 위치 sidecar 삭제 실패(다음 틱 재시도): {p.name}: {e}")
