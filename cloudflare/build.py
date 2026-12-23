#!/usr/bin/env python3
"""cloudflare/worker.js 를 만든다.

`cloudflare/worker.src.js` 의 두 자리표시자에
`index.html` 과 `seed_data.json` 본문을 JSON 문자열로 끼워 넣어
배포할 수 있는 단일 ES 모듈(`cloudflare/worker.js`)을 생성한다.

    python3 cloudflare/build.py
"""
from __future__ import annotations

import json
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent

SRC = HERE / "worker.src.js"
OUT = HERE / "worker.js"
HTML = ROOT / "index.html"
SEED = ROOT / "seed_data.json"

INDEX_TOKEN = '"__KRLAW_INDEX_HTML__"'
SEED_TOKEN = '"__KRLAW_SEED_JSON__"'


def _js_string(text: str) -> str:
    """JSON 문자열 리터럴(파이썬 json.dumps) — JS 문자열로도 그대로 유효하다."""
    return (
        json.dumps(text, ensure_ascii=False)
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def main() -> int:
    src = SRC.read_text(encoding="utf-8")
    if INDEX_TOKEN not in src or SEED_TOKEN not in src:
        print("worker.src.js 에 자리표시자가 없습니다.", file=sys.stderr)
        return 1

    html = HTML.read_text(encoding="utf-8")
    seed_text = SEED.read_text(encoding="utf-8")
    # 시드는 한 번 더 검증한다(깨진 JSON 이 번들에 들어가지 않게).
    json.loads(seed_text)

    out = src.replace(INDEX_TOKEN, _js_string(html), 1).replace(SEED_TOKEN, _js_string(seed_text), 1)
    OUT.write_text(out, encoding="utf-8")
    print(f"wrote {OUT} ({len(out):,} chars; html {len(html):,}, seed {len(seed_text):,})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
