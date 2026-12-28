#!/usr/bin/env python3
"""v2.0.0 단위·통합 테스트 — 녹음 위치(location) 기록 · 화자/주제별 메인 유형(type) 자동 분류.

  python3 pipeline/test_v200.py

가짜 백엔드·임시폴더·가짜 지오코더만 쓴다. 실제 네트워크(Nominatim)·드라이브·사용자 녹음은 건드리지 않는다.
테스트 픽스처의 화자 이름은 익명("가족A" 등)이며, 가족 화자 명단은 로컬 config(type_rules)로만 주입한다.
"""
import datetime as dt
import hashlib
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import hemory_icloud as hi  # noqa: E402
import hemory_pipeline as hp  # noqa: E402
import reclassify_dry_run as rdr  # noqa: E402


class FakeUploadBe:
    """iCloud 수거 테스트용 최소 드라이브 흉내(오디오·sidecar 공용)."""

    def __init__(self):
        self.files = {}
        self.seq = 0
        self.upload_calls = []
        self.discarded = []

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
        self.files[fid] = {"name": name, "size": len(data), "md5": hashlib.md5(data).hexdigest(),
                           "trashed": False, "mime": mime, "data": bytes(data)}
        return fid

    def fingerprint(self, fid):
        f = self.files.get(fid)
        return {"id": fid, **f} if f else None

    def discard_uploaded(self, fid):
        self.discarded.append(fid)
        self.files.pop(fid, None)


def _rec(segs, **kw):
    rec = {"segments": segs, "summary": {}, "type": "work"}
    rec.update(kw)
    return rec


class TestLocationParsing(unittest.TestCase):
    def test_parse_location_text_csv(self):
        loc = hp.parse_location_text("37.4118, 126.6115")
        self.assertEqual(loc["lat"], 37.4118)
        self.assertEqual(loc["lng"], 126.6115)
        self.assertEqual(loc["source"], "text")

    def test_parse_location_text_labeled_and_json(self):
        loc = hp.parse_location_text("lat=37.4118 lng=126.6115")
        self.assertAlmostEqual(loc["lat"], 37.4118)
        self.assertAlmostEqual(loc["lng"], 126.6115)
        loc2 = hp.parse_location_text('{"lat": 37.4118, "lng": 126.6115, "accuracy_m": 12}')
        self.assertEqual(loc2["accuracy_m"], 12.0)

    def test_parse_location_text_place_only(self):
        loc = hp.parse_location_text("📍 송도동")
        self.assertIsNone(loc["lat"])
        self.assertEqual(loc["place_name"], "송도동")

    def test_parse_location_text_invalid_or_empty(self):
        self.assertIsNone(hp.parse_location_text(""))
        self.assertIsNone(hp.parse_location_text("   "))
        self.assertIsNone(hp.parse_location_text("95.0, 126.0"), "위도 범위를 넘으면 좌표로 쓰지 않는다")

    def test_normalize_location_rejects_zero_zero_and_rounds(self):
        self.assertIsNone(hp.normalize_location({"lat": 0, "lng": 0}))
        self.assertIsNone(hp.normalize_location({"lat": "abc", "lng": "def"}))
        loc = hp.normalize_location({"lat": 37.4118123, "lng": 126.6115456, "accuracy_m": 12.345,
                                     "place_name": "  송도동 ", "source": "pwa", "captured_at": "2026-12-28T07:00:00Z"})
        self.assertEqual(loc["lat"], 37.411812)
        self.assertEqual(loc["lng"], 126.611546)
        self.assertEqual(loc["accuracy_m"], 12.3)
        self.assertEqual(loc["place_name"], "송도동")
        self.assertEqual(loc["source"], "pwa")
        self.assertEqual(loc["captured_at"], "2026-12-28T07:00:00Z")

    def test_parse_location_payload_bytes_and_wrapper(self):
        raw = json.dumps({"lat": 37.4, "lng": 126.6, "source": "pwa"}).encode("utf-8")
        self.assertEqual(hp.parse_location_payload(raw)["lat"], 37.4)
        wrapped = hp.parse_location_payload({"location": {"lat": 37.4, "lng": 126.6}})
        self.assertEqual(wrapped["lng"], 126.6)
        self.assertIsNone(hp.parse_location_payload(b"{}"))

    def test_parse_filename_location(self):
        a = hp.parse_filename_location("20261228-1530_work_abc@37.4118,126.6115.m4a")
        self.assertEqual(a["lat"], 37.4118)
        self.assertEqual(a["source"], "filename")
        b = hp.parse_filename_location("20261228-1530_work_abc_loc-37.4118-126.6115.m4a")
        self.assertEqual(b["lng"], 126.6115)
        self.assertIsNone(hp.parse_filename_location("20261228-1530_work_abc.m4a"))

    def test_nominatim_short_place(self):
        self.assertEqual(hp._nominatim_short_place({"address": {"city": "인천광역시", "county": "연수구",
                                                                 "quarter": "송도동"}}), "송도동")
        self.assertEqual(hp._nominatim_short_place({"address": {"city": "인천광역시", "city_district": "연수구"}}),
                         "인천 연수구")
        self.assertEqual(hp._nominatim_short_place({"display_name": "송도동, 연수구, 인천"}), "송도동")

    def test_resolve_location_geocoder_failure_keeps_coords(self):
        cfg = hp.deep_merge(hp.DEFAULTS, {"location": {"cache_path": ""}})
        with tempfile.TemporaryDirectory() as tmp:
            cfg["location"]["cache_path"] = str(Path(tmp) / "geo.json")
            def boom(lat, lng):
                raise RuntimeError("offline")
            loc = hp.resolve_location({"lat": 37.4118, "lng": 126.6115, "source": "pwa"}, cfg, geocoder=boom)
            self.assertEqual(loc["lat"], 37.4118)
            self.assertIsNone(loc["place_name"])
            # 다음엔 성공 → 캐시에 저장되고 두 번째는 네트워크(가짜) 호출 없이 캐시를 쓴다
            calls = []
            def geo(lat, lng):
                calls.append((lat, lng))
                return "송도동"
            loc2 = hp.resolve_location({"lat": 37.4118, "lng": 126.6115}, cfg, geocoder=geo)
            self.assertEqual(loc2["place_name"], "송도동")
            loc3 = hp.resolve_location({"lat": 37.4118, "lng": 126.6115}, cfg, geocoder=geo)
            self.assertEqual(loc3["place_name"], "송도동")
            self.assertEqual(len(calls), 1, "같은 좌표는 캐시로 다시 묻지 않는다")

    def test_resolve_location_geocode_disabled_keeps_place(self):
        cfg = hp.deep_merge(hp.DEFAULTS, {"location": {"reverse_geocode": False}})
        loc = hp.resolve_location({"lat": 37.4, "lng": 126.6, "place_name": "송도동"}, cfg, geocoder=lambda a, b: "X")
        self.assertEqual(loc["place_name"], "송도동")


class TestTypeClassification(unittest.TestCase):
    RULES = {"family_speakers": ["가족A", "가족B"], "work_speakers": ["직장A", "직장B"]}

    def _c(self, segs, **kw):
        return hp.classify_type(segs, speaker_names=kw.pop("speaker_names", None), rules=self.RULES, **kw)

    def test_family_by_keywords(self):
        segs = [{"start": 0, "end": 4, "text": "주말에 가족 여행 가자. 아이 학교 끝나고 학원 다녀와서 숙제하고."}]
        self.assertEqual(self._c(segs)["type"], "family")

    def test_family_by_speaker_share(self):
        segs = [
            {"start": 0, "end": 5, "speaker": "화자 1", "text": "오늘 저녁 뭐 먹을까"},
            {"start": 5, "end": 10, "speaker": "화자 1", "text": "그거 통화로 알아봤어"},
            {"start": 10, "end": 15, "speaker": "화자 2", "text": "잘 모르겠어 다시 해"},
        ]
        res = hp.classify_type(segs, speaker_names={"화자 1": "가족A", "화자 2": "가족B"}, rules=self.RULES)
        self.assertEqual(res["type"], "family")
        self.assertGreaterEqual(res["family_share"], 0.9)

    def test_family_speaker_surname_prefix_matches(self):
        segs = [{"start": 0, "end": 5, "speaker": "화자 1", "text": "오늘 그냥 쉬자"},
                {"start": 5, "end": 9, "speaker": "화자 1", "text": "내일 다시 하자"}]
        res = hp.classify_type(segs, speaker_names={"화자 1": "김하늘"}, rules={"family_speakers": ["하늘"]})
        self.assertEqual(res["type"], "family", "성이 붙은 이름(김하늘)도 명단의 이름(하늘)과 같은 사람으로 본다")

    def test_family_by_auto_names(self):
        segs = [{"start": 0, "end": 5, "speaker": "화자 1", "text": "오늘 조금 바빠"},
                {"start": 5, "end": 9, "speaker": "화자 1", "text": "내일 다시 얘기하자"}]
        res = hp.classify_type(segs, auto_names={"화자 1": {"name": "가족A", "score": 0.7}}, rules=self.RULES)
        self.assertEqual(res["type"], "family")

    def test_meeting_multi_speaker(self):
        segs = [
            {"start": 0, "end": 4, "speaker": "화자 1", "text": "이번 주 회의 안건은 결재 일정 검토입니다."},
            {"start": 4, "end": 8, "speaker": "화자 2", "text": "담당 기한 정해서 결정 사항 공유드릴게요."},
            {"start": 8, "end": 12, "speaker": "화자 3", "text": "아젠다 순서대로 하나씩 논의합시다."},
        ]
        res = self._c(segs)
        self.assertEqual(res["type"], "meeting")
        self.assertGreaterEqual(res["speaker_count"], 3)

    def test_work_keywords(self):
        segs = [{"start": 0, "end": 5, "speaker": "화자 1",
                 "text": "WPS 용접 절차서와 API 510 품질 검사 도면을 현장에서 확인했습니다."}]
        self.assertEqual(self._c(segs)["type"], "work")

    def test_work_speaker_share(self):
        segs = [
            {"start": 0, "end": 5, "speaker": "화자 1", "text": "오늘 오전에 확인한 자료 보냈어"},
            {"start": 5, "end": 10, "speaker": "화자 2", "text": "네 확인했습니다 다음에 다시 얘기해요"},
        ]
        res = hp.classify_type(segs, speaker_names={"화자 1": "직장A", "화자 2": "직장B"}, rules=self.RULES)
        self.assertEqual(res["type"], "work")

    def test_meal(self):
        segs = [{"start": 0, "end": 4, "speaker": "화자 1", "text": "오늘 점심 카페에서 메뉴 보고 맛집 예약하자."}]
        self.assertEqual(self._c(segs)["type"], "meal")

    def test_study(self):
        segs = [{"start": 0, "end": 4, "speaker": "화자 1", "text": "자격증 시험 공부 강의 교재 복습해야 해."}]
        self.assertEqual(self._c(segs)["type"], "study")

    def test_daily(self):
        segs = [{"start": 0, "end": 4, "speaker": "화자 1", "text": "오늘 날씨 좋네 산책할까 약속 잡자."}]
        self.assertEqual(self._c(segs)["type"], "daily")

    def test_never_defaults_to_work(self):
        segs = [{"start": 0, "end": 4, "speaker": "화자 1", "text": "어 그래 알았어 그냥 응"}]
        res = hp.classify_type(segs, llm_type="work")
        self.assertNotEqual(res["type"], "work", "근거 없는 work 기본값 금지")
        self.assertEqual(res["type"], "daily")
        empty = hp.classify_type([], summary={}, llm_type="work")
        self.assertEqual(empty["type"], "etc", "텍스트가 없으면 etc")

    def test_type_locked_protection(self):
        rec = _rec([{"start": 0, "end": 5, "speaker": "화자 1", "text": "WPS 용접 품질 검사 도면"}],
                   type="meal", type_locked=True)
        res = hp.resolve_record_type(rec, rules=self.RULES)
        self.assertTrue(res["locked"])
        self.assertEqual(res["type"], "meal")
        self.assertIsNone(hp.reclassify_record_dict(rec, {"type_rules": self.RULES}))
        self.assertEqual(rec["type"], "meal")

    def test_reclassify_respects_lock_and_apply_flag(self):
        rec = _rec([{"start": 0, "end": 5, "speaker": "화자 1", "text": "주말에 가족 여행 가자"}], type="work")
        cfg = {"type_rules": self.RULES}
        out = hp.reclassify_record_dict(rec, cfg, apply=False)
        self.assertEqual(out, "family")
        self.assertEqual(rec["type"], "work", "apply=False 면 고치지 않는다")
        out2 = hp.reclassify_record_dict(rec, cfg, apply=True)
        self.assertEqual(out2, "family")
        self.assertEqual(rec["type"], "family")
        self.assertEqual(rec["type_source"], "auto")

    def test_summary_prompt_has_family(self):
        self.assertIn("family", hp.SUMMARY_PROMPT)
        self.assertIn("meeting|work|family|meal|daily|study|etc", hp.SUMMARY_PROMPT)
        self.assertIn("TYPES", "TYPES")
        self.assertIn("family", hp.TYPES)


class TestLocationPipelineLocal(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "_inbox").mkdir()
        self.cfg = hp.deep_merge(hp.DEFAULTS, {
            "backend": "local", "local_root": str(self.root), "engine": "mock",
            "asr": {"engine": "mock"},
            "location": {"enabled": True, "reverse_geocode": False, "cache_path": str(self.root / "geo.json")},
            "type_rules": {"family_speakers": ["가족A"]},
        })
        self.be = hp.LocalBackend(str(self.root))
        self.be.cfg = self.cfg

    def tearDown(self):
        self.tmp.cleanup()

    def test_process_one_saves_location_sidecar_and_not_work_default(self):
        name = "20261228-1530_work_abcd1234.m4a"
        (self.root / "_inbox" / name).write_bytes(b"\x00" * 2048)
        (self.root / "_inbox" / "20261228-1530_work_abcd1234.loc.json").write_text(
            json.dumps({"lat": 37.4118, "lng": 126.6115, "accuracy_m": 15, "source": "pwa",
                        "captured_at": "2026-12-28T15:30:01+09:00"}), encoding="utf-8")
        items = self.be.list_audio(self.be.folder("_inbox"))
        self.assertEqual(len(items), 1)
        items[0]["from_inbox"] = True
        base = hp.process_one(self.be, items[0], self.cfg)
        self.assertEqual(base, "20261228-1530_work_abcd1234")
        month = self.root / "2026-12"
        rec = json.loads((month / f"{base}.json").read_text(encoding="utf-8"))
        self.assertEqual(rec["location"]["lat"], 37.4118)
        self.assertEqual(rec["location"]["lng"], 126.6115)
        self.assertEqual(rec["location"]["accuracy_m"], 15.0)
        self.assertEqual(rec["location"]["source"], "pwa")
        self.assertEqual(rec["type"], "daily", "파일 이름의 work 토큰으로 강제하지 않는다(근거 없는 work 기본값 금지)")
        self.assertEqual(rec["type_source"], "auto")
        self.assertTrue((month / name).exists())
        self.assertTrue((month / f"{base}.loc.json").exists(), "위치 sidecar 도 월 폴더로 함께 옮긴다")

    def test_process_one_uses_geocode_cache_for_place_name(self):
        name = "20261228-1540_work_efgh5678.m4a"
        (self.root / "_inbox" / name).write_bytes(b"\x00" * 2048)
        (self.root / "_inbox" / "20261228-1540_work_efgh5678.loc.json").write_text(
            json.dumps({"lat": 37.4118, "lng": 126.6115}), encoding="utf-8")
        self.cfg["location"]["reverse_geocode"] = True
        # 캐시가 있으면 네트워크 없이 place_name 이 채워진다
        (self.root / "geo.json").write_text(json.dumps({"37.4118,126.6115": "송도동"}), encoding="utf-8")
        items = self.be.list_audio(self.be.folder("_inbox"))
        items[0]["from_inbox"] = True
        base = hp.process_one(self.be, items[0], self.cfg)
        rec = json.loads((self.root / "2026-12" / f"{base}.json").read_text(encoding="utf-8"))
        self.assertEqual(rec["location"]["place_name"], "송도동")

    def test_process_one_without_location_is_null_and_safe(self):
        name = "20261228-1550_work_ijkl9012.m4a"
        (self.root / "_inbox" / name).write_bytes(b"\x00" * 2048)
        items = self.be.list_audio(self.be.folder("_inbox"))
        items[0]["from_inbox"] = True
        base = hp.process_one(self.be, items[0], self.cfg)
        rec = json.loads((self.root / "2026-12" / f"{base}.json").read_text(encoding="utf-8"))
        self.assertIsNone(rec["location"])

    def test_process_one_respects_type_locked(self):
        name = "20261228-1600_work_mnop3456.m4a"
        (self.root / "_inbox" / name).write_bytes(b"\x00" * 2048)
        month = self.root / "2026-12"
        month.mkdir(parents=True, exist_ok=True)
        prev = {"id": "20261228-1600_work_mnop3456", "title": "이전 기록", "type": "meal", "type_locked": True,
                "segments": [], "summary": {}, "location": {"lat": 37.4, "lng": 126.6, "accuracy_m": 10,
                                                             "place_name": "송도동", "source": "pwa"}}
        (month / f"{name[:-4]}.json").write_text(json.dumps(prev, ensure_ascii=False), encoding="utf-8")
        items = self.be.list_audio(self.be.folder("_inbox"))
        items[0]["from_inbox"] = True
        hp.process_one(self.be, items[0], self.cfg, force=True)
        rec = json.loads((month / f"{name[:-4]}.json").read_text(encoding="utf-8"))
        self.assertEqual(rec["type"], "meal", "수동 고정(type_locked)은 재처리해도 유지")
        self.assertTrue(rec["type_locked"])
        self.assertEqual(rec["location"]["place_name"], "송도동", "위치 sidecar 가 없으면 이전 위치를 보존")

    def test_read_item_location_from_pending_json(self):
        name = "20261228-1610_work_qrst7890.m4a"
        (self.root / "_inbox" / name).write_bytes(b"\x00" * 1024)
        (self.root / "_inbox" / "20261228-1610_work_qrst7890.json").write_text(
            json.dumps({"status": "pending", "location": {"lat": 37.41, "lng": 126.61, "source": "pwa"}}),
            encoding="utf-8")
        it = self.be.list_audio(self.be.folder("_inbox"))[0]
        it["from_inbox"] = True
        loc = hp._read_item_location(self.be, it, self.cfg)
        self.assertEqual(loc["lat"], 37.41)


class TestICloudSidecar(unittest.TestCase):
    def setUp(self):
        hi.reset_state()
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "hemory"
        self.dir.mkdir()
        self.cfg = hp.deep_merge(hp.DEFAULTS, {"icloud": {"enabled": True, "dirs": [str(self.dir)]}})
        self.be = FakeUploadBe()
        self.t0 = time.time()

    def tearDown(self):
        hi.reset_state()
        self.tmp.cleanup()

    def put(self, name, data, age=60.0):
        p = self.dir / name
        p.write_bytes(data)
        old = time.time() - age
        os.utime(p, (old, old))
        return p

    def test_audio_with_loc_json_sidecar_uploads_and_deletes_sidecar(self):
        base = "20261228-1530_work_abcd1234"
        self.put(f"{base}.m4a", b"voice-bytes" * 20)
        sc = self.put(f"{base}.loc.json", json.dumps({"lat": 37.4118, "lng": 126.6115, "accuracy_m": 12}).encode())
        self.assertEqual(hi.sidecar_base(f"{base}.loc.json"), base)
        self.assertEqual(hi.sidecar_base("note.txt"), "note")
        hi.pickup_once(self.be, self.cfg, now=self.t0)
        st = hi.pickup_once(self.be, self.cfg, now=self.t0 + 16)
        self.assertEqual(st["uploaded"], 1)
        self.assertEqual(st["sidecar"], 1)
        self.assertEqual(st["sidecar_deleted"], 1)
        names = sorted(f["name"] for f in self.be.files.values())
        self.assertEqual(names, [f"{base}.loc.json", f"{base}.m4a"])
        side = next(f for f in self.be.files.values() if f["name"] == f"{base}.loc.json")
        payload = json.loads(side["data"].decode("utf-8"))
        self.assertEqual(payload["lat"], 37.4118)
        self.assertEqual(payload["source"], "icloud")
        self.assertFalse(sc.exists(), "검증을 통과한 sidecar 만 지운다")

    def test_audio_with_loc_txt_place_name(self):
        base = "20261228-1540_work_efgh5678"
        self.put(f"{base}.m4a", b"voice-bytes" * 20)
        sc = self.put(f"{base}.loc.txt", "📍 송도동".encode("utf-8"))
        hi.pickup_once(self.be, self.cfg, now=self.t0)
        st = hi.pickup_once(self.be, self.cfg, now=self.t0 + 16)
        self.assertEqual(st["sidecar"], 1)
        side = next(f for f in self.be.files.values() if f["name"] == f"{base}.loc.json")
        payload = json.loads(side["data"].decode("utf-8"))
        self.assertEqual(payload["place_name"], "송도동")
        self.assertEqual(payload["source"], "icloud-text")
        self.assertFalse(sc.exists())

    def test_audio_without_sidecar_passes_safely(self):
        base = "20261228-1550_work_ijkl9012"
        self.put(f"{base}.m4a", b"voice-bytes" * 20)
        hi.pickup_once(self.be, self.cfg, now=self.t0)
        st = hi.pickup_once(self.be, self.cfg, now=self.t0 + 16)
        self.assertEqual(st["uploaded"], 1)
        self.assertEqual(st["sidecar"], 0)
        self.assertEqual([f["name"] for f in self.be.files.values()], [f"{base}.m4a"])

    def test_unpaired_txt_is_ignored(self):
        self.put("note.txt", "그냥 메모".encode("utf-8"))
        hi.pickup_once(self.be, self.cfg, now=self.t0)
        st = hi.pickup_once(self.be, self.cfg, now=self.t0 + 16)
        self.assertEqual(self.be.upload_calls, [])
        self.assertEqual(st["sidecar"], 0)
        self.assertTrue((self.dir / "note.txt").exists())

    def test_sidecar_upload_failure_keeps_icloud_copy(self):
        base = "20261228-1600_work_mnop3456"
        self.put(f"{base}.m4a", b"voice-bytes" * 20)
        sc = self.put(f"{base}.loc.json", json.dumps({"lat": 37.41, "lng": 126.61}).encode())

        class BadSideBe(FakeUploadBe):
            def upload_to_inbox(self, name, data, mime="audio/mp4"):
                if name.endswith(".loc.json"):
                    fid = super().upload_to_inbox(name, data, mime)
                    self.files[fid]["size"] += 3          # 검증 실패
                    return fid
                return super().upload_to_inbox(name, data, mime)

        be = BadSideBe()
        hi.pickup_once(be, self.cfg, now=self.t0)
        st = hi.pickup_once(be, self.cfg, now=self.t0 + 16)
        self.assertEqual(st["sidecar_failed"], 1)
        self.assertEqual(st["sidecar"], 0)
        self.assertTrue(sc.exists(), "sidecar 검증 실패 시 iCloud 원본을 지우지 않는다")


class TestTypeRulesStatus(unittest.TestCase):
    def test_save_type_rules_status_writes_private_rules_to_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            be = hp.LocalBackend(str(root))
            cfg = hp.deep_merge(hp.DEFAULTS, {
                "backend": "local", "local_root": str(root),
                "type_rules": {"family_speakers": ["가족A"], "work_speakers": ["직장A"]},
            })
            be.cfg = cfg
            self.assertTrue(hp.save_type_rules_status(be, cfg))
            p = root / "_state" / "type_rules.json"
            self.assertTrue(p.exists())
            data = json.loads(p.read_text(encoding="utf-8"))
            self.assertEqual(data["family_speakers"], ["가족A"])
            self.assertEqual(data["work_speakers"], ["직장A"])
            self.assertEqual(data["fallback"], "daily")


class TestReclassifyDryRun(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.month = self.root / "2026-12"
        self.month.mkdir()
        self.cfg = hp.deep_merge(hp.DEFAULTS, {
            "backend": "local", "local_root": str(self.root),
            "type_rules": {"family_speakers": ["가족A"]},
        })
        self.be = hp.LocalBackend(str(self.root))
        self.be.cfg = self.cfg

    def tearDown(self):
        self.tmp.cleanup()

    def _put(self, base, rec):
        (self.month / f"{base}.json").write_text(json.dumps(rec, ensure_ascii=False), encoding="utf-8")

    def test_dry_run_is_read_only_and_counts(self):
        fam = {"id": "a", "type": "work", "title": "주말 가족 여행",
               "segments": [{"start": 0, "end": 5, "speaker": "화자 1", "text": "주말에 가족 여행 가자 아이 학교 끝나고"}],
               "summary": {}}
        locked = {"id": "b", "type": "meal", "type_locked": True, "title": "점심",
                  "segments": [{"start": 0, "end": 5, "text": "WPS 용접 품질 검사"}], "summary": {}}
        same = {"id": "c", "type": "meal", "title": "점심",
                "segments": [{"start": 0, "end": 5, "text": "오늘 점심 카페에서 메뉴 보고 맛집"}], "summary": {}}
        self._put("20261220-1200_work_aaaaaa", fam)
        self._put("20261220-1300_meal_bbbbbb", locked)
        self._put("20261220-1400_meal_cccccc", same)
        before = {p.name: p.read_text(encoding="utf-8") for p in self.month.glob("*.json")}
        out = rdr.scan(self.be, self.cfg, apply=False)
        self.assertEqual(out["total"], 3)
        self.assertEqual(out["locked"], 1)
        self.assertEqual(out["changed"], 1)
        self.assertEqual(out["unchanged"], 1)
        self.assertEqual(out["transitions"], {"work->family": 1})
        after = {p.name: p.read_text(encoding="utf-8") for p in self.month.glob("*.json")}
        self.assertEqual(before, after, "드라이런은 어떤 파일도 쓰지 않는다")

    def test_apply_updates_only_unlocked(self):
        fam = {"id": "a", "type": "work", "title": "",
               "segments": [{"start": 0, "end": 5, "text": "주말에 가족 여행 가자 아이 학교"}], "summary": {}}
        locked = {"id": "b", "type": "work", "type_locked": True, "title": "",
                  "segments": [{"start": 0, "end": 5, "text": "주말에 가족 여행 가자"}], "summary": {}}
        self._put("20261220-1200_work_aaaaaa", fam)
        self._put("20261220-1300_work_bbbbbb", locked)
        out = rdr.scan(self.be, self.cfg, apply=True)
        self.assertEqual(out["written"], 1)
        a = json.loads((self.month / "20261220-1200_work_aaaaaa.json").read_text(encoding="utf-8"))
        b = json.loads((self.month / "20261220-1300_work_bbbbbb.json").read_text(encoding="utf-8"))
        self.assertEqual(a["type"], "family")
        self.assertEqual(a["type_source"], "auto")
        self.assertEqual(b["type"], "work", "type_locked 는 --apply 로도 바꾸지 않는다")

    def test_old_record_without_location_or_lock_is_compatible(self):
        old = {"id": "old", "title": "예전 기록", "type": "work",
               "segments": [{"start": 0, "end": 5, "speaker": "화자 1", "text": "오늘 날씨 좋네 산책할까"}],
               "summary": {"one_line": "산책 얘기"}}
        self._put("20261120-0900_work_oldold", old)
        out = rdr.scan(self.be, self.cfg, apply=True)
        self.assertEqual(out["total"], 1)
        self.assertEqual(out["locked"], 0)
        r = json.loads((self.month / "20261120-0900_work_oldold.json").read_text(encoding="utf-8"))
        self.assertEqual(r["type"], "daily")
        self.assertNotIn("location", r)


if __name__ == "__main__":
    unittest.main(verbosity=2)
