/**
 * 생활법령 AI (krlaw) — Cloudflare Workers 백엔드 + 정적 페이지 서버.
 *
 * app.py(Flask) + lawmcp.py + index.html + seed_data.json 을 Workers 무료 플랜
 * (CPU 10ms/요청, 하루 100,000 요청, 동시 아웃바운드 연결 6개)에서 그대로 돌도록 옮긴 코드다.
 *
 * - `python3 cloudflare/build.py` 가 이 파일(worker.src.js)의 두 자리표시자에
 *   index.html 과 seed_data.json 을 끼워 넣어 배포용 `cloudflare/worker.js` 를 만든다.
 * - API 경로·응답 모양은 app.py 와 1:1 로 맞춰 두었다.
 * - 법제처 OPEN LAW MCP(https://www.law.go.kr/lawmcp) JSON-RPC 2.0 을 fetch()로 호출한다.
 * - 캐시는 Cloudflare Cache API(caches.default)에 저장한다(자료센터 로컬 캐시).
 */

const MCP_URL = "https://www.law.go.kr/lawmcp";
const MCP_HEADERS = {
  "Content-Type": "application/json",
  "Accept": "application/json, text/event-stream",
};
// 법제처 MCP 호출 1회 타임아웃(초). law.go.kr 이 간헐적으로 5~6초 넘게 걸린다.
// Cloudflare Workers 무료 플랜의 CPU 10ms 제한은 네트워크 I/O 대기 시간을 포함하지 않으므로
// 이 대기 시간을 넉넉히 주어도 CPU 사용에는 영향이 없다.
const DEFAULT_TIMEOUT = 12.0;

// 일시적 지연(타임아웃·네트워크 오류·5xx) 시 300ms 쉬고 1회 자동 재시도
const MAX_RETRIES = 1;
const RETRY_BACKOFF_MS = 300;
const MIN_RETRY_BUDGET = 1.5; // 재시도에 남아 있어야 할 최소 시간(초)

// ── 캐시 TTL(초) ────────────────────────────────────────────────────────────
const TTL_SITUATION = 6 * 3600;
const TTL_LAW = 12 * 3600;
const TTL_ARTICLE = 24 * 3600;
const TTL_SEARCH = 24 * 3600;
const TTL_PRECEDENT = 24 * 3600;
const TTL_MCP = 12 * 3600;

// 백엔드 요청 예산(초). Workers 는 I/O 대기 시간이 CPU 10ms 제한에 포함되지 않으므로
// 상황 검색(1회 12초 × 최대 2회 시도) + 병렬 조회까지 끝낼 수 있게 여유 있게 둔다.
const TOTAL_BUDGET = 22.0;

// 동시 아웃바운드 fetch 상한 (Workers 무료 플랜 동시 연결 6개 제한에 맞춤)
const MAX_PARALLEL_FETCH = 6;

// Cache API 키로 쓰는 고정 URL(실제 요청 경로와 겹치지 않게 /__cache/ 아래 사용)
const CACHE_ORIGIN = "https://krlaw.withpic.app";

const DISCLAIMER =
  "이 화면의 법령 정보는 법제처 OPEN LAW MCP 조회 결과를 정리한 참고자료로, " +
  "법적 효력이 없습니다. 구체적인 사건은 변호사 등 전문가 상담이나 " +
  "법제처 국가법령정보센터(law.go.kr) 원문을 확인하세요.";

// build.py 가 아래 두 문자열 자리를 실제 내용(JSON 문자열)으로 바꿔 끼운다.
const INDEX_HTML = "__KRLAW_INDEX_HTML__";
const SEED_JSON_TEXT = "__KRLAW_SEED_JSON__";

// ── 시드 데이터 ─────────────────────────────────────────────────────────────
let _SEED = null;
function seed() {
  if (_SEED !== null) return _SEED;
  try {
    const parsed = JSON.parse(SEED_JSON_TEXT);
    _SEED = parsed && typeof parsed === "object" ? parsed : {};
  } catch (e) {
    _SEED = {};
  }
  return _SEED;
}

// ── Cache API 캐시 ──────────────────────────────────────────────────────────
function cacheAvailable() {
  return typeof caches !== "undefined" && caches && caches.default;
}

async function cacheGet(key, ttl) {
  if (!cacheAvailable()) return null;
  try {
    const req = new Request(CACHE_ORIGIN + "/__cache/" + key, { method: "GET" });
    const res = await caches.default.match(req);
    if (!res) return null;
    const body = await res.json();
    if (body && (Date.now() / 1000 - body.ts) < ttl) return body.v;
  } catch (e) { /* 캐시 실패는 무시하고 원본 조회 */ }
  return null;
}

async function cacheSet(key, value) {
  if (!cacheAvailable()) return;
  try {
    const req = new Request(CACHE_ORIGIN + "/__cache/" + key, { method: "GET" });
    const res = new Response(JSON.stringify({ ts: Date.now() / 1000, v: value }), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "max-age=86400",
      },
    });
    await caches.default.put(req, res);
  } catch (e) { /* 캐시 저장 실패는 무시 */ }
}

function keyHash(s) {
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x9e3779b9 | 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ c, 2246822519);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

function stableArgs(args) {
  const obj = args || {};
  return Object.keys(obj).sort().map(function (k) {
    return k + "=" + JSON.stringify(obj[k]);
  }).join("&");
}

function nowSec() {
  return Date.now() / 1000;
}

// ── MCP 클라이언트 (lawmcp.py) ──────────────────────────────────────────────
class MCPError extends Error {
  constructor(message, retryable) {
    super(message);
    this.name = "MCPError";
    this.retryable = !!retryable;
  }
}

function parseBody(raw) {
  const text = (raw || "").trim();
  if (!text) throw new MCPError("빈 응답");
  if (text.startsWith("{") || text.startsWith("[")) return JSON.parse(text);
  // SSE: "data: {...}" 줄들을 모은다.
  const chunks = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) chunks.push(line.slice(5).trim());
  }
  if (!chunks.length) throw new MCPError("해석할 수 없는 응답 형식");
  return JSON.parse(chunks.join("\n"));
}

// 동시에 열 수 있는 외부 fetch 수를 6개로 제한한다.
function createLimiter(max) {
  let active = 0;
  const queue = [];
  function pump() {
    while (active < max && queue.length) {
      const start = queue.shift();
      active++;
      start();
    }
  }
  return function run(fn) {
    return new Promise(function (resolve, reject) {
      const start = function () {
        Promise.resolve().then(fn).then(resolve, reject).finally(function () { active--; pump(); });
      };
      if (active < max) { active++; start(); }
      else queue.push(start);
    });
  };
}
const limitedFetch = createLimiter(MAX_PARALLEL_FETCH);

function sleepMs(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

/** 재시도 전 300ms 대기. opts.deadline(절대 초)이 있으면 남은 예산을 확인한다. */
async function waitBeforeRetry(deadline, reserve) {
  if (deadline !== null) {
    const remain = deadline - nowSec() - reserve;
    if (remain < MIN_RETRY_BUDGET) return false;
  }
  await sleepMs(RETRY_BACKOFF_MS);
  if (deadline !== null && (deadline - nowSec() - reserve) < 0.4) return false;
  return true;
}

/**
 * MCP JSON-RPC POST.
 * 타임아웃·네트워크 오류·5xx(429/408 포함)면 300ms 쉬고 MAX_RETRIES(1)회 재시도한다.
 * opts.deadline(절대 초)이 있으면 시도 시간을 그 마감 안으로 제한하고,
 * opts.reserve(초)는 뒤 단계(병렬 조회)를 위해 남겨 둘 시간이다.
 */
async function mcpPost(payload, timeout, opts) {
  opts = opts || {};
  const deadline = (typeof opts.deadline === "number") ? opts.deadline : null;
  const reserve = (typeof opts.reserve === "number") ? opts.reserve : 0;
  const baseTimeout = timeout || DEFAULT_TIMEOUT;
  const maxAttempts = 1 + MAX_RETRIES;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let allow = baseTimeout;
    if (deadline !== null) {
      // 1회차는 reserve 의 절반만 감안하고, 재시도는 reserve 를 온전히 남긴 만큼만 쓴다.
      const guard = attempt > 1 ? reserve : reserve * 0.5;
      allow = Math.min(allow, deadline - nowSec() - guard);
    }
    const ms = Math.max(200, Math.round(allow * 1000));
    let resp;
    try {
      resp = await limitedFetch(function () {
        return fetch(MCP_URL, {
          method: "POST",
          headers: MCP_HEADERS,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(ms),
        });
      });
    } catch (e) {
      lastError = new MCPError("요청 실패: " + (e && e.message ? e.message : String(e)), true);
      if (attempt < maxAttempts && await waitBeforeRetry(deadline, reserve)) continue;
      throw lastError;
    }
    let raw = "";
    try {
      raw = await resp.text();
    } catch (e) {
      lastError = new MCPError("요청 실패: " + (e && e.message ? e.message : String(e)), true);
      if (attempt < maxAttempts && await waitBeforeRetry(deadline, reserve)) continue;
      throw lastError;
    }
    if (!resp.ok) {
      const status = resp.status;
      const retryable = status >= 500 || status === 429 || status === 408;
      lastError = new MCPError("요청 실패: HTTP " + status, retryable);
      if (retryable && attempt < maxAttempts && await waitBeforeRetry(deadline, reserve)) continue;
      throw lastError;
    }
    try {
      return parseBody(raw);
    } catch (e) {
      throw new MCPError("응답 파싱 실패: " + (e && e.message ? e.message : String(e)), false);
    }
  }
  throw lastError || new MCPError("요청 실패", false);
}

async function callTool(name, args, timeout, opts) {
  const data = await mcpPost({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: name, arguments: args || {} },
  }, timeout, opts);
  if (data.error) {
    const err = data.error || {};
    throw new MCPError(name + ": " + (err.message || JSON.stringify(err)));
  }
  const result = data.result || {};
  const texts = (result.content || [])
    .filter(function (b) { return b && typeof b === "object" && b.type === "text"; })
    .map(function (b) { return b.text || ""; });
  const text = texts.filter(Boolean).join("\n").trim();
  if (result.isError) throw new MCPError(name + ": " + (text.slice(0, 240) || "tool error"));
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { _text: text };
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  return { _value: parsed };
}

/** MCP 도구 호출 + 도구 단위 캐시. opts 는 mcpPost 로 그대로 전달(deadline·reserve). */
async function mcp(tool, args, timeout, ttl, opts) {
  const to = timeout === undefined || timeout === null ? DEFAULT_TIMEOUT : timeout;
  const life = ttl === undefined || ttl === null ? TTL_MCP : ttl;
  const key = "m:" + keyHash(tool + ":" + stableArgs(args));
  const hit = await cacheGet(key, life);
  if (hit !== null) return hit;
  const value = await callTool(tool, args, to, opts);
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) {
    await cacheSet(key, value);
  }
  return value;
}

/** Promise.allSettled + 전체 시간 제한. 끝난 것만 자리에 담고 미완료는 null 로 둔다. */
function raceAll(promises, ms) {
  return new Promise(function (resolve) {
    const settled = new Array(promises.length).fill(null);
    let done = 0;
    let finished = false;
    const finish = function () {
      if (finished) return;
      finished = true;
      resolve(settled.slice());
    };
    const timer = setTimeout(finish, Math.max(1, ms));
    promises.forEach(function (p, i) {
      Promise.resolve(p).then(
        function (v) { settled[i] = { ok: true, value: v }; },
        function (e) { settled[i] = { ok: false, error: e }; }
      ).finally(function () {
        done++;
        if (done === promises.length) { clearTimeout(timer); finish(); }
      });
    });
  });
}

// ── 텍스트 유틸 ─────────────────────────────────────────────────────────────
const TAIL_RE = /(이에요|예요|했어요|됐어요|였어요|어요|아요|해요|습니다|습니까|인가요|나요|까요|래요|라고|하면|에서|으로|한테|에게|까지|부터|보다|처럼|하고|이랑|랑|은|는|이|가|을|를|의|에|로|과|와|도|만|요)$/;
const STOP = new Set([
  "어떻게", "얼마", "언제", "어디", "뭐", "무엇", "하면", "하는", "있는", "없는", "대해",
  "관련", "경우", "때문", "그리고", "하지만", "그런데", "정말", "너무", "이거", "그거",
  "저거", "해요", "싶어요", "있어요", "없어요", "합니다", "입니다", "주세요", "갑자기",
]);
// 검색어에 흔히 나오지만 법률 쟁점을 특정하지 못하는 말들
const GENERIC = new Set([
  "회사", "가게", "사람", "집", "일", "돈", "곳", "물건", "서비스", "업체", "매장",
  "학교", "병원", "아파트", "주택", "친구", "가족", "문제", "상황", "행위", "내용",
]);
const PENALTY_WORDS = ["과태료", "벌칙", "처벌", "벌금", "과징금", "이행강제금", "범칙"];

function tokensOf(text) {
  const out = [];
  const parts = String(text || "").split(/[^0-9A-Za-z가-힣]+/);
  for (const part of parts) {
    let w = part.trim();
    for (let i = 0; i < 3; i++) {
      const w2 = w.replace(TAIL_RE, "");
      if (w2 === w) break;
      w = w2;
    }
    if (w.length >= 2 && !STOP.has(w) && !out.includes(w)) out.push(w);
  }
  return out;
}

const TERM_RULES = [
  [/그만두|그만두라|해고|잘렸|잘리|잘려|강제\s*퇴사|권고사직/i, "부당해고"],
  [/월급|임금|급여|체불|알바비|아르바이트비/i, "임금 체불"],
  [/퇴직금/i, "퇴직금"],
  [/주휴|수당/i, "주휴수당"],
  [/전세|보증금/i, "임대차보증금"],
  [/원산지/i, "원산지 표시"],
  [/개인정보/i, "개인정보 유출"],
  [/층간\s*소음/i, "층간소음"],
  [/환불|반품|청약\s*철회/i, "청약철회"],
  [/CCTV|씨씨티비|영상정보|몰래\s*촬영/i, "영상정보처리기기"],
  [/스팸|광고\s*문자|문자\s*광고/i, "스팸"],
  [/이혼|양육비/i, "양육비"],
  [/주차/i, "주차장"],
  [/흡연|담배/i, "흡연"],
];

function pickTerms(query) {
  for (const rule of TERM_RULES) {
    if (rule[0].test(query)) return rule[1];
  }
  return null;
}

function needsTerms(tokens, topItems) {
  let core = tokens.filter(function (tok) { return !GENERIC.has(tok); });
  if (!core.length) core = tokens.slice();
  if (!core.length) return false;
  const matched = new Set();
  for (const item of topItems.slice(0, 5)) {
    const label = (item["조문제목"] || "") + " " + (item["법령명"] || "");
    for (const tok of core) {
      if (label.includes(tok)) matched.add(tok);
    }
  }
  return matched.size < Math.min(2, core.length);
}

function parentLawName(name) {
  if (!name) return name;
  return name.replace(/\s*시행(령|규칙)$/, "").trim();
}

function lawArticleKey(label) {
  const m = String(label || "").match(/^\s*제\s*\d+조(?:\s*의\s*\d+)?/);
  return m ? m[0].replace(/\s+/g, "") : String(label || "").trim();
}

// ── 상황 검색 점수·병합 ─────────────────────────────────────────────────────
function scoreItems(items, tokens, termTokens, base0, penaltyBoost) {
  const scored = [];
  items.forEach(function (item, idx) {
    const title = item["조문제목"] || "";
    const body = item["발췌"] || "";
    const law = item["법령명"] || "";
    let score = base0 - idx * 0.6;
    for (const tok of tokens) {
      if (title.includes(tok)) score += 28;
      else if (body.includes(tok)) score += 9;
      if (law.includes(tok)) score += 9;
    }
    for (const tok of termTokens) {
      if (title.includes(tok)) score += 18;
      else if (body.includes(tok)) score += 4;
    }
    if (penaltyBoost && (PENALTY_WORDS.concat(["양벌"]).some(function (w) { return title.includes(w); }))) {
      score += 16;
    }
    scored.push([score, item]);
  });
  return scored;
}

function mergeScored(lists) {
  const best = new Map();
  for (const scored of lists) {
    for (const pair of scored) {
      const score = pair[0];
      const item = pair[1];
      const key = JSON.stringify([item["법령명"] || "", item["조문"] || "", item["가지번호"] || ""]);
      if (!best.has(key) || score > best.get(key)[0]) best.set(key, [score, item]);
    }
  }
  return Array.from(best.values()).sort(function (a, b) { return b[0] - a[0]; }).map(function (p) { return p[1]; });
}

function pickArticles(merged, limit, perLaw) {
  limit = limit === undefined ? 6 : limit;
  perLaw = perLaw === undefined ? 4 : perLaw;
  const chosen = [];
  const counts = {};
  for (const item of merged) {
    const law = item["법령명"] || "";
    if ((counts[law] || 0) >= perLaw) continue;
    chosen.push(item);
    counts[law] = (counts[law] || 0) + 1;
    if (chosen.length >= limit) break;
  }
  return chosen;
}

function precedentQuery(tokens, termsUsed, chosen) {
  if (termsUsed) return termsUsed;
  const titleText = chosen.slice(0, 5).map(function (c) { return c["조문제목"] || ""; }).join(" ");
  const ordered = tokens.slice().sort(function (a, b) {
    const ka = titleText.includes(a) ? 0 : 1;
    const kb = titleText.includes(b) ? 0 : 1;
    if (ka !== kb) return ka - kb;
    return tokens.indexOf(a) - tokens.indexOf(b);
  });
  return ordered.slice(0, 2).join(" ");
}

// ── 조문 변환 ───────────────────────────────────────────────────────────────
function articleHeader(art) {
  return art["제목"] ? String(art["조문"] || "") + "(" + art["제목"] + ")" : (art["조문"] || "");
}

/** get_article 응답을 한 덩어리 원문 텍스트로. */
function articlePlain(art) {
  const header = articleHeader(art);
  const lines = [];
  if (header) lines.push(header);
  const hangs = art["항"] || [];
  if (hangs.length) {
    for (const hang of hangs) {
      if (hang["내용"]) lines.push(hang["내용"]);
      for (const ho of hang["호"] || []) {
        if (ho["내용"]) lines.push(ho["내용"]);
        for (const mok of ho["목"] || []) {
          if (mok["내용"]) lines.push("    " + mok["내용"]);
        }
      }
    }
  } else {
    const body = art["본문"] || "";
    if (body && body !== header) lines.push(body);
  }
  if (art["참고자료"]) lines.push(art["참고자료"]);
  return lines.join("\n").trim();
}

function articleParagraphs(art) {
  const paras = [];
  for (const hang of art["항"] || []) {
    paras.push({
      head: hang["항번호"] || "",
      text: hang["내용"] || "",
      items: (hang["호"] || []).filter(function (ho) { return ho && ho["내용"]; }).map(function (ho) { return ho["내용"]; }),
    });
  }
  if (!paras.length) {
    const body = art["본문"] || "";
    const header = articleHeader(art);
    if (body && body !== header) paras.push({ head: "", text: body, items: [] });
  }
  return paras;
}

async function fetchArticle(lawName, no, branch, mst, efYd, timeout, opts) {
  branch = branch || "";
  timeout = timeout === undefined || timeout === null ? DEFAULT_TIMEOUT : timeout;
  if (no === null || no === undefined || no === "") return null;
  const noStr = String(no).trim();
  if (!/^-?\d+$/.test(noStr)) return null;
  const noInt = parseInt(noStr, 10);
  const args = { no: noInt };
  if (branch) args.branch = String(branch);
  if (mst && efYd) {
    args.mst = String(mst);
    args.ef_yd = String(efYd);
  } else if (lawName) {
    args.law_name = lawName;
  } else {
    return null;
  }
  const cacheKey = "art:" + keyHash(stableArgs(args));
  const hit = await cacheGet(cacheKey, TTL_ARTICLE);
  if (hit !== null) return hit;
  const art = await mcp("get_article", args, timeout, TTL_ARTICLE, opts);
  if (art && typeof art === "object" && Object.keys(art).length) await cacheSet(cacheKey, art);
  return art;
}

// ── 변환: 미니맵 ────────────────────────────────────────────────────────────
function nodeOf(sub, adminLimit, withOrdinance) {
  adminLimit = adminLimit === undefined ? 6 : adminLimit;
  const node = {
    name: sub["법령"],
    kind: sub["종류"],
    law_id: sub["법령ID"],
    mst: sub["mst"],
    ef_yd: sub["시행일자"],
  };
  const kids = (sub["하위법령"] || []).map(function (x) { return nodeOf(x, 4, false); });
  if (kids.length) node.children = kids;
  const rules = sub["행정규칙"] || [];
  if (rules.length) {
    node.admin_rules = rules.slice(0, adminLimit);
    node.admin_rule_count = rules.length;
  }
  if (withOrdinance && sub["자치법규"]) {
    const ordi = sub["자치법규"];
    node.ordinance = {
      count: ordi["조례"],
      titles: (ordi["제목별"] || []).slice(0, 4),
    };
  }
  return node;
}

function upcomingBlock(upc, target) {
  upc = upc || {};
  const upcomingList = [];
  for (const item of upc["시행예정"] || []) {
    upcomingList.push({
      ef_yd: item["시행일자"],
      pub_yd: item["공포일자"],
      pub_no: item["공포번호"],
      rev: item["제개정구분"],
      mst: item["mst"],
    });
  }
  const 대비 = upc["대비"] || {};
  const tgt = target || 대비["대상"] || upc["대상"] || {};
  const changes = [];
  for (const ch of (대비["변경조문"] || []).slice(0, 8)) {
    changes.push({ kind: ch["구분"], article: ch["조문"] });
  }
  return {
    list: upcomingList,
    changes: changes,
    target_ef_yd: tgt["시행일자"] || tgt["ef_yd"] || null,
    target_rev: tgt["제개정구분"] || null,
    summary: 대비["요약"] || null,
    basis_ef_yd: (대비["기준"] || {})["시행일자"] || null,
    link: upc["출처"] || null,
  };
}

function makeMinimap(hier, info, upc, fallbackLaw) {
  if (!hier && !info) return null;
  const 체계 = (hier || {})["체계"] || {};
  info = info || {};
  const lawId = 체계["법령ID"] || info["법령ID"];
  const cur = info["현행_시행본"] || {};
  const children = (체계["하위법령"] || []).map(function (s) { return nodeOf(s, 5, true); });
  const admins = 체계["행정규칙"] || [];
  const upcoming = upcomingBlock(upc);
  return {
    name: 체계["법령"] || info["법령명"] || fallbackLaw || null,
    kind: 체계["종류"] || info["법종구분"] || "법률",
    law_id: lawId || null,
    mst: 체계["mst"] || cur["mst"] || null,
    ef_yd: 체계["시행일자"] || cur["시행일자"] || null,
    ministry: info["소관부처"] || null,
    phone: info["전화번호"] || null,
    children: children,
    admin_rules: admins.slice(0, 8),
    admin_rule_count: 체계["행정규칙_수"] || admins.length,
    upcoming: upcoming.list,
    upcoming_target: { ef_yd: upcoming.target_ef_yd, rev: upcoming.target_rev },
    upcoming_changes: upcoming.changes,
    upcoming_summary: upcoming.summary,
    link: info["출처"] || (lawId ? "https://www.law.go.kr/LSW/lsInfoP.do?lsId=" + lawId : null),
  };
}

function makePenalties(raw, penaltyLaw) {
  if (!raw) return null;
  const items = [];
  for (const block of raw["벌칙조문"] || []) {
    const text = block["원문"] || "";
    items.push({
      article: block["조문"],
      preview: text.slice(0, 260),
      text: text.slice(0, 2600),
      targets: block["위반하면_이_조문"] || [],
      upcoming: !!block["시행예정_변경"],
    });
  }
  const forms = [];
  for (const form of ((raw["부과기준_별표"] || {})["별표"] || [])) {
    forms.push({
      name: form["별표"],
      title: form["제목"],
      law: form["법령"],
      pdf: form["PDF"],
      hwp: form["HWP"],
    });
  }
  const dutyMap = {};
  for (const row of raw["의무조문_목록"] || []) {
    const key = lawArticleKey(row["조문"] || "");
    if (key) dutyMap[key] = (row["벌칙조"] || []).slice();
  }
  const upcomingChanges = [];
  for (const row of ((raw["시행_전_개정"] || {})["바뀌는_벌칙조"] || [])) {
    upcomingChanges.push({ article: row["조문"], kind: row["구분"] });
  }
  return {
    law: penaltyLaw || (raw["법령"] || {})["이름"],
    items: items,
    forms: forms,
    upcoming_changes: upcomingChanges,
    upcoming_list: (raw["시행_전_개정"] || {})["시행예정"] || [],
    duty_map: dutyMap,
    link: raw["출처"],
  };
}

function todayKst() {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  return kst.toISOString().slice(0, 10);
}

// ── 예시 상황 비상 폴백 ────────────────────────────────────────────────────
// 실시간 조회가 재시도까지 실패했을 때만 쓰는 시드 저장분(seed_data.json 의 situation_fallbacks).
// 라이브 응답이 항상 우선이고, 폴백은 실제 조회일(fetched_date)을 그대로 유지한다.
function normQuery(s) {
  return String(s || "").trim().split(/\s+/).join(" ");
}

function fallbackSituation(q, warnings) {
  const data = seed() || {};
  const key = normQuery(q);
  const table = data.situation_fallbacks && typeof data.situation_fallbacks === "object" ? data.situation_fallbacks : {};
  let hit = null;
  if (Object.prototype.hasOwnProperty.call(table, key)) hit = table[key];
  else if (data.default_situation_query && normQuery(data.default_situation_query) === key && data.default_situation) hit = data.default_situation;
  if (!hit || !Array.isArray(hit.articles) || !hit.articles.length) return null;
  const out = JSON.parse(JSON.stringify(hit));
  out.fetched_date = out.fetched_date || data.generated_at || todayKst();
  out.warnings = (warnings || []).concat([
    "실시간 조회가 지연되어 " + out.fetched_date + " 기준으로 미리 저장해 둔 결과를 보여 드려요. 잠시 뒤 다시 시도하면 최신 결과를 가져옵니다.",
  ]);
  out.partial = true;
  out.fallback = true;
  return out;
}

// ── 상황 → 법령 결과 생성 ───────────────────────────────────────────────────
async function buildSituation(query, deadline) {
  const q = String(query || "").trim().split(/\s+/).join(" ").slice(0, 300);
  if (!q) throw new Error("어떤 상황인지 입력해 주세요.");
  if (deadline === undefined || deadline === null) deadline = nowSec() + TOTAL_BUDGET;
  const cacheKey = "sit2:" + keyHash(q);
  const hit = await cacheGet(cacheKey, TTL_SITUATION);
  if (hit !== null) return hit;

  const warnings = [];
  const tokens = tokensOf(q);
  let termsUsed = null;
  let termTokens = [];
  const penaltyBoost = tokens.some(function (t) { return PENALTY_WORDS.includes(t); }) ||
    PENALTY_WORDS.some(function (w) { return q.includes(w); });

  // ① 기본 의미검색 — 최대 12초, 실패하면 300ms 뒤 1회 재시도(뒤 병렬 조회용 6초는 예약)
  let base = null;
  try {
    const baseTimeout = Math.max(2.0, Math.min(DEFAULT_TIMEOUT, deadline - nowSec() - 0.8));
    base = await mcp("search_situation", { query: q }, baseTimeout, undefined, { deadline: deadline, reserve: 6.0 });
  } catch (exc) {
    warnings.push("상황 검색 호출이 지연되었어요: " + String(exc && exc.message ? exc.message : exc).slice(0, 120));
  }
  const baseItems = (base || {})["결과"] || [];
  const scoredBase = scoreItems(baseItems, tokens, [], 86, penaltyBoost);

  // ② 결과가 질문과 동떨어지면 법률용어(terms)로 한 번 더 검색
  const sortedBase = scoredBase.slice().sort(function (a, b) { return b[0] - a[0]; }).map(function (p) { return p[1]; });
  let merged = scoredBase.length ? mergeScored([scoredBase]) : [];
  if (baseItems.length && needsTerms(tokens, sortedBase)) {
    const term = pickTerms(q);
    if (term && nowSec() < deadline - 7.0) {
      try {
        const termTimeout = Math.max(1.5, Math.min(10.0, deadline - nowSec() - 6.0));
        const second = await mcp("search_situation", { query: q, terms: term }, termTimeout, undefined, { deadline: deadline, reserve: 6.0 });
        const items2 = second["결과"] || [];
        if (items2.length) {
          termsUsed = term;
          termTokens = tokensOf(term);
          const scoredTerms = scoreItems(items2, tokens, termTokens, 104, penaltyBoost);
          merged = mergeScored([scoredTerms, scoredBase]);
        }
      } catch (exc) {
        warnings.push("법률용어 보강 검색이 지연되었어요: " + String(exc && exc.message ? exc.message : exc).slice(0, 100));
      }
    }
  }

  if (!merged.length) {
    // 예시 상황처럼 미리 저장해 둔 결과가 있으면 빈 화면 대신 그걸 보여 준다.
    const fallback = warnings.length ? fallbackSituation(q, warnings) : null;
    if (fallback) return fallback;
    return {
      query: q,
      terms: termsUsed,
      fetched_date: todayKst(),
      articles: [],
      penalties: null,
      precedents: [],
      maps: [],
      related_laws: [],
      warnings: warnings.concat(["관련 조문을 찾지 못했어요. 상황을 조금 더 구체적으로 적어 주세요."]),
      source: "법제처 OPEN LAW MCP (www.law.go.kr/lawmcp)",
    };
  }

  const chosen = pickArticles(merged, 6, 4);

  // 대표 법령은 상위 결과에서 가장 많이 등장한 법령(동률이면 먼저 나온 법령)
  const freq = {};
  const order = {};
  merged.slice(0, 14).forEach(function (item, idx) {
    const name = item["법령명"] || "";
    freq[name] = (freq[name] || 0) + 1;
    if (!(name in order)) order[name] = idx;
  });
  let primaryLaw = null;
  let bestKey = null;
  for (const nm of Object.keys(freq)) {
    const k = [freq[nm], -order[nm]];
    if (!bestKey || k[0] > bestKey[0] || (k[0] === bestKey[0] && k[1] > bestKey[1])) { bestKey = k; primaryLaw = nm; }
  }
  if (!primaryLaw) primaryLaw = chosen[0]["법령명"];
  chosen.sort(function (a, b) {
    return (a["법령명"] === primaryLaw ? 0 : 1) - (b["법령명"] === primaryLaw ? 0 : 1);
  });
  const penaltyLaw = parentLawName(primaryLaw);
  const precQ = precedentQuery(tokens, termsUsed, chosen);

  const relatedCounts = {};
  const relatedFirst = {};
  const relatedIds = {};
  merged.slice(0, 24).forEach(function (item, idx) {
    const name = item["법령명"] || "";
    relatedCounts[name] = (relatedCounts[name] || 0) + 1;
    if (!(name in relatedFirst)) relatedFirst[name] = idx;
    if (item["law_id"] && !(name in relatedIds)) relatedIds[name] = item["law_id"];
  });
  let relatedLaws = Object.keys(relatedCounts)
    .sort(function (a, b) { return (relatedCounts[b] - relatedCounts[a]) || (relatedFirst[a] - relatedFirst[b]); })
    .slice(0, 5)
    .map(function (name) {
      return { name: name, count: relatedCounts[name], law_id: relatedIds[name] };
    });
  const strong = relatedLaws.filter(function (r) { return r["count"] >= 2; });
  relatedLaws = strong.length ? strong : relatedLaws.slice(0, 2);

  // ③ 병렬 조회 — 전체 남은 시간 안에서만 기다리고, 끝난 것만 사용한다.
  const remaining = Math.max(0.6, deadline - nowSec());
  const tasks = [];
  function addTask(key, fn) {
    tasks.push({ key: key, promise: Promise.resolve().then(fn) });
  }

  const taskOpts = { deadline: deadline, reserve: 0 };
  chosen.slice(0, 3).forEach(function (item, idx) {
    addTask(["article", idx], function () {
      return fetchArticle(
        item["법령명"] || "", item["조문번호"], item["가지번호"] || "",
        item["mst"], item["ef_yd"], Math.max(1.0, Math.min(DEFAULT_TIMEOUT, remaining)), taskOpts
      );
    });
  });
  addTask(["penalties", 0], function () { return mcp("get_penalties", { law_name: penaltyLaw }, Math.max(1.0, Math.min(DEFAULT_TIMEOUT, remaining)), undefined, taskOpts); });
  addTask(["hierarchy", 0], function () { return mcp("get_law_hierarchy", { law_name: penaltyLaw }, Math.max(1.0, Math.min(DEFAULT_TIMEOUT + 4.0, remaining)), undefined, taskOpts); });
  addTask(["upcoming", 0], function () { return mcp("get_upcoming_changes", { law_name: penaltyLaw }, Math.max(1.0, Math.min(DEFAULT_TIMEOUT, remaining)), undefined, taskOpts); });
  addTask(["info", 0], function () { return mcp("get_law_info", { law_name: penaltyLaw }, Math.max(1.0, Math.min(DEFAULT_TIMEOUT, remaining)), undefined, taskOpts); });
  if (precQ) {
    addTask(["prec", 0], function () {
      return mcp("search_precedent", { query: precQ, full_text: true, display: 4 }, Math.max(1.0, Math.min(DEFAULT_TIMEOUT, remaining)), undefined, taskOpts);
    });
  }

  const settled = await raceAll(tasks.map(function (t) { return t.promise; }), remaining * 1000 + 250);

  const results = new Map();
  const failures = {};
  settled.forEach(function (entry, i) {
    const key = tasks[i].key.join(":");
    if (!entry) return;
    if (entry.ok) results.set(key, entry.value);
    else failures[key] = String(entry.error && entry.error.message ? entry.error.message : entry.error).slice(0, 120);
  });

  if (!results.has("hierarchy:0")) {
    warnings.push("법령 체계도 조회가 지연되어 이번 화면에는 일부만 담았어요.");
  }

  const articles = [];
  chosen.forEach(function (item, idx) {
    const art = results.get("article:" + idx);
    const entry = {
      law: item["법령명"],
      law_id: item["law_id"],
      article: item["조문"],
      no: item["조문번호"],
      branch: item["가지번호"] || "",
      title: item["조문제목"] || "",
      excerpt: (item["발췌"] || "").slice(0, 1200),
      mst: item["mst"],
      ef_yd: item["ef_yd"],
      link: item["law_id"] ? "https://www.law.go.kr/LSW/lsInfoP.do?lsId=" + item["law_id"] : null,
    };
    if (art) {
      entry.full = articlePlain(art);
      entry.paragraphs = articleParagraphs(art);
      entry.link = art["출처"] || entry.link;
      entry.article_ef_yd = art["시행일자"];
    }
    articles.push(entry);
  });

  const penalties = makePenalties(results.get("penalties:0"), penaltyLaw);

  const precedents = [];
  const precRaw = results.get("prec:0");
  if (precRaw) {
    for (const prec of precRaw["결과"] || []) {
      precedents.push({
        id: prec["prec_id"],
        case_no: prec["사건번호"],
        name: prec["사건명"],
        court: prec["법원명"],
        date: prec["선고일자"],
        kind: prec["사건종류"],
        type: prec["판결유형"],
        link: "https://www.law.go.kr/LSW/precInfoP.do?precSeq=" + prec["prec_id"],
      });
    }
  }

  const minimap = makeMinimap(results.get("hierarchy:0"), results.get("info:0"), results.get("upcoming:0"), penaltyLaw);
  const maps = minimap ? [minimap] : [];

  const out = {
    query: q,
    terms: termsUsed,
    fetched_date: todayKst(),
    articles: articles,
    penalties: penalties,
    precedents: precedents,
    precedent_query: precQ,
    maps: maps,
    related_laws: relatedLaws,
    warnings: warnings,
    partial: Object.keys(failures).length > 0 || !results.has("hierarchy:0"),
    source: "법제처 OPEN LAW MCP (www.law.go.kr/lawmcp)",
  };
  if (!warnings.length && results.has("hierarchy:0")) await cacheSet(cacheKey, out);
  return out;
}

// ── 법령 조회 (관계도/위계 번들) ────────────────────────────────────────────
async function buildLaw(queryName, deadline) {
  const name = String(queryName || "").trim().split(/\s+/).join(" ").slice(0, 120);
  if (!name) throw new Error("법령명을 입력해 주세요.");
  if (deadline === undefined || deadline === null) deadline = nowSec() + TOTAL_BUDGET;
  const cacheKey = "law2:" + name;
  const hit = await cacheGet(cacheKey, TTL_LAW);
  if (hit !== null) return hit;

  const remaining = Math.max(1.0, deadline - nowSec());
  const tasks = [
    { key: "info", promise: Promise.resolve().then(function () { return mcp("get_law_info", { law_name: name }, Math.min(DEFAULT_TIMEOUT, remaining)); }) },
    { key: "hier", promise: Promise.resolve().then(function () { return mcp("get_law_hierarchy", { law_name: name }, Math.min(DEFAULT_TIMEOUT + 4.0, remaining)); }) },
    { key: "upc", promise: Promise.resolve().then(function () { return mcp("get_upcoming_changes", { law_name: name }, Math.min(DEFAULT_TIMEOUT, remaining)); }) },
    { key: "list", promise: Promise.resolve().then(function () { return mcp("get_article_list", { law_name: name, limit: 200, offset: 0 }, Math.min(DEFAULT_TIMEOUT, remaining)); }) },
  ];
  const settled = await raceAll(tasks.map(function (t) { return t.promise; }), remaining * 1000 + 250);

  const results = {};
  const errors = {};
  settled.forEach(function (entry, i) {
    if (!entry) return;
    if (entry.ok) results[tasks[i].key] = entry.value;
    else errors[tasks[i].key] = String(entry.error && entry.error.message ? entry.error.message : entry.error).slice(0, 120);
  });

  const info = results["info"] || {};
  const hier = results["hier"] || {};
  const upc = results["upc"] || {};
  const alist = results["list"] || {};
  const 체계 = hier["체계"] || {};

  const lawName = info["법령명"] || 체계["법령"] || alist["법령명"] || name;
  const lawId = info["법령ID"] || 체계["법령ID"] || alist["법령ID"];
  const cur = info["현행_시행본"] || {};

  const upcoming = upcomingBlock(upc);
  const minimap = makeMinimap(hier, info, upc, name) || {};
  const hierarchy = {
    root: {
      name: minimap.name || lawName,
      kind: minimap.kind || info["법종구분"],
      law_id: lawId,
      ef_yd: minimap.ef_yd || cur["시행일자"],
    },
    children: minimap.children || [],
    admin_rules: (체계["행정규칙"] || []).slice(0, 14),
    admin_rule_count: minimap.admin_rule_count || 0,
  };

  const articles = [];
  for (const row of alist["조문목록"] || []) {
    articles.push({ no: row["조문"], title: row["제목"] || "" });
  }

  const bundle = {
    name: lawName,
    law_id: lawId || null,
    kind: info["법종구분"] || 체계["종류"] || alist["법종구분"] || null,
    ministry: info["소관부처"] || alist["소관부처"] || null,
    phone: info["전화번호"] || null,
    departments: (info["담당부서"] || []).slice(0, 5).map(function (d) {
      return { name: d["부서명"], phone: d["연락처"] };
    }),
    current: {
      ef_yd: cur["시행일자"] || alist["시행일자"] || null,
      pub_yd: cur["공포일자"] || alist["공포일자"] || null,
      pub_no: cur["공포번호"] || alist["공포번호"] || null,
      rev: cur["제개정구분"] || alist["제개정구분"] || null,
      mst: cur["mst"] || null,
    },
    upcoming: upcoming,
    hierarchy: hierarchy,
    articles: {
      total: alist["조문수"] || articles.length,
      offset: 0,
      items: articles,
    },
    link: info["출처"] || (lawId ? "https://www.law.go.kr/LSW/lsInfoP.do?lsId=" + lawId : null),
    fetched_date: todayKst(),
    errors: errors,
    source: "법제처 OPEN LAW MCP (www.law.go.kr/lawmcp)",
  };
  if (!Object.keys(errors).length && lawName) await cacheSet(cacheKey, bundle);
  return bundle;
}

// ── HTTP 도우미 ─────────────────────────────────────────────────────────────
function jsonResponse(obj, status, extraHeaders) {
  const headers = Object.assign({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  }, extraHeaders || {});
  return new Response(JSON.stringify(obj), { status: status || 200, headers: headers });
}

function jsonError(message, status) {
  return jsonResponse({ ok: false, error: message }, status || 400);
}

function htmlResponse(headOnly) {
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "public, max-age=300",
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
  };
  return new Response(headOnly ? null : INDEX_HTML, { status: 200, headers: headers });
}

async function readJson(request) {
  try {
    const data = await request.json();
    return data && typeof data === "object" ? data : {};
  } catch (e) {
    return {};
  }
}

// ── 라우트 ──────────────────────────────────────────────────────────────────
async function handleApi(request, url) {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const isRead = method === "GET" || method === "HEAD";

  if (path === "/api/health") {
    return jsonResponse({ ok: true, service: "krlaw", mcp: MCP_URL });
  }

  if (path === "/api/load") {
    const data = seed() || {};
    const payload = {
      app: data.app || { name: "생활법령 AI" },
      generated_at: data.generated_at === undefined ? null : data.generated_at,
      examples: data.examples || [],
      law_presets: data.law_presets || [],
      default_situation_query: data.default_situation_query === undefined ? null : data.default_situation_query,
      default_situation: data.default_situation === undefined ? null : data.default_situation,
      default_law_name: data.default_law_name === undefined ? null : data.default_law_name,
      default_law: data.default_law === undefined ? null : data.default_law,
      disclaimer: data.disclaimer || DISCLAIMER,
      source: "법제처 OPEN LAW MCP (www.law.go.kr/lawmcp)",
    };
    return jsonResponse(payload, 200, { "cache-control": "public, max-age=600" });
  }

  if (path === "/api/presets") {
    const data = seed() || {};
    return jsonResponse({
      examples: data.examples || [],
      law_presets: data.law_presets || [],
      default_situation_query: data.default_situation_query === undefined ? null : data.default_situation_query,
      default_law_name: data.default_law_name === undefined ? null : data.default_law_name,
    }, 200, { "cache-control": "public, max-age=600" });
  }

  if (path === "/api/search") {
    const q = (url.searchParams.get("q") || "").trim();
    if (!q) return jsonResponse({ query: "", total: 0, items: [] });
    try {
      const key = "search:" + q.toLowerCase();
      const hit = await cacheGet(key, TTL_SEARCH);
      if (hit !== null) return jsonResponse(hit);
      const raw = await mcp("search_law_name", { query: q, display: 20 }, DEFAULT_TIMEOUT);
      const itemsRaw = raw["결과"] || [];

      const rank = function (entry) {
        const name = entry["법령명"] || "";
        const abbr = entry["약칭"] || "";
        if (name === q) return 0;
        if (abbr && abbr === q) return 1;
        if (name.startsWith(q)) return 2;
        if (name.includes(q) || (abbr && abbr.includes(q))) return 3;
        return 4;
      };
      const ordered = itemsRaw.map(function (entry, i) { return [entry, i]; })
        .sort(function (a, b) { return (rank(a[0]) - rank(b[0])) || (a[1] - b[1]); });
      const items = ordered.slice(0, 12).map(function (pair) {
        const entry = pair[0];
        return {
          name: entry["법령명"] || null,
          short_name: entry["약칭"] || null,
          mst: entry["MST"] || null,
          ef_yd: entry["ef_yd"] || null,
          pub_yd: entry["공포일자"] || null,
          kind: entry["법령구분"] || null,
          ministry: entry["소관부처"] || null,
        };
      });
      const totalRaw = raw["총건수"];
      const total = (totalRaw !== undefined && totalRaw !== null && totalRaw !== "")
        ? (parseInt(totalRaw, 10) || 0) : itemsRaw.length;
      const out = { query: q, total: total, items: items };
      await cacheSet(key, out);
      return jsonResponse(out);
    } catch (exc) {
      return jsonError("법령명 검색에 실패했어요: " + String(exc && exc.message ? exc.message : exc).slice(0, 160), 502);
    }
  }

  if (path === "/api/situation") {
    let query = "";
    if (method === "POST") {
      const data = await readJson(request);
      query = String(data.query || data.q || "").trim();
    } else if (isRead) {
      query = (url.searchParams.get("q") || "").trim();
    } else {
      return jsonError("지원하지 않는 메서드예요.", 405);
    }
    if (!query) return jsonError("어떤 상황인지 입력해 주세요.", 400);
    const deadline = nowSec() + TOTAL_BUDGET;
    try {
      return jsonResponse(await buildSituation(query, deadline));
    } catch (exc) {
      return jsonError("법령 조회 중 오류가 났어요: " + String(exc && exc.message ? exc.message : exc).slice(0, 160), 502);
    }
  }

  if (path === "/api/diagram") {
    if (method !== "POST") return jsonError("지원하지 않는 메서드예요.", 405);
    const data = await readJson(request);
    let laws = data.laws;
    if (typeof laws === "string") laws = [laws];
    if (!laws && data.law) laws = [data.law];
    if (!laws && data.query) laws = [data.query];
    if (!Array.isArray(laws)) return jsonError("법령명을 보내 주세요.", 400);
    const names = [];
    for (const x of laws) {
      const raw = String(x);
      if (!raw.trim()) continue;
      names.push(raw.trim().split(/\s+/).join(" ").slice(0, 120));
      if (names.length >= 2) break;
    }
    if (!names.length) return jsonError("법령명을 입력해 주세요.", 400);

    const deadline = nowSec() + TOTAL_BUDGET;
    try {
      let bundles;
      if (names.length === 1) {
        bundles = [await buildLaw(names[0], deadline)];
      } else {
        const res = await Promise.allSettled(names.map(function (nm) { return buildLaw(nm, deadline); }));
        bundles = res.map(function (r, i) {
          if (r.status === "fulfilled") return r.value;
          return { name: names[i], errors: { all: String(r.reason && r.reason.message ? r.reason.message : r.reason).slice(0, 160) } };
        });
      }
      return jsonResponse({ laws: bundles, count: bundles.length, law: bundles.length ? bundles[0] : null });
    } catch (exc) {
      return jsonError("법령 조회 중 오류가 났어요: " + String(exc && exc.message ? exc.message : exc).slice(0, 160), 502);
    }
  }

  if (path === "/api/article") {
    const law = (url.searchParams.get("law") || "").trim();
    let no = (url.searchParams.get("no") || "").trim();
    let branch = (url.searchParams.get("branch") || "").trim();
    const articleArg = (url.searchParams.get("article") || "").trim();
    if (!no && articleArg) {
      const m = articleArg.match(/(\d+)/);
      if (m) no = m[1];
      const mb = articleArg.match(/의\s*(\d+)/);
      if (mb && !branch) branch = mb[1];
    }
    const mst = (url.searchParams.get("mst") || "").trim() || null;
    const efYd = (url.searchParams.get("ef_yd") || "").trim() || null;
    if (!no) return jsonError("조문 번호(no 또는 article)가 필요해요.", 400);
    try {
      const art = await fetchArticle(law, no, branch, mst, efYd, DEFAULT_TIMEOUT);
      if (!art) return jsonError("조문을 찾지 못했어요.", 404);
      let link = art["출처"];
      if (!link && law) {
        const suffix = "제" + no + "조" + (branch ? "의" + branch : "");
        link = "https://www.law.go.kr/법령/" + law.replace(/ /g, "%20") + "/" + suffix;
      }
      return jsonResponse({
        law: art["법령명"] || law,
        article: art["조문"] || ("제" + no + "조"),
        no: art["조문번호"] || no,
        branch: art["가지번호"] || branch,
        title: art["제목"] || "",
        ef_yd: art["시행일자"] || efYd,
        text: articlePlain(art),
        paragraphs: articleParagraphs(art),
        reference: art["참고자료"],
        link: link,
        source: "법제처 OPEN LAW MCP get_article",
      });
    } catch (exc) {
      return jsonError("조문 조회에 실패했어요: " + String(exc && exc.message ? exc.message : exc).slice(0, 160), 502);
    }
  }

  if (path === "/api/articles") {
    const law = (url.searchParams.get("law") || "").trim();
    const offsetArg = url.searchParams.get("offset") || "0";
    if (!law) return jsonError("법령명(law)이 필요해요.", 400);
    let offsetInt = parseInt(offsetArg, 10);
    if (!Number.isFinite(offsetInt) || offsetInt < 0) offsetInt = 0;
    try {
      const raw = await mcp("get_article_list", { law_name: law, limit: 200, offset: offsetInt }, DEFAULT_TIMEOUT);
      const items = (raw["조문목록"] || []).map(function (row) { return { no: row["조문"], title: row["제목"] || "" }; });
      return jsonResponse({
        law: raw["법령명"] || law,
        total: raw["조문수"] || items.length,
        offset: offsetInt,
        items: items,
      });
    } catch (exc) {
      return jsonError("조문 목차 조회에 실패했어요: " + String(exc && exc.message ? exc.message : exc).slice(0, 160), 502);
    }
  }

  if (path === "/api/precedent") {
    const precId = (url.searchParams.get("id") || "").trim();
    if (!precId) return jsonError("판례 일련번호(id)가 필요해요.", 400);
    const cacheKey = "prec:" + precId;
    const hit = await cacheGet(cacheKey, TTL_PRECEDENT);
    if (hit !== null) return jsonResponse(hit);
    try {
      const raw = await mcp("get_precedent", { prec_id: precId }, DEFAULT_TIMEOUT);
      const out = {
        id: raw["prec_id"] || precId,
        name: raw["사건명"],
        case_no: raw["사건번호"],
        court: raw["법원명"],
        date: raw["선고일자"],
        kind: raw["사건종류"],
        type: raw["판결유형"],
        holding: (raw["판시사항"] || "").slice(0, 1800),
        summary: (raw["판결요지"] || "").slice(0, 2600),
        refs: (raw["참조조문"] || "").slice(0, 600),
        link: raw["출처"] || ("https://www.law.go.kr/LSW/precInfoP.do?precSeq=" + precId),
        source: "법제처 OPEN LAW MCP get_precedent",
      };
      await cacheSet(cacheKey, out);
      return jsonResponse(out);
    } catch (exc) {
      return jsonError("판례 조회에 실패했어요: " + String(exc && exc.message ? exc.message : exc).slice(0, 160), 502);
    }
  }

  if (path === "/api/verify") {
    if (method !== "POST") return jsonError("지원하지 않는 메서드예요.", 405);
    const data = await readJson(request);
    const text = String(data.text || "").trim().slice(0, 600);
    if (!text) return jsonError("검증할 인용 문장을 보내 주세요.", 400);
    try {
      const raw = await mcp("verify_citations", { text: text }, DEFAULT_TIMEOUT);
      const items = (raw["검증"] || []).map(function (row) {
        return {
          citation: row["인용"],
          exists: row["실존"],
          law_name: row["법령명_확인"],
          title: row["조문제목"],
          ef_yd: row["시행일자"],
          link: row["출처"],
        };
      });
      return jsonResponse({ text: text, items: items, source: "법제처 OPEN LAW MCP verify_citations" });
    } catch (exc) {
      return jsonError("인용 검증에 실패했어요: " + String(exc && exc.message ? exc.message : exc).slice(0, 160), 502);
    }
  }

  return jsonError("알 수 없는 API예요: " + path, 404);
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    try {
      if (url.pathname === "/" || url.pathname === "/index.html") {
        if (method !== "GET" && method !== "HEAD") return jsonError("Method Not Allowed", 405);
        return htmlResponse(method === "HEAD");
      }
      if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      if (url.pathname.startsWith("/api/")) return await handleApi(request, url);
      return jsonError("찾을 수 없어요.", 404);
    } catch (err) {
      return jsonError("서버 오류: " + String(err && err.message ? err.message : err).slice(0, 160), 500);
    }
  },
};
