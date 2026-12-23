"""법제처 OPEN LAW MCP (https://www.law.go.kr/lawmcp) JSON-RPC 2.0 클라이언트.

인증키·로그인 없이 쓸 수 있는 공개 MCP 서버를 그대로 호출한다.
- initialize / tools/list / tools/call 모두 같은 URL에 POST
- 응답은 application/json 또는 text/event-stream(SSE) 둘 다 처리
"""
from __future__ import annotations

import json
from typing import Any

import requests

MCP_URL = "https://www.law.go.kr/lawmcp"
HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
}
DEFAULT_TIMEOUT = 6.0


class MCPError(Exception):
    """MCP 호출 또는 도구 실행 실패."""


def _parse_body(raw: str) -> dict:
    """JSON 또는 SSE 본문에서 JSON-RPC 응답 객체를 꺼낸다."""
    text = (raw or "").strip()
    if not text:
        raise MCPError("빈 응답")
    if text.startswith("{") or text.startswith("["):
        return json.loads(text)
    # SSE: "data: {...}" 줄들을 모은다.
    chunks = []
    for line in text.splitlines():
        if line.startswith("data:"):
            chunks.append(line[5:].strip())
    if not chunks:
        raise MCPError("해석할 수 없는 응답 형식")
    return json.loads("\n".join(chunks))


def _post(payload: dict, timeout: float) -> dict:
    try:
        resp = requests.post(MCP_URL, json=payload, headers=HEADERS, timeout=timeout)
        resp.raise_for_status()
        raw = resp.text
    except requests.RequestException as exc:  # 타임아웃·네트워크 오류
        raise MCPError(f"요청 실패: {exc}") from exc
    try:
        return _parse_body(raw)
    except (ValueError, MCPError) as exc:
        raise MCPError(f"응답 파싱 실패: {exc}") from exc


def initialize(timeout: float = DEFAULT_TIMEOUT) -> dict:
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "krlaw-miniapp", "version": "1.0.0"},
        },
    }
    data = _post(payload, timeout)
    if "error" in data:
        raise MCPError(str(data.get("error")))
    return data.get("result") or {}


def list_tools(timeout: float = DEFAULT_TIMEOUT) -> list[dict]:
    payload = {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}
    data = _post(payload, timeout)
    if "error" in data:
        raise MCPError(str(data.get("error")))
    return (data.get("result") or {}).get("tools") or []


def call_tool(name: str, arguments: dict[str, Any] | None = None, timeout: float = DEFAULT_TIMEOUT) -> dict:
    """도구 하나를 호출하고 content[].text 를 JSON(dict)으로 돌려준다.

    도구가 isError=True 를 주거나 JSON-RPC 오류면 MCPError 를 던진다.
    """
    payload = {
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {"name": name, "arguments": arguments or {}},
    }
    data = _post(payload, timeout)
    if "error" in data:
        err = data.get("error") or {}
        raise MCPError(f"{name}: {err.get('message') or err}")
    result = data.get("result") or {}
    texts = [
        block.get("text", "")
        for block in (result.get("content") or [])
        if isinstance(block, dict) and block.get("type") == "text"
    ]
    text = "\n".join(t for t in texts if t).strip()
    if result.get("isError"):
        raise MCPError(f"{name}: {text[:240] or 'tool error'}")
    if not text:
        return {}
    try:
        parsed = json.loads(text)
    except ValueError:
        return {"_text": text}
    if isinstance(parsed, dict):
        return parsed
    return {"_value": parsed}
