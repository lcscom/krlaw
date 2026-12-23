#!/usr/bin/env python3
"""로컬에서 페이지 + API를 한 번에 띄워 보는 개발용 서버.

    python3 tools/dev_server.py            # http://127.0.0.1:5000
    PORT=8080 python3 tools/dev_server.py

피클 미니앱으로 올라갈 때는 이 파일은 필요 없다(페이지는 앱이 직접 띄우고 /api/* 만 백엔드로 간다).
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

if not os.environ.get("DATA_DIR"):
    os.environ["DATA_DIR"] = os.path.join(ROOT, ".data")

import app as backend  # noqa: E402
from flask import send_from_directory  # noqa: E402


@backend.app.get("/")
def _index():
    return send_from_directory(ROOT, "index.html")


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    backend.app.run(host="127.0.0.1", port=port, debug=False)
