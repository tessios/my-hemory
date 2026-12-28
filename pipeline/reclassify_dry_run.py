#!/usr/bin/env python3
"""Hemory v2.0.0 — 기존 녹음 유형(type) 재분류 드라이런 / 적용 스크립트.

기존 전사 JSON(v1.9.9 이하 포함, `location`·`type_locked` 없는 구버전 JSON 안전)을 읽어
새 규칙 분류기(`hemory_pipeline.classify_type`)가 어떤 유형을 고를지 **읽기 전용**으로 먼저 보여 준다.

  python3 reclassify_dry_run.py --config ~/.config/hemory/config.json              # 드라이런(수정 없음)
  python3 reclassify_dry_run.py --config ~/.config/hemory/config.json --json       # JSON 요약 출력
  python3 reclassify_dry_run.py --config ~/.config/hemory/config.json --apply      # 실제 반영
  python3 reclassify_dry_run.py --backend local --root /path/to/Hemory-개인녹음 --month 2026-12

안전 규칙
  · `--apply` 없이는 어떤 파일도 쓰지 않는다(드라이브·로컬 모두 읽기만).
  · `type_locked: true` (사용자가 상세 화면에서 직접 고른 유형) 는 절대 덮어쓰지 않는다.
  · 가족 화자 명단(type_rules.family_speakers)은 로컬 config 의 값만 쓴다 — 코드에 이름이 없다.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import hemory_pipeline as hp  # noqa: E402


def _read_json(be, folder, item: dict) -> dict | None:
    try:
        if be.kind == "local":
            return json.loads(Path(item["path"]).read_text(encoding="utf-8"))
        return json.loads(be.read_bytes(item))
    except Exception as e:  # noqa: BLE001
        print(f"  ! JSON 읽기 실패 {item.get('name')}: {e}", file=sys.stderr)
        return None


def scan(be, cfg: dict, months: list[str] | None = None, apply: bool = False,
         limit_samples: int = 12) -> dict:
    rules = cfg.get("type_rules") or {}
    total = 0
    locked = 0
    changed = 0
    unchanged = 0
    failed = 0
    applied = 0
    trans: Counter[tuple[str, str]] = Counter()
    before: Counter[str] = Counter()
    after: Counter[str] = Counter()
    reasons: Counter[str] = Counter()
    samples: list[dict] = []

    for folder, mname in hp._month_pairs(be):
        if months and mname not in months:
            continue
        try:
            items = be.list_json(folder)
        except Exception as e:  # noqa: BLE001
            print(f"  ! 폴더 목록 실패 {mname}: {e}", file=sys.stderr)
            continue
        for item in items:
            rec = _read_json(be, folder, item)
            if not isinstance(rec, dict):
                failed += 1
                continue
            total += 1
            old = str(rec.get("type") or "etc")
            before[old] += 1
            if rec.get("type_locked") is True and old in hp.TYPES:
                locked += 1
                after[old] += 1
                continue
            res = hp.resolve_record_type(rec, rules=rules)
            new = res["type"] if res["type"] in hp.TYPES else "etc"
            after[new] += 1
            det = res.get("detail") or {}
            if new != old:
                changed += 1
                trans[(old, new)] += 1
                reasons[str(det.get("reason") or "")] += 1
                if len(samples) < limit_samples:
                    hits = det.get("hits") or {}
                    top = sorted(((k, v) for k, v in hits.items() if v), key=lambda x: -x[1])[:4]
                    samples.append({
                        "base": item.get("base") or item.get("name"),
                        "old": old, "new": new,
                        "reason": det.get("reason"),
                        "family_share": det.get("family_share"),
                        "speaker_count": det.get("speaker_count"),
                        "top_hits": dict(top),
                    })
                if apply:
                    rec["type"] = new
                    rec["type_reclassified_at"] = hp.now_local().isoformat(timespec="seconds")
                    rec["type_source"] = "auto"
                    try:
                        be.write_json(folder, item.get("name") or f"{item.get('base')}.json", rec)
                        applied += 1
                    except Exception as e:  # noqa: BLE001
                        failed += 1
                        print(f"  ! 쓰기 실패 {item.get('name')}: {e}", file=sys.stderr)
            else:
                unchanged += 1

    return {
        "applied": apply,
        "total": total, "locked": locked, "changed": changed, "unchanged": unchanged,
        "failed": failed, "written": applied,
        "transitions": {f"{a}->{b}": n for (a, b), n in sorted(trans.items(), key=lambda x: -x[1])},
        "before": dict(before.most_common()), "after": dict(after.most_common()),
        "reasons": dict(reasons.most_common()), "samples": samples,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="Hemory 기존 녹음 유형(type) 재분류 드라이런")
    ap.add_argument("--config", type=Path, default=None)
    ap.add_argument("--backend", choices=["local", "drive"], default=None)
    ap.add_argument("--root", default=None, help="local 백엔드 폴더 경로")
    ap.add_argument("--month", default=None, help="YYYY-MM 하나만 검사(예: 2026-12)")
    ap.add_argument("--apply", action="store_true", help="바뀐 유형을 실제로 JSON 에 반영")
    ap.add_argument("--limit-samples", type=int, default=12)
    ap.add_argument("--json", action="store_true", help="JSON 요약만 출력")
    args = ap.parse_args()

    cfg = hp.load_config(args.config)
    if args.backend:
        cfg["backend"] = args.backend
    if args.root:
        cfg["local_root"] = args.root
    be = hp.make_backend(cfg)
    months = [args.month] if args.month else None
    out = scan(be, cfg, months=months, apply=args.apply, limit_samples=args.limit_samples)

    if args.json:
        print("JSON_SUMMARY " + json.dumps(out, ensure_ascii=False))
        return 0

    mode = "APPLY(반영)" if args.apply else "DRY-RUN(읽기 전용 — 수정 없음)"
    print(f"== Hemory 유형 재분류 {mode} ==")
    print(f"대상 JSON {out['total']}건 · 고정(type_locked) {out['locked']}건 보호 · "
          f"변경 예정 {out['changed']}건 · 유지 {out['unchanged']}건 · 실패 {out['failed']}건"
          + (f" · 반영 {out['written']}건" if args.apply else ""))
    print(f"변경 전: {out['before']}")
    print(f"변경 후: {out['after']}")
    if out["transitions"]:
        print("변경 전 → 후 (건수):")
        for k, n in out["transitions"].items():
            a, b = k.split("->")
            print(f"  {a:>7} → {b:<7} {n}건")
    if out["reasons"]:
        print(f"판정 근거: {out['reasons']}")
    if out["samples"]:
        print(f"샘플(최대 {len(out['samples'])}건):")
        print("  base                              old   → new     reason                  fam  spk  hits")
        for s in out["samples"]:
            print(f"  {str(s['base'])[:32]:<32} {s['old']:>6} → {s['new']:<7} "
                  f"{str(s['reason'])[:22]:<22} {str(s['family_share']):>4} {str(s['speaker_count']):>4}  {s['top_hits']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
