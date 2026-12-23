#!/usr/bin/env python3
"""빌드 시점에 법제처 OPEN LAW MCP를 실제 호출해 seed_data.json / seed_data.py 를 만든다.

사용:
    python3 tools/build_seed.py
    python3 tools/build_seed.py --situation "가게에서 개인정보 유출됐어요" --law "개인정보 보호법"
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

if not os.environ.get("DATA_DIR"):
    os.environ["DATA_DIR"] = tempfile.mkdtemp(prefix="krlaw-seed-")

import app as backend  # noqa: E402

EXAMPLES = [
    "회사가 갑자기 그만두래요",
    "전세 보증금 안 돌려줘요",
    "가게에서 개인정보 유출됐어요",
    "음식점 원산지 표시 안 하면 과태료 얼마예요?",
]

LAW_PRESETS = [
    "개인정보 보호법",
    "정보통신망 이용촉진 및 정보보호 등에 관한 법률",
    "근로기준법",
    "주택임대차보호법",
    "민법",
    "전자상거래 등에서의 소비자보호에 관한 법률",
    "표시ㆍ광고의 공정화에 관한 법률",
    "산업안전보건법",
]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--situation", default="가게에서 개인정보 유출됐어요")
    parser.add_argument("--law", default="개인정보 보호법")
    parser.add_argument("--budget", type=float, default=45.0)
    args = parser.parse_args()

    print(f"[seed] situation: {args.situation}")
    t0 = time.monotonic()
    situation = backend.build_situation(args.situation, deadline=time.monotonic() + args.budget)
    print(f"[seed] situation done in {time.monotonic() - t0:.2f}s "
          f"articles={len(situation.get('articles', []))} "
          f"penalties={len((situation.get('penalties') or {}).get('items', []))} "
          f"precedents={len(situation.get('precedents', []))} maps={len(situation.get('maps', []))} "
          f"warnings={situation.get('warnings')}")

    print(f"[seed] law: {args.law}")
    t0 = time.monotonic()
    law = backend.build_law(args.law, deadline=time.monotonic() + args.budget)
    print(f"[seed] law done in {time.monotonic() - t0:.2f}s "
          f"articles={len((law.get('articles') or {}).get('items', []))} "
          f"children={len((law.get('hierarchy') or {}).get('children', []))} "
          f"errors={law.get('errors')}")

    # 시드가 비거나 핵심이 빠졌으면 실패로 처리(부분 시드를 커밋하지 않는다)
    if not situation.get("articles"):
        print("[seed] ERROR: 기본 상황 결과에 조문이 없습니다.")
        return 1
    if not law.get("law_id") or not (law.get("articles") or {}).get("items"):
        print("[seed] ERROR: 기본 법령 결과가 비었습니다.")
        return 1

    # 예시 상황 칩 4개에 대한 비상 폴백 — 실시간 조회가 재시도까지 실패할 때만 쓴다.
    # 라이브 응답이 항상 우선이고, 폴백은 실제 조회일(fetched_date)을 그대로 유지한다.
    fallbacks: dict[str, dict] = {}
    for q in EXAMPLES:
        if q == args.situation:
            fallbacks[q] = situation
            continue
        for _ in range(2):
            try:
                fb = backend.build_situation(q, deadline=time.monotonic() + args.budget)
            except Exception as exc:  # noqa: BLE001
                print(f"[seed] fallback error {q}: {exc}")
                continue
            if fb.get("articles"):
                fallbacks[q] = fb
                break
        got = fallbacks.get(q) or {}
        print(f"[seed] fallback: {q} -> articles={len(got.get('articles', []))} "
              f"warnings={got.get('warnings')}")
    if len(fallbacks) < len(EXAMPLES):
        print(f"[seed] WARNING: 예시 폴백 {len(fallbacks)}/{len(EXAMPLES)}건만 채워짐")

    seed = {
        "generated_at": backend.today_kst(),
        "app": {
            "name": "생활법령 AI",
            "subtitle": "상황을 적으면 법제처 OPEN LAW MCP가 관련 조문·벌칙·판례를 찾아 줍니다",
            "source": "법제처 OPEN LAW MCP (https://www.law.go.kr/lawmcp)",
        },
        "examples": EXAMPLES,
        "law_presets": LAW_PRESETS,
        "default_situation_query": args.situation,
        "default_situation": situation,
        "situation_fallbacks": fallbacks,
        "default_law_name": args.law,
        "default_law": law,
        "disclaimer": backend.DISCLAIMER,
    }

    json_path = os.path.join(ROOT, "seed_data.json")
    with open(json_path, "w", encoding="utf-8") as fp:
        json.dump(seed, fp, ensure_ascii=False, indent=1)

    py_path = os.path.join(ROOT, "seed_data.py")
    seed_json = json.dumps(seed, ensure_ascii=False)
    if "'''" in seed_json:
        raise SystemExit("seed_data.py 는 ''' 를 포함할 수 없습니다. 빌더를 수정하세요.")
    with open(py_path, "w", encoding="utf-8") as fp:
        fp.write('"""자동 생성 파일 — tools/build_seed.py 가 법제처 OPEN LAW MCP 실측값으로 만든다."""\n')
        fp.write("import json\n\n")
        fp.write("SEED = json.loads(r'''" + seed_json + "''')\n")

    print(f"[seed] wrote {json_path} ({os.path.getsize(json_path):,} bytes)")
    print(f"[seed] wrote {py_path} ({os.path.getsize(py_path):,} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
