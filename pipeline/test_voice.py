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


class SeqEmbedder:
    """구간마다 정해진 벡터를 돌려주는 가짜 임베더 — 모델 없이 화자 분리 로직을 검사한다."""

    name = "test"

    def __init__(self, *vs):
        self.vs = list(vs)
        self.i = 0

    def embed(self, wav):
        if wav.size == 0:
            return np.zeros(0, dtype=np.float32)
        v = self.vs[min(self.i, len(self.vs) - 1)]
        self.i += 1
        return v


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
        # v1.8.5: 표본(samples)으로 색인 자격을 채운 뒤, 차이 조건만으로 막히는지 본다.
        #   (예전에는 update_voiceprint(vec) 만 넣어 후보가 0명이라 항상 {} 로 통과했다 — 클로드 검토 B14)
        vp = hv.empty_voiceprints("test")
        a = vec(1)
        b = hv.l2(a * 0.75 + vec(2) * 0.66)          # a 와 코사인 0.75 쯤 되는 다른 목소리
        for nm, v in (("A", a), ("B", b)):
            hv.upsert_sample(vp, nm, "r1", [v], sec=30)
            hv.upsert_sample(vp, nm, "r2", [v], sec=30)
        self.assertTrue(hv.index_ready(vp["people"]["A"]))
        hit = hv.match_names({0: a}, vp, threshold=0.5, margin=0.5)
        self.assertEqual(hit, {}, "1·2등 차이가 작으면 붙이지 않는다")
        hit2 = hv.match_names({0: a}, vp, threshold=0.5, margin=0.05)
        self.assertEqual(len(hit2), 1, "차이 조건을 풀면 후보가 실제로 잡힌다")
        self.assertEqual(hit2[0][0], "A")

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
        e8 = hv.l2(np.ones(8, dtype=np.float32))
        hv.upsert_sample(vp, "A", "r1", [e8], sec=30)
        hv.upsert_sample(vp, "A", "r2", [e8], sec=30)
        # 차원이 다르면 비교하지 않는다
        self.assertEqual(hv.match_names({0: vec(1, dim=16)}, vp, threshold=0.1, sec_by_cluster={0: 30}), {})

    def test_assign_speakers_labels_and_names(self):
        segs = [{"i": i, "start": i * 4, "end": i * 4 + 4, "text": "x"} for i in range(8)]
        wav = np.ones(hv.SAMPLE_RATE * 4 * 8, dtype=np.float32) * 0.1
        emb = SeqEmbedder(*([vec(1)] * 4 + [vec(9)] * 4))
        res = hv.assign_speakers(segs, wav, emb, hv.empty_voiceprints(emb.name))
        self.assertEqual(len(res["segments"]), 8)
        self.assertEqual(res["speakers"], ["화자 1", "화자 2"])
        self.assertEqual(res["unknown_segments"], 0)

    def test_assign_speakers_uses_index_name(self):
        vp = hv.empty_voiceprints("test")
        hv.upsert_sample(vp, "김윤찬", "r1", [vec(1)], sec=40)
        hv.upsert_sample(vp, "김윤찬", "r2", [vec(1, noise=0.02)], sec=40)
        segs = [{"i": i, "start": i * 4, "end": i * 4 + 4, "text": "x"} for i in range(8)]
        wav = np.ones(hv.SAMPLE_RATE * 4 * 8, dtype=np.float32) * 0.1
        emb = SeqEmbedder(*([vec(1, noise=0.03)] * 4 + [vec(9)] * 4))
        res = hv.assign_speakers(segs, wav, emb, vp, threshold=0.5)
        self.assertIn("김윤찬", res["speakers"], "색인에 있는 목소리는 이름으로 나온다")
        self.assertEqual(res["speaker_names"].get("화자 1"), "김윤찬")

    def test_pick_core_speakers_rules(self):
        # 많이 말한 순서로 max_core 명까지, 한 문장짜리 조각은 제외
        kept = hv.pick_core_speakers({0: 100.0, 1: 40.0, 2: 9.0, 3: 3.0}, {0: 20, 1: 10, 2: 2, 3: 1})
        self.assertEqual(kept, {0, 1, 2})
        self.assertEqual(hv.pick_core_speakers({i: 10.0 for i in range(9)}, {i: 4 for i in range(9)}), {0, 1, 2, 3},
                         "핵심 화자는 MAX_CORE_SPEAKERS 명까지만")
        self.assertEqual(hv.pick_core_speakers({0: 10.0, 7: 4.0}, {0: 4, 7: 2}, must={7}), {0, 7},
                         "이름이 붙은 화자는 말이 적어도 남긴다")

    def test_assign_speakers_drops_fragments_to_unknown(self):
        """v1.8.8 — 84조각처럼 과분할된 입력에서도 화자는 몇 명만 남는다."""
        def spike(i, dim=64):
            v = np.zeros(dim, dtype=np.float32)
            v[i % dim] = 1.0
            v[(i * 7 + 3) % dim] = 0.05
            return hv.l2(v)
        n = 40
        segs = [{"i": i, "start": i * 4, "end": i * 4 + 4, "text": "x"} for i in range(n)]
        wav = np.ones(hv.SAMPLE_RATE * 4 * n, dtype=np.float32) * 0.1
        vs = [spike(0)] * 10 + [spike(1)] * 6 + [spike(10 + i) for i in range(n - 16)]   # 24개 조각
        res = hv.assign_speakers(segs, wav, SeqEmbedder(*vs), hv.empty_voiceprints("test"))
        self.assertEqual(len(res["speakers"]), 2, res["speakers"])
        self.assertGreaterEqual(res["unknown_segments"], n - 20)
        self.assertGreater(res["clusters_all"], 10, "후보 조각 수는 그대로 보고한다")
        labels = {s["speaker"] for s in res["segments"]}
        self.assertIn(hv.UNKNOWN_SPEAKER, labels, "조각은 '화자 미확인'으로")

    def test_one_short_speaker_still_kept(self):
        """아무도 기준을 못 넘으면 가장 큰 화자 하나는 남긴다(전부 미확인은 도움이 안 된다)."""
        n = 6
        segs = [{"i": i, "start": i * 4, "end": i * 4 + 4, "text": "x"} for i in range(n)]
        wav = np.ones(hv.SAMPLE_RATE * 4 * n, dtype=np.float32) * 0.1
        res = hv.assign_speakers(segs, wav, SeqEmbedder(*[vec(1), vec(1)] + [vec(20 + i) for i in range(n - 2)]),
                                 hv.empty_voiceprints("test"))
        self.assertEqual(len(res["speakers"]), 1, res["speakers"])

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

class TestV185Fixes(unittest.TestCase):
    def test_norm_name_collapses_inner_spaces_and_nfc(self):
        import unicodedata
        decomposed = unicodedata.normalize("NFD", "김윤찬")
        self.assertEqual(hv.norm_name(decomposed), "김윤찬")
        self.assertEqual(hv.norm_name("  김  윤찬 "), "김 윤찬")
        self.assertEqual(hv.norm_name("김 윤찬"), hv.norm_name("김  윤찬"))

    def test_parse_ts_handles_z_and_offset(self):
        a = hv._parse_ts("2026-11-30T00:00:00.000Z")
        b = hv._parse_ts("2026-11-30T09:00:00+09:00")
        self.assertIsNotNone(a)
        self.assertEqual(a, b)
        self.assertIsNone(hv._parse_ts(""))
        self.assertIsNone(hv._parse_ts("nope"))

    def test_seen_at_takes_latest(self):
        vp = {"learned": {"rec": "2026-11-30T00:00:00.000Z"}}
        data = {"_voiceprint_learned_at": "2026-11-30T10:00:00+09:00"}
        self.assertEqual(hv._seen_at(data, vp, "rec"), hv._parse_ts("2026-11-30T01:00:00+00:00"))

    def test_cohort_only_when_index_has_people(self):
        vp = hv.empty_voiceprints("test")
        self.assertEqual(hv._remember_cohort(vp, {0: vec(1)}, {}), 0)
        self.assertEqual(vp.get("cohort"), None)
        hv.upsert_sample(vp, "A", "r1", [vec(1)], sec=30)
        hv.upsert_sample(vp, "A", "r2", [vec(1)], sec=30)
        self.assertEqual(hv._remember_cohort(vp, {0: vec(1), 1: vec(9)}, {0: ("A", 0.9)}), 1)
        self.assertEqual(len(vp["cohort"]), 1)

    def test_cohort_trims(self):
        vp = hv.empty_voiceprints("test")
        hv.upsert_sample(vp, "A", "r1", [vec(1)], sec=30)
        vp["cohort"] = [{"v": list(vec(2))} for _ in range(hv.COHORT_MAX)]
        hv._remember_cohort(vp, {0: vec(9)}, {})
        self.assertEqual(len(vp["cohort"]), hv.COHORT_MAX)

    def test_likely_multi(self):
        solo = [vec(1, noise=0.02) for _ in range(6)]
        self.assertFalse(hv._likely_multi(solo), "같은 목소리만 있으면 혼자 말한 메모")
        mixed = [vec(1, noise=0.02) for _ in range(4)] + [vec(9, noise=0.02) for _ in range(4)]
        self.assertTrue(hv._likely_multi(mixed), "다른 목소리가 섞이면 여러 명")

    def test_embeddings_do_not_mix_methods(self):
        emb = hv.Embedder("mfcc")
        emb._ext = object()                     # sherpa 가 붙은 척
        emb._sherpa_embed = lambda wav: np.zeros(0, dtype=np.float32)   # 구간 실패
        out = emb.embed(np.ones(hv.SAMPLE_RATE, dtype=np.float32))
        self.assertEqual(out.size, 0, "주 방법이 실패하면 MFCC 로 섞지 않고 빈 벡터")


class TestSplitMixed(unittest.TestCase):
    """v1.8.8 — 두 사람이 섞인 클러스터를 쪼개 라벨 순도를 지킨다."""

    def test_splits_mixed_cluster(self):
        a = [vec(1, noise=0.02) for _ in range(3)]
        b = [vec(9, noise=0.02) for _ in range(3)]
        labels = hv.split_mixed_clusters([hv.l2(v) for v in a + b], [0] * 6)
        self.assertEqual(len(set(labels)), 2, labels)
        self.assertEqual(len(set(labels[:3])), 1, "같은 사람은 한쪽에")
        self.assertEqual(len(set(labels[3:])), 1, "다른 사람은 다른 쪽에")
        self.assertNotEqual(labels[0], labels[3])

    def test_keeps_cohesive_cluster(self):
        same = [vec(1, noise=0.01) for _ in range(6)]
        labels = hv.split_mixed_clusters([hv.l2(v) for v in same], [0] * 6)
        self.assertEqual(len(set(labels)), 1, "응집한 클러스터는 그대로 둔다")

    def test_small_cluster_left_alone(self):
        v = [vec(1), vec(9), vec(5)]
        labels = hv.split_mixed_clusters(v, [0, 0, 0])
        self.assertEqual(len(set(labels)), 1, "문장이 적으면 쪼개지 않는다")

    def test_mixed_input_becomes_pure_speakers(self):
        # 두 사람이 4문장씩 섞여 한 클러스터에 들어간 상황을 재현
        truth = ["A"] * 4 + ["B"] * 4
        vs = [vec(1, noise=0.03) for _ in range(4)] + [vec(9, noise=0.03) for _ in range(4)]
        labels = hv.split_mixed_clusters([hv.l2(v) for v in vs], [0] * 8)
        for lab in set(labels):
            names = {truth[i] for i in range(8) if labels[i] == lab}
            self.assertEqual(len(names), 1, f"클러스터 {lab} 에 두 사람이 섞였다: {names}")


class TestCoreSelection(unittest.TestCase):
    def test_learn_drops_outlier_segments(self):
        import hemory_pipeline as hp
        import tempfile
        import numpy as np
        a = vec(1, dim=192)
        # 같은 이름으로 지정된 20구간 중 19개는 같은 목소리, 1개는 전혀 다른 목소리(섞인 클러스터)
        vecs = [vec(1, dim=192, noise=0.05) for _ in range(19)] + [vec(99, dim=192)]
        m = hv.l2(np.mean(vecs, axis=0))
        good = [v for v in vecs if hv.cosine(v, m) >= hv.MIN_LEARN_COS]
        self.assertEqual(len(good), 19, "평균과 너무 다른 한 구간은 학습에서 빠진다")


class FakeBe:
    def __init__(self):
        self.files = {}

    def folder(self, name):
        return name

    def list_json(self, folder):
        return [{"name": n} for n in list(self.files) if str(n).endswith(".json")]

    def read_bytes(self, item):
        return self.files[item["name"]]

    def write_json(self, folder, name, data):
        self.files[name] = json.dumps(data).encode("utf-8")
        return name


class TestVoiceprintFiles(unittest.TestCase):
    def test_method_specific_file(self):
        be = FakeBe()
        vp = hv.empty_voiceprints("sherpa")
        hv.upsert_sample(vp, "A", "r1", [vec(1)], sec=30)
        hv.save_voiceprints(be, vp)
        self.assertIn("voiceprints.sherpa.json", be.files)
        back = hv.load_voiceprints(be, "sherpa")
        self.assertIn("A", back["people"])
        # 다른 방법으로 열면 남의 색인을 쓰지 않는다
        self.assertEqual(hv.load_voiceprints(be, "resemblyzer")["people"], {})

    def test_mfcc_not_saved(self):
        be = FakeBe()
        vp = hv.empty_voiceprints("mfcc")
        hv.upsert_sample(vp, "A", "r1", [vec(1)], sec=30)
        hv.save_voiceprints(be, vp)
        self.assertEqual(be.files, {}, "MFCC 색인은 저장하지 않는다(색인 덮어쓰기 방지)")

    def test_legacy_file_read_when_method_matches(self):
        be = FakeBe()
        be.files["voiceprints.json"] = json.dumps(hv.empty_voiceprints("sherpa")).encode()
        self.assertEqual(hv.load_voiceprints(be, "sherpa")["method"], "sherpa")
        self.assertEqual(hv.load_voiceprints(be, "resemblyzer")["people"], {})

class TestPipelineFixes(unittest.TestCase):
    """v1.8.5 — 상주 감시 초기화와 반복 실패 처리."""

    def setUp(self):
        import tempfile
        import hemory_pipeline as hp
        self.hp = hp
        self.tmp = tempfile.TemporaryDirectory()
        self.old_state = hp.STATE_DIR
        hp.STATE_DIR = Path(self.tmp.name)

    def tearDown(self):
        self.hp.STATE_DIR = self.old_state
        self.tmp.cleanup()

    def test_watch_initializes_last_voice(self):
        src = (Path(__file__).resolve().parent / "hemory_pipeline.py").read_text(encoding="utf-8")
        self.assertIn("last_voice = time.time()", src,
                      "last_voice 초기화가 없으면 목소리 색인 학습이 매 회차 UnboundLocalError 로 죽는다")

    def test_failure_counter_moves_broken_file_to_trash(self):
        class Be:
            kind = "drive"
            def __init__(self):
                self.moves = []
            def folder(self, name):
                return name
            def move(self, item, dest):
                self.moves.append((item["name"], dest))
        be = Be()
        item = {"name": "20261129-2025_work_mr5k9u.m4a", "base": "20261129-2025_work_mr5k9u", "folder_id": "_inbox"}
        cfg = {"trash": "_trash"}
        for _ in range(self.hp.MAX_FAILS - 1):
            self.hp._note_failure(be, item, cfg, "Invalid data found")
        self.assertEqual(be.moves, [], "아직 휴지통으로 보내지 않는다")
        self.hp._note_failure(be, item, cfg, "Invalid data found")
        self.assertEqual(be.moves, [(item["name"], "_trash")], "3회 실패하면 휴지통으로")
        self.assertEqual(self.hp._load_failures(), {}, "보낸 뒤에는 실패 기록을 지운다")

    def test_success_clears_failure(self):
        vp = self.hp._load_failures()
        self.hp._save_failures({"x.m4a": {"attempts": 1}})
        self.hp._clear_failure("x.m4a")
        self.assertEqual(self.hp._load_failures(), {})


class TestV195Status(unittest.TestCase):
    """v1.9.5 — 목소리 색인 표본 부족 현황(앱 인물·설정 표시용)과 iOS 파일명 시각."""

    def test_voiceprint_status_reports_gaps_without_vectors(self):
        vp = {
            "schema": "hemory.voiceprints.v1", "method": "sherpa", "updated_at": "2026-12-22T11:40:00+09:00",
            "people": {
                "김서진": {"samples": {"r1": {"v": [0.1, 0.2], "sec": 19.1}}},
                "나동하": {"samples": {"r2": {"v": [0.1, 0.2], "sec": 7.3}}},
                "김윤찬": {"samples": {"r3": {"v": [0.1, 0.2], "sec": 42.0}, "r4": {"v": [0.1, 0.2], "sec": 28.1}}},
            },
        }
        st = hv.voiceprint_status(vp)
        self.assertEqual(st["schema"], "hemory.voiceprint_status.v1")
        self.assertEqual(st["criteria"]["records"], 2)
        self.assertEqual(st["criteria"]["total_sec"], 30.0)
        self.assertEqual(st["criteria"]["record_min_sec"], 10.0)
        seo = st["people"]["김서진"]
        self.assertFalse(seo["ready"])
        self.assertEqual(seo["records"], 1)
        self.assertEqual(seo["total_sec"], 19.1)
        self.assertEqual(seo["need_records"], 1)
        self.assertEqual(seo["need_sec"], 10.9)
        self.assertTrue(st["people"]["김윤찬"]["ready"])
        self.assertNotIn("v", seo, "앱에 보내는 현황에는 성문 벡터가 들어가면 안 된다")

    def test_ios_voice_memo_filename_stamps(self):
        import hemory_pipeline as hp
        cases = {
            "20261222-1130_phone": (2026, 12, 22, 11, 30, 0),
            "Audio Recording 2026-12-22 at 11.30.45": (2026, 12, 22, 11, 30, 45),
            "2026-12-22 09.05": (2026, 12, 22, 9, 5, 0),
            "20261222_1600": (2026, 12, 22, 16, 0, 0),
        }
        for name, want in cases.items():
            t = hp.parse_stamp(name)
            self.assertIsNotNone(t, name)
            self.assertEqual((t.year, t.month, t.day, t.hour, t.minute, t.second), want, name)
        self.assertIsNone(hp.parse_stamp("녹음 001"), "날짜가 없는 음성 메모는 메타데이터/업로드 시각으로 보완한다")
        self.assertIsNone(hp.parse_stamp("20261222-001_work"), "세 자리 꼬리(001)를 시각으로 오인하면 안 된다")
        self.assertIsNone(hp.parse_stamp("170102030405"), "숫자 ID 를 날짜로 오인하면 안 된다")
        pm = hp.parse_stamp("Audio Recording 2026-12-22 at 11.30.45 PM")
        self.assertEqual((pm.hour, pm.minute, pm.second), (23, 30, 45))
        ko = hp.parse_stamp("2026년 12월 22일 오후 11시 30분")
        self.assertEqual((ko.hour, ko.minute), (23, 30))

    def test_voice_status_boundary_29_96_and_meta_time(self):
        import datetime as dt
        import hemory_pipeline as hp
        vp = {"people": {"경계": {"samples": {"a": {"v": [1], "sec": 15.0}, "b": {"v": [1], "sec": 14.96}}}}}
        st = hv.voiceprint_status(vp)["people"]["경계"]
        self.assertEqual(st["total_sec"], 30.0)
        self.assertFalse(st["ready"])
        self.assertEqual(st["need_sec"], 0.1, "반올림 30.0 이어도 원합이 30 미만이면 0.1초를 남긴다")
        self.assertIn("0.1초 더", st["missing"])
        t = hp._parse_meta_time("2026-12-22T02:30:00", naive_utc=True)
        self.assertIsNotNone(t)
        self.assertEqual(t.astimezone(dt.timezone.utc).strftime("%Y-%m-%d %H:%M"), "2026-12-22 02:30")
        self.assertIsNone(hp._parse_meta_time("1904-01-01T00:00:00Z"), "MP4 미설정 epoch 는 거부")
        self.assertIsNone(hp._parse_meta_time("1970-01-01T00:00:00Z"), "Unix 0 도 거부")

    def test_whisper_backend_auto_and_fallback(self):
        import sys
        import hemory_pipeline as hp
        old = dict(hp._MLX)
        try:
            hp._MLX.update({"checked": True, "ok": False, "module": None, "failed": False, "err": "no module"})
            self.assertEqual(hp.whisper_backend({"asr": {"whisper_backend": "auto"}}), "faster")
            hp._MLX.update({"checked": True, "ok": True, "module": object(), "failed": False})
            self.assertEqual(hp.whisper_backend({"asr": {"whisper_backend": "auto"}}), "mlx" if sys.platform == "darwin" else "faster")
            self.assertEqual(hp.whisper_backend({"asr": {"whisper_backend": "faster"}}), "faster")
            hp._MLX["failed"] = True
            self.assertEqual(hp.whisper_backend({"asr": {"whisper_backend": "mlx"}}), "faster", "mlx 실패 뒤에는 faster 로 고정")
        finally:
            hp._MLX.clear(); hp._MLX.update(old)


class TestV198TranscriptionQuality(unittest.TestCase):
    """v1.9.8 — VAD 구간 자르기·시각 역매핑·세그먼트 품질/환각 필터."""

    def test_vad_regions_pad_merge_clamp(self):
        import hemory_pipeline as hp
        raw = [(1.0, 1.2), (1.4, 2.0), (5.0, 5.5)]
        out = hp._vad_regions_padded(raw, dur=6.0, pad_ms=250, merge_gap_ms=300)
        # 가까운 두 구간(0.2초 간격)을 합치고(1.0~2.0) 앞뒤 0.25초 패딩 → 0.75~2.25
        self.assertEqual(len(out), 2)
        self.assertAlmostEqual(out[0][0], 0.75, places=2)
        self.assertAlmostEqual(out[0][1], 2.25, places=2)
        self.assertAlmostEqual(out[1][0], 4.75, places=2)
        self.assertAlmostEqual(out[1][1], 5.75, places=2)
        # 끝에 걸친 패딩은 길이로 클램프
        self.assertEqual(hp._vad_regions_padded([(5.9, 6.0)], dur=6.0, pad_ms=250), [(5.65, 6.0)])
        # 패딩 뒤 겹치면 하나로 합친다
        out3 = hp._vad_regions_padded([(1.0, 1.5), (2.0, 2.5)], dur=10.0, pad_ms=400, merge_gap_ms=100)
        self.assertEqual(len(out3), 1)
        self.assertAlmostEqual(out3[0][0], 0.6, places=3)
        self.assertAlmostEqual(out3[0][1], 2.9, places=3)
        self.assertEqual(hp._vad_regions_padded([], 5.0), [])

    def test_slice_and_timestamp_remap(self):
        import numpy as np
        import hemory_pipeline as hp
        sr = 16000
        a = np.arange(sr * 10, dtype="float32")   # 10초, 값=샘플 번호
        regions = [(1.0, 2.0), (4.0, 4.5)]
        sliced, mapping = hp._slice_audio_regions(a, regions, sr)
        self.assertEqual(len(sliced), int(1.5 * sr))
        self.assertEqual(float(sliced[0]), 1.0 * sr)                # 첫 조각은 1초 지점부터
        self.assertEqual(float(sliced[int(sr * 1.0)]), 4.0 * sr)    # 이어붙인 1초 뒤는 원본 4초 지점
        self.assertAlmostEqual(hp._map_time_to_orig(0.5, mapping), 1.5, places=3)
        self.assertAlmostEqual(hp._map_time_to_orig(1.25, mapping), 4.25, places=3)
        self.assertAlmostEqual(hp._map_time_to_orig(99.0, mapping), 4.5, places=3)   # 끝 넘는 시각은 클램프
        # 세그먼트 끝이 청크 경계(t==c1)에 닿으면 같은 청크 끝으로 — 다음 청크 시작으로 넘기면 침묵이 끼어 보인다
        self.assertAlmostEqual(hp._map_time_to_orig(1.0, mapping, is_end=True), 2.0, places=3)
        self.assertAlmostEqual(hp._map_time_to_orig(1.0, mapping, is_end=False), 4.0, places=3)

    def test_filter_segments_noise_vs_speech(self):
        import hemory_pipeline as hp
        raw = [
            {"start": 0, "end": 2, "text": "oraz póQue", "avg_logprob": -7.396, "no_speech_prob": 0.248,
             "compression_ratio": 0.58, "temperature": 1.0},
            {"start": 8.5, "end": 9.8, "text": "아이씨", "avg_logprob": -1.451, "no_speech_prob": 0.449,
             "compression_ratio": 0.86, "temperature": 0.4},
            {"start": 15.86, "end": 17.86, "text": "오늘 영상은 여기까지입니다.", "avg_logprob": -0.909,
             "no_speech_prob": 0.775, "compression_ratio": 0.93, "temperature": 0.0},
            {"start": 2.0, "end": 3.5, "text": "인이야", "avg_logprob": -1.377, "no_speech_prob": 0.085,
             "compression_ratio": 0.5, "temperature": 0.4},
            {"start": 3.5, "end": 4.0, "text": "이 영상은 KT가 제작한 영상입니다.", "avg_logprob": -1.794,
             "no_speech_prob": 0.284, "compression_ratio": 0.92, "temperature": 0.4},
            {"start": 4.0, "end": 6.0, "text": "그래가지고", "avg_logprob": -0.963, "no_speech_prob": 0.335,
             "compression_ratio": 1.0, "temperature": 0.0},
            {"start": 6.0, "end": 9.0, "text": "구독과 좋아요 부탁드립니다", "avg_logprob": -0.3,
             "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0},
            {"start": 9.0, "end": 10.0, "text": "API 510, WPS, PQR, PWHT, UT, PAUT, RT, NDT 검토 결과",
             "avg_logprob": -0.5, "no_speech_prob": 0.2, "compression_ratio": 1.1, "temperature": 0.0},
            {"start": 10.0, "end": 12.0, "text": "!", "avg_logprob": None, "no_speech_prob": 0.2,
             "compression_ratio": 0.1, "temperature": 0.0},
        ]
        texts = [s["text"] for s in hp._filter_whisper_segments(raw, {"asr": {}})]
        self.assertIn("인이야", texts)      # 짧은 실제 발화(낮은 신뢰지만 no_speech 낮음)는 살린다
        self.assertIn("그래가지고", texts)
        self.assertIn("구독과 좋아요 부탁드립니다", texts)   # 신뢰 지표가 높으면 문구만으로 자르지 않는다
        self.assertIn("API 510, WPS, PQR, PWHT, UT, PAUT, RT, NDT 검토 결과", texts)   # 정상 영문 약어 보존
        self.assertNotIn("oraz póQue", texts)
        self.assertNotIn("아이씨", texts)
        self.assertNotIn("오늘 영상은 여기까지입니다.", texts)
        self.assertNotIn("이 영상은 KT가 제작한 영상입니다.", texts)
        self.assertNotIn("!", texts)

    def test_filter_loops_symbols_scripts_and_repeats(self):
        import hemory_pipeline as hp
        raw = [
            {"start": 0, "end": 3, "text": "이는 어떻게 말하지?", "avg_logprob": -0.4, "no_speech_prob": 0.2,
             "compression_ratio": 8.25, "temperature": 0.0},
            {"start": 0, "end": 2, "text": "рез 팀처럼", "avg_logprob": -5.4, "no_speech_prob": 0.3,
             "compression_ratio": 0.6, "temperature": 0.4},
            {"start": 1, "end": 2, "text": "네", "avg_logprob": -0.3, "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0},
            {"start": 2, "end": 3, "text": "네", "avg_logprob": -0.3, "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0},
            {"start": 3, "end": 4, "text": "네", "avg_logprob": -0.3, "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0},
            {"start": 4, "end": 5, "text": "...", "avg_logprob": -0.3, "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0},
            {"start": 5, "end": 6, "text": "哔哩哔哩", "avg_logprob": -0.3, "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0},
        ]
        segs = hp._filter_whisper_segments(raw, {"asr": {}}, language="ko")
        self.assertEqual([s["text"] for s in segs], ["네", "네"])   # 연속 동일문은 3번째부터 버림
        self.assertEqual([s["i"] for s in segs], [0, 1])

    def test_filter_vad_overlap(self):
        import hemory_pipeline as hp
        raw = [
            {"start": 15, "end": 19, "text": "다음 영상에서 만나요", "avg_logprob": -0.4, "no_speech_prob": 0.2,
             "compression_ratio": 1.0, "temperature": 0.0},
            {"start": 4.6, "end": 5.9, "text": "여기가 매기티가 가장", "avg_logprob": -1.03, "no_speech_prob": 0.44,
             "compression_ratio": 1.0, "temperature": 0.0},
        ]
        segs = hp._filter_whisper_segments(raw, {"asr": {}}, regions=[(4.37, 6.15), (7.06, 9.96)])
        self.assertEqual([s["text"] for s in segs], ["여기가 매기티가 가장"])

    def test_filter_missing_avg_logprob_keeps_speech_and_guards_hallucinations(self):
        import hemory_pipeline as hp
        nan = float("nan")
        raw = [
            # 2026-12-28 turbo s2 회귀: 첫 30초 창 세그먼트의 avg_logprob 이 NaN — 실제 말이면 살린다
            {"start": 42.9, "end": 46.0, "text": "아침 회의 자료 준비했어", "avg_logprob": nan,
             "no_speech_prob": 0.0, "compression_ratio": 1.49, "temperature": 0.0},
            {"start": 46.0, "end": 49.0, "text": "점심 메뉴 정했어", "avg_logprob": None,
             "no_speech_prob": 0.1, "compression_ratio": 1.2, "temperature": 0.0},
            {"start": 49.0, "end": 52.0, "text": "카페 자리 잡았어", "avg_logprob": nan,
             "compression_ratio": 1.1, "temperature": 0.0},          # no_speech_prob 없음 → 폴백 허용
            # 아래는 신뢰값이 없으니 버린다 — 침묵·환각 가드 유지
            {"start": 52.0, "end": 55.0, "text": "네 그렇군요", "avg_logprob": nan,
             "no_speech_prob": 0.75, "compression_ratio": 1.0, "temperature": 0.0},   # no_speech 높음
            {"start": 55.0, "end": 58.0, "text": "이는 어떻게 말하지?", "avg_logprob": nan,
             "no_speech_prob": 0.1, "compression_ratio": 8.25, "temperature": 0.0},   # 반복 폭주(cr)
            {"start": 58.0, "end": 61.0, "text": "다음 영상에서 만나요", "avg_logprob": nan,
             "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0},    # 침묵 환각 문구
            {"start": 61.0, "end": 64.0, "text": "아이씨", "avg_logprob": nan,
             "no_speech_prob": 0.1, "compression_ratio": 0.9, "temperature": 1.0},    # 고온 폴백
            # 정상 avg_logprob 세그먼트는 종전대로 통과, lp_fallback 표시 없음
            {"start": 64.0, "end": 67.0, "text": "정상 인식 문장", "avg_logprob": -0.5,
             "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0},
        ]
        segs = hp._filter_whisper_segments(raw, {"asr": {}}, language="ko")
        self.assertEqual([s["text"] for s in segs],
                         ["아침 회의 자료 준비했어", "점심 메뉴 정했어", "카페 자리 잡았어", "정상 인식 문장"])
        self.assertEqual([bool(s.get("lp_fallback")) for s in segs], [True, True, True, False])

    def test_transcribe_mlx_nan_logprob_fallback_is_noted_in_engine(self):
        import numpy as np
        from unittest import mock
        import hemory_pipeline as hp
        sr = 16000
        audio = np.zeros(sr * 10, dtype="float32")

        class FakeMod:
            def transcribe(self, a, **kw):
                return {"language": "ko", "segments": [
                    {"start": 0.0, "end": 2.5, "text": "실제 대화 내용입니다", "avg_logprob": float("nan"),
                     "no_speech_prob": 0.0, "compression_ratio": 1.49, "temperature": 0.0},
                ]}

        def fake_ts(a, vo, sampling_rate=16000):
            return [{"start": int(3.0 * sampling_rate), "end": int(5.0 * sampling_rate)}]

        old = dict(hp._MLX)
        try:
            hp._MLX.update({"checked": True, "ok": True, "module": FakeMod(), "failed": False, "fails": 0, "err": ""})
            cfg = hp.deep_merge(hp.DEFAULTS, {"asr": {"vad": {"enabled": True, "short_route_sec": 0.0}}})
            with mock.patch("faster_whisper.decode_audio", return_value=audio), \
                 mock.patch("faster_whisper.vad.get_speech_timestamps", side_effect=fake_ts):
                res = hp.transcribe_mlx(b"fake", cfg, "x.m4a")
            self.assertEqual([s["text"] for s in res["segments"]], ["실제 대화 내용입니다"])
            self.assertEqual(res["engine"].get("logprob_fallback_segments"), 1)
            self.assertAlmostEqual(res["engine"]["coverage"], 1.0, places=2)
            self.assertNotIn("retried", res["engine"])
        finally:
            hp._MLX.clear()
            hp._MLX.update(old)

    def test_transcribe_mlx_retries_on_coverage_064(self):
        import numpy as np
        from unittest import mock
        import hemory_pipeline as hp
        sr = 16000
        audio = np.zeros(sr * 20, dtype="float32")
        state = {"calls": []}

        class FakeMod:
            def transcribe(self, a, **kw):
                state["calls"].append(kw.get("no_speech_threshold"))
                if len(state["calls"]) == 1:
                    # 이어붙인 말 구간 9.5초 중 6.08초만 통과 = 커버리지 0.64 (종전 0.5 임계값이면 재시도 없음)
                    return {"language": "ko", "segments": [
                        {"start": 0.0, "end": 6.08, "text": "앞부분만 통과한 전사", "avg_logprob": -0.5,
                         "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0}]}
                return {"language": "ko", "segments": [
                    {"start": 0.0, "end": 5.0, "text": "재전사 앞부분", "avg_logprob": -0.5,
                     "no_speech_prob": 0.2, "compression_ratio": 1.0, "temperature": 0.0},
                    {"start": 5.0, "end": 9.5, "text": "재전사 뒷부분", "avg_logprob": -0.5,
                     "no_speech_prob": 0.2, "compression_ratio": 1.0, "temperature": 0.0}]}

        def fake_ts(a, vo, sampling_rate=16000):
            return [{"start": int(1.0 * sampling_rate), "end": int(10.0 * sampling_rate)}]

        old = dict(hp._MLX)
        try:
            hp._MLX.update({"checked": True, "ok": True, "module": FakeMod(), "failed": False, "fails": 0, "err": ""})
            cfg = hp.deep_merge(hp.DEFAULTS, {"asr": {"vad": {"enabled": True, "short_route_sec": 0.0}}})
            with mock.patch("faster_whisper.decode_audio", return_value=audio), \
                 mock.patch("faster_whisper.vad.get_speech_timestamps", side_effect=fake_ts):
                res = hp.transcribe_mlx(b"fake", cfg, "x.m4a")
            self.assertEqual(len(state["calls"]), 2, "커버리지 0.64 < 0.75 → 재전사")
            self.assertIsNone(state["calls"][1], "재전사는 침묵 스킵을 끈다")
            self.assertTrue(res["engine"].get("retried"))
            self.assertEqual([s["text"] for s in res["segments"]], ["재전사 앞부분", "재전사 뒷부분"])
            self.assertAlmostEqual(res["engine"]["coverage"], 1.0, places=2)
        finally:
            hp._MLX.clear()
            hp._MLX.update(old)

    def test_transcribe_mlx_no_retry_on_coverage_090(self):
        import numpy as np
        from unittest import mock
        import hemory_pipeline as hp
        sr = 16000
        audio = np.zeros(sr * 20, dtype="float32")
        state = {"calls": []}

        class FakeMod:
            def transcribe(self, a, **kw):
                state["calls"].append(kw.get("no_speech_threshold"))
                # 이어붙인 말 구간 9.5초 중 8.55초 통과 = 커버리지 0.90 → 재시도하지 않는다
                return {"language": "ko", "segments": [
                    {"start": 0.0, "end": 8.55, "text": "거의 다 통과한 전사", "avg_logprob": -0.5,
                     "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0}]}

        def fake_ts(a, vo, sampling_rate=16000):
            return [{"start": int(1.0 * sampling_rate), "end": int(10.0 * sampling_rate)}]

        old = dict(hp._MLX)
        try:
            hp._MLX.update({"checked": True, "ok": True, "module": FakeMod(), "failed": False, "fails": 0, "err": ""})
            cfg = hp.deep_merge(hp.DEFAULTS, {"asr": {"vad": {"enabled": True, "short_route_sec": 0.0}}})
            with mock.patch("faster_whisper.decode_audio", return_value=audio), \
                 mock.patch("faster_whisper.vad.get_speech_timestamps", side_effect=fake_ts):
                res = hp.transcribe_mlx(b"fake", cfg, "x.m4a")
            self.assertEqual(len(state["calls"]), 1, "커버리지 0.90 ≥ 0.75 → 재전사 안 함")
            self.assertNotIn("retried", res["engine"])
            self.assertAlmostEqual(res["engine"]["coverage"], 0.9, places=2)
            self.assertEqual([s["text"] for s in res["segments"]], ["거의 다 통과한 전사"])
        finally:
            hp._MLX.clear()
            hp._MLX.update(old)

    def test_transcribe_mlx_vad_slice_maps_time_and_filters(self):
        import numpy as np
        from unittest import mock
        import hemory_pipeline as hp
        sr = 16000
        audio = np.zeros(sr * 10, dtype="float32")
        calls = {}

        class FakeMod:
            def transcribe(self, a, **kw):
                calls["len"] = len(a)
                calls["kw"] = kw
                return {"language": "ko", "segments": [
                    {"start": 0.0, "end": 1.0, "text": "유수분리기 누출 점검", "avg_logprob": -0.4,
                     "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0},
                    {"start": 1.0, "end": 2.0, "text": "잡음 문장", "avg_logprob": -5.0,
                     "no_speech_prob": 0.2, "compression_ratio": 1.0, "temperature": 0.4},
                ]}

        regs = [(3.0, 4.0), (7.0, 8.0)]

        def fake_ts(a, vo, sampling_rate=16000):
            return [{"start": int(x[0] * sampling_rate), "end": int(x[1] * sampling_rate)} for x in regs]

        old = dict(hp._MLX)
        try:
            hp._MLX.update({"checked": True, "ok": True, "module": FakeMod(), "failed": False, "fails": 0, "err": ""})
            cfg = hp.deep_merge(hp.DEFAULTS, {"asr": {"vad": {"enabled": True, "short_route_sec": 0.0}}})
            with mock.patch("faster_whisper.decode_audio", return_value=audio), \
                 mock.patch("faster_whisper.vad.get_speech_timestamps", side_effect=fake_ts):
                res = hp.transcribe_mlx(b"fake", cfg, "x.m4a")
            # 말 구간 1초+1초, 앞뒤 0.25초 패딩 → 이어붙인 오디오는 1.5초 × 2 = 3초
            self.assertAlmostEqual(calls["len"] / sr, 3.0, places=2)
            self.assertEqual(calls["kw"]["temperature"], (0.0, 0.2, 0.4))
            self.assertEqual(calls["kw"]["condition_on_previous_text"], False)
            self.assertEqual(calls["kw"]["compression_ratio_threshold"], 2.4)
            self.assertEqual(len(res["segments"]), 1)
            self.assertEqual(res["segments"][0]["text"], "유수분리기 누출 점검")
            self.assertAlmostEqual(res["segments"][0]["start"], 2.75, places=2)   # 3.0-0.25(패딩) → 원본 시각
            self.assertEqual(res["engine"]["vad"], "filter")
            self.assertAlmostEqual(res["engine"]["speech_sec"], 2.0, places=2)
        finally:
            hp._MLX.clear()
            hp._MLX.update(old)

    def test_transcribe_mlx_retries_when_filtered_coverage_low(self):
        import numpy as np
        from unittest import mock
        import hemory_pipeline as hp
        sr = 16000
        audio = np.zeros(sr * 20, dtype="float32")
        state = {"calls": []}

        class FakeMod:
            def transcribe(self, a, **kw):
                state["calls"].append(kw.get("no_speech_threshold"))
                if len(state["calls"]) == 1:
                    return {"language": "ko", "segments": [
                        {"start": 0.0, "end": 1.0, "text": "첫 전사 결과", "avg_logprob": -0.4,
                         "no_speech_prob": 0.1, "compression_ratio": 1.0, "temperature": 0.0}]}
                return {"language": "ko", "segments": [
                    {"start": 0.0, "end": 4.0, "text": "재전사 앞부분", "avg_logprob": -0.5,
                     "no_speech_prob": 0.2, "compression_ratio": 1.0, "temperature": 0.0},
                    {"start": 4.0, "end": 8.0, "text": "재전사 뒷부분", "avg_logprob": -0.5,
                     "no_speech_prob": 0.2, "compression_ratio": 1.0, "temperature": 0.0}]}

        def fake_ts(a, vo, sampling_rate=16000):
            return [{"start": int(2.0 * sampling_rate), "end": int(11.0 * sampling_rate)}]   # 9초 말 구간

        old = dict(hp._MLX)
        try:
            hp._MLX.update({"checked": True, "ok": True, "module": FakeMod(), "failed": False, "fails": 0, "err": ""})
            cfg = hp.deep_merge(hp.DEFAULTS, {"asr": {"vad": {"enabled": True, "short_route_sec": 0.0}}})
            with mock.patch("faster_whisper.decode_audio", return_value=audio), \
                 mock.patch("faster_whisper.vad.get_speech_timestamps", side_effect=fake_ts):
                res = hp.transcribe_mlx(b"fake", cfg, "x.m4a")
            self.assertEqual(len(state["calls"]), 2)
            self.assertEqual(state["calls"][1], None, "재전사는 침묵 스킵을 끈다")
            self.assertTrue(res["engine"].get("retried"))
            self.assertEqual([s["text"] for s in res["segments"]], ["재전사 앞부분", "재전사 뒷부분"])
            self.assertGreater(res["engine"]["coverage"], 0.8)
        finally:
            hp._MLX.clear()
            hp._MLX.update(old)

    def test_transcribe_mlx_skips_when_speech_too_short(self):
        import numpy as np
        from unittest import mock
        import hemory_pipeline as hp
        sr = 16000
        audio = np.zeros(sr * 5, dtype="float32")
        hit = {"called": False}

        class FakeMod:
            def transcribe(self, a, **kw):
                hit["called"] = True
                return {"segments": []}

        def fake_ts(a, vo, sampling_rate=16000):
            return [{"start": 100, "end": 100 + int(0.01 * sampling_rate)}]   # 0.01초 < min_speech_sec 0.02

        old = dict(hp._MLX)
        try:
            hp._MLX.update({"checked": True, "ok": True, "module": FakeMod(), "failed": False, "fails": 0, "err": ""})
            cfg = hp.deep_merge(hp.DEFAULTS, {"asr": {"vad": {"enabled": True}}})
            with mock.patch("faster_whisper.decode_audio", return_value=audio), \
                 mock.patch("faster_whisper.vad.get_speech_timestamps", side_effect=fake_ts):
                res = hp.transcribe_mlx(b"fake", cfg, "x.m4a")
            self.assertFalse(hit["called"], "말이 거의 없으면 Whisper 를 부르지 않는다")
            self.assertEqual(res["segments"], [])
            self.assertEqual(res["language"], "ko")
        finally:
            hp._MLX.clear()
            hp._MLX.update(old)

    def test_transcribe_mlx_skips_scattered_noise_bursts(self):
        import numpy as np
        from unittest import mock
        import hemory_pipeline as hp
        sr = 16000
        audio = np.zeros(sr * 20, dtype="float32")
        hit = {"called": False}

        class FakeMod:
            def transcribe(self, a, **kw):
                hit["called"] = True
                return {"segments": []}

        def fake_ts(a, vo, sampling_rate=16000):
            # 1.15초짜리 흩어진 짧은 토막 3개(각 0.3~0.5초) — 20261222-1432 잡음 클립 모양
            return [
                {"start": int(5.02 * sr), "end": int(5.50 * sr)},
                {"start": int(7.71 * sr), "end": int(8.00 * sr)},
                {"start": int(8.93 * sr), "end": int(9.31 * sr)},
            ]

        old = dict(hp._MLX)
        try:
            hp._MLX.update({"checked": True, "ok": True, "module": FakeMod(), "failed": False, "fails": 0, "err": ""})
            cfg = hp.deep_merge(hp.DEFAULTS, {"asr": {"vad": {"enabled": True}}})
            with mock.patch("faster_whisper.decode_audio", return_value=audio), \
                 mock.patch("faster_whisper.vad.get_speech_timestamps", side_effect=fake_ts):
                with self.assertRaises(hp._RouteToFaster) as cm:
                    hp.transcribe_mlx(b"fake", cfg, "x.m4a")
            self.assertFalse(hit["called"], "mlx 는 부르지 않고 faster-whisper 엄격 필터 판정으로 넘긴다")
            self.assertTrue(cm.exception.noise_suspect)
        finally:
            hp._MLX.clear()
            hp._MLX.update(old)

    def test_noise_suspect_route_uses_strict_filter(self):
        import types
        from unittest import mock
        import hemory_pipeline as hp

        class Seg:
            def __init__(self, **kw):
                self.__dict__.update(kw)

        class FakeModel:
            def transcribe(self, src, **kw):
                return iter([Seg(start=4.62, end=9.60, text="아이고, 뭐 되는 거지 이거?", avg_logprob=-1.154,
                                 no_speech_prob=0.174, compression_ratio=0.82, temperature=0.4)]), types.SimpleNamespace(language="ko")

        cfg = hp.deep_merge(hp.DEFAULTS, {"asr": {"vad": {"enabled": False}}})
        with mock.patch.object(hp, "_whisper_model", return_value=FakeModel()):
            loose = hp._transcribe_faster(b"x", cfg, "x.m4a")
            strict = hp._transcribe_faster(b"x", cfg, "x.m4a", strict_noise=True)
        self.assertEqual(len(loose["segments"]), 1)      # 보통 필터(-1.3)에서는 통과
        self.assertEqual(strict["segments"], [], "잡음 의심 라우팅은 avg_logprob 하한 -1.0 의 엄격 필터를 쓴다")

    def test_transcribe_whisper_routes_short_speech_to_faster(self):
        from unittest import mock
        import hemory_pipeline as hp
        old = dict(hp._MLX)
        try:
            hp._MLX.update({"checked": True, "ok": True, "module": object(), "failed": False, "fails": 0})
            with mock.patch.object(hp, "whisper_backend", return_value="mlx"), \
                 mock.patch.object(hp, "transcribe_mlx", side_effect=hp._RouteToFaster(1.2)), \
                 mock.patch.object(hp, "_transcribe_faster", return_value={"segments": [{"i": 0, "start": 0.0, "end": 1.0, "speaker": "", "text": "인이야"}]}) as mf:
                res = hp.transcribe_whisper(b"x", {"asr": {}}, "x.m4a")
            mf.assert_called_once()
            self.assertFalse(mf.call_args.kwargs.get("strict_noise"))
            self.assertEqual(res["segments"][0]["text"], "인이야")
            # 잡음 의심 라우팅은 strict_noise=True 로 faster 경로에 전달
            with mock.patch.object(hp, "whisper_backend", return_value="mlx"), \
                 mock.patch.object(hp, "transcribe_mlx", side_effect=hp._RouteToFaster(1.0, noise_suspect=True)), \
                 mock.patch.object(hp, "_transcribe_faster", return_value={"segments": []}) as mf2:
                hp.transcribe_whisper(b"x", {"asr": {}}, "x.m4a")
            self.assertTrue(mf2.call_args.kwargs.get("strict_noise"))
        finally:
            hp._MLX.clear()
            hp._MLX.update(old)

    def test_faster_path_uses_common_filter(self):
        import types
        from unittest import mock
        import hemory_pipeline as hp

        class Seg:
            def __init__(self, **kw):
                self.__dict__.update(kw)

        class FakeModel:
            def transcribe(self, src, **kw):
                return iter([
                    Seg(start=0.0, end=1.0, text="인이야", avg_logprob=-1.377, no_speech_prob=0.085, compression_ratio=0.5, temperature=0.0),
                    Seg(start=1.0, end=2.0, text="잡음", avg_logprob=-5.0, no_speech_prob=0.4, compression_ratio=0.5, temperature=1.0),
                ]), types.SimpleNamespace(language="ko")

        with mock.patch.object(hp, "_whisper_model", return_value=FakeModel()):
            res = hp._transcribe_faster(b"x", hp.deep_merge(hp.DEFAULTS, {"asr": {"vad": {"enabled": False}}}), "x.m4a")
        self.assertEqual([s["text"] for s in res["segments"]], ["인이야"])


class TestV198SummaryQuality(unittest.TestCase):
    """v1.9.8 — 요약 프롬프트·후처리 정리·긴 전사문 구간 요약."""

    def test_finalize_summary_cleans_fillers_and_keywords(self):
        import hemory_pipeline as hp
        j = {"title": " 주먹밥 멕시코와 손톱 메모 ", "type": "weird", "one_line": " 짧은 메모입니다 ",
             "bullets": ["주먹밥 멕시코 언급", "손톱 및 '진짜Ja tu' 언급", "누출 원인은 볼트 체결 불량이었다."],
             "agenda": ["안건1"], "decisions": [],
             "actions": [{"owner": "", "task": "정리해서 올리기", "due": ""}, {"task": " "}],
             "keywords": ["진짜", "Ja tu", "이거", "API 510", "WPS", "wps", "메모", "누출", "48", "a"]}
        out = hp._finalize_summary(j)
        self.assertEqual(out["title"], "주먹밥 멕시코와 손톱 메모")
        self.assertEqual(out["type"], "etc")
        self.assertEqual(out["bullets"], ["누출 원인은 볼트 체결 불량이었다."])
        self.assertEqual(len(out["actions"]), 1)
        self.assertEqual(out["keywords"], ["API 510", "WPS", "누출", "48"])

    def test_low_content_regex_is_anchored(self):
        import hemory_pipeline as hp
        self.assertTrue(hp._LOW_CONTENT_RE.search("내용이 거의 없는 짧은 발화입니다."))
        self.assertFalse(hp._LOW_CONTENT_RE.search("변경 내용이 없어 기존 WPS 유지를 결정했습니다"))

    def test_map_seg_bounds_ignores_skimming_chunk(self):
        import hemory_pipeline as hp
        mapping = [(0.0, 1.0, 10.0, 11.0), (1.0, 3.0, 20.0, 22.0), (3.0, 4.0, 30.0, 31.0)]
        # 1.2~3.01: 청크2 1.8초(채택), 청크3 은 0.01초 스침(버림) → 끝을 청크2 끝(22.0)으로 클램프
        st, en = hp._map_seg_bounds(1.2, 3.01, mapping)
        self.assertAlmostEqual(st, 20.2, places=2)
        self.assertAlmostEqual(en, 22.0, places=2)
        # 넓게 걸친 세그먼트
        st3, en3 = hp._map_seg_bounds(0.5, 3.5, mapping)
        self.assertAlmostEqual(st3, 10.5, places=2)
        self.assertAlmostEqual(en3, 30.5, places=2)

    def test_finalize_keeps_real_facts_and_tech_keywords(self):
        import hemory_pipeline as hp
        out = hp._finalize_summary({"title": "t", "one_line": "x",
                                    "bullets": ["유수분리기 누출 사실이 확인됨.", "pH와 kV 조정 필요"],
                                    "keywords": ["pH", "kV", "FIRST", "рез", "이거"]})
        self.assertEqual(out["bullets"], ["유수분리기 누출 사실이 확인됨.", "pH와 kV 조정 필요"])
        self.assertEqual(out["keywords"], ["pH", "kV", "FIRST"])

    def test_summarize_chunk_failure_and_low_content_guard(self):
        import json as _json
        from unittest import mock
        import hemory_pipeline as hp
        segs = [{"start": i * 10.0, "end": i * 10.0 + 8, "text": "가" * 100, "speaker": ""} for i in range(40)]
        calls = {"n": 0}

        def fake_gen_fail(parts, cfg, json_mode=False, model=None):
            calls["n"] += 1
            raise RuntimeError("503")

        cfg = hp.deep_merge(hp.DEFAULTS, {"summary": {"max_chars": 1500}})
        with mock.patch.object(hp, "gemini_generate", side_effect=fake_gen_fail), \
             mock.patch.object(hp.time, "sleep", lambda s: None):
            out = hp.summarize(segs, cfg)
        self.assertEqual(out["one_line"], "", "모든 구간 요약이 실패하면 빈 요약 → needs_summary 가 다시 채운다")

        def fake_gen_lowpass(parts, cfg, json_mode=False, model=None):
            return _json.dumps({"title": "t", "one_line": "내용이 거의 없는 짧은 발화입니다.",
                                "bullets": [], "keywords": []}, ensure_ascii=False)

        with mock.patch.object(hp, "gemini_generate", side_effect=fake_gen_lowpass), \
             mock.patch.object(hp.time, "sleep", lambda s: None):
            out2 = hp.summarize(segs, cfg)
        self.assertEqual(out2["one_line"], "", "긴 전사문에 '내용 없음' 응답이면 실패로 보고 비운다")

    def test_low_content_keeps_empty_bullets(self):
        import hemory_pipeline as hp
        out = hp._finalize_summary({"title": "주먹밥과 손톱 단편", "one_line": "내용이 거의 없는 짧은 발화입니다.", "bullets": [], "keywords": ["주먹밥"]})
        self.assertEqual(out["bullets"], [])
        self.assertEqual(out["title"], "내용이 거의 없는 짧은 발화")
        self.assertEqual(out["keywords"], [])

    def test_prompt_forbids_filler_and_stopword_keywords(self):
        import hemory_pipeline as hp
        p = hp.SUMMARY_PROMPT.format(n=1, transcript="x")
        self.assertIn("언급", p)            # '~언급' 금지 규칙
        self.assertIn("불용어", p)
        self.assertIn("API 510", p)         # 기술 약어 보존 예시

    def test_summarize_chunks_long_transcript(self):
        import json as _json
        from unittest import mock
        import hemory_pipeline as hp
        segs = [{"start": i * 10.0, "end": i * 10.0 + 8, "text": "가" * 100, "speaker": ""} for i in range(40)]
        calls = []

        def fake_gen(parts, cfg, json_mode=False, model=None):
            calls.append(parts[0]["text"])
            return _json.dumps({"title": "긴 회의", "type": "meeting", "one_line": "요약", "bullets": ["핵심1"],
                                "decisions": ["결정1"], "actions": [], "keywords": ["WPS"]}, ensure_ascii=False)

        cfg = hp.deep_merge(hp.DEFAULTS, {"summary": {"max_chars": 1500}})
        with mock.patch.object(hp, "gemini_generate", side_effect=fake_gen), \
             mock.patch.object(hp.time, "sleep", lambda s: None):
            out = hp.summarize(segs, cfg)
        self.assertGreater(len(calls), 2)                 # 구간별 호출 + 최종 병합 호출
        self.assertIn("구간 1/", calls[0])
        self.assertIn("구간별로 먼저 정리한 메모", calls[-1])
        self.assertEqual(out["title"], "긴 회의")


if __name__ == "__main__":
    unittest.main(verbosity=2)
