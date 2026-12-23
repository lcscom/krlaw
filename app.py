"""생활법령 AI — Flask backend.

법제처 OPEN LAW MCP(https://www.law.go.kr/lawmcp)를 실시간으로 호출해
- 일상 상황 → 관련 조문 원문 · 벌칙·과태료 · 판례 · 연관 법령 위계(미니맵)
- 법령명 → 기본정보 · 시행령/시행규칙/고시 위계 · 시행 예정 개정 · 조문 목차
을 돌려준다. 결과는 DATA_DIR/law_graph.db(SQLite)에 캐시한다.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone

from flask import Flask, jsonify, request

import lawmcp

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("DATA_DIR") or os.path.join(BASE_DIR, ".data")
try:
    os.makedirs(DATA_DIR, exist_ok=True)
except OSError:
    pass
DB_PATH = os.path.join(DATA_DIR, "law_graph.db")

KST = timezone(timedelta(hours=9))

app = Flask(__name__)
try:
    app.json.ensure_ascii = False
except Exception:  # pragma: no cover
    pass

# ── 캐시 TTL(초) ────────────────────────────────────────────────────────────
TTL_SITUATION = 6 * 3600
TTL_LAW = 12 * 3600
TTL_ARTICLE = 24 * 3600
TTL_SEARCH = 24 * 3600
TTL_PRECEDENT = 24 * 3600
TTL_MCP = 12 * 3600

# 백엔드 요청 제한(10초) 안에서 안전하게 끝내기 위한 전체 예산(초)
TOTAL_BUDGET = 8.6

DISCLAIMER = (
    "이 화면의 법령 정보는 법제처 OPEN LAW MCP 조회 결과를 정리한 참고자료로, "
    "법적 효력이 없습니다. 구체적인 사건은 변호사 등 전문가 상담이나 "
    "법제처 국가법령정보센터(law.go.kr) 원문을 확인하세요."
)

# ── 시드 데이터 ─────────────────────────────────────────────────────────────
_SEED = None


def seed() -> dict:
    global _SEED
    if _SEED is not None:
        return _SEED
    try:  # 미니앱 폴더에 함께 업로드되는 파이썬 시드(우선)
        import seed_data  # type: ignore

        _SEED = seed_data.SEED
        return _SEED
    except Exception:
        pass
    try:
        with open(os.path.join(BASE_DIR, "seed_data.json"), encoding="utf-8") as fp:
            _SEED = json.load(fp)
    except Exception:
        _SEED = {}
    return _SEED


# ── SQLite 캐시 ─────────────────────────────────────────────────────────────
def _db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=3.0)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS cache ("
        " key TEXT PRIMARY KEY, value TEXT NOT NULL, ts REAL NOT NULL)"
    )
    return conn


def cache_get(key: str, ttl: float):
    try:
        conn = _db()
        row = conn.execute("SELECT value, ts FROM cache WHERE key = ?", (key,)).fetchone()
        conn.close()
        if row and (time.time() - float(row[1])) < ttl:
            return json.loads(row[0])
    except Exception:
        pass
    return None


def cache_set(key: str, value) -> None:
    try:
        conn = _db()
        conn.execute(
            "INSERT INTO cache (key, value, ts) VALUES (?, ?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts",
            (key, json.dumps(value, ensure_ascii=False), time.time()),
        )
        conn.commit()
        conn.close()
    except Exception:
        pass


def _mcp(tool: str, args: dict, timeout: float = 5.5, ttl: float = TTL_MCP) -> dict:
    """MCP 도구 호출 + 도구 단위 캐시."""
    raw_key = tool + ":" + json.dumps(args, ensure_ascii=False, sort_keys=True)
    key = "m:" + hashlib.sha1(raw_key.encode("utf-8")).hexdigest()
    hit = cache_get(key, ttl)
    if hit is not None:
        return hit
    value = lawmcp.call_tool(tool, args, timeout=timeout)
    if isinstance(value, dict) and value:
        cache_set(key, value)
    return value


def today_kst() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d")


# ── 텍스트 유틸 ─────────────────────────────────────────────────────────────
_TAIL_RE = re.compile(
    r"(이에요|예요|했어요|됐어요|였어요|어요|아요|해요|습니다|습니까|인가요|나요|까요|래요|"
    r"라고|하면|에서|으로|한테|에게|까지|부터|보다|처럼|하고|이랑|랑|은|는|이|가|을|를|의|에|로|과|와|도|만|요)$"
)
_STOP = {
    "어떻게", "얼마", "언제", "어디", "뭐", "무엇", "하면", "하는", "있는", "없는", "대해",
    "관련", "경우", "때문", "그리고", "하지만", "그런데", "정말", "너무", "이거", "그거",
    "저거", "해요", "싶어요", "있어요", "없어요", "합니다", "입니다", "주세요", "갑자기",
}
# 검색어에 흔히 나오지만 법률 쟁점을 특정하지 못하는 말들
_GENERIC = {
    "회사", "가게", "사람", "집", "일", "돈", "곳", "물건", "서비스", "업체", "매장",
    "학교", "병원", "아파트", "주택", "친구", "가족", "문제", "상황", "행위", "내용",
}
_PENALTY_WORDS = ("과태료", "벌칙", "처벌", "벌금", "과징금", "이행강제금", "범칙")


def tokens_of(text: str) -> list[str]:
    out: list[str] = []
    for word in re.split(r"[^0-9A-Za-z가-힣]+", text or ""):
        w = word.strip()
        for _ in range(3):
            w2 = _TAIL_RE.sub("", w)
            if w2 == w:
                break
            w = w2
        if len(w) >= 2 and w not in _STOP and w not in out:
            out.append(w)
    return out


_TERM_RULES = [
    (r"그만두|그만두라|해고|잘렸|잘리|잘려|강제\s*퇴사|권고사직", "부당해고"),
    (r"월급|임금|급여|체불|알바비|아르바이트비", "임금 체불"),
    (r"퇴직금", "퇴직금"),
    (r"주휴|수당", "주휴수당"),
    (r"전세|보증금", "임대차보증금"),
    (r"원산지", "원산지 표시"),
    (r"개인정보", "개인정보 유출"),
    (r"층간\s*소음", "층간소음"),
    (r"환불|반품|청약\s*철회", "청약철회"),
    (r"CCTV|씨씨티비|영상정보|몰래\s*촬영", "영상정보처리기기"),
    (r"스팸|광고\s*문자|문자\s*광고", "스팸"),
    (r"이혼|양육비", "양육비"),
    (r"주차", "주차장"),
    (r"흡연|담배", "흡연"),
]


def pick_terms(query: str) -> str | None:
    for pattern, term in _TERM_RULES:
        if re.search(pattern, query, re.I):
            return term
    return None


def needs_terms(tokens: list[str], top_items: list[dict]) -> bool:
    """상위 결과가 질문의 핵심 단어와 거의 겹치지 않으면 법률용어 보강 검색을 한다."""
    core = [tok for tok in tokens if tok not in _GENERIC]
    if not core:
        core = list(tokens)
    if not core:
        return False
    matched: set[str] = set()
    for item in top_items[:5]:
        label = (item.get("조문제목") or "") + " " + (item.get("법령명") or "")
        for tok in core:
            if tok in label:
                matched.add(tok)
    return len(matched) < min(2, len(core))


def parent_law_name(name: str | None) -> str | None:
    """'개인정보 보호법 시행령' → '개인정보 보호법' (get_penalties 용)."""
    if not name:
        return name
    return re.sub(r"\s*시행(령|규칙)$", "", name).strip()


def law_article_key(label: str) -> str:
    """'제34조의2(제목)' → '제34조의2'."""
    m = re.match(r"\s*제\s*\d+조(?:\s*의\s*\d+)?", label or "")
    return re.sub(r"\s+", "", m.group(0)) if m else (label or "").strip()


# ── 상황 검색 점수·병합 ─────────────────────────────────────────────────────
def score_items(items: list[dict], tokens: list[str], term_tokens: list[str],
                base0: float, penalty_boost: bool) -> list[tuple[float, dict]]:
    scored: list[tuple[float, dict]] = []
    for idx, item in enumerate(items):
        title = item.get("조문제목") or ""
        body = item.get("발췌") or ""
        law = item.get("법령명") or ""
        score = base0 - idx * 0.6
        for tok in tokens:
            if tok in title:
                score += 28
            elif tok in body:
                score += 9
            if tok in law:
                score += 9
        for tok in term_tokens:
            if tok in title:
                score += 18
            elif tok in body:
                score += 4
        if penalty_boost and any(word in title for word in _PENALTY_WORDS + ("양벌",)):
            score += 16
        scored.append((score, item))
    return scored


def merge_scored(lists: list[list[tuple[float, dict]]]) -> list[dict]:
    best: dict[tuple, tuple[float, dict]] = {}
    for scored in lists:
        for score, item in scored:
            key = (item.get("법령명"), item.get("조문"), item.get("가지번호") or "")
            if key not in best or score > best[key][0]:
                best[key] = (score, item)
    ordered = sorted(best.values(), key=lambda pair: -pair[0])
    return [item for _, item in ordered]


def pick_articles(merged: list[dict], limit: int = 6, per_law: int = 4) -> list[dict]:
    chosen: list[dict] = []
    counts: dict[str, int] = {}
    for item in merged:
        law = item.get("법령명") or ""
        if counts.get(law, 0) >= per_law:
            continue
        chosen.append(item)
        counts[law] = counts.get(law, 0) + 1
        if len(chosen) >= limit:
            break
    return chosen


def precedent_query(tokens: list[str], terms_used: str | None, chosen: list[dict]) -> str:
    if terms_used:
        return terms_used
    title_text = " ".join((c.get("조문제목") or "") for c in chosen[:5])
    ordered = sorted(tokens, key=lambda t: (0 if t in title_text else 1, tokens.index(t)))
    picked = ordered[:2]
    return " ".join(picked)


# ── 조문 변환 ───────────────────────────────────────────────────────────────
def article_plain(art: dict) -> str:
    """get_article 응답을 한 덩어리 원문 텍스트로."""
    header = f"{art.get('조문', '')}({art.get('제목', '')})" if art.get("제목") else (art.get("조문") or "")
    lines: list[str] = [header] if header else []
    hangs = art.get("항") or []
    if hangs:
        for hang in hangs:
            if hang.get("내용"):
                lines.append(hang["내용"])
            for ho in hang.get("호") or []:
                if ho.get("내용"):
                    lines.append(ho["내용"])
                for mok in ho.get("목") or []:
                    if mok.get("내용"):
                        lines.append("    " + mok["내용"])
    else:
        body = art.get("본문") or ""
        if body and body != header:
            lines.append(body)
    if art.get("참고자료"):
        lines.append(art["참고자료"])
    return "\n".join(lines).strip()


def article_paragraphs(art: dict) -> list[dict]:
    paras: list[dict] = []
    for hang in art.get("항") or []:
        paras.append({
            "head": hang.get("항번호") or "",
            "text": hang.get("내용") or "",
            "items": [ho.get("내용") or "" for ho in (hang.get("호") or []) if ho.get("내용")],
        })
    if not paras:
        body = art.get("본문") or ""
        header = f"{art.get('조문', '')}({art.get('제목', '')})" if art.get("제목") else (art.get("조문") or "")
        if body and body != header:
            paras.append({"head": "", "text": body, "items": []})
    return paras


def fetch_article(law_name: str, no, branch: str = "", mst: str | None = None,
                  ef_yd: str | None = None, timeout: float = 5.0) -> dict | None:
    if no is None or no == "":
        return None
    try:
        no_int = int(no)
    except (TypeError, ValueError):
        return None
    args: dict = {"no": no_int}
    if branch:
        args["branch"] = str(branch)
    if mst and ef_yd:
        args["mst"] = str(mst)
        args["ef_yd"] = str(ef_yd)
    elif law_name:
        args["law_name"] = law_name
    else:
        return None
    cache_key = "art:" + hashlib.sha1(json.dumps(args, sort_keys=True).encode()).hexdigest()
    hit = cache_get(cache_key, TTL_ARTICLE)
    if hit is not None:
        return hit
    art = _mcp("get_article", args, timeout=timeout, ttl=TTL_ARTICLE)
    if isinstance(art, dict) and art:
        cache_set(cache_key, art)
    return art


# ── 변환: 미니맵 ────────────────────────────────────────────────────────────
def _node(sub: dict, admin_limit: int = 6, with_ordinance: bool = False) -> dict:
    node = {
        "name": sub.get("법령"),
        "kind": sub.get("종류"),
        "law_id": sub.get("법령ID"),
        "mst": sub.get("mst"),
        "ef_yd": sub.get("시행일자"),
    }
    kids = [_node(x, admin_limit=4, with_ordinance=False) for x in (sub.get("하위법령") or [])]
    if kids:
        node["children"] = kids
    rules = sub.get("행정규칙") or []
    if rules:
        node["admin_rules"] = rules[:admin_limit]
        node["admin_rule_count"] = len(rules)
    if with_ordinance and sub.get("자치법규"):
        ordi = sub["자치법규"]
        node["ordinance"] = {
            "count": ordi.get("조례"),
            "titles": (ordi.get("제목별") or [])[:4],
        }
    return node


def _upcoming_block(upc: dict | None, target: dict | None = None) -> dict:
    upc = upc or {}
    upcoming_list = []
    for item in upc.get("시행예정") or []:
        upcoming_list.append({
            "ef_yd": item.get("시행일자"),
            "pub_yd": item.get("공포일자"),
            "pub_no": item.get("공포번호"),
            "rev": item.get("제개정구분"),
            "mst": item.get("mst"),
        })
    대비 = upc.get("대비") or {}
    tgt = target or 대비.get("대상") or upc.get("대상") or {}
    changes = []
    for ch in (대비.get("변경조문") or [])[:8]:
        changes.append({"kind": ch.get("구분"), "article": ch.get("조문")})
    return {
        "list": upcoming_list,
        "changes": changes,
        "target_ef_yd": tgt.get("시행일자") or tgt.get("ef_yd"),
        "target_rev": tgt.get("제개정구분"),
        "summary": 대비.get("요약"),
        "basis_ef_yd": (대비.get("기준") or {}).get("시행일자"),
        "link": upc.get("출처"),
    }


def make_minimap(hier: dict | None, info: dict | None, upc: dict | None,
                 fallback_law: str | None = None) -> dict | None:
    if not hier and not info:
        return None
    체계 = (hier or {}).get("체계") or {}
    info = info or {}
    law_id = 체계.get("법령ID") or info.get("법령ID")
    cur = info.get("현행_시행본") or {}
    children = [_node(s, admin_limit=5, with_ordinance=True) for s in (체계.get("하위법령") or [])]
    admins = 체계.get("행정규칙") or []
    upcoming = _upcoming_block(upc)
    return {
        "name": 체계.get("법령") or info.get("법령명") or fallback_law,
        "kind": 체계.get("종류") or info.get("법종구분") or "법률",
        "law_id": law_id,
        "mst": 체계.get("mst") or cur.get("mst"),
        "ef_yd": 체계.get("시행일자") or cur.get("시행일자"),
        "ministry": info.get("소관부처"),
        "phone": info.get("전화번호"),
        "children": children,
        "admin_rules": admins[:8],
        "admin_rule_count": 체계.get("행정규칙_수") or len(admins),
        "upcoming": upcoming["list"],
        "upcoming_target": {"ef_yd": upcoming["target_ef_yd"], "rev": upcoming["target_rev"]},
        "upcoming_changes": upcoming["changes"],
        "upcoming_summary": upcoming["summary"],
        "link": info.get("출처") or (
            f"https://www.law.go.kr/LSW/lsInfoP.do?lsId={law_id}" if law_id else None
        ),
    }


def make_penalties(raw: dict | None, penalty_law: str | None) -> dict | None:
    if not raw:
        return None
    items = []
    for block in raw.get("벌칙조문") or []:
        text = block.get("원문") or ""
        items.append({
            "article": block.get("조문"),
            "preview": text[:260],
            "text": text[:2600],
            "targets": block.get("위반하면_이_조문") or [],
            "upcoming": bool(block.get("시행예정_변경")),
        })
    forms = []
    for form in ((raw.get("부과기준_별표") or {}).get("별표") or []):
        forms.append({
            "name": form.get("별표"),
            "title": form.get("제목"),
            "law": form.get("법령"),
            "pdf": form.get("PDF"),
            "hwp": form.get("HWP"),
        })
    duty_map: dict[str, list[str]] = {}
    for row in raw.get("의무조문_목록") or []:
        key = law_article_key(row.get("조문") or "")
        if key:
            duty_map[key] = list(row.get("벌칙조") or [])
    upcoming_changes = []
    for row in ((raw.get("시행_전_개정") or {}).get("바뀌는_벌칙조") or []):
        upcoming_changes.append({"article": row.get("조문"), "kind": row.get("구분")})
    return {
        "law": penalty_law or (raw.get("법령") or {}).get("이름"),
        "items": items,
        "forms": forms,
        "upcoming_changes": upcoming_changes,
        "upcoming_list": (raw.get("시행_전_개정") or {}).get("시행예정") or [],
        "duty_map": duty_map,
        "link": raw.get("출처"),
    }


# ── 상황 → 법령 결과 생성 ───────────────────────────────────────────────────
def build_situation(query: str, deadline: float | None = None) -> dict:
    q = " ".join((query or "").split())[:300]
    if not q:
        raise ValueError("어떤 상황인지 입력해 주세요.")
    start = time.monotonic()
    if deadline is None:
        deadline = start + TOTAL_BUDGET
    cache_key = "sit2:" + hashlib.sha1(q.encode("utf-8")).hexdigest()
    hit = cache_get(cache_key, TTL_SITUATION)
    if hit is not None:
        return hit

    warnings: list[str] = []
    tokens = tokens_of(q)
    terms_used: str | None = None
    term_tokens: list[str] = []
    penalty_boost = any(t in _PENALTY_WORDS for t in tokens) or any(w in q for w in _PENALTY_WORDS)

    # ① 기본 의미검색
    base: dict | None = None
    try:
        base_timeout = max(1.5, min(6.0, deadline - time.monotonic() - 0.8))
        base = _mcp("search_situation", {"query": q}, timeout=base_timeout)
    except Exception as exc:  # noqa: BLE001
        warnings.append("상황 검색 호출이 지연되었어요: " + str(exc)[:120])
    base_items = (base or {}).get("결과") or []
    scored_base = score_items(base_items, tokens, [], 86, penalty_boost)

    # ② 결과가 질문과 동떨어지면 법률용어(terms)로 한 번 더 검색
    sorted_base = [item for _, item in sorted(scored_base, key=lambda pair: -pair[0])]
    merged = merge_scored([scored_base]) if scored_base else []
    if base_items and needs_terms(tokens, sorted_base):
        term = pick_terms(q)
        if term and time.monotonic() < deadline - 3.4:
            try:
                term_timeout = max(1.5, min(5.0, deadline - time.monotonic() - 2.4))
                second = _mcp("search_situation", {"query": q, "terms": term}, timeout=term_timeout)
                items2 = second.get("결과") or []
                if items2:
                    terms_used = term
                    term_tokens = tokens_of(term)
                    scored_terms = score_items(items2, tokens, term_tokens, 104, penalty_boost)
                    merged = merge_scored([scored_terms, scored_base])
            except Exception as exc:  # noqa: BLE001
                warnings.append("법률용어 보강 검색이 지연되었어요: " + str(exc)[:100])

    if not merged:
        out = {
            "query": q, "terms": terms_used,
            "fetched_date": today_kst(),
            "articles": [], "penalties": None, "precedents": [], "maps": [],
            "related_laws": [],
            "warnings": warnings + ["관련 조문을 찾지 못했어요. 상황을 조금 더 구체적으로 적어 주세요."],
            "source": "법제처 OPEN LAW MCP (www.law.go.kr/lawmcp)",
        }
        return out

    chosen = pick_articles(merged, limit=6, per_law=4)

    # 대표 법령은 상위 결과에서 가장 많이 등장한 법령(동률이면 먼저 나온 법령)
    freq: dict[str, int] = {}
    order: dict[str, int] = {}
    for idx, item in enumerate(merged[:14]):
        name = item.get("법령명") or ""
        freq[name] = freq.get(name, 0) + 1
        order.setdefault(name, idx)
    primary_law = max(freq, key=lambda nm: (freq[nm], -order[nm])) if freq else chosen[0].get("법령명")
    chosen.sort(key=lambda item: 0 if item.get("법령명") == primary_law else 1)
    penalty_law = parent_law_name(primary_law)
    prec_q = precedent_query(tokens, terms_used, chosen)

    related_counts: dict[str, int] = {}
    related_first: dict[str, int] = {}
    related_ids: dict[str, str] = {}
    for idx, item in enumerate(merged[:24]):
        name = item.get("법령명") or ""
        related_counts[name] = related_counts.get(name, 0) + 1
        related_first.setdefault(name, idx)
        if item.get("law_id"):
            related_ids.setdefault(name, item.get("law_id"))
    related_laws = [
        {"name": name, "count": count, "law_id": related_ids.get(name)}
        for name, count in sorted(related_counts.items(), key=lambda kv: (-kv[1], related_first[kv[0]]))[:5]
    ]
    strong = [r for r in related_laws if r["count"] >= 2]
    related_laws = strong if strong else related_laws[:2]

    # ③ 병렬 조회 — 전체 남은 시간 안에서만 기다리고, 끝난 것만 사용한다.
    remaining = max(0.6, deadline - time.monotonic())
    executor = ThreadPoolExecutor(max_workers=10)
    futures: dict = {}

    def submit(key, fn):
        futures[executor.submit(fn)] = key

    for idx, item in enumerate(chosen[:3]):
        submit(
            ("article", idx),
            lambda it=item: fetch_article(
                it.get("법령명") or "", it.get("조문번호"), it.get("가지번호") or "",
                it.get("mst"), it.get("ef_yd"), timeout=max(1.0, min(5.0, remaining)),
            ),
        )
    submit(("penalties", 0), lambda: _mcp("get_penalties", {"law_name": penalty_law}, timeout=max(1.0, min(6.0, remaining))))
    submit(("hierarchy", 0), lambda: _mcp("get_law_hierarchy", {"law_name": penalty_law}, timeout=max(1.0, min(8.0, remaining))))
    submit(("upcoming", 0), lambda: _mcp("get_upcoming_changes", {"law_name": penalty_law}, timeout=max(1.0, min(6.0, remaining))))
    submit(("info", 0), lambda: _mcp("get_law_info", {"law_name": penalty_law}, timeout=max(1.0, min(6.0, remaining))))
    if prec_q:
        submit(("prec", 0), lambda: _mcp("search_precedent", {"query": prec_q, "full_text": True, "display": 4}, timeout=max(1.0, min(5.0, remaining))))

    done, _pending = wait(list(futures.keys()), timeout=remaining)
    executor.shutdown(wait=False, cancel_futures=True)

    results: dict = {}
    failures: dict = {}
    for fut in done:
        key = futures[fut]
        try:
            results[key] = fut.result()
        except Exception as exc:  # noqa: BLE001
            failures[key] = str(exc)[:120]

    if ("hierarchy", 0) not in results:
        warnings.append("법령 체계도 조회가 지연되어 이번 화면에는 일부만 담았어요.")

    articles = []
    for idx, item in enumerate(chosen):
        art = results.get(("article", idx))
        entry = {
            "law": item.get("법령명"),
            "law_id": item.get("law_id"),
            "article": item.get("조문"),
            "no": item.get("조문번호"),
            "branch": item.get("가지번호") or "",
            "title": item.get("조문제목") or "",
            "excerpt": (item.get("발췌") or "")[:1200],
            "mst": item.get("mst"),
            "ef_yd": item.get("ef_yd"),
            "link": (
                f"https://www.law.go.kr/LSW/lsInfoP.do?lsId={item.get('law_id')}"
                if item.get("law_id") else None
            ),
        }
        if art:
            entry["full"] = article_plain(art)
            entry["paragraphs"] = article_paragraphs(art)
            entry["link"] = art.get("출처") or entry["link"]
            entry["article_ef_yd"] = art.get("시행일자")
        articles.append(entry)

    penalties = make_penalties(results.get(("penalties", 0)), penalty_law)

    precedents = []
    prec_raw = results.get(("prec", 0))
    if prec_raw:
        for prec in prec_raw.get("결과") or []:
            precedents.append({
                "id": prec.get("prec_id"),
                "case_no": prec.get("사건번호"),
                "name": prec.get("사건명"),
                "court": prec.get("법원명"),
                "date": prec.get("선고일자"),
                "kind": prec.get("사건종류"),
                "type": prec.get("판결유형"),
                "link": f"https://www.law.go.kr/LSW/precInfoP.do?precSeq={prec.get('prec_id')}",
            })

    minimap = make_minimap(results.get(("hierarchy", 0)), results.get(("info", 0)), results.get(("upcoming", 0)), penalty_law)
    maps = [minimap] if minimap else []

    out = {
        "query": q,
        "terms": terms_used,
        "fetched_date": today_kst(),
        "articles": articles,
        "penalties": penalties,
        "precedents": precedents,
        "precedent_query": prec_q,
        "maps": maps,
        "related_laws": related_laws,
        "warnings": warnings,
        "partial": bool(failures) or ("hierarchy", 0) not in results,
        "source": "법제처 OPEN LAW MCP (www.law.go.kr/lawmcp)",
    }
    if not warnings and ("hierarchy", 0) in results:
        cache_set(cache_key, out)
    return out


# ── 법령 조회 (관계도/위계 번들) ────────────────────────────────────────────
def build_law(query_name: str, deadline: float | None = None) -> dict:
    name = " ".join((query_name or "").split())[:120]
    if not name:
        raise ValueError("법령명을 입력해 주세요.")
    start = time.monotonic()
    if deadline is None:
        deadline = start + TOTAL_BUDGET
    cache_key = "law2:" + name
    hit = cache_get(cache_key, TTL_LAW)
    if hit is not None:
        return hit

    remaining = max(1.0, deadline - time.monotonic())
    executor = ThreadPoolExecutor(max_workers=4)
    futures = {
        executor.submit(lambda: _mcp("get_law_info", {"law_name": name}, timeout=min(6.0, remaining))): "info",
        executor.submit(lambda: _mcp("get_law_hierarchy", {"law_name": name}, timeout=min(8.0, remaining))): "hier",
        executor.submit(lambda: _mcp("get_upcoming_changes", {"law_name": name}, timeout=min(6.0, remaining))): "upc",
        executor.submit(lambda: _mcp("get_article_list", {"law_name": name, "limit": 200, "offset": 0}, timeout=min(6.0, remaining))): "list",
    }
    done, _pending = wait(list(futures.keys()), timeout=remaining)
    executor.shutdown(wait=False, cancel_futures=True)

    results: dict = {}
    errors: dict = {}
    for fut in done:
        key = futures[fut]
        try:
            results[key] = fut.result()
        except Exception as exc:  # noqa: BLE001
            errors[key] = str(exc)[:120]

    info = results.get("info") or {}
    hier = results.get("hier") or {}
    upc = results.get("upc") or {}
    alist = results.get("list") or {}
    체계 = hier.get("체계") or {}

    law_name = info.get("법령명") or 체계.get("법령") or alist.get("법령명") or name
    law_id = info.get("법령ID") or 체계.get("법령ID") or alist.get("법령ID")
    cur = info.get("현행_시행본") or {}

    upcoming = _upcoming_block(upc)
    minimap = make_minimap(hier, info, upc, name) or {}
    hierarchy = {
        "root": {
            "name": minimap.get("name") or law_name,
            "kind": minimap.get("kind") or info.get("법종구분"),
            "law_id": law_id,
            "ef_yd": minimap.get("ef_yd") or cur.get("시행일자"),
        },
        "children": minimap.get("children") or [],
        "admin_rules": (체계.get("행정규칙") or [])[:14],
        "admin_rule_count": minimap.get("admin_rule_count") or 0,
    }

    articles = []
    for row in alist.get("조문목록") or []:
        articles.append({"no": row.get("조문"), "title": row.get("제목") or ""})

    bundle = {
        "name": law_name,
        "law_id": law_id,
        "kind": info.get("법종구분") or 체계.get("종류") or alist.get("법종구분"),
        "ministry": info.get("소관부처") or alist.get("소관부처"),
        "phone": info.get("전화번호"),
        "departments": [
            {"name": d.get("부서명"), "phone": d.get("연락처")}
            for d in (info.get("담당부서") or [])[:5]
        ],
        "current": {
            "ef_yd": cur.get("시행일자") or alist.get("시행일자"),
            "pub_yd": cur.get("공포일자") or alist.get("공포일자"),
            "pub_no": cur.get("공포번호") or alist.get("공포번호"),
            "rev": cur.get("제개정구분") or alist.get("제개정구분"),
            "mst": cur.get("mst"),
        },
        "upcoming": upcoming,
        "hierarchy": hierarchy,
        "articles": {
            "total": alist.get("조문수") or len(articles),
            "offset": 0,
            "items": articles,
        },
        "link": info.get("출처") or (f"https://www.law.go.kr/LSW/lsInfoP.do?lsId={law_id}" if law_id else None),
        "fetched_date": today_kst(),
        "errors": errors,
        "source": "법제처 OPEN LAW MCP (www.law.go.kr/lawmcp)",
    }
    if not errors and law_name:
        cache_set(cache_key, bundle)
    return bundle


# ── Flask 라우트 ────────────────────────────────────────────────────────────
def _json_error(message: str, status: int = 400):
    return jsonify({"ok": False, "error": message}), status


@app.get("/api/health")
def api_health():
    return jsonify({"ok": True, "service": "krlaw", "mcp": lawmcp.MCP_URL})


@app.get("/api/load")
def api_load():
    """초기 화면용 — 시드(기본 예시 상황 결과 + 기본 법령)를 즉시 반환.

    실행 시각처럼 매번 달라지는 값은 넣지 않는다(불필요한 새로고침 방지).
    """
    data = seed() or {}
    payload = {
        "app": data.get("app") or {"name": "생활법령 AI"},
        "generated_at": data.get("generated_at"),
        "examples": data.get("examples") or [],
        "law_presets": data.get("law_presets") or [],
        "default_situation_query": data.get("default_situation_query"),
        "default_situation": data.get("default_situation"),
        "default_law_name": data.get("default_law_name"),
        "default_law": data.get("default_law"),
        "disclaimer": data.get("disclaimer") or DISCLAIMER,
        "source": "법제처 OPEN LAW MCP (www.law.go.kr/lawmcp)",
    }
    return jsonify(payload)


@app.get("/api/presets")
def api_presets():
    data = seed() or {}
    return jsonify({
        "examples": data.get("examples") or [],
        "law_presets": data.get("law_presets") or [],
        "default_situation_query": data.get("default_situation_query"),
        "default_law_name": data.get("default_law_name"),
    })


@app.get("/api/search")
def api_search():
    q = (request.args.get("q") or "").strip()
    if not q:
        return jsonify({"query": "", "total": 0, "items": []})
    try:
        key = "search:" + q.lower()
        hit = cache_get(key, TTL_SEARCH)
        if hit is not None:
            return jsonify(hit)
        raw = _mcp("search_law_name", {"query": q, "display": 20}, timeout=5.0)
        items_raw = raw.get("결과") or []

        def rank(entry: dict) -> int:
            name = entry.get("법령명") or ""
            abbr = entry.get("약칭") or ""
            if name == q:
                return 0
            if abbr and abbr == q:
                return 1
            if name.startswith(q):
                return 2
            if q in name or (abbr and q in abbr):
                return 3
            return 4

        ordered = sorted(enumerate(items_raw), key=lambda pair: (rank(pair[1]), pair[0]))
        items = []
        for _, entry in ordered[:12]:
            items.append({
                "name": entry.get("법령명"),
                "short_name": entry.get("약칭"),
                "mst": entry.get("MST"),
                "ef_yd": entry.get("ef_yd"),
                "pub_yd": entry.get("공포일자"),
                "kind": entry.get("법령구분"),
                "ministry": entry.get("소관부처"),
            })
        out = {"query": q, "total": int(raw.get("총건수") or len(items_raw)), "items": items}
        cache_set(key, out)
        return jsonify(out)
    except Exception as exc:  # noqa: BLE001
        return _json_error("법령명 검색에 실패했어요: " + str(exc)[:160], 502)


@app.route("/api/situation", methods=["POST", "GET"])
def api_situation():
    if request.method == "POST":
        data = request.get_json(silent=True) or {}
        query = (data.get("query") or data.get("q") or "").strip()
    else:
        query = (request.args.get("q") or "").strip()
    if not query:
        return _json_error("어떤 상황인지 입력해 주세요.")
    deadline = time.monotonic() + TOTAL_BUDGET
    try:
        return jsonify(build_situation(query, deadline=deadline))
    except ValueError as exc:
        return _json_error(str(exc))
    except Exception as exc:  # noqa: BLE001
        return _json_error("법령 조회 중 오류가 났어요: " + str(exc)[:160], 502)


@app.route("/api/diagram", methods=["POST"])
def api_diagram():
    data = request.get_json(silent=True) or {}
    laws = data.get("laws")
    if isinstance(laws, str):
        laws = [laws]
    if not laws and data.get("law"):
        laws = [data.get("law")]
    if not laws and data.get("query"):
        laws = [data.get("query")]
    if not isinstance(laws, list):
        return _json_error("법령명을 보내 주세요.")
    names = [" ".join(str(x).split())[:120] for x in laws if str(x).strip()][:2]
    if not names:
        return _json_error("법령명을 입력해 주세요.")

    deadline = time.monotonic() + TOTAL_BUDGET
    try:
        if len(names) == 1:
            bundles = [build_law(names[0], deadline=deadline)]
        else:
            executor = ThreadPoolExecutor(max_workers=2)
            futures = [executor.submit(build_law, nm, deadline) for nm in names]
            wait(futures, timeout=max(0.5, deadline - time.monotonic()) + 0.3)
            executor.shutdown(wait=False, cancel_futures=True)
            bundles = []
            for nm, fut in zip(names, futures):
                if fut.done():
                    try:
                        bundles.append(fut.result())
                    except Exception as exc:  # noqa: BLE001
                        bundles.append({"name": nm, "errors": {"all": str(exc)[:160]}})
                else:
                    bundles.append({"name": nm, "errors": {"all": "조회가 지연되었어요."}})
        return jsonify({"laws": bundles, "count": len(bundles), "law": bundles[0] if bundles else None})
    except ValueError as exc:
        return _json_error(str(exc))
    except Exception as exc:  # noqa: BLE001
        return _json_error("법령 조회 중 오류가 났어요: " + str(exc)[:160], 502)


@app.get("/api/article")
def api_article():
    law = (request.args.get("law") or "").strip()
    no = (request.args.get("no") or "").strip()
    branch = (request.args.get("branch") or "").strip()
    article_arg = (request.args.get("article") or "").strip()
    if not no and article_arg:
        # ?law=개인정보 보호법&article=제34조의2 형식도 받는다.
        m = re.search(r"(\d+)", article_arg)
        if m:
            no = m.group(1)
        mb = re.search(r"의\s*(\d+)", article_arg)
        if mb and not branch:
            branch = mb.group(1)
    mst = (request.args.get("mst") or "").strip() or None
    ef_yd = (request.args.get("ef_yd") or "").strip() or None
    if not no:
        return _json_error("조문 번호(no 또는 article)가 필요해요.")
    try:
        art = fetch_article(law, no, branch, mst, ef_yd, timeout=6.0)
        if not art:
            return _json_error("조문을 찾지 못했어요.", 404)
        link = art.get("출처")
        if not link and law:
            suffix = f"제{no}조" + (f"의{branch}" if branch else "")
            link = f"https://www.law.go.kr/법령/{law.replace(' ', '%20')}/{suffix}"
        return jsonify({
            "law": art.get("법령명") or law,
            "article": art.get("조문") or f"제{no}조",
            "no": art.get("조문번호") or no,
            "branch": art.get("가지번호") or branch,
            "title": art.get("제목") or "",
            "ef_yd": art.get("시행일자") or ef_yd,
            "text": article_plain(art),
            "paragraphs": article_paragraphs(art),
            "reference": art.get("참고자료"),
            "link": link,
            "source": "법제처 OPEN LAW MCP get_article",
        })
    except Exception as exc:  # noqa: BLE001
        return _json_error("조문 조회에 실패했어요: " + str(exc)[:160], 502)


@app.get("/api/articles")
def api_articles():
    """법령 조문 목차 추가 페이지(필요할 때 offset 으로 이어 받기)."""
    law = (request.args.get("law") or "").strip()
    offset = request.args.get("offset", "0")
    if not law:
        return _json_error("법령명(law)이 필요해요.")
    try:
        offset_int = max(0, int(offset))
    except ValueError:
        offset_int = 0
    try:
        raw = _mcp("get_article_list", {"law_name": law, "limit": 200, "offset": offset_int}, timeout=6.0)
        items = [{"no": row.get("조문"), "title": row.get("제목") or ""} for row in (raw.get("조문목록") or [])]
        return jsonify({"law": raw.get("법령명") or law, "total": raw.get("조문수") or len(items),
                        "offset": offset_int, "items": items})
    except Exception as exc:  # noqa: BLE001
        return _json_error("조문 목차 조회에 실패했어요: " + str(exc)[:160], 502)


@app.get("/api/precedent")
def api_precedent():
    prec_id = (request.args.get("id") or "").strip()
    if not prec_id:
        return _json_error("판례 일련번호(id)가 필요해요.")
    cache_key = "prec:" + prec_id
    hit = cache_get(cache_key, TTL_PRECEDENT)
    if hit is not None:
        return jsonify(hit)
    try:
        raw = _mcp("get_precedent", {"prec_id": prec_id}, timeout=6.5)
        out = {
            "id": raw.get("prec_id") or prec_id,
            "name": raw.get("사건명"),
            "case_no": raw.get("사건번호"),
            "court": raw.get("법원명"),
            "date": raw.get("선고일자"),
            "kind": raw.get("사건종류"),
            "type": raw.get("판결유형"),
            "holding": (raw.get("판시사항") or "")[:1800],
            "summary": (raw.get("판결요지") or "")[:2600],
            "refs": (raw.get("참조조문") or "")[:600],
            "link": raw.get("출처") or f"https://www.law.go.kr/LSW/precInfoP.do?precSeq={prec_id}",
            "source": "법제처 OPEN LAW MCP get_precedent",
        }
        cache_set(cache_key, out)
        return jsonify(out)
    except Exception as exc:  # noqa: BLE001
        return _json_error("판례 조회에 실패했어요: " + str(exc)[:160], 502)


@app.post("/api/verify")
def api_verify():
    data = request.get_json(silent=True) or {}
    text = (data.get("text") or "").strip()[:600]
    if not text:
        return _json_error("검증할 인용 문장을 보내 주세요.")
    try:
        raw = _mcp("verify_citations", {"text": text}, timeout=6.0)
        items = []
        for row in raw.get("검증") or []:
            items.append({
                "citation": row.get("인용"),
                "exists": row.get("실존"),
                "law_name": row.get("법령명_확인"),
                "title": row.get("조문제목"),
                "ef_yd": row.get("시행일자"),
                "link": row.get("출처"),
            })
        return jsonify({"text": text, "items": items, "source": "법제처 OPEN LAW MCP verify_citations"})
    except Exception as exc:  # noqa: BLE001
        return _json_error("인용 검증에 실패했어요: " + str(exc)[:160], 502)


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000)
