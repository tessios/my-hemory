#!/usr/bin/env python3
"""목소리 색인 로직 테스트 — 모델(torch) 없이 numpy 만으로 돈다.

  python3 pipeline/test_voice.py
"""
import json
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import hemory_voice as hv  # noqa: E402


def vec(seed, dim=16, noise=0.0):
    rng = np.random.default_rng(seed)
    v = rng.normal(size=dim).astype(np.float32)
    if noise:
        v = v + rng.normal(scale=noise, size=dim).astype(np.float32)
    return hv.l2(v)


class TestVoice(unittest.TestCase):
    def test_cosine(self):
        a = vec(1)
        self.assertAlmostEqual(hv.cosine(a, a), 1.0, places=4)
        self.assertLess(hv.cosine(a, vec(2)), 0.6)

    def test_cluster_same_speaker(self):
        a, a2, b = vec(1), vec(1, noise=0.05), vec(9)
        labels = hv.cluster_embeddings([a, a2, b], threshold=0.6)
        self.assertEqual(labels[0], labels[1])
        self.assertNotEqual(labels[0], labels[2])

    def test_short_segment_label_minus_one(self):
        labels = hv.cluster_embeddings([vec(1), np.zeros(0, dtype=np.float32)], threshold=0.6)
        self.assertEqual(labels[1], -1)

    def test_voiceprint_update_and_match(self):
        # 색인 자격(기록 2개·30초)을 채워야 자동 이름 후보가 된다
        vp = hv.empty_voiceprints("test")
        hv.upsert_sample(vp, "김윤찬", "rec-1", [vec(1), vec(1, noise=0.05)], sec=30)
        hv.upsert_sample(vp, "김윤찬", "rec-2", [vec(1, noise=0.02)], sec=20)
        self.assertTrue(hv.index_ready(vp["people"]["김윤찬"]))
        hit = hv.match_names({0: vec(1, noise=0.08), 1: vec(9)}, vp, threshold=0.85, sec_by_cluster={0: 30, 1: 30})
        self.assertIn(0, hit)
        self.assertEqual(hit[0][0], "김윤찬")
        self.assertNotIn(1, hit)

    def test_index_needs_two_records(self):
        vp = hv.empty_voiceprints("test")
        hv.upsert_sample(vp, "손님", "rec-1", [vec(3)], sec=60)
        self.assertFalse(hv.index_ready(vp["people"]["손님"]), "한 번 나온 목소리로는 자동 이름을 붙이지 않는다")
        hit = hv.match_names({0: vec(3)}, vp, threshold=0.5, sec_by_cluster={0: 60})
        self.assertEqual(hit, {})

    def test_short_speaker_not_named(self):
        vp = hv.empty_voiceprints("test")
        hv.upsert_sample(vp, "김윤찬", "r1", [vec(1)], sec=30)
        hv.upsert_sample(vp, "김윤찬", "r2", [vec(1)], sec=30)
        hit = hv.match_names({0: vec(1)}, vp, threshold=0.5, sec_by_cluster={0: 5})
        self.assertEqual(hit, {}, "5초짜리 화자에게는 이름을 붙이지 않는다")

    def test_names_are_one_to_one(self):
        vp = hv.empty_voiceprints("test")
        hv.upsert_sample(vp, "김윤찬", "r1", [vec(1)], sec=30)
        hv.upsert_sample(vp, "김윤찬", "r2", [vec(1)], sec=30)
        hit = hv.match_names({0: vec(1), 1: vec(1, noise=0.01)}, vp, threshold=0.5,
                             sec_by_cluster={0: 30, 1: 30})
        self.assertEqual(len(hit), 1, "같은 녹음에서 한 이름은 한 화자에게만")

    def test_center_vectors_removes_common_component(self):
        base = vec(5)
        E = [hv.l2(base + vec(i, noise=0.05)) for i in range(6)]
        C = hv.center_vectors(E)
        self.assertTrue(all(abs(float(np.linalg.norm(v)) - 1.0) < 1e-4 for v in C))
        # 공통 성분을 뺐으므로 같은 무리에 속한 벡터들의 평균은 거의 0 에 가까워야 한다
        self.assertLess(abs(float(np.mean([float(v @ C[0]) for v in C]))), 0.6)

    def test_match_needs_margin(self):
        vp = hv.empty_voiceprints("test")
        a = vec(1)
        hv.update_voiceprint(vp, "A", [a])
        hv.update_voiceprint(vp, "B", [vec(1, noise=0.01)])   # 거의 같은 목소리 두 이름
        hit = hv.match_names({0: a}, vp, threshold=0.5, margin=0.5)
        self.assertEqual(hit, {}, "1·2등 차이가 작으면 붙이지 않는다")

    def test_update_keeps_dimension_and_count(self):
        vp = hv.empty_voiceprints("test")
        hv.update_voiceprint(vp, "A", [vec(1)])
        hv.update_voiceprint(vp, "A", [vec(1, noise=0.1)])
        rec = vp["people"]["A"]
        self.assertEqual(len(rec["vec"]), 16)
        self.assertEqual(rec["n"], 2)
        self.assertAlmostEqual(float(np.linalg.norm(rec["vec"])), 1.0, places=3)

    def test_method_mismatch_ignored(self):
        vp = hv.empty_voiceprints("resemblyzer")
        vp["people"]["A"] = {"vec": [0.1] * 8, "n": 1}
        # 차원이 다르면 비교하지 않는다
        self.assertEqual(hv.match_names({0: vec(1, dim=16)}, vp), {})

    def test_assign_speakers_labels_and_names(self):
        segs = [{"i": 0, "start": 0, "end": 2, "text": "a"}, {"i": 1, "start": 2, "end": 4, "text": "b"}]
        sr = hv.SAMPLE_RATE
        wav = np.concatenate([np.sin(np.arange(sr * 2) * 0.05).astype(np.float32),
                              np.sin(np.arange(sr * 2) * 0.5).astype(np.float32) * 0.8])
        emb = hv.Embedder("mfcc")
        res = hv.assign_speakers(segs, wav, emb, hv.empty_voiceprints(emb.name))
        self.assertEqual(len(res["segments"]), 2)
        for s in res["segments"]:
            self.assertTrue(s["speaker"].startswith("화자"), s)
        self.assertTrue(all(isinstance(x, str) for x in res["speakers"]))

    def test_label_for_cluster(self):
        self.assertEqual(hv.label_for_cluster(0), "화자 1")
        self.assertEqual(hv.label_for_cluster(2), "화자 3")


class TestFiles(unittest.TestCase):
    def test_pipeline_has_no_prune_and_voice_hook(self):
        root = Path(__file__).resolve().parent
        pipe = (root / "hemory_pipeline.py").read_text(encoding="utf-8")
        self.assertNotIn("_run_prune", pipe, "자동 정리 호출이 남아 있으면 안 된다")
        self.assertIn("_apply_voice", pipe)
        self.assertIn("harvest-voice", pipe)
        sh = (root / "run-hemory.sh").read_text(encoding="utf-8")
        self.assertNotIn("hemory_prune", sh)

    def test_voiceprint_schema(self):
        vp = hv.empty_voiceprints("resemblyzer")
        self.assertEqual(vp["schema"], "hemory.voiceprints.v1")
        self.assertEqual(vp["method"], "resemblyzer")
        self.assertEqual(vp["people"], {})


if __name__ == "__main__":
    unittest.main(verbosity=2)
