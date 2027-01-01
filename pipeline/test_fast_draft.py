#!/usr/bin/env python3
"""--fast-draft (TinyASR 초안 전사, 2027-01-01) 단위 테스트 — 모델·바이너리 없이 로직만 검증."""
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import hemory_pipeline as hp


class TestHotScoreGuard(unittest.TestCase):
    def test_safe_range_passes_through(self):
        for v in (0, 0.0, 1.5, 2.0, 3.0):
            score, clamped = hp.clamp_hot_score(v)
            self.assertAlmostEqual(score, float(v))
            self.assertFalse(clamped, v)

    def test_above_cap_is_clamped(self):
        # 2027-01-01 실측: score 6.0 이상에서 출력이 'ut ut ut…' 반복으로 붕괴 → 상한 3.0
        for v in (3.01, 4, 6.0, 10.0, 999):
            score, clamped = hp.clamp_hot_score(v)
            self.assertEqual(score, 3.0)
            self.assertTrue(clamped, v)
        self.assertEqual(hp.TINYASR_HOT_SCORE_MAX, 3.0)

    def test_bad_values_are_safe(self):
        for v in (None, "abc", "", float("nan")):
            score, clamped = hp.clamp_hot_score(v)
            self.assertEqual(score, 0.0)
            self.assertFalse(clamped)
        score, clamped = hp.clamp_hot_score(-5)
        self.assertEqual(score, 0.0)
        self.assertFalse(clamped)


class TestTinyasrSettings(unittest.TestCase):
    def test_defaults_and_overrides(self):
        ts = hp.tinyasr_settings({})
        self.assertTrue(ts["bin"].endswith("hemory-pipeline/tinyasr/tinyasr_cli"))
        self.assertEqual(ts["lang"], "ko")
        self.assertEqual(ts["beam"], 4)
        self.assertEqual(ts["threads"], 4)
        ts2 = hp.tinyasr_settings({"tinyasr": {"bin": "/x/tinyasr_cli", "beam": 2, "hot_score": 2.5}})
        self.assertEqual(ts2["bin"], "/x/tinyasr_cli")
        self.assertEqual(ts2["beam"], 2)
        self.assertEqual(ts2["hot_score"], 2.5)
        self.assertEqual(ts2["asr"], ts["asr"])

    def test_missing_assets_message(self):
        ts = hp.tinyasr_settings({"tinyasr": {"bin": "/nope/a", "asr": "/nope/b", "vad": "/nope/c"}})
        with self.assertRaises(FileNotFoundError) as cm:
            hp.tinyasr_check_assets(ts)
        self.assertIn("TinyASR 자산이 없습니다", str(cm.exception))


class TestWordsToText(unittest.TestCase):
    def test_join_rule_and_sentences(self):
        words = [
            {"text": "하", "start": 0.0, "end": 0.2, "join": False},
            {"text": "고", "start": 0.2, "end": 0.4, "join": True},
            {"text": "싶", "start": 0.4, "end": 0.6, "join": False},
            {"text": "어", "start": 0.6, "end": 0.8, "join": True},
            {"text": "요.", "start": 0.8, "end": 1.0, "join": True},
            {"text": "저", "start": 1.2, "end": 1.4, "join": False},
            {"text": "희.", "start": 1.4, "end": 1.6, "join": True},
            {"text": "\\n\\n", "start": 1.6, "end": 1.6, "join": True},   # CLI JSON 문단 경계 토큰(역슬래시+n)
            {"text": "다", "start": 2.0, "end": 2.2, "join": False},
            {"text": "음", "start": 2.2, "end": 2.4, "join": True},
        ]
        text, segs = hp.tinyasr_words_to_text(words)
        self.assertEqual(text, "하고 싶어요. 저희.\n\n다음")
        self.assertEqual(len(segs), 3)
        self.assertEqual(segs[0]["text"], "하고 싶어요.")
        self.assertEqual((segs[0]["start"], segs[0]["end"]), (0.0, 1.0))
        self.assertEqual(segs[2]["text"], "다음")
        self.assertEqual(segs[2]["start"], 2.0)

    def test_empty(self):
        self.assertEqual(hp.tinyasr_words_to_text([]), ("", []))


class TestCliSurface(unittest.TestCase):
    def test_help_lists_fast_draft(self):
        out = subprocess.run([sys.executable, str(Path(__file__).resolve().parent / "hemory_pipeline.py"), "--help"],
                             capture_output=True, text=True, timeout=60).stdout
        for flag in ("--fast-draft", "--out", "--hot", "--hot-score"):
            self.assertIn(flag, out)

    def test_main_path_untouched(self):
        # 기본 전사 경로(transcribe_whisper 호출)는 --fast-draft 로 바뀌지 않는다
        src = (Path(__file__).resolve().parent / "hemory_pipeline.py").read_text(encoding="utf-8")
        self.assertIn("def transcribe_whisper(", src)
        self.assertIn("def transcribe_mlx(", src)
        self.assertIn("if args.fast_draft:\n        sys.exit(fast_draft(", src)
        # fast_draft 는 드라이브·업로드·파일 쓰기(JSON)를 하지 않는다 — out 폴더에 draft txt 만
        body = src[src.index("def fast_draft("):src.index("def gemini_generate(")]
        for bad in ("render_upload", "upload_api", "process_one", "write_json", "move("):
            self.assertNotIn(bad, body)


if __name__ == "__main__":
    unittest.main()
