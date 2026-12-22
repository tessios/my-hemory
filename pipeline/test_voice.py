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


if __name__ == "__main__":
    unittest.main(verbosity=2)
