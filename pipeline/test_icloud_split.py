#!/usr/bin/env python3
"""v1.9.6 단위·통합 테스트 — iCloud 임시 우체통 수거(검증 후 삭제)와 긴 녹음 30분 분할.

  python3 pipeline/test_icloud_split.py

가짜 백엔드(FakeBe)와 임시폴더로 검증한다. 실제 네트워크·드라이브·사용자 녹음은 건드리지 않는다.
ffmpeg 가 있는 환경에서는 실제로 짧은 파일을 잘라 분할 결과(길이·파일명·타임스탬프)까지 확인한다.
"""
import datetime as dt
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import hemory_icloud as hi  # noqa: E402
import hemory_pipeline as hp  # noqa: E402
import hemory_split as hs  # noqa: E402

FFMPEG = hs.find_ffmpeg(None) or shutil.which("ffmpeg")


class FakeBe:
    """드라이브 백엔드 최소 흉내 — 업로드/지문/중복확인/버리기만 기억한다."""

    def __init__(self):
        self.files = {}            # id → {name, size, md5, trashed}
        self.seq = 0
        self.upload_calls = []
        self.discarded = []
        self.corrupt = None        # "size" | "md5" | "id"
        self.omit_md5 = False

    def find_identical(self, name, md5, size):
        for fid, f in self.files.items():
            if (not f["trashed"] and f["name"] == name and f["size"] == size
                    and f["md5"] == md5.lower()):
                return {"id": fid, **f}
        return None

    def has_same_name(self, name):
        return any((not f["trashed"]) and f["name"] == name for f in self.files.values())

    def upload_to_inbox(self, name, data, mime="audio/mp4"):
        self.upload_calls.append(name)
        self.seq += 1
        fid = f"id{self.seq}"
        md5 = hashlib.md5(data).hexdigest()
        size = len(data)
        if self.corrupt == "size":
            size += 1
        if self.corrupt == "md5":
            md5 = "0" * 32
        self.files[fid] = {"name": name, "size": size, "md5": md5, "trashed": False}
        return fid

    def fingerprint(self, fid):
        if self.corrupt == "id":
            return None
        f = self.files.get(fid)
        if not f:
            return None
        out = {"id": fid, **f}
        if self.omit_md5:
            out["md5"] = None
        return out

    def discard_uploaded(self, fid):
        self.discarded.append(fid)
        self.files.pop(fid, None)


class TestICloudPickup(unittest.TestCase):
    def setUp(self):
        hi.reset_state()
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "hemory"
        self.dir.mkdir()
        self.cfg = hp.deep_merge(hp.DEFAULTS, {"icloud": {"enabled": True, "dirs": [str(self.dir)]}})
        self.be = FakeBe()
        self.t0 = time.time()

    def tearDown(self):
        hi.reset_state()
        self.tmp.cleanup()

    def put(self, name, data=b"voice-memo-bytes" * 8, age=60.0):
        p = self.dir / name
        p.write_bytes(data)
        old = time.time() - age
        os.utime(p, (old, old))
        return p

    def pick(self, t=None, **kw):
        return hi.pickup_once(self.be, self.cfg, now=self.t0 if t is None else t, log=None, **kw)

    # ── 안전 장치 ───────────────────────────────────────────
    def test_placeholder_calls_brctl_download_and_is_untouched(self):
        p = self.dir / ".20261222-1130_work_abc.m4a.icloud"
        p.write_bytes(b"")
        calls = []
        dl = lambda cmd: calls.append(cmd) or True           # noqa: E731
        st = self.pick(self.t0, downloader=dl)
        self.assertEqual(calls, [["brctl", "download", str(p)]], "플레이스홀더는 brctl download 만 건다")
        self.assertTrue(p.exists(), "플레이스홀더를 지우거나 옮기면 안 된다")
        self.assertEqual(st["uploaded"], 0)
        self.assertEqual(st["deleted"], 0)
        self.assertEqual(st["waiting"], 1)
        # 60초(재시도 간격) 안에는 같은 파일에 brctl download 를 다시 걸지 않는다
        self.pick(self.t0 + 1, downloader=dl)
        self.assertEqual(len(calls), 1)

    def test_hidden_and_unsupported_files_ignored(self):
        self.put(".hidden.m4a")
        self.put("note.txt")
        self.put("photo.jpg")
        self.pick(self.t0 + 30)
        self.pick(self.t0 + 45)
        self.assertEqual(self.be.upload_calls, [])
        self.assertEqual(len(list(self.dir.iterdir())), 3, "지원하지 않는 파일은 그대로 둔다")

    def test_fresh_file_waits_for_15s_stability(self):
        p = self.put("20261222-1130_work_abc.m4a", age=0.0)
        st1 = self.pick(self.t0)
        self.assertEqual(st1["uploaded"], 0, "방금 쓴 파일은 아직 수거하지 않는다")
        self.assertTrue(p.exists())
        st2 = self.pick(self.t0 + 16)
        self.assertEqual(st2["uploaded"], 1)
        self.assertEqual(st2["deleted"], 1)
        self.assertFalse(p.exists())

    def test_growing_file_restarts_stability_window(self):
        p = self.put("20261222-1130_work_abc.m4a", data=b"a" * 100, age=60)
        self.pick(self.t0)                       # 첫 관찰
        p.write_bytes(b"a" * 200)                # 아직 쓰는 중(크기·mtime 변경)
        old = time.time() - 60
        os.utime(p, (old, old))
        st = self.pick(self.t0 + 16)
        self.assertEqual(st["uploaded"], 0, "크기가 바뀐 파일은 관찰을 다시 센다")
        st = self.pick(self.t0 + 32)
        self.assertEqual(st["uploaded"], 1)
        self.assertEqual(st["deleted"], 1)

    # ── 이중 검증: 통과해야만 삭제 ───────────────────────────
    def test_upload_verified_by_size_and_md5_then_deleted(self):
        data = b"voice-memo-bytes-0123456789" * 4
        p = self.put("20261222-1130_work_abc.m4a", data)
        self.pick(self.t0)
        st = self.pick(self.t0 + 16)
        self.assertEqual((st["uploaded"], st["deleted"], st["failed"]), (1, 1, 0))
        self.assertFalse(p.exists(), "검증을 통과했으므로 iCloud 임시본을 지운다")
        self.assertEqual(len(self.be.files), 1)
        f = list(self.be.files.values())[0]
        self.assertEqual(f["name"], "20261222-1130_work_abc.m4a")
        self.assertEqual(f["size"], len(data))
        self.assertEqual(f["md5"], hashlib.md5(data).hexdigest())

    def test_size_mismatch_never_deletes(self):
        p = self.put("20261222-1130_work_abc.m4a")
        self.be.corrupt = "size"
        self.pick(self.t0)
        st = self.pick(self.t0 + 16)
        self.assertEqual(st["uploaded"], 0)
        self.assertEqual(st["failed"], 1)
        self.assertEqual(st["deleted"], 0)
        self.assertTrue(p.exists(), "크기가 다르면 절대 지우지 않는다")
        self.assertEqual(self.be.discarded, ["id1"], "방금 올린 불완전한 사본만 치운다")
        # 다음 틱에 정상으로 돌아오면 다시 올려 검증 후 삭제
        self.be.corrupt = None
        st = self.pick(self.t0 + 32)
        self.assertEqual((st["uploaded"], st["deleted"]), (1, 1))
        self.assertFalse(p.exists())

    def test_md5_mismatch_never_deletes(self):
        p = self.put("20261222-1130_work_abc.m4a")
        self.be.corrupt = "md5"
        self.pick(self.t0)
        st = self.pick(self.t0 + 16)
        self.assertEqual(st["failed"], 1)
        self.assertEqual(st["deleted"], 0)
        self.assertTrue(p.exists(), "md5 가 다르면 절대 지우지 않는다")

    def test_missing_id_never_deletes(self):
        p = self.put("20261222-1130_work_abc.m4a")
        self.be.corrupt = "id"
        self.pick(self.t0)
        st = self.pick(self.t0 + 16)
        self.assertEqual(st["failed"], 1)
        self.assertEqual(st["deleted"], 0)
        self.assertTrue(p.exists(), "업로드 파일 id 가 없으면 지우지 않는다")

    def test_size_only_ok_when_drive_has_no_md5(self):
        p = self.put("20261222-1130_work_abc.m4a")
        self.be.omit_md5 = True
        self.pick(self.t0)
        st = self.pick(self.t0 + 16)
        self.assertEqual((st["uploaded"], st["deleted"]), (1, 1), "md5Checksum 이 없으면 크기 일치로 판정")
        self.assertFalse(p.exists())

    # ── 중복 방지 ───────────────────────────────────────────
    def test_identical_existing_file_skips_upload_and_deletes(self):
        data = b"already-uploaded-bytes"
        md5 = hashlib.md5(data).hexdigest()
        self.be.files["old1"] = {"name": "20261222-1130_work_abc.m4a", "size": len(data), "md5": md5, "trashed": False}
        p = self.put("20261222-1130_work_abc.m4a", data)
        self.pick(self.t0)
        st = self.pick(self.t0 + 16)
        self.assertEqual(self.be.upload_calls, [], "해시가 같은 파일은 다시 올리지 않는다")
        self.assertEqual((st["duplicate"], st["uploaded"], st["deleted"]), (1, 0, 1))
        self.assertFalse(p.exists())

    def test_same_name_different_content_gets_hash_suffix(self):
        self.be.files["other"] = {"name": "20261222-1130_work_abc.m4a", "size": 5, "md5": "f" * 32, "trashed": False}
        data = b"new-different-content"
        p = self.put("20261222-1130_work_abc.m4a", data)
        self.pick(self.t0)
        st = self.pick(self.t0 + 16)
        self.assertEqual(st["uploaded"], 1)
        self.assertEqual(st["deleted"], 1)
        self.assertEqual(self.be.upload_calls[0], f"20261222-1130_work_abc-{hashlib.md5(data).hexdigest()[:6]}.m4a")
        self.assertFalse(p.exists())

    def test_dup_verified_meta_failure_never_deletes(self):
        data = b"voice-memo-bytes-0123456789" * 8
        p = self.put("20261222-1130_work_abc.m4a", data)

        class BadDupBe(FakeBe):
            def find_identical(self, name, md5, size):
                return {"id": "old", "name": name, "size": size + 1, "md5": md5, "trashed": False}

        be = BadDupBe()
        hi.pickup_once(be, self.cfg, now=self.t0, log=None)
        st = hi.pickup_once(be, self.cfg, now=self.t0 + 16, log=None)
        self.assertEqual(st["failed"], 1, "중복 판정 메타가 검증을 못 넘으면 실패로 센다")
        self.assertEqual(st["deleted"], 0)
        self.assertEqual(st["duplicate"], 0)
        self.assertTrue(p.exists(), "검증 실패한 중복 판정으로는 절대 지우지 않는다")

    def test_suffixed_duplicate_is_not_reuploaded_next_tick(self):
        # 이름만 같은 다른 파일이 있고 삭제 옵션이 꺼져 있으면, 해시 꼬리로 한 번 올린 뒤
        # 다음 틱에는 그 이름을 중복으로 찾아 다시 올리지 않는다(무한 업로드 방지).
        self.be.files["other"] = {"name": "20261222-1130_work_abc.m4a", "size": 5, "md5": "f" * 32, "trashed": False}
        self.cfg["icloud"]["delete_after_verify"] = False
        data = b"new-different-content"
        self.put("20261222-1130_work_abc.m4a", data)
        self.pick(self.t0)
        st1 = self.pick(self.t0 + 16)
        self.assertEqual((st1["uploaded"], st1["deleted"]), (1, 0))
        st2 = self.pick(self.t0 + 32)
        self.assertEqual(st2["uploaded"], 0, "해시 꼬리 이름을 같은 파일로 다시 인식해야 한다")
        self.assertEqual(st2["duplicate"], 1)
        self.assertEqual(len(self.be.upload_calls), 1)

    def test_dup_scope_folders_exclude_trash_and_state(self):
        self.assertTrue(hp._is_dup_scope_folder("_inbox", "_inbox"))
        self.assertTrue(hp._is_dup_scope_folder("2026-12", "_inbox"))
        self.assertFalse(hp._is_dup_scope_folder("_trash", "_inbox"))
        self.assertFalse(hp._is_dup_scope_folder("_state", "_inbox"))

    # ── 옵션·경계 ───────────────────────────────────────────
    def test_delete_disabled_keeps_local_copy(self):
        self.cfg["icloud"]["delete_after_verify"] = False
        p = self.put("20261222-1130_work_abc.m4a")
        self.pick(self.t0)
        st = self.pick(self.t0 + 16)
        self.assertEqual((st["uploaded"], st["deleted"]), (1, 0))
        self.assertTrue(p.exists(), "삭제 옵션이 꺼져 있으면 파일을 남긴다")

    def test_no_dirs_or_disabled_is_noop(self):
        self.cfg["icloud"]["dirs"] = [str(Path(self.tmp.name) / "no-such-folder")]
        st = self.pick(self.t0)
        self.assertEqual(st["dirs"], [])
        self.assertEqual(st["uploaded"], 0)
        self.cfg["icloud"]["enabled"] = False
        self.cfg["icloud"]["dirs"] = [str(self.dir)]
        st = self.pick(self.t0)
        self.assertEqual(st["uploaded"], 0)

    def test_outside_dir_never_deleted(self):
        p = self.put("20261222-1130_work_abc.m4a")
        self.assertFalse(hi._inside_dirs(Path(self.tmp.name) / "elsewhere" / p.name, self.cfg))
        self.assertTrue(hi._inside_dirs(p, self.cfg))


class TestSplitPlan(unittest.TestCase):
    def test_threshold_30min_no_split_and_over_splits(self):
        self.assertEqual(hs.plan_split_bounds(1200), [])
        self.assertEqual(hs.plan_split_bounds(1800), [], "30분(1800초)은 분할하지 않는다")
        self.assertEqual(hs.plan_split_bounds(1860), [], "31분 미만은 통파일 그대로")
        self.assertEqual(hs.plan_split_bounds(1861), [(0.0, 1800.0), (1800.0, 1861.0)])
        self.assertEqual(hs.plan_split_bounds(3600), [(0.0, 1800.0), (1800.0, 3600.0)])
        self.assertEqual(hs.plan_split_bounds(5400),
                         [(0.0, 1800.0), (1800.0, 3600.0), (3600.0, 5400.0)])
        self.assertEqual(hs.plan_split_bounds(None), [])
        self.assertEqual(hs.plan_split_bounds(0), [])

    def test_tiny_tail_not_dropped(self):
        b = hs.plan_split_bounds(3601)        # 60분 + 1초
        self.assertEqual(b, [(0.0, 1800.0), (1800.0, 3596.0), (3596.0, 3601.0)])
        self.assertAlmostEqual(b[-1][1] - b[-1][0], 5.0, places=3)
        self.assertAlmostEqual(sum(e - s for s, e in b), 3601.0, places=3, msg="전체 길이가 보존된다")
        for s, e in b:
            self.assertLessEqual(e - s, 1800.0 + 1e-6, "조각은 30분을 넘지 않는다")

    def test_part_names_parse_to_exact_start_time(self):
        started = dt.datetime(2026, 12, 22, 11, 30, 45)
        b = hs.plan_split_bounds(3600)
        n1 = hs.part_base(started, b[0][0], 1)
        n2 = hs.part_base(started, b[1][0], 2)
        self.assertEqual(n1, "20261222-113045_memo_part1")
        self.assertEqual(n2, "20261222-120045_memo_part2")
        t1 = hp.parse_stamp(n1)
        t2 = hp.parse_stamp(n2)
        self.assertEqual((t1.year, t1.month, t1.day, t1.hour, t1.minute, t1.second),
                         (2026, 12, 22, 11, 30, 45))
        self.assertEqual((t2.hour, t2.minute, t2.second), (12, 0, 45))
        # 자정·월 경계도 넘어간다
        late = dt.datetime(2026, 12, 31, 23, 45, 0)
        nl = hs.part_base(late, 1800, 2)
        self.assertEqual(nl, "20270101-001500_memo_part2")
        tl = hp.parse_stamp(nl)
        self.assertEqual((tl.year, tl.month, tl.day, tl.hour, tl.minute), (2027, 1, 1, 0, 15))

    def test_parse_stamp_keeps_old_rules(self):
        self.assertEqual(hp.parse_stamp("20261222-1130_work_abc123").strftime("%Y%m%d-%H%M%S"), "20261222-113000")
        self.assertIsNone(hp.parse_stamp("20261222-001_work"))
        self.assertIsNone(hp.parse_stamp("170102030405"))
        self.assertIsNone(hp.parse_stamp("녹음 001"))


def _make_audio(path: Path, seconds: float):
    subprocess.run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
                    "-i", "anullsrc=r=48000:cl=mono", "-t", str(seconds),
                    "-c:a", "aac", "-b:a", "32k", str(path)], check=True)


def _split_cfg(**split_over):
    split = {"enabled": True, "part_sec": 30, "threshold_sec": 35, "min_tail_sec": 5, "ffmpeg": ""}
    split.update(split_over)
    return hp.deep_merge(hp.DEFAULTS, {
        "backend": "local", "inbox": "_inbox", "trash": "_trash", "state": "_state",
        "asr": {"engine": "mock"}, "diarization": {"method": "none"},
        "voice": {"enabled": False}, "split": split,
    })


@unittest.skipUnless(FFMPEG, "ffmpeg 없음 — 분할 실기 테스트 건너뜀")
class TestSplitFFmpeg(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_split_70s_into_30s_parts_with_exact_timestamps(self):
        src = self.root / "src.m4a"
        _make_audio(src, 70)
        started = dt.datetime(2026, 12, 22, 11, 30, 45)
        bounds = hs.plan_split_bounds(70, part_sec=30, threshold_sec=35)
        self.assertEqual(len(bounds), 3)
        parts = hs.split_audio(FFMPEG, src, self.root / "parts", bounds, started)
        self.assertEqual([p["name"] for p in parts],
                         ["20261222-113045_memo_part1.m4a", "20261222-113115_memo_part2.m4a",
                          "20261222-113145_memo_part3.m4a"])
        for p, (a, b) in zip(parts, bounds):
            self.assertTrue(p["path"].exists())
            self.assertAlmostEqual(p["duration"], b - a, delta=1.5)
            t = hp.parse_stamp(p["base"])
            expect = started + dt.timedelta(seconds=a)
            self.assertEqual(t.strftime("%Y%m%d-%H%M%S"), expect.strftime("%Y%m%d-%H%M%S"))
        self.assertAlmostEqual(sum(p["duration"] for p in parts), 70.0, delta=1.5)
        self.assertEqual(parts[0]["mode"], "copy", "스트림 복사를 우선한다")

    def test_tiny_tail_gets_5s_last_part(self):
        src = self.root / "src61.m4a"
        _make_audio(src, 61)
        started = dt.datetime(2026, 12, 22, 15, 0, 0)
        bounds = hs.plan_split_bounds(61, part_sec=30, threshold_sec=35, min_tail_sec=5)
        self.assertEqual(bounds, [(0.0, 30.0), (30.0, 56.0), (56.0, 61.0)])
        parts = hs.split_audio(FFMPEG, src, self.root / "p61", bounds, started)
        self.assertEqual(len(parts), 3)
        self.assertAlmostEqual(parts[-1]["duration"], 5.0, delta=1.5)
        self.assertAlmostEqual(sum(p["duration"] for p in parts), 61.0, delta=2.0)

    def test_split_failure_raises(self):
        src = self.root / "src.m4a"
        _make_audio(src, 40)
        bounds = hs.plan_split_bounds(40, part_sec=30, threshold_sec=35)
        with self.assertRaises(hs.SplitError):
            hs.split_audio(FFMPEG, src, self.root / "bad", bounds,
                           dt.datetime(2026, 12, 22, 11, 0, 0), verify_tol=-1)

    def test_short_audio_not_split(self):
        src = self.root / "short.m4a"
        _make_audio(src, 40)
        (self.root / "_inbox").mkdir()
        be = hp.LocalBackend(str(self.root)); be.cfg = _split_cfg()
        item = be.list_audio(be.folder("_inbox"))
        self.assertEqual(item, [])
        it = {"name": "20261222-1130_work_short.m4a", "base": "20261222-1130_work_short",
              "path": src, "size": src.stat().st_size, "from_inbox": True}
        self.assertIsNone(hp.try_split_item(be, it, _split_cfg(threshold_sec=1860, part_sec=1800), src.read_bytes()),
                          "31분 이하는 분할하지 않는다")

    def test_process_one_splits_over_30min_and_keeps_timestamps(self):
        """LocalBackend + mock 엔진으로 긴 녹음(70초, 임계 35초·조각 30초 설정)을 실제 분할 처리."""
        root = self.root
        be = hp.LocalBackend(str(root))
        cfg = _split_cfg()
        be.cfg = cfg
        inbox = be.folder("_inbox")
        src = inbox / "20261222-113045_work_long.m4a"
        _make_audio(src, 70)
        item = be.list_audio(inbox)[0]
        item["from_inbox"] = True
        out = hp.process_one(be, item, cfg)
        self.assertEqual(out, "20261222-113045_memo_part1")
        month = root / "2026-12"
        names = sorted(p.name for p in month.iterdir())
        self.assertEqual(names, sorted([
            "20261222-113045_memo_part1.m4a", "20261222-113045_memo_part1.json",
            "20261222-113115_memo_part2.m4a", "20261222-113115_memo_part2.json",
            "20261222-113145_memo_part3.m4a", "20261222-113145_memo_part3.json",
        ]))
        for i, base in enumerate(["20261222-113045_memo_part1", "20261222-113115_memo_part2",
                                  "20261222-113145_memo_part3"], start=1):
            rec = __import__("json").loads((month / f"{base}.json").read_text(encoding="utf-8"))
            self.assertEqual(rec["id"], base)
            self.assertEqual(rec["split"]["part"], i)
            self.assertEqual(rec["split"]["parts"], 3)
            self.assertEqual(rec["split"]["source_name"], "20261222-113045_work_long.m4a")
            self.assertEqual(rec["audio"]["file_name"], f"{base}.m4a")
            self.assertEqual(rec["started_at"][:19], {
                1: "2026-12-22T11:30:45", 2: "2026-12-22T11:31:15", 3: "2026-12-22T11:31:45"}[i])
        # 원본은 _inbox 에서 _trash 로(복원 가능) — 기존 드라이브 파일이 아니라 이번 원본 하나만
        self.assertFalse(src.exists())
        self.assertTrue((root / "_trash" / "20261222-113045_work_long.m4a").exists())
        # 이미 처리된 조각을 다시 불러와도(from_inbox 여도) 월 폴더 오디오를 휴지통으로 옮기면 안 된다
        p1 = month / "20261222-113045_memo_part1.m4a"
        it = {"name": p1.name, "base": p1.stem, "path": p1, "size": p1.stat().st_size,
              "created": hp.now_local(), "from_inbox": True, "_split_part": True}
        self.assertIsNone(hp.process_one(be, it, cfg))
        self.assertTrue(p1.exists(), "재시도 때 조각 오디오가 _trash 로 가면 안 된다")

    def test_split_failure_limit_falls_back_to_whole_file(self):
        src = self.root / "long40.m4a"
        _make_audio(src, 40)
        (self.root / "_inbox").mkdir(exist_ok=True)
        be = hp.LocalBackend(str(self.root)); be.cfg = _split_cfg()
        it = {"name": "20261222-1130_work_long40.m4a", "base": "20261222-1130_work_long40",
              "path": src, "size": src.stat().st_size, "from_inbox": True}
        data = src.read_bytes()
        orig = hs.split_audio
        hs.split_audio = lambda *a, **k: (_ for _ in ()).throw(hs.SplitError("boom"))
        hp._SPLIT_FAILS.clear()
        try:
            with self.assertRaises(hp.TransientError):
                hp.try_split_item(be, it, _split_cfg(), data)
            with self.assertRaises(hp.TransientError):
                hp.try_split_item(be, it, _split_cfg(), data)
            self.assertIsNone(hp.try_split_item(be, it, _split_cfg(), data),
                              "3회 연속 실패하면 분할을 건너뛰고 통파일로 처리(무한 루프 방지)")
        finally:
            hs.split_audio = orig
            hp._SPLIT_FAILS.clear()


class TestRunOnceICloudLocal(unittest.TestCase):
    """run_once 한 바퀴: iCloud 우체통 → (로컬) _inbox 업로드·검증 → iCloud 삭제 → 다음 회차 전사."""

    def setUp(self):
        hi.reset_state()
        hp._SIZE_SEEN.clear()
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "drive"
        self.root.mkdir()
        self.ic = Path(self.tmp.name) / "icloud-hemory"
        self.ic.mkdir()
        self._old = (hp.STATE_DIR, hp.LOCK_PATH, hp.STATUS_PATH)
        st = Path(self.tmp.name) / "state"
        st.mkdir()
        hp.STATE_DIR = st
        hp.LOCK_PATH = st / "pipeline.lock"
        hp.STATUS_PATH = st / "status.json"
        self.cfg = hp.deep_merge(hp.DEFAULTS, {
            "backend": "local", "local_root": str(self.root),
            "inbox": "_inbox", "trash": "_trash", "state": "_state",
            "asr": {"engine": "mock"}, "diarization": {"method": "none"},
            "voice": {"enabled": False},
            "icloud": {"enabled": True, "dirs": [str(self.ic)], "min_age_sec": 15, "stable_sec": 15},
            "split": {"enabled": False},
        })

    def tearDown(self):
        hp.STATE_DIR, hp.LOCK_PATH, hp.STATUS_PATH = self._old
        hp._SIZE_SEEN.clear()
        hi.reset_state()
        self.tmp.cleanup()

    def test_icloud_file_moves_to_inbox_then_record(self):
        p = self.ic / "20261222-113045_work_icloud.m4a"
        p.write_bytes(b"fake-audio-for-test" * 4)
        old = time.time() - 60
        os.utime(p, (old, old))
        st = p.stat()
        hi._SEEN[str(p)] = {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "first": time.time() - 60, "last": time.time()}

        done = hp.run_once(dict(self.cfg), quiet=True)
        self.assertEqual(done, 1, "_inbox 로 올라간 파일이 전사(mock)되어 월 폴더로 간다")
        self.assertFalse(p.exists(), "검증을 통과한 iCloud 임시본은 지워진다")
        inbox_copy = self.root / "_inbox" / p.name
        self.assertFalse(inbox_copy.exists(), "_inbox 가 아니라 월 폴더로 처리됐다")
        month = self.root / "2026-12"
        self.assertTrue((month / "20261222-113045_work_icloud.json").exists())
        self.assertTrue((month / "20261222-113045_work_icloud.m4a").exists())
        self.assertEqual((month / "20261222-113045_work_icloud.m4a").read_bytes(), b"fake-audio-for-test" * 4)
        status = hp.read_status()
        self.assertEqual(status.get("icloud_last_stats", {}).get("deleted"), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
