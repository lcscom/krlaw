# 생활법령 AI (krlaw)

법제처 공식 **OPEN LAW MCP**(`https://www.law.go.kr/lawmcp`, 인증키·로그인 불필요)를 실시간으로 호출해
**일상 상황 → 관련 조문 원문 · 벌칙·과태료 · 관련 판례 · 연관 법령 위계**를 한 화면에 보여 주는 피클 미니앱입니다.
같은 코드를 로컬에서 실행하거나, 피클 미니앱(`index.html` + `app.py`)으로도 쓸 수 있습니다.

> 이 앱의 정보는 법제처 OPEN LAW MCP 조회 결과를 정리한 **참고자료로, 법적 효력이 없습니다.**
> 구체적인 사건은 변호사 등 전문가 상담이나 법제처 국가법령정보센터(law.go.kr) 원문을 확인하세요.

---

## 화면 구성

### 탭 1 — 상황으로 찾기 (메인)

- 검색창에 일상 상황을 그대로 적으면 `search_situation`으로 관련 조문을 찾습니다.
  - 예: `회사가 갑자기 그만두래요`, `전세 보증금 안 돌려줘요`, `가게에서 개인정보 유출됐어요`,
    `음식점 원산지 표시 안 하면 과태료 얼마예요?`
- 결과가 질문과 동떨어져 있으면(예: "그만두래요" → 상법 해산원인) 법률용어(`부당해고` 등)로 `terms`를 붙여 한 번 더 검색합니다.
- 첫 진입 화면이 비지 않도록 `가게에서 개인정보 유출됐어요` 실측 결과를 `seed_data.json`에 담아 `/api/load`로 즉시 내려줍니다.
- 한 화면에 4가지가 함께 나옵니다.
  1. **관련 조문** — `search_situation` 상위 결과 + 상위 3건은 `get_article`로 받은 전문(항·호·목)까지. 누르면 원문 시트와 `law.go.kr` 공식 링크, **인용 검증**(`verify_citations`) 버튼.
  2. **벌칙 · 과태료** — 대표 법령의 `get_penalties` 결과(과징금·벌칙·과태료 조문 전문, 부과기준 별표 PDF/HWP 링크, 시행 예정 변경 표시). 의무 조문 → 벌칙 조문 매핑(`의무조문_목록`)으로 조문 카드에 `위반 시 제75조` 배지를 붙입니다.
  3. **관련 판례** — `search_precedent`(본문 검색) 상위 4건. 누르면 `get_precedent`의 판시사항·판결요지를 시트로 보여 줍니다.
  4. **연관 법령 위계** — `get_law_hierarchy`의 시행령·시행규칙·대법원규칙·행정규칙(고시·지침) 트리와 `get_upcoming_changes`의 **시행 예정(점선 배지)**.
     각 카드의 **`관계도 보기 →`** 를 누르면 탭 2(법령 조회)로 넘어가 해당 법령의 전체 위계·개정·조문 목차를 펼칩니다.
- 최근 찾은 상황은 `localStorage`(`krlaw.recent.situations.v1`)에, 사용자가 직접 검색한 것만 저장합니다.

### 탭 2 — 법령 조회

- 법령명(약칭 가능: `정보통신망법`, `전자상거래법` 등)을 검색하면 `search_law_name` 결과를 정확 일치·약칭 우선으로 정렬해 제안합니다.
- 법령을 고르면 `get_law_info` · `get_law_hierarchy` · `get_upcoming_changes` · `get_article_list`를 병렬 조회해:
  - 기본정보(법종·소관부처·담당부서·현행 시행일·공포번호·개정구분)와 `law.go.kr` 공식 링크,
  - **시행 예정 개정**(시행일·공포번호·바뀌는 조문 요약: 신설/개정/삭제),
  - **법령 위계 트리**(하위법령·규칙·소관 행정규칙과 자치법규 건수),
  - **조문 목차**(검색 필터, 25개씩 더 보기, 조문을 누르면 원문 시트)
  를 보여 줍니다.
- **관계도 SVG 저장** — 현재 법령의 위계를 SVG 파일로 내려받습니다(`<a download>` + blob URL).
- 최근 조회한 법령은 `localStorage`(`krlaw.recent.laws.v1`)에 저장합니다.

### 화면 규칙

- 피클 미니앱 규칙 준수: `<html data-wide>`, 외부 CDN·폰트·스크립트 없음(`Pretendard` 지정), `alert/confirm/prompt` 미사용,
  `env(safe-area-inset-bottom)` 여백, 모바일 390px에서 가로 스크롤 없음, 라이트/다크 모드 지원.
- 넓은 화면(≥980px)에서는 3단(관련 조문 | 벌칙·판례 | 연관 법령 위계)로 펼쳐집니다.

---

## 폴더 구조

```
krlaw/
├── index.html        # 생활법령 AI UI (단일 파일, 인라인 CSS/JS)
├── app.py            # Flask 백엔드 (/api/*)
├── lawmcp.py         # 법제처 OPEN LAW MCP JSON-RPC 2.0 클라이언트
├── seed_data.json    # 빌드 시점 실측 기본 데이터 (JSON)
├── seed_data.py      # 같은 데이터의 파이썬 모듈 (미니앱 폴더 업로드 대비)
├── requirements.txt  # flask, requests
├── wrangler.toml     # Cloudflare Workers 배포 설정 (krlaw.withpic.app)
├── cloudflare/
│   ├── worker.src.js # Workers 백엔드 소스 (app.py + lawmcp.py 의 JavaScript 포팅)
│   ├── build.py      # worker.src.js 에 index.html·seed_data.json 을 끼워 worker.js 생성
│   └── worker.js     # 배포 번들 (build.py 생성물 — 직접 고치지 말 것)
├── tools/
│   ├── build_seed.py # seed_data.json / .py 재생성
│   └── dev_server.py # 로컬 미리보기 서버 (index.html + /api)
└── .gitignore
```

---

## 법제처 OPEN LAW MCP 연동

- 엔드포인트: `POST https://www.law.go.kr/lawmcp` (JSON-RPC 2.0, `Accept: application/json, text/event-stream`)
- 서버 정보: `law-mcp` v1.1.0+20261214.3c8d14dc · 도구 38개 · 인증키/로그인 불필요
- `initialize` → `tools/list` → `tools/call` 로 호출하며, 응답 `result.content[].text`(JSON)를 파싱합니다. (JSON/SSE 본문 모두 처리)

### 사용하는 도구와 쓰임

| 도구 | 쓰는 곳 |
| --- | --- |
| `search_situation` | 탭 1 상황 검색 (질문 문장 그대로, 필요 시 `terms`로 한 번 더) |
| `get_article` | 관련 조문 전문(항·호·목), 탭 2 조문 원문 시트 |
| `get_penalties` | 탭 1 벌칙·과태료 카드 (벌칙 조문·부과기준 별표·의무조문 목록·시행 예정 변경) |
| `search_precedent` | 탭 1 관련 판례 목록 (본문 검색 `full_text=true`) |
| `get_precedent` | 판례 시트 (판시사항·판결요지) |
| `get_law_hierarchy` | 연관 법령 위계 미니맵, 탭 2 법령 위계 트리 |
| `get_upcoming_changes` | 시행 예정 개정(시행일·바뀌는 조문) |
| `get_law_info` | 소관부처·현행 시행본·공포정보·출처 링크 |
| `get_article_list` | 탭 2 조문 목차 (limit 200) |
| `search_law_name` | 탭 2 법령명 검색·자동완성 |
| `verify_citations` | 조문 시트의 "인용 검증" |

### API

| 메서드 · 경로 | 하는 일 |
| --- | --- |
| `GET /api/load` | 시드(기본 예시 상황 결과 + 기본 법령) 즉시 반환. 실행 시각처럼 매번 바뀌는 값은 넣지 않음 |
| `GET /api/presets` | 예시 상황 칩·자주 찾는 법령 목록 |
| `GET /api/search?q=` | `search_law_name` 실시간 법령명 검색 (정확 일치·약칭 우선 정렬) |
| `POST /api/situation` | `{"query": "..."}` → 조문·벌칙·판례·위계 번들 |
| `POST /api/diagram` | `{"laws": ["법령명"]}` (1~2개) → 법령 기본정보·위계·시행 예정·조문 목차 번들 |
| `GET /api/article?law=&no=&branch=&mst=&ef_yd=` | 조문 원문 + `law.go.kr` 공식 링크 |
| `GET /api/articles?law=&offset=` | 조문 목차 이어 받기 (offset) |
| `GET /api/precedent?id=` | 판례 요지 |
| `POST /api/verify` | `{"text": "「개인정보 보호법」 제34조"}` → 인용 실존·조문제목 대조 |
| `GET /api/health` | 헬스체크 |

### 10초 제한과 캐시

- 백엔드 요청 예산 `TOTAL_BUDGET = 8.6초`. `search_situation` 뒤 남은 시간 안에서
  조문 전문 3건 · `get_penalties` · `get_law_hierarchy` · `get_upcoming_changes` · `get_law_info` · `search_precedent`를
  `ThreadPoolExecutor` + `wait(timeout=남은 시간)`으로 **병렬 호출**하고, 끝난 것만 사용합니다(일부 성공 폴백).
  체계도가 지연되면 결과에 `warnings`·`partial`을 남기고 위계 카드 없이 나머지를 보여 줍니다.
- 결과·도구 응답은 `DATA_DIR/law_graph.db` (SQLite)에 캐시합니다.
  (상황 6시간 · 법령 12시간 · 조문/검색/판례 24시간 · 도구 응답 12시간. `DATA_DIR` 미지정 시 `krlaw/.data/`)
- 로컬 실측(2026-12-23): `/api/load` 0.01s, `/api/search` 0.5–0.8초, `/api/article` 0.54s,
  `/api/precedent` 0.5–0.7초, `/api/verify` 0.5–1.4초, `/api/diagram` 3.5s(근로기준법), `/api/situation` 1.1–7.2초.

---

## 실행

```bash
pip install -r requirements.txt

# 로컬 미리보기 (index.html + /api 한 번에)
python3 tools/dev_server.py        # http://127.0.0.1:5000

# 시드 데이터 다시 만들기 (법제처 MCP 실시간 조회)
python3 tools/build_seed.py --situation "가게에서 개인정보 유출됐어요" --law "개인정보 보호법"
```

피클 미니앱으로 배포할 때는 `krlaw/` 폴더를 그대로 올립니다(`app.py`·`lawmcp.py`·`seed_data.py`·`index.html`).
페이지는 앱이 띄우고 `api/...` 호출만 `app.py`로 갑니다.

---

## Cloudflare Workers 배포 (무료 플랜 · <https://krlaw.withpic.app>)

같은 앱을 Cloudflare Workers **Free 플랜(0원)** 위에서 그대로 돌립니다.
백엔드(`app.py` + `lawmcp.py`)와 시드 로더를 JavaScript로 옮긴 `cloudflare/worker.src.js`에
`index.html`과 `seed_data.json`을 번들해 **단일 Worker 스크립트**(`cloudflare/worker.js`)로 배포합니다.

- **요청 처리**: `GET /`(또는 `/index.html`)은 번들에 들어 있는 페이지를 그대로 내려주고, 페이지는 `fetch("api/load")`로 초기 시드를 받습니다.
  `/api/*` 경로·응답 모양은 Flask 버전과 1:1입니다(`/api/health`, `/api/load`, `/api/presets`, `/api/search`, `/api/situation`, `/api/diagram`, `/api/article`, `/api/articles`, `/api/precedent`, `/api/verify`).
- **무료 한도 대응**: CPU 10ms/요청 — 무거운 루프 없이 점수 계산만 하고 I/O는 대기로 처리합니다.
  Cloudflare Workers 의 CPU 제한은 **네트워크 I/O 대기 시간을 포함하지 않으므로**, 동시 아웃바운드 `fetch`는 6개로 제한(`MAX_PARALLEL_FETCH`)하되 타임아웃은 넉넉히 둡니다.
  - 1회 타임아웃 `DEFAULT_TIMEOUT = 12초`, 요청 예산 `TOTAL_BUDGET = 22초` (`AbortSignal.timeout()`).
  - `mcpPost`/`mcp`는 타임아웃·네트워크 오류·5xx(429/408 포함) 시 **300ms 백오프 후 1회 자동 재시도**(`MAX_RETRIES = 1`). `search_situation`은 뒤 병렬 조회용 6초를 남겨 두고 재시도합니다.
  - `law.go.kr`은 간헐적으로 5~6초 이상 지연되므로, 예전 5.5~6초 예산에서는 재시도 없이 빈 화면이 나왔습니다(2026-12-24 수정).
- **캐시**: SQLite 대신 Cloudflare Cache API(`caches.default`)에 같은 키·TTL(상황 6시간 · 법령 12시간 · 조문/검색/판례 24시간 · 도구 응답 12시간)로 저장합니다.
  Cache API는 커스텀 도메인(`krlaw.withpic.app`)에서만 동작하므로 `workers.dev` 주소는 캐시 없이 동작합니다.
- **예시 상황 비상 폴백**: 실시간 조회가 재시도까지 실패하면, `seed_data.json` 의 `situation_fallbacks`(예시 칩 4개: 회사가 갑자기 그만두래요 / 전세 보증금 안 돌려줘요 / 가게에서 개인정보 유출됐어요 / 음식점 원산지 표시 안 하면 과태료 얼마예요?)에 미리 저장해 둔 결과를 보여 줍니다. 라이브 응답이 항상 우선이고, 폴백은 `fetched_date`(실제 조회일)를 그대로 두고 `fallback: true` 와 안내 문구를 붙이며, 화면에는 `최신 결과 다시 조회` 버튼이 나옵니다. 폴백 시드는 `python3 tools/build_seed.py` 로 다시 생성합니다.
- **오류 표시**: 타임아웃·지연으로 조문이 비면 화면에 `다시 시도` 버튼이 나옵니다.
- **정적 자산**: 외부 CDN·바인딩·KV·D1 없음(무료 범위 밖 과금 요소 없음).

```bash
# 1) 번들 생성 (index.html / seed_data.json 수정 후 반드시)
python3 cloudflare/build.py

# 2) 배포 (Wrangler 사용 시, 저장소 루트에서)
wrangler deploy          # wrangler.toml 의 routes 로 krlaw.withpic.app 커스텀 도메인 연결
```

Wrangler 없이 Cloudflare REST API로 배포하는 방법:

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/workers/scripts/krlaw" \
  -H "Authorization: Bearer $CF_API_TOKEN" \
  -F 'metadata={"main_module":"worker.js","compatibility_date":"2026-12-01"};type=application/json' \
  -F 'worker.js=@cloudflare/worker.js;type=application/javascript+module'

# 커스텀 도메인(krlaw.withpic.app) 연결 — zone_id 는 withpic.app 존 ID
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/workers/domains" \
  -H "Authorization: Bearer $CF_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"environment":"production","hostname":"krlaw.withpic.app","service":"krlaw","zone_id":"'"$CF_ZONE_ID"'"}'
```

필요 권한: 계정 `Workers Scripts: Edit`, 존 `withpic.app` 의 `Workers Routes: Edit`·`Zone: Read`.

---

## 데이터 출처

- 법제처 OPEN LAW MCP — <https://www.law.go.kr/lawmcp>
- 조문·판례 원문 링크는 모두 `law.go.kr` 공식 주소를 사용합니다.
- 시드 데이터 기준일: 2026-12-23 (`seed_data.json`의 `generated_at`)
