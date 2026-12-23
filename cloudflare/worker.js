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
const DEFAULT_TIMEOUT = 6.0;

// ── 캐시 TTL(초) ────────────────────────────────────────────────────────────
const TTL_SITUATION = 6 * 3600;
const TTL_LAW = 12 * 3600;
const TTL_ARTICLE = 24 * 3600;
const TTL_SEARCH = 24 * 3600;
const TTL_PRECEDENT = 24 * 3600;
const TTL_MCP = 12 * 3600;

// 백엔드 요청 예산(초) — app.py 의 TOTAL_BUDGET 과 같다.
const TOTAL_BUDGET = 8.6;

// 동시 아웃바운드 fetch 상한 (Workers 무료 플랜 동시 연결 6개 제한에 맞춤)
const MAX_PARALLEL_FETCH = 6;

// Cache API 키로 쓰는 고정 URL(실제 요청 경로와 겹치지 않게 /__cache/ 아래 사용)
const CACHE_ORIGIN = "https://krlaw.withpic.app";

const DISCLAIMER =
  "이 화면의 법령 정보는 법제처 OPEN LAW MCP 조회 결과를 정리한 참고자료로, " +
  "법적 효력이 없습니다. 구체적인 사건은 변호사 등 전문가 상담이나 " +
  "법제처 국가법령정보센터(law.go.kr) 원문을 확인하세요.";

// build.py 가 아래 두 문자열 자리를 실제 내용(JSON 문자열)으로 바꿔 끼운다.
const INDEX_HTML = "<!doctype html>\n<html lang=\"ko\" data-wide>\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<meta name=\"color-scheme\" content=\"light dark\">\n<title>생활법령 AI</title>\n<style>\n:root{\n  color-scheme: light dark;\n  --ground:#F4F5F7;\n  --card:#FFFFFF;\n  --fill:#F1F3F6;\n  --fill2:#E8ECF1;\n  --text:#101828;\n  --quiet:#5A6474;\n  --faint:#98A2B3;\n  --line:#DCE2EA;\n  --navy:#1E3A5F; --navy-soft:#E7EEF7;\n  --teal:#0D5C55; --teal-soft:#E1F1EE;\n  --purple:#5B3E96; --purple-soft:#EFE9F8;\n  --red:#B42318; --red-soft:#FBEAE8;\n  --amber:#B54708; --amber-soft:#FCF1E3;\n  --blue:#1D4ED8; --blue-soft:#E7EDFB;\n  --green:#1F6B45; --green-soft:#E6F4EC;\n  --slate:#475467; --slate-soft:#EDF0F4;\n  --head-navy:#1E3A5F;\n  --head-teal:#0D5C55;\n  --shadow: 0 8px 28px rgb(16 24 40 / .14);\n  --radius:20px;\n  --radius-sm:12px;\n}\n@media (prefers-color-scheme: dark){\n  :root{\n    --ground:#0E1116;\n    --card:#171B22;\n    --fill:#1F242D;\n    --fill2:#262C36;\n    --text:#F2F4F7;\n    --quiet:#A9B2C0;\n    --faint:#7C8696;\n    --line:#2A313D;\n    --navy:#A9C4E8; --navy-soft:#1D2A3C;\n    --teal:#8AD3CB; --teal-soft:#16302E;\n    --purple:#C3AAEF; --purple-soft:#2A2238;\n    --red:#F29B91; --red-soft:#3A2220;\n    --amber:#F0B36A; --amber-soft:#352A1C;\n    --blue:#9DB7F5; --blue-soft:#1E2940;\n    --green:#8FD0AE; --green-soft:#1B3027;\n    --slate:#B5BFCC; --slate-soft:#232A34;\n    --head-navy:#26466F;\n    --head-teal:#125E57;\n  }\n}\n*{box-sizing:border-box}\nhtml,body{margin:0;padding:0}\nbody{\n  background:var(--ground);\n  color:var(--text);\n  font-family:Pretendard, system-ui, -apple-system, \"Malgun Gothic\", \"Apple SD Gothic Neo\", sans-serif;\n  font-size:15px;\n  line-height:1.5;\n  word-break:keep-all;\n  overflow-wrap:anywhere;\n  -webkit-tap-highlight-color:transparent;\n  font-variant-numeric:tabular-nums;\n}\nbutton{font-family:inherit}\n.app{max-width:1280px;margin:0 auto;padding:14px 14px calc(30px + env(safe-area-inset-bottom))}\n@media (min-width:760px){ .app{padding:20px 24px calc(34px + env(safe-area-inset-bottom))} }\n\n/* ── header ─────────────────────────────────────────── */\n.top{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end;justify-content:space-between;padding:6px 4px 16px}\n.brand{min-width:0}\n.brand h1{margin:0;font-size:26px;font-weight:800;letter-spacing:-.02em;line-height:1.15;text-wrap:balance}\n.brand .sub{margin:5px 0 0;color:var(--quiet);font-size:13px}\n.tabs{display:flex;gap:4px;background:var(--fill);padding:4px;border-radius:999px;flex:0 0 auto}\n.tab{\n  appearance:none;border:0;background:transparent;color:var(--quiet);\n  font-size:14px;font-weight:700;line-height:1;padding:11px 16px;min-height:44px;\n  border-radius:999px;cursor:pointer;white-space:nowrap;\n  transition:transform .12s ease-out, background .15s ease-out, color .15s ease-out;\n}\n.tab.is-active{background:var(--card);color:var(--text);box-shadow:0 1px 2px rgb(16 24 40 / .08)}\n.tab:active{transform:scale(.97)}\n\n/* ── shared inputs ──────────────────────────────────── */\n.card{background:var(--card);border-radius:var(--radius);padding:16px;min-width:0}\n.hero{background:var(--card);border-radius:var(--radius);padding:16px 16px 14px}\n.hero-label{display:block;margin:0 0 10px;font-size:19px;font-weight:800;letter-spacing:-.02em;line-height:1.3;text-wrap:balance}\n.search-row{display:flex;gap:8px;align-items:stretch}\n.search-input{\n  flex:1;min-width:0;min-height:52px;padding:12px 14px;border:0;border-radius:14px;\n  background:var(--fill);color:var(--text);font-size:16px;font-weight:500;line-height:1.45;\n  font-family:inherit;resize:none;\n}\n.search-input::placeholder{color:var(--faint)}\n.search-input:focus{outline:none;box-shadow:0 0 0 2px var(--navy)}\n.primary-btn{\n  appearance:none;border:0;border-radius:14px;min-height:52px;padding:0 18px;\n  background:var(--text);color:var(--ground);font-size:15px;font-weight:700;cursor:pointer;\n  white-space:nowrap;transition:transform .12s ease-out, opacity .15s ease-out;\n}\n.primary-btn:active{transform:scale(.97)}\n.primary-btn[disabled]{opacity:.55;cursor:default;transform:none}\n.chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}\n.chips-label{width:100%;font-size:12px;font-weight:600;color:var(--quiet);margin:2px 2px -2px}\n.chip{\n  appearance:none;border:0;border-radius:999px;background:var(--fill);color:var(--text);\n  font-size:13px;font-weight:600;line-height:1.3;padding:10px 14px;min-height:44px;text-align:left;\n  cursor:pointer;transition:transform .12s ease-out, background .15s ease-out;\n}\n.chip:hover{background:var(--fill2)}\n.chip:active{transform:scale(.97)}\n\n/* ── result meta ────────────────────────────────────── */\n.result-meta{margin:16px 4px 4px}\n.meta-line{display:flex;flex-wrap:wrap;align-items:center;gap:8px}\n.meta-query{font-size:18px;font-weight:800;letter-spacing:-.015em;line-height:1.3}\n.meta-note{margin-top:4px;color:var(--quiet);font-size:12.5px;line-height:1.5}\n.meta-stats{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}\n.stat{display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:600;color:var(--quiet);background:var(--card);border-radius:999px;padding:5px 10px}\n.stat b{color:var(--text);font-weight:800}\n\n/* ── tags ───────────────────────────────────────────── */\n.tag{display:inline-flex;align-items:center;font-size:12px;font-weight:700;line-height:1.25;padding:3px 8px;border-radius:8px;white-space:nowrap}\n.tag-law{background:var(--acc-soft,var(--navy-soft));color:var(--acc,var(--navy))}\n.tag-meta{background:var(--fill);color:var(--quiet);font-weight:600}\n.tag-pen{background:var(--red-soft);color:var(--red)}\n.tag-prec{background:var(--purple-soft);color:var(--purple)}\n.tag-terms{background:var(--blue-soft);color:var(--blue)}\n.tag-ok{background:var(--green-soft);color:var(--green)}\n.tag-upcoming{background:transparent;color:var(--amber);border:1px dashed var(--amber)}\n.acc-navy{--acc:var(--navy);--acc-soft:var(--navy-soft)}\n.acc-teal{--acc:var(--teal);--acc-soft:var(--teal-soft)}\n.acc-purple{--acc:var(--purple);--acc-soft:var(--purple-soft)}\n.acc-amber{--acc:var(--amber);--acc-soft:var(--amber-soft)}\n.acc-slate{--acc:var(--slate);--acc-soft:var(--slate-soft)}\n.acc-blue{--acc:var(--blue);--acc-soft:var(--blue-soft)}\n\n/* ── grid ───────────────────────────────────────────── */\n.grid{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;margin-top:12px}\n.col{display:flex;flex-direction:column;gap:12px;min-width:0}\n@media (min-width:980px){\n  .grid{grid-template-columns:minmax(0,6fr) minmax(0,4.6fr) minmax(0,4.1fr);align-items:start}\n}\n.sec-head{display:flex;align-items:baseline;gap:8px;margin:4px 4px 0;min-width:0}\n.sec-num{font-size:12px;font-weight:800;color:var(--quiet);letter-spacing:.02em;flex:0 0 auto}\n.sec-head h2{margin:0;font-size:16px;font-weight:800;letter-spacing:-.015em}\n.sec-extra{font-size:12px;color:var(--quiet);margin-left:auto;white-space:nowrap}\n\n/* ── article cards ──────────────────────────────────── */\n.article-card{cursor:pointer;transition:transform .12s ease-out}\n.article-card:active{transform:scale(.985)}\n.card-top{display:flex;flex-wrap:wrap;gap:6px;align-items:center}\n.art-title{margin:9px 0 0;font-size:16px;font-weight:800;letter-spacing:-.015em;line-height:1.35;text-wrap:balance}\n.art-excerpt{margin:7px 0 0;font-size:13.5px;line-height:1.62;color:var(--text);white-space:pre-line;\n  display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}\n.actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}\n.ghost-btn{\n  appearance:none;border:0;border-radius:12px;background:var(--fill);color:var(--text);\n  font-size:13px;font-weight:700;line-height:1.2;min-height:44px;padding:0 12px;\n  display:inline-flex;align-items:center;justify-content:center;gap:4px;\n  cursor:pointer;text-decoration:none;white-space:nowrap;\n  transition:transform .12s ease-out, background .15s ease-out;\n}\n.ghost-btn:hover{background:var(--fill2)}\n.ghost-btn:active{transform:scale(.97)}\n.ghost-btn.accent{background:var(--acc-soft,var(--navy-soft));color:var(--acc,var(--navy))}\n.ghost-btn.on-dark{background:rgb(255 255 255 / .16);color:#fff}\n.ghost-btn.on-dark:hover{background:rgb(255 255 255 / .24)}\n\n/* ── penalty card ───────────────────────────────────── */\n.sub-title{margin:14px 0 0;font-size:12.5px;font-weight:800;color:var(--quiet);letter-spacing:.01em}\n.pen-item{padding-top:12px;margin-top:12px;background:linear-gradient(var(--line),var(--line)) 0 0 / 100% 1px no-repeat}\n.pen-item:first-of-type{background:none;margin-top:8px;padding-top:0}\n.pen-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px}\n.pen-title{font-size:14.5px;font-weight:800;letter-spacing:-.01em}\n.pen-preview{margin:6px 0 0;font-size:13px;line-height:1.6;color:var(--quiet);white-space:pre-line;\n  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}\n.expand-text{margin-top:10px;background:var(--fill);border-radius:12px;padding:12px;font-size:13px;line-height:1.65;white-space:pre-wrap}\n.pen-item .ghost-btn{margin-top:8px;min-height:40px;font-size:12.5px}\n.forms{display:flex;flex-direction:column;gap:6px;margin-top:8px}\n.form-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px;background:var(--fill);border-radius:12px;padding:8px 10px}\n.form-name{font-size:12.5px;font-weight:800}\n.form-title{font-size:12px;color:var(--quiet);min-width:0;flex:1 1 140px}\n.mini-link{font-size:12px;font-weight:700;color:var(--blue);text-decoration:none;padding:6px 8px;border-radius:8px;background:var(--blue-soft);min-height:32px;display:inline-flex;align-items:center}\n\n/* ── precedent card ─────────────────────────────────── */\n.prec-card{cursor:pointer;transition:transform .12s ease-out}\n.prec-card:active{transform:scale(.985)}\n.prec-title{margin:8px 0 0;font-size:14.5px;font-weight:800;line-height:1.4;\n  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}\n.prec-meta{margin-top:5px;font-size:12.5px;color:var(--quiet)}\n\n/* ── law map card ───────────────────────────────────── */\n.lawmap{padding:0;overflow:hidden}\n.lawmap-head{padding:15px 16px 14px;color:#fff;background:var(--head-navy)}\n.lawmap-head.teal{background:var(--head-teal)}\n.lm-kind{font-size:12px;font-weight:600;opacity:.82}\n.lawmap-head h3{margin:3px 0 2px;font-size:18px;font-weight:800;letter-spacing:-.015em;line-height:1.3;text-wrap:balance}\n.lm-meta{font-size:12.5px;opacity:.88}\n.lm-upcoming{display:inline-flex;margin-top:9px;font-size:12px;font-weight:600;padding:4px 8px;border:1px dashed rgb(255 255 255 / .7);border-radius:8px}\n.lawmap-body{padding:12px 14px 14px}\n.tree-title{display:flex;align-items:baseline;gap:6px;margin:10px 0 2px;font-size:12px;font-weight:800;color:var(--quiet)}\n.tree-title:first-child{margin-top:0}\n.tree-title .quiet-count{font-weight:600;color:var(--faint);font-size:11.5px;margin-left:auto}\n.tree{list-style:none;margin:0;padding:0}\n.tree ul{list-style:none;margin:2px 0 0 8px;padding:0 0 0 12px;border-left:2px solid var(--line)}\n.tnode{position:relative;padding:5px 0 3px 10px}\n.tree ul > .tnode::before{content:\"\";position:absolute;left:-12px;top:17px;width:10px;height:2px;background:var(--line)}\n.tnode-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px}\n.tnode-kind{font-size:11px;font-weight:700;color:var(--quiet);background:var(--fill);border-radius:6px;padding:2px 6px}\n.tnode-name{appearance:none;border:0;background:transparent;color:var(--text);font-size:13px;font-weight:700;padding:4px 0;margin:0;cursor:pointer;text-align:left;line-height:1.35}\n.tnode-name:hover{text-decoration:underline}\n.tnode-meta{font-size:11.5px;color:var(--quiet)}\n.rule-list{list-style:none;margin:4px 0 0;padding:0;display:flex;flex-direction:column;gap:3px}\n.rule-list li{position:relative;padding-left:10px;font-size:11.5px;line-height:1.45;color:var(--quiet)}\n.rule-list li::before{content:\"\";position:absolute;left:2px;top:7px;width:3px;height:3px;border-radius:50%;background:var(--faint)}\n.ordi-line{margin-top:4px;font-size:11.5px;color:var(--quiet)}\n.lm-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}\n\n/* ── notices / loading ──────────────────────────────── */\n.notice{background:var(--card);border-radius:var(--radius);padding:14px 16px;font-size:13px;line-height:1.6;color:var(--quiet)}\n.notice b{color:var(--text)}\n.loading-card{background:var(--card);border-radius:var(--radius);padding:22px 18px;display:flex;flex-direction:column;gap:10px}\n.skel{height:14px;border-radius:7px;background:linear-gradient(90deg,var(--fill) 25%,var(--fill2) 37%,var(--fill) 63%);background-size:400% 100%;animation:sk 1.2s ease-in-out infinite}\n.skel.w60{width:60%}.skel.w40{width:40%}.skel.w80{width:80%}\n@keyframes sk{0%{background-position:100% 0}100%{background-position:0 0}}\n.loading-text{font-size:14px;font-weight:700}\n.loading-sub{font-size:12.5px;color:var(--quiet)}\n.error-card{background:var(--card);border-radius:var(--radius);padding:16px}\n.error-card p{margin:0 0 10px;font-size:14px;line-height:1.55}\n.spin{display:inline-block;width:14px;height:14px;border-radius:50%;border:2px solid var(--faint);border-top-color:var(--text);animation:sp .8s linear infinite;vertical-align:-2px;margin-right:6px}\n@keyframes sp{to{transform:rotate(360deg)}}\n\n/* ── law tab ────────────────────────────────────────── */\n.law-search-wrap{position:relative}\n.suggest{\n  position:absolute;left:0;right:0;top:calc(100% + 6px);z-index:20;background:var(--card);\n  border-radius:14px;box-shadow:var(--shadow);max-height:340px;overflow-y:auto;padding:4px;\n}\n.suggest-item{\n  appearance:none;border:0;background:transparent;width:100%;text-align:left;cursor:pointer;\n  padding:10px 12px;min-height:52px;border-radius:10px;color:var(--text);\n  display:flex;flex-direction:column;gap:2px;\n}\n.suggest-item:hover,.suggest-item:focus-visible{background:var(--fill);outline:none}\n.suggest-name{font-size:14px;font-weight:700;line-height:1.35}\n.suggest-meta{font-size:12px;color:var(--quiet)}\n.law-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;margin-top:12px}\n.law-grid .col{gap:12px}\n@media (min-width:980px){\n  .law-grid{grid-template-columns:minmax(0,6.6fr) minmax(0,5.4fr);align-items:start}\n}\n.lawhero{background:var(--card);border-radius:var(--radius);overflow:hidden;padding:0}\n.lawhero-top{padding:18px 18px 16px;color:#fff;background:var(--head-navy)}\n.lawhero-top.teal{background:var(--head-teal)}\n.lawhero-top .lm-kind{font-size:12.5px}\n.lawhero-top h2{margin:4px 0 4px;font-size:23px;font-weight:800;letter-spacing:-.02em;line-height:1.25;text-wrap:balance}\n.lawhero-meta{font-size:12.5px;opacity:.88;line-height:1.55}\n.lawhero-tags{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}\n.lawhero-top .tag-upcoming{color:#fff;border-color:rgb(255 255 255 / .75)}\n.lawhero-top .actions{margin-top:14px}\n.lawhero-body{padding:14px 16px 16px}\n.dept-row{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:12.5px;color:var(--quiet);padding:4px 0}\n.dept-row b{color:var(--text);font-weight:700}\n.upc-item{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:8px 0;font-size:13px}\n.upc-date{font-weight:800}\n.changes-list{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}\n.change-pill{font-size:12px;font-weight:600;background:var(--fill);border-radius:8px;padding:4px 8px;color:var(--text)}\n.change-pill b{color:var(--amber);font-weight:800;margin-right:4px}\n.articles-card{padding:16px 14px 10px}\n.art-filter{width:100%;min-height:44px;border:0;border-radius:12px;background:var(--fill);color:var(--text);font-size:14px;font-family:inherit;padding:0 12px;margin:8px 0 6px}\n.art-filter:focus{outline:none;box-shadow:0 0 0 2px var(--navy)}\n.art-list{display:flex;flex-direction:column;max-height:none}\n.art-row{\n  appearance:none;border:0;background:transparent;color:var(--text);text-align:left;cursor:pointer;\n  display:flex;gap:10px;align-items:baseline;padding:11px 6px;min-height:44px;border-radius:10px;\n  transition:background .15s ease-out;\n}\n.art-row:hover{background:var(--fill)}\n.art-row .no{flex:0 0 auto;font-size:12.5px;font-weight:800;color:var(--navy);min-width:58px}\n.art-row .t{font-size:13.5px;line-height:1.45;min-width:0}\n.art-list-foot{padding:10px 6px 2px;font-size:12px;color:var(--quiet)}\n\n/* ── sheet ──────────────────────────────────────────── */\n.sheet{position:fixed;inset:0;z-index:60;display:flex;align-items:flex-end;justify-content:center}\n.sheet[hidden]{display:none}\n.sheet-backdrop{position:absolute;inset:0;background:rgb(16 24 40 / .5)}\n.sheet-panel{\n  position:relative;width:100%;max-width:760px;max-height:88vh;background:var(--card);\n  border-radius:20px 20px 0 0;display:flex;flex-direction:column;\n  padding-bottom:env(safe-area-inset-bottom);\n}\n@media (min-width:760px){ .sheet{align-items:center;padding:24px} .sheet-panel{border-radius:20px;max-height:84vh} }\n.sheet-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:16px 18px 8px}\n.sheet-kicker{font-size:12px;font-weight:700;color:var(--quiet)}\n.sheet-head h2{margin:4px 0 0;font-size:19px;font-weight:800;letter-spacing:-.015em;line-height:1.35;text-wrap:balance}\n.sheet-close{flex:0 0 auto;min-height:44px;padding:0 14px}\n.sheet-body{overflow-y:auto;padding:6px 18px 12px}\n.para{margin-top:10px;font-size:14px;line-height:1.72}\n.para-head{font-weight:800;margin-right:4px}\n.ho{margin-top:4px;padding-left:6px;font-size:13.5px;line-height:1.65;color:var(--text)}\n.sheet-text-raw{white-space:pre-wrap;font-size:14px;line-height:1.72;margin:0}\n.sheet-foot{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 18px 14px;border-top:1px solid var(--line)}\n.verify-result{width:100%;font-size:12.5px;line-height:1.5;color:var(--quiet);margin-top:2px}\n.verify-result b{color:var(--text)}\n.prec-block{margin-top:12px}\n.prec-block h4{margin:0 0 4px;font-size:12.5px;font-weight:800;color:var(--quiet)}\n.prec-block p{margin:0;font-size:13.5px;line-height:1.7;white-space:pre-wrap}\n\n/* ── footer ─────────────────────────────────────────── */\n.foot{margin-top:22px;padding:14px 6px 0;color:var(--quiet);font-size:12px;line-height:1.65}\n.foot p{margin:0 0 4px}\n[hidden]{display:none !important}\n:focus-visible{outline:2px solid var(--navy);outline-offset:2px}\n</style>\n</head>\n<body>\n<div class=\"app\">\n  <header class=\"top\">\n    <div class=\"brand\">\n      <h1>생활법령 AI</h1>\n      <p class=\"sub\">상황을 적으면 법제처 OPEN LAW MCP가 관련 조문·벌칙·판례를 찾아 줍니다</p>\n    </div>\n    <nav class=\"tabs\" role=\"tablist\" aria-label=\"화면 전환\">\n      <button type=\"button\" class=\"tab is-active\" id=\"tabbtn-situation\" data-tab=\"situation\" role=\"tab\" aria-selected=\"true\">상황으로 찾기</button>\n      <button type=\"button\" class=\"tab\" id=\"tabbtn-law\" data-tab=\"law\" role=\"tab\" aria-selected=\"false\">법령 조회</button>\n    </nav>\n  </header>\n\n  <main>\n    <!-- ── 탭 1: 상황으로 찾기 ─────────────────────── -->\n    <section id=\"panel-situation\" role=\"tabpanel\" aria-labelledby=\"tabbtn-situation\">\n      <form id=\"sit-form\" class=\"hero\" autocomplete=\"off\">\n        <label class=\"hero-label\" for=\"sit-input\">어떤 상황을 겪고 계신가요?</label>\n        <div class=\"search-row\">\n          <textarea id=\"sit-input\" class=\"search-input\" rows=\"1\" enterkeyhint=\"search\"\n            placeholder=\"예: 회사가 갑자기 그만두래요\" aria-label=\"상황 입력\"></textarea>\n          <button type=\"submit\" class=\"primary-btn\" id=\"sit-submit\">법령 찾기</button>\n        </div>\n        <div class=\"chips\" id=\"example-chips\" aria-label=\"예시 상황\"></div>\n        <div class=\"chips\" id=\"recent-sits\" hidden aria-label=\"최근 찾은 상황\"></div>\n      </form>\n      <div id=\"sit-result\" aria-live=\"polite\"></div>\n    </section>\n\n    <!-- ── 탭 2: 법령 조회 ─────────────────────────── -->\n    <section id=\"panel-law\" role=\"tabpanel\" aria-labelledby=\"tabbtn-law\" hidden>\n      <div class=\"hero\" style=\"padding-bottom:12px\">\n        <label class=\"hero-label\" for=\"law-input\">법령명으로 찾기</label>\n        <div class=\"law-search-wrap\">\n          <form id=\"law-form\" class=\"search-row\" autocomplete=\"off\">\n            <input id=\"law-input\" class=\"search-input\" type=\"search\" enterkeyhint=\"search\"\n              placeholder=\"예: 근로기준법, 주택임대차보호법\" aria-label=\"법령명 입력\">\n            <button type=\"submit\" class=\"primary-btn\" id=\"law-submit\">조회</button>\n          </form>\n          <div id=\"law-suggest\" class=\"suggest\" hidden role=\"listbox\" aria-label=\"법령명 검색 결과\"></div>\n        </div>\n        <div class=\"chips\" id=\"law-presets\" aria-label=\"자주 찾는 법령\"></div>\n        <div class=\"chips\" id=\"recent-laws\" hidden aria-label=\"최근 조회한 법령\"></div>\n      </div>\n      <div id=\"law-result\" aria-live=\"polite\"></div>\n    </section>\n  </main>\n\n  <footer class=\"foot\">\n    <p id=\"foot-disclaimer\">이 화면의 법령 정보는 법제처 OPEN LAW MCP 조회 결과를 정리한 참고자료로, 법적 효력이 없습니다. 구체적인 사건은 전문가 상담이나 법제처 원문(law.go.kr)을 확인하세요.</p>\n    <p id=\"foot-source\">데이터 출처: 법제처 OPEN LAW MCP (https://www.law.go.kr/lawmcp) · 조회 기준일 표시는 각 결과 상단 참고</p>\n  </footer>\n</div>\n\n<!-- ── 원문·판례 시트 ─────────────────────────────── -->\n<div id=\"sheet\" class=\"sheet\" hidden>\n  <div class=\"sheet-backdrop\" data-close=\"1\"></div>\n  <div class=\"sheet-panel\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"sheet-title\">\n    <div class=\"sheet-head\">\n      <div style=\"min-width:0\">\n        <div class=\"sheet-kicker\" id=\"sheet-kicker\"></div>\n        <h2 id=\"sheet-title\"></h2>\n      </div>\n      <button type=\"button\" class=\"ghost-btn sheet-close\" id=\"sheet-close\">닫기</button>\n    </div>\n    <div class=\"sheet-body\" id=\"sheet-body\"></div>\n    <div class=\"sheet-foot\" id=\"sheet-foot\"></div>\n  </div>\n</div>\n\n<script>\n(function () {\n  'use strict';\n\n  // ── 유틸 ──────────────────────────────────────────────\n  function h(tag, props) {\n    var el = document.createElement(tag);\n    if (props) {\n      Object.keys(props).forEach(function (k) {\n        var v = props[k];\n        if (v === null || v === undefined || v === false) return;\n        if (k === 'class') el.className = v;\n        else if (k === 'text') el.textContent = v;\n        else if (k === 'style') el.style.cssText = v;\n        else if (k === 'dataset') Object.assign(el.dataset, v);\n        else if (k.indexOf('on') === 0 && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);\n        else if (v === true) el.setAttribute(k, '');\n        else el.setAttribute(k, String(v));\n      });\n    }\n    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);\n    return el;\n  }\n  function append(el, child) {\n    if (child === null || child === undefined || child === false) return;\n    if (Array.isArray(child)) { child.forEach(function (c) { append(el, c); }); return; }\n    if (child instanceof Node) el.appendChild(child);\n    else el.appendChild(document.createTextNode(String(child)));\n  }\n  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }\n\n  function fmtDate(s) {\n    if (!s) return '';\n    s = String(s).replace(/[^0-9]/g, '');\n    if (s.length < 8) return String(s);\n    return s.slice(0, 4) + '.' + parseInt(s.slice(4, 6), 10) + '.' + parseInt(s.slice(6, 8), 10);\n  }\n  function fmtDateLong(s) {\n    if (!s) return '';\n    s = String(s).replace(/[^0-9]/g, '');\n    if (s.length < 8) return String(s);\n    return s.slice(0, 4) + '년 ' + parseInt(s.slice(4, 6), 10) + '월 ' + parseInt(s.slice(6, 8), 10) + '일';\n  }\n  function accClass(i) {\n    return ['acc-navy', 'acc-teal', 'acc-purple', 'acc-amber', 'acc-slate', 'acc-blue'][i % 6];\n  }\n  function shortKind(kind) {\n    if (!kind) return '법령';\n    return String(kind).replace('대통령령', '시행령').replace('총리령', '시행규칙').replace('부령', '시행규칙');\n  }\n  function parseArticleNo(label) {\n    var m = String(label || '').match(/제\\s*(\\d+)조(?:\\s*의\\s*(\\d+))?/);\n    if (!m) return null;\n    return { no: m[1], branch: m[2] || '' };\n  }\n  function articleKey(label) {\n    var m = String(label || '').match(/제\\s*\\d+조(?:\\s*의\\s*\\d+)?/);\n    return m ? m[0].replace(/\\s+/g, '') : '';\n  }\n  function safeUrl(u) {\n    if (!u) return '';\n    return /^https?:\\/\\//i.test(u) ? u : '';\n  }\n  function prettyLawText(text) {\n    // MCP 발췌는 '제34조(제목)① ...'처럼 붙어 오므로 항 번호 앞에서 줄을 나눠 준다.\n    return String(text || '')\n      .replace(/\\)\\s*(?=[①-⑳])/g, ')\\n')\n      .replace(/([。다])\\s*(?=[①-⑳])/g, '$1\\n')\n      .replace(/<([^<>]{1,40})>/g, ' <$1>');\n  }\n\n  // localStorage (사용자가 직접 검색한 기록만 저장)\n  var LS_SIT = 'krlaw.recent.situations.v1';\n  var LS_LAW = 'krlaw.recent.laws.v1';\n  function lsGet(key, fallback) {\n    try { var raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; }\n    catch (e) { return fallback; }\n  }\n  function lsSet(key, value) {\n    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}\n  }\n  function pushRecent(key, value, limit) {\n    var list = lsGet(key, []);\n    if (!Array.isArray(list)) list = [];\n    list = list.filter(function (x) { return x !== value; });\n    list.unshift(value);\n    list = list.slice(0, limit || 6);\n    lsSet(key, list);\n    return list;\n  }\n\n  // ── API ───────────────────────────────────────────────\n  function api(path, options) {\n    return fetch(path, options || {}).then(function (res) {\n      return res.text().then(function (text) {\n        var data = null;\n        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }\n        if (!res.ok) {\n          var msg = (data && (data.error || data.message)) || ('요청에 실패했어요 (HTTP ' + res.status + ')');\n          throw new Error(msg);\n        }\n        if (data && data.error) throw new Error(data.error);\n        return data || {};\n      });\n    });\n  }\n  function postJson(path, body) {\n    return api(path, {\n      method: 'POST',\n      headers: { 'Content-Type': 'application/json' },\n      body: JSON.stringify(body || {})\n    });\n  }\n\n  // ── 상태 ──────────────────────────────────────────────\n  var state = {\n    examples: [],\n    lawPresets: [],\n    situation: null,\n    situationQuery: '',\n    situationLoading: false,\n    situationError: '',\n    law: null,\n    lawName: '',\n    lawLoading: false,\n    lawError: '',\n    tab: 'situation',\n    recentSits: [],\n    recentLaws: [],\n    articleCache: {},\n    precedentCache: {},\n    suggestTimer: null,\n    suggestSeq: 0\n  };\n\n  var els = {};\n  function $(id) { return document.getElementById(id); }\n\n  // ── 시트 ──────────────────────────────────────────────\n  function openSheet() { els.sheet.hidden = false; document.body.style.overflow = 'hidden'; }\n  function closeSheet() { els.sheet.hidden = true; document.body.style.overflow = ''; }\n  function setSheet(kicker, title) {\n    els.sheetKicker.textContent = kicker || '';\n    els.sheetTitle.textContent = title || '';\n    clear(els.sheetBody); clear(els.sheetFoot);\n  }\n\n  function renderArticleSheet(data) {\n    setSheet(\n      (data.law || '법령') + (data.ef_yd ? ' · 시행 ' + fmtDate(data.ef_yd) : '') + ' · 법제처 OPEN LAW MCP',\n      (data.article || '') + (data.title ? ' ' + data.title : '')\n    );\n    var body = els.sheetBody;\n    var paras = data.paragraphs || [];\n    if (paras.length) {\n      paras.forEach(function (p) {\n        var wrap = h('div', { class: 'para' });\n        if (p.head) wrap.appendChild(h('span', { class: 'para-head', text: p.head }));\n        wrap.appendChild(document.createTextNode(p.text || ''));\n        (p.items || []).forEach(function (item) {\n          wrap.appendChild(h('div', { class: 'ho', text: item }));\n        });\n        body.appendChild(wrap);\n      });\n    } else {\n      body.appendChild(h('p', { class: 'sheet-text-raw', text: data.text || '' }));\n    }\n    if (data.reference) body.appendChild(h('p', { class: 'meta-note', text: data.reference }));\n\n    var link = safeUrl(data.link);\n    if (link) {\n      els.sheetFoot.appendChild(h('a', {\n        class: 'ghost-btn accent', href: link, target: '_blank', rel: 'noopener noreferrer'\n      }, 'law.go.kr에서 원문 보기'));\n    }\n    var verifyBox = h('div', { class: 'verify-result', id: 'verify-result' });\n    var verifyBtn = h('button', {\n      type: 'button', class: 'ghost-btn', text: '인용 검증',\n      onclick: function () {\n        verifyBtn.disabled = true; verifyBox.textContent = '인용을 원문과 대조하고 있어요…';\n        postJson('api/verify', { text: '「' + (data.law || '') + '」 ' + (data.article || '') })\n          .then(function (res) {\n            clear(verifyBox);\n            var items = res.items || [];\n            if (!items.length) { verifyBox.textContent = '대조할 인용을 찾지 못했어요.'; return; }\n            items.forEach(function (it) {\n              var line = h('div');\n              line.appendChild(h('b', { text: it.exists ? '실존 확인' : '확인되지 않음' }));\n              line.appendChild(document.createTextNode(' · ' + (it.citation || '') + (it.title ? ' — ' + it.title : '') + (it.ef_yd ? ' (시행 ' + fmtDate(it.ef_yd) + ')' : '')));\n              verifyBox.appendChild(line);\n            });\n          })\n          .catch(function (err) { verifyBox.textContent = '인용 검증 실패: ' + err.message; })\n          .finally(function () { verifyBtn.disabled = false; });\n      }\n    });\n    els.sheetFoot.appendChild(verifyBtn);\n    els.sheetFoot.appendChild(verifyBox);\n    openSheet();\n  }\n\n  function openArticle(ref) {\n    // ref: { law, no, branch, mst, ef_yd, article, title, full, paragraphs, link }\n    var key = [ref.law, ref.no, ref.branch || '', ref.ef_yd || ''].join('|');\n    if (ref.paragraphs && ref.paragraphs.length) {\n      renderArticleSheet({\n        law: ref.law, article: ref.article || ('제' + ref.no + '조' + (ref.branch ? '의' + ref.branch : '')),\n        title: ref.title, ef_yd: ref.article_ef_yd || ref.ef_yd,\n        paragraphs: ref.paragraphs, text: ref.full || '', link: ref.link\n      });\n      return;\n    }\n    if (state.articleCache[key]) { renderArticleSheet(state.articleCache[key]); return; }\n    setSheet((ref.law || '법령') + ' · 불러오는 중', (ref.article || '') + ' ' + (ref.title || ''));\n    els.sheetBody.appendChild(h('p', { class: 'sheet-text-raw', text: '법제처 OPEN LAW MCP에서 조문 원문을 불러오고 있어요…' }));\n    openSheet();\n    var qs = 'law=' + encodeURIComponent(ref.law || '') + '&no=' + encodeURIComponent(ref.no || '') +\n      '&branch=' + encodeURIComponent(ref.branch || '');\n    if (ref.mst && ref.ef_yd) qs += '&mst=' + encodeURIComponent(ref.mst) + '&ef_yd=' + encodeURIComponent(ref.ef_yd);\n    api('api/article?' + qs).then(function (data) {\n      state.articleCache[key] = data;\n      renderArticleSheet(data);\n    }).catch(function (err) {\n      setSheet('조문 조회 오류', (ref.article || '') + ' ' + (ref.title || ''));\n      els.sheetBody.appendChild(h('p', { class: 'sheet-text-raw', text: err.message }));\n      openSheet();\n    });\n  }\n\n  function openPrecedent(item) {\n    var id = item.id;\n    if (!id) return;\n    if (state.precedentCache[id]) { renderPrecedentSheet(state.precedentCache[id]); return; }\n    setSheet('판례 · 불러오는 중', item.name || '');\n    els.sheetBody.appendChild(h('p', { class: 'sheet-text-raw', text: '법제처 OPEN LAW MCP에서 판례 요지를 불러오고 있어요…' }));\n    openSheet();\n    api('api/precedent?id=' + encodeURIComponent(id)).then(function (data) {\n      state.precedentCache[id] = data;\n      renderPrecedentSheet(data);\n    }).catch(function (err) {\n      setSheet('판례 조회 오류', item.name || '');\n      els.sheetBody.appendChild(h('p', { class: 'sheet-text-raw', text: err.message }));\n      openSheet();\n    });\n  }\n\n  function renderPrecedentSheet(data) {\n    setSheet(\n      [data.court, data.case_no, data.date ? '선고 ' + fmtDate(data.date) : '', data.kind].filter(Boolean).join(' · '),\n      data.name || '판례'\n    );\n    var body = els.sheetBody;\n    function block(title, text) {\n      if (!text) return;\n      var wrap = h('div', { class: 'prec-block' });\n      wrap.appendChild(h('h4', { text: title }));\n      wrap.appendChild(h('p', { text: text }));\n      body.appendChild(wrap);\n    }\n    block('판시사항', data.holding);\n    block('판결요지', data.summary);\n    block('참조조문', data.refs);\n    var link = safeUrl(data.link);\n    if (link) {\n      els.sheetFoot.appendChild(h('a', { class: 'ghost-btn accent', href: link, target: '_blank', rel: 'noopener noreferrer' }, 'law.go.kr에서 판례 보기'));\n    }\n    openSheet();\n  }\n\n  // ── 탭 ────────────────────────────────────────────────\n  function switchTab(tab) {\n    state.tab = tab;\n    var isSit = tab === 'situation';\n    $('panel-situation').hidden = !isSit;\n    $('panel-law').hidden = isSit;\n    els.tabSit.classList.toggle('is-active', isSit);\n    els.tabLaw.classList.toggle('is-active', !isSit);\n    els.tabSit.setAttribute('aria-selected', String(isSit));\n    els.tabLaw.setAttribute('aria-selected', String(!isSit));\n    try { sessionStorage.setItem('krlaw.tab', tab); } catch (e) {}\n    window.scrollTo({ top: 0, behavior: 'smooth' });\n  }\n\n  // ── 탭 1: 상황 결과 렌더 ────────────────────────────\n  function renderChips() {\n    clear(els.exampleChips);\n    if (state.examples.length) {\n      els.exampleChips.appendChild(h('span', { class: 'chips-label', text: '예시 상황 — 눌러서 바로 찾아보기' }));\n      state.examples.forEach(function (q) {\n        els.exampleChips.appendChild(h('button', {\n          type: 'button', class: 'chip', text: q,\n          onclick: function () { els.sitInput.value = q; runSituation(q); }\n        }));\n      });\n    }\n    clear(els.recentSits);\n    if (state.recentSits.length) {\n      els.recentSits.hidden = false;\n      els.recentSits.appendChild(h('span', { class: 'chips-label', text: '최근 찾은 상황' }));\n      state.recentSits.forEach(function (q) {\n        els.recentSits.appendChild(h('button', {\n          type: 'button', class: 'chip', text: q,\n          onclick: function () { els.sitInput.value = q; runSituation(q); }\n        }));\n      });\n    } else {\n      els.recentSits.hidden = true;\n    }\n  }\n\n  function renderSituationLoading(query) {\n    var root = els.sitResult;\n    clear(root);\n    var card = h('div', { class: 'loading-card', style: 'margin-top:14px' },\n      h('div', { class: 'loading-text' }, h('span', { class: 'spin' }), '법령을 찾고 있어요…'),\n      h('div', { class: 'loading-sub', text: '“' + query + '” — 법제처 OPEN LAW MCP에서 관련 조문·벌칙·판례를 조회합니다.' }),\n      h('div', { class: 'skel w80' }), h('div', { class: 'skel w60' }), h('div', { class: 'skel w40' })\n    );\n    root.appendChild(card);\n  }\n\n  function renderSituationError(message, query) {\n    var root = els.sitResult;\n    clear(root);\n    var card = h('div', { class: 'error-card', style: 'margin-top:14px' },\n      h('p', {}, h('b', { text: '조회하지 못했어요. ' }), message || '잠시 후 다시 시도해 주세요.'),\n      h('button', { type: 'button', class: 'ghost-btn accent', text: '다시 시도', onclick: function () { runSituation(query); } })\n    );\n    root.appendChild(card);\n  }\n\n  function renderSituation() {\n    var root = els.sitResult;\n    clear(root);\n    var s = state.situation;\n    if (!s) return;\n    var accents = {};\n    var accentIdx = 0;\n    function accentFor(lawName) {\n      if (!accents[lawName]) { accents[lawName] = accClass(accentIdx++); }\n      return accents[lawName];\n    }\n    var dutyMap = (s.penalties && s.penalties.duty_map) || {};\n\n    // 메타\n    var meta = h('div', { class: 'result-meta' });\n    var line = h('div', { class: 'meta-line' },\n      h('span', { class: 'meta-query', text: '“' + s.query + '”' })\n    );\n    if (s.terms) line.appendChild(h('span', { class: 'tag tag-terms', text: '법률용어: ' + s.terms }));\n    meta.appendChild(line);\n\n    var stats = h('div', { class: 'meta-stats' });\n    function stat(num, label) {\n      stats.appendChild(h('span', { class: 'stat' }, h('b', { text: String(num) }), ' ' + label));\n    }\n    stat((s.articles || []).length, '관련 조문');\n    if (s.penalties) stat((s.penalties.items || []).length, '벌칙·제재 조문');\n    stat((s.precedents || []).length, '관련 판례');\n    if (s.maps && s.maps.length && s.maps[0].children) stat(s.maps[0].children.length, '하위법령');\n    meta.appendChild(stats);\n    meta.appendChild(h('div', {\n      class: 'meta-note',\n      text: (s.fetched_date ? s.fetched_date + ' 기준 · ' : '') + '법제처 OPEN LAW MCP 실시간 조회 · 법적 효력 없는 참고자료'\n    }));\n    root.appendChild(meta);\n\n    // 관련 법령 칩\n    if ((s.related_laws || []).length) {\n      var relRow = h('div', { class: 'chips', style: 'margin-top:8px' });\n      relRow.appendChild(h('span', { class: 'chips-label', text: '함께 나온 법령 — 눌러서 법령 조회로 이동' }));\n      s.related_laws.forEach(function (r) {\n        relRow.appendChild(h('button', {\n          type: 'button', class: 'chip', text: r.name + (r.count > 1 ? ' ' + r.count : ''),\n          onclick: function () { loadLaw(r.name); }\n        }));\n      });\n      root.appendChild(relRow);\n    }\n\n    if ((s.warnings || []).length) {\n      var warn = h('div', { class: 'notice', style: 'margin-top:12px' });\n      s.warnings.forEach(function (w) { warn.appendChild(h('div', { text: '· ' + w })); });\n      root.appendChild(warn);\n    }\n\n    if (!(s.articles || []).length) {\n      root.appendChild(h('div', { class: 'notice', style: 'margin-top:12px' },\n        '관련 조문을 찾지 못했어요. 상황을 조금 더 구체적으로 적거나 예시 칩을 눌러 보세요.'));\n      return;\n    }\n\n    var grid = h('div', { class: 'grid' });\n\n    // ── ① 관련 조문 ──\n    var col1 = h('div', { class: 'col' });\n    col1.appendChild(h('div', { class: 'sec-head' },\n      h('span', { class: 'sec-num', text: '①' }),\n      h('h2', { text: '관련 조문' }),\n      h('span', { class: 'sec-extra', text: '눌러서 원문 보기' })\n    ));\n    (s.articles || []).forEach(function (art) {\n      var acc = accentFor(art.law);\n      var card = h('article', { class: 'card article-card ' + acc, tabindex: '0', role: 'button',\n        'aria-label': (art.law || '') + ' ' + (art.article || '') + ' ' + (art.title || '') + ' 원문 보기' });\n      var top = h('div', { class: 'card-top' },\n        h('span', { class: 'tag tag-law', text: art.law || '법령' }),\n        h('span', { class: 'tag tag-meta', text: '시행 ' + fmtDate(art.article_ef_yd || art.ef_yd) })\n      );\n      var duty = dutyMap[articleKey(art.article)];\n      if (duty && duty.length) {\n        top.appendChild(h('span', { class: 'tag tag-pen', text: '위반 시 ' + duty.join('·') }));\n      }\n      card.appendChild(top);\n      card.appendChild(h('h3', { class: 'art-title', text: (art.article || '') + ' ' + (art.title || '') }));\n      if (art.excerpt) card.appendChild(h('p', { class: 'art-excerpt', text: prettyLawText(art.excerpt) }));\n\n      var actions = h('div', { class: 'actions' });\n      actions.appendChild(h('button', {\n        type: 'button', class: 'ghost-btn accent', text: '원문 보기',\n        onclick: function (ev) { ev.stopPropagation(); openArticle(art); }\n      }));\n      var link = safeUrl(art.link);\n      if (link) {\n        actions.appendChild(h('a', {\n          class: 'ghost-btn', href: link, target: '_blank', rel: 'noopener noreferrer', text: 'law.go.kr',\n          onclick: function (ev) { ev.stopPropagation(); }\n        }));\n      }\n      actions.appendChild(h('button', {\n        type: 'button', class: 'ghost-btn', text: '관계도 보기 →',\n        onclick: function (ev) { ev.stopPropagation(); loadLaw(art.law); }\n      }));\n      card.appendChild(actions);\n\n      card.addEventListener('click', function () { openArticle(art); });\n      card.addEventListener('keydown', function (ev) {\n        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openArticle(art); }\n      });\n      col1.appendChild(card);\n    });\n    grid.appendChild(col1);\n\n    // ── ② 벌칙·과태료 + ③ 관련 판례 ──\n    var col2 = h('div', { class: 'col' });\n    col2.appendChild(h('div', { class: 'sec-head' },\n      h('span', { class: 'sec-num', text: '②' }),\n      h('h2', { text: '벌칙 · 과태료' }),\n      s.penalties ? h('span', { class: 'sec-extra', text: s.penalties.law || '' }) : null\n    ));\n\n    if (s.penalties && (s.penalties.items || []).length) {\n      var pen = s.penalties;\n      var penCard = h('div', { class: 'card ' + accentFor(pen.law) });\n      var ptop = h('div', { class: 'card-top' },\n        h('span', { class: 'tag tag-pen', text: '벌칙·과태료' }),\n        h('span', { class: 'tag tag-law', text: pen.law || '' }),\n        h('span', { class: 'tag tag-meta', text: '제재 조문 ' + pen.items.length + '개' })\n      );\n      penCard.appendChild(ptop);\n\n      var shown = 4;\n      var listWrap = h('div');\n      var moreBtn = null;\n\n      function penItem(item, index) {\n        var wrap = h('div', { class: 'pen-item' });\n        var head = h('div', { class: 'pen-head' }, h('span', { class: 'pen-title', text: item.article || '' }));\n        if (item.upcoming) head.appendChild(h('span', { class: 'tag tag-upcoming', text: '시행 예정 개정' }));\n        wrap.appendChild(head);\n        if (item.preview) wrap.appendChild(h('p', { class: 'pen-preview', text: prettyLawText(item.preview) }));\n        var full = h('div', { class: 'expand-text', hidden: true, text: item.text || '' });\n        var btn = h('button', {\n          type: 'button', class: 'ghost-btn', text: '전문 보기',\n          onclick: function () {\n            var isHidden = full.hidden;\n            full.hidden = !isHidden;\n            btn.textContent = isHidden ? '접기' : '전문 보기';\n          }\n        });\n        wrap.appendChild(btn);\n        wrap.appendChild(full);\n        return wrap;\n      }\n\n      function paintPen() {\n        clear(listWrap);\n        var limit = moreBtn && moreBtn.dataset.expanded === '1' ? pen.items.length : shown;\n        pen.items.slice(0, limit).forEach(function (item, i) { listWrap.appendChild(penItem(item, i)); });\n        if (moreBtn) {\n          moreBtn.hidden = pen.items.length <= shown;\n          moreBtn.textContent = moreBtn.dataset.expanded === '1'\n            ? '접기' : '벌칙 조문 모두 보기 (' + pen.items.length + ')';\n        }\n      }\n      if (pen.items.length > shown) {\n        moreBtn = h('button', {\n          type: 'button', class: 'ghost-btn', style: 'margin-top:10px', dataset: { expanded: '0' },\n          onclick: function () {\n            moreBtn.dataset.expanded = moreBtn.dataset.expanded === '1' ? '0' : '1';\n            paintPen();\n          }\n        });\n      }\n      paintPen();\n      penCard.appendChild(listWrap);\n      if (moreBtn) penCard.appendChild(moreBtn);\n\n      if ((pen.upcoming_changes || []).length) {\n        var upcBox = h('div', { class: 'changes-list' });\n        pen.upcoming_changes.forEach(function (u) {\n          upcBox.appendChild(h('span', { class: 'change-pill' }, h('b', { text: u.kind || '개정' }), u.article || ''));\n        });\n        penCard.appendChild(h('div', { class: 'sub-title', text: '시행 예정 변경 (아직 효력 없음)' }));\n        penCard.appendChild(upcBox);\n      }\n\n      if ((pen.forms || []).length) {\n        penCard.appendChild(h('div', { class: 'sub-title', text: '부과기준 별표' }));\n        var forms = h('div', { class: 'forms' });\n        pen.forms.forEach(function (f) {\n          var row = h('div', { class: 'form-row' },\n            h('span', { class: 'form-name', text: (f.name || '별표') }),\n            h('span', { class: 'form-title', text: (f.title || '') + (f.law ? ' · ' + f.law : '') })\n          );\n          if (safeUrl(f.pdf)) row.appendChild(h('a', { class: 'mini-link', href: safeUrl(f.pdf), target: '_blank', rel: 'noopener noreferrer', text: 'PDF' }));\n          if (safeUrl(f.hwp)) row.appendChild(h('a', { class: 'mini-link', href: safeUrl(f.hwp), target: '_blank', rel: 'noopener noreferrer', text: 'HWP' }));\n          forms.appendChild(row);\n        });\n        penCard.appendChild(forms);\n      }\n      col2.appendChild(penCard);\n    } else {\n      col2.appendChild(h('div', { class: 'notice', text: '이 법령에서 자동으로 모은 벌칙·과태료 조문이 없어요. 조문 원문에서 직접 확인해 주세요.' }));\n    }\n\n    // ③ 관련 판례\n    col2.appendChild(h('div', { class: 'sec-head' },\n      h('span', { class: 'sec-num', text: '③' }),\n      h('h2', { text: '관련 판례' }),\n      s.precedent_query ? h('span', { class: 'sec-extra', text: '검색어: ' + s.precedent_query }) : null\n    ));\n    if ((s.precedents || []).length) {\n      s.precedents.forEach(function (p) {\n        var card = h('div', { class: 'card prec-card', tabindex: '0', role: 'button',\n          'aria-label': '판례 ' + (p.name || '') + ' 요지 보기' });\n        card.appendChild(h('div', { class: 'card-top' },\n          h('span', { class: 'tag tag-prec', text: '판례' }),\n          h('span', { class: 'tag tag-meta', text: [p.court, p.date ? '선고 ' + fmtDate(p.date) : ''].filter(Boolean).join(' · ') })\n        ));\n        card.appendChild(h('h3', { class: 'prec-title', text: p.name || '' }));\n        card.appendChild(h('div', { class: 'prec-meta', text: [p.case_no, p.kind, p.type].filter(Boolean).join(' · ') }));\n        card.addEventListener('click', function () { openPrecedent(p); });\n        card.addEventListener('keydown', function (ev) {\n          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openPrecedent(p); }\n        });\n        col2.appendChild(card);\n      });\n    } else {\n      col2.appendChild(h('div', { class: 'notice', text: '관련 판례를 찾지 못했어요.' }));\n    }\n    grid.appendChild(col2);\n\n    // ── ④ 연관 법령 위계 미니맵 ──\n    var col3 = h('div', { class: 'col' });\n    col3.appendChild(h('div', { class: 'sec-head' },\n      h('span', { class: 'sec-num', text: '④' }),\n      h('h2', { text: '연관 법령 위계' }),\n      h('span', { class: 'sec-extra', text: '하위법령·고시' })\n    ));\n    if ((s.maps || []).length) {\n      s.maps.forEach(function (map, idx) {\n        col3.appendChild(renderLawMap(map, idx === 0 ? 'navy' : 'teal'));\n      });\n    } else {\n      col3.appendChild(h('div', { class: 'notice',\n        text: '법령 체계도가 이번 응답에 담기지 않았어요. 아래 버튼으로 다시 조회해 볼 수 있어요.' }));\n      var retryLaw = (s.related_laws && s.related_laws[0] && s.related_laws[0].name) || '';\n      if (retryLaw) {\n        col3.appendChild(h('button', {\n          type: 'button', class: 'ghost-btn accent', text: retryLaw + ' 법령 조회 →',\n          onclick: function () { loadLaw(retryLaw); }\n        }));\n      }\n    }\n    grid.appendChild(col3);\n    root.appendChild(grid);\n  }\n\n  function renderLawMap(map, headClass) {\n    var card = h('div', { class: 'card lawmap' });\n    var head = h('div', { class: 'lawmap-head' + (headClass === 'teal' ? ' teal' : '') });\n    head.appendChild(h('div', { class: 'lm-kind', text: [map.kind || '법령', map.ministry].filter(Boolean).join(' · ') }));\n    head.appendChild(h('h3', { text: map.name || '' }));\n    head.appendChild(h('div', { class: 'lm-meta', text: '시행 ' + fmtDate(map.ef_yd) + (map.law_id ? ' · 법령ID ' + map.law_id : '') }));\n    if ((map.upcoming || []).length) {\n      var dates = map.upcoming.map(function (u) { return fmtDate(u.ef_yd); }).join(' · ');\n      head.appendChild(h('div', { class: 'lm-upcoming', text: '시행 예정 ' + map.upcoming.length + '건 · ' + dates }));\n    }\n    card.appendChild(head);\n\n    var body = h('div', { class: 'lawmap-body' });\n\n    if ((map.children || []).length) {\n      body.appendChild(h('div', { class: 'tree-title', text: '하위법령 · 규칙' }));\n      body.appendChild(buildTree(map.children, map.name));\n    }\n    if ((map.upcoming_changes || []).length) {\n      body.appendChild(h('div', { class: 'tree-title', text: '시행 예정 개정 (' + fmtDate(map.upcoming_target && map.upcoming_target.ef_yd) + ')' }));\n      var ch = h('div', { class: 'changes-list', style: 'margin-top:2px' });\n      map.upcoming_changes.slice(0, 4).forEach(function (c) {\n        ch.appendChild(h('span', { class: 'change-pill' }, h('b', { text: c.kind || '개정' }), c.article || ''));\n      });\n      body.appendChild(ch);\n    }\n    if ((map.admin_rules || []).length) {\n      body.appendChild(h('div', { class: 'tree-title' },\n        '주요 고시 · 지침',\n        h('span', { class: 'quiet-count', text: (map.admin_rule_count || map.admin_rules.length) + '건 중 상위 ' + Math.min(map.admin_rules.length, 5) })\n      ));\n      var ul = h('ul', { class: 'rule-list' });\n      map.admin_rules.slice(0, 5).forEach(function (r) { ul.appendChild(h('li', { text: r })); });\n      body.appendChild(ul);\n    }\n    var acts = h('div', { class: 'lm-actions' });\n    acts.appendChild(h('button', {\n      type: 'button', class: 'ghost-btn accent', text: '관계도 보기 →',\n      onclick: function () { loadLaw(map.name); }\n    }));\n    body.appendChild(acts);\n    card.appendChild(body);\n    return card;\n  }\n\n  function buildTree(nodes, parentName) {\n    var ul = h('ul', { class: 'tree' });\n    (nodes || []).forEach(function (node) {\n      var li = h('li', { class: 'tnode' });\n      var row = h('div', { class: 'tnode-row' });\n      row.appendChild(h('span', { class: 'tnode-kind', text: shortKind(node.kind) }));\n      row.appendChild(h('button', {\n        type: 'button', class: 'tnode-name', text: node.name || '',\n        title: (node.name || '') + ' 법령 조회',\n        onclick: function () { loadLaw(node.name); }\n      }));\n      if (node.ef_yd) row.appendChild(h('span', { class: 'tnode-meta', text: '시행 ' + fmtDate(node.ef_yd) }));\n      li.appendChild(row);\n      if (node.children && node.children.length) li.appendChild(buildTree(node.children, node.name));\n      if (node.admin_rules && node.admin_rules.length) {\n        var rules = h('ul', { class: 'rule-list' });\n        node.admin_rules.slice(0, 3).forEach(function (r) { rules.appendChild(h('li', { text: r })); });\n        li.appendChild(rules);\n      }\n      if (node.ordinance && node.ordinance.count) {\n        li.appendChild(h('div', { class: 'ordi-line', text: '자치법규(조례) ' + node.ordinance.count + '건' + (node.ordinance.titles && node.ordinance.titles[0] ? ' · ' + node.ordinance.titles[0] : '') }));\n      }\n      ul.appendChild(li);\n    });\n    return ul;\n  }\n\n  // ── 탭 1 실행 ────────────────────────────────────────\n  function runSituation(query) {\n    query = String(query || '').trim();\n    if (!query) { els.sitInput.focus(); return; }\n    state.situationLoading = true;\n    state.situationError = '';\n    state.situationQuery = query;\n    els.sitSubmit.disabled = true;\n    els.sitSubmit.textContent = '찾는 중…';\n    renderSituationLoading(query);\n    postJson('api/situation', { query: query }).then(function (data) {\n      state.situation = data;\n      state.situationLoading = false;\n      state.recentSits = pushRecent(LS_SIT, query, 6);\n      renderChips();\n      renderSituation();\n    }).catch(function (err) {\n      state.situationLoading = false;\n      state.situationError = err.message || '조회 실패';\n      renderSituationError(state.situationError, query);\n    }).finally(function () {\n      els.sitSubmit.disabled = false;\n      els.sitSubmit.textContent = '법령 찾기';\n    });\n  }\n\n  // ── 탭 2: 법령 조회 ─────────────────────────────────\n  function renderLawChips() {\n    clear(els.lawPresets);\n    if (state.lawPresets.length) {\n      els.lawPresets.appendChild(h('span', { class: 'chips-label', text: '자주 찾는 법령' }));\n      state.lawPresets.forEach(function (name) {\n        els.lawPresets.appendChild(h('button', {\n          type: 'button', class: 'chip', text: name,\n          onclick: function () { els.lawInput.value = name; hideSuggest(); loadLaw(name); }\n        }));\n      });\n    }\n    clear(els.recentLaws);\n    if (state.recentLaws.length) {\n      els.recentLaws.hidden = false;\n      els.recentLaws.appendChild(h('span', { class: 'chips-label', text: '최근 조회한 법령' }));\n      state.recentLaws.forEach(function (name) {\n        els.recentLaws.appendChild(h('button', {\n          type: 'button', class: 'chip', text: name,\n          onclick: function () { els.lawInput.value = name; hideSuggest(); loadLaw(name); }\n        }));\n      });\n    } else {\n      els.recentLaws.hidden = true;\n    }\n  }\n\n  function hideSuggest() { els.lawSuggest.hidden = true; clear(els.lawSuggest); }\n\n  function showSuggestions(query, items) {\n    clear(els.lawSuggest);\n    if (!items.length) {\n      els.lawSuggest.hidden = false;\n      els.lawSuggest.appendChild(h('div', { class: 'suggest-item', style: 'cursor:default' },\n        h('span', { class: 'suggest-name', text: '검색 결과가 없어요' }),\n        h('span', { class: 'suggest-meta', text: '법령명 일부만으로도 찾을 수 있어요. 예: 주차장, 개인정보' })\n      ));\n      return;\n    }\n    items.forEach(function (it) {\n      els.lawSuggest.appendChild(h('button', {\n        type: 'button', class: 'suggest-item', role: 'option',\n        onclick: function () { els.lawInput.value = it.name; hideSuggest(); loadLaw(it.name); }\n      },\n        h('span', { class: 'suggest-name', text: it.name + (it.short_name ? ' (' + it.short_name + ')' : '') }),\n        h('span', { class: 'suggest-meta', text: [it.kind, it.ministry, it.ef_yd ? '시행 ' + fmtDate(it.ef_yd) : ''].filter(Boolean).join(' · ') })\n      ));\n    });\n    els.lawSuggest.hidden = false;\n  }\n\n  function searchLawNames(query) {\n    var seq = ++state.suggestSeq;\n    return api('api/search?q=' + encodeURIComponent(query)).then(function (data) {\n      if (seq !== state.suggestSeq) return null;\n      return data.items || [];\n    });\n  }\n\n  function submitLawSearch() {\n    var q = (els.lawInput.value || '').trim();\n    if (!q) { els.lawInput.focus(); return; }\n    hideSuggest();\n    searchLawNames(q).then(function (items) {\n      if (!items || !items.length) { loadLaw(q); return; }\n      var exact = items.find(function (it) { return it.name === q || it.short_name === q; });\n      if (exact) { loadLaw(exact.name); return; }\n      if (items.length === 1) { loadLaw(items[0].name); return; }\n      showSuggestions(q, items);\n    }).catch(function (err) {\n      els.lawResult.appendChild(h('div', { class: 'notice', style: 'margin-top:12px', text: '법령명 검색 실패: ' + err.message }));\n    });\n  }\n\n  function renderLawLoading(name) {\n    clear(els.lawResult);\n    els.lawResult.appendChild(h('div', { class: 'loading-card', style: 'margin-top:12px' },\n      h('div', { class: 'loading-text' }, h('span', { class: 'spin' }), '법령 정보를 불러오고 있어요…'),\n      h('div', { class: 'loading-sub', text: name + ' — 기본정보·하위법령 위계·시행 예정 개정·조문 목차를 조회합니다.' }),\n      h('div', { class: 'skel w80' }), h('div', { class: 'skel w60' }), h('div', { class: 'skel w40' })\n    ));\n  }\n\n  function loadLaw(name) {\n    name = String(name || '').trim();\n    if (!name) return;\n    switchTab('law');\n    state.lawLoading = true;\n    state.lawName = name;\n    els.lawInput.value = name;\n    renderLawLoading(name);\n    postJson('api/diagram', { laws: [name] }).then(function (data) {\n      var bundle = (data.laws && data.laws[0]) || data.law || data;\n      state.law = bundle;\n      state.lawLoading = false;\n      state.recentLaws = pushRecent(LS_LAW, bundle.name || name, 6);\n      renderLawChips();\n      renderLaw();\n    }).catch(function (err) {\n      state.lawLoading = false;\n      clear(els.lawResult);\n      els.lawResult.appendChild(h('div', { class: 'error-card', style: 'margin-top:12px' },\n        h('p', {}, h('b', { text: '법령을 불러오지 못했어요. ' }), err.message || ''),\n        h('button', { type: 'button', class: 'ghost-btn accent', text: '다시 시도', onclick: function () { loadLaw(name); } })\n      ));\n    });\n  }\n\n  function renderLaw() {\n    var root = els.lawResult;\n    clear(root);\n    var law = state.law;\n    if (!law) return;\n\n    var grid = h('div', { class: 'law-grid' });\n    var left = h('div', { class: 'col' });\n    var right = h('div', { class: 'col' });\n\n    // 헤더 카드\n    var hero = h('div', { class: 'lawhero' });\n    var heroTop = h('div', { class: 'lawhero-top' + (law.errors && Object.keys(law.errors).length ? '' : '') });\n    heroTop.appendChild(h('div', { class: 'lm-kind', text: [(law.kind || '법령'), law.law_id ? '법령ID ' + law.law_id : '', law.ministry].filter(Boolean).join(' · ') }));\n    heroTop.appendChild(h('h2', { text: law.name || '' }));\n    var cur = law.current || {};\n    heroTop.appendChild(h('div', {\n      class: 'lawhero-meta',\n      text: '시행 ' + fmtDate(cur.ef_yd) +\n        (cur.pub_yd ? ' · 공포 ' + fmtDate(cur.pub_yd) : '') +\n        (cur.pub_no ? ' (제' + cur.pub_no + '호)' : '') +\n        (cur.rev ? ' · ' + cur.rev : '')\n    }));\n    var tags = h('div', { class: 'lawhero-tags' });\n    ((law.upcoming || {}).list || []).forEach(function (u) {\n      tags.appendChild(h('span', { class: 'tag tag-upcoming', text: fmtDate(u.ef_yd) + ' 시행 예정 · ' + (u.rev || '개정') + (u.pub_no ? ' (제' + u.pub_no + '호)' : '') }));\n    });\n    if (tags.childNodes.length) heroTop.appendChild(tags);\n    var heroActions = h('div', { class: 'actions' });\n    var link = safeUrl(law.link);\n    if (link) {\n      heroActions.appendChild(h('a', { class: 'ghost-btn on-dark', href: link, target: '_blank', rel: 'noopener noreferrer', text: 'law.go.kr에서 보기' }));\n    }\n    heroActions.appendChild(h('button', { type: 'button', class: 'ghost-btn on-dark', text: '관계도 SVG 저장', onclick: function () { exportLawSvg(law); } }));\n    if ((law.phone || '').length || (law.departments || []).length) {\n      heroActions.appendChild(h('button', { type: 'button', class: 'ghost-btn on-dark', text: '담당 부서 정보', onclick: function () { toggleDept(heroBody); } }));\n    }\n    heroTop.appendChild(heroActions);\n    hero.appendChild(heroTop);\n\n    var heroBody = h('div', { class: 'lawhero-body', hidden: true });\n    (law.departments || []).forEach(function (d) {\n      heroBody.appendChild(h('div', { class: 'dept-row' }, h('b', { text: d.name || '' }), d.phone ? ' · ' + d.phone : ''));\n    });\n    if (law.phone) heroBody.appendChild(h('div', { class: 'dept-row', text: '대표 전화 ' + law.phone }));\n    hero.appendChild(heroBody);\n    left.appendChild(hero);\n\n    // 시행 예정 카드\n    var upc = law.upcoming || {};\n    if ((upc.list || []).length) {\n      var upCard = h('div', { class: 'card' });\n      upCard.appendChild(h('div', { class: 'card-top' },\n        h('span', { class: 'tag tag-upcoming', text: '시행 예정 개정' }),\n        h('span', { class: 'tag tag-meta', text: '아직 효력 없음' })\n      ));\n      upc.list.forEach(function (u) {\n        upCard.appendChild(h('div', { class: 'upc-item' },\n          h('span', { class: 'upc-date', text: fmtDate(u.ef_yd) + ' 시행' }),\n          h('span', { class: 'tag tag-meta', text: (u.rev || '개정') + (u.pub_no ? ' · 공포 제' + u.pub_no + '호' : '') + (u.pub_yd ? ' (' + fmtDate(u.pub_yd) + ')' : '') })\n        ));\n      });\n      if ((upc.changes || []).length) {\n        var sum = upc.summary ? ('신설 ' + (upc.summary['신설'] || 0) + ' · 개정 ' + (upc.summary['개정'] || 0) + ' · 삭제 ' + (upc.summary['삭제'] || 0) + ' — ') : '';\n        upCard.appendChild(h('div', { class: 'sub-title', text: sum + (upc.target_ef_yd ? fmtDate(upc.target_ef_yd) + ' 시행본에서 바뀌는 조문' : '바뀌는 조문') }));\n        var chs = h('div', { class: 'changes-list' });\n        upc.changes.forEach(function (c) {\n          chs.appendChild(h('span', { class: 'change-pill' }, h('b', { text: c.kind || '개정' }), c.article || ''));\n        });\n        upCard.appendChild(chs);\n      }\n      left.appendChild(upCard);\n    }\n\n    // 위계 카드\n    var hier = law.hierarchy || {};\n    var hierCard = h('div', { class: 'card' });\n    hierCard.appendChild(h('div', { class: 'card-top' },\n      h('span', { class: 'tag tag-law acc-teal', text: '법령 위계' }),\n      h('span', { class: 'tag tag-meta', text: '하위법령 ' + ((hier.children || []).length) + ' · 행정규칙 ' + (hier.admin_rule_count || 0) })\n    ));\n    var rootRow = h('div', { class: 'tnode', style: 'padding-left:0;margin-top:6px' },\n      h('div', { class: 'tnode-row' },\n        h('span', { class: 'tnode-kind', text: shortKind(hier.root && hier.root.kind) }),\n        h('span', { class: 'tnode-name', style: 'cursor:default', text: (hier.root && hier.root.name) || law.name || '' }),\n        h('span', { class: 'tnode-meta', text: '시행 ' + fmtDate(hier.root && hier.root.ef_yd) })\n      )\n    );\n    hierCard.appendChild(rootRow);\n    var treeWrap = h('div', { style: 'padding-left:6px' });\n    treeWrap.appendChild(buildTree(hier.children || [], law.name));\n    hierCard.appendChild(treeWrap);\n    if ((hier.admin_rules || []).length) {\n      hierCard.appendChild(h('div', { class: 'tree-title' },\n        '소관 행정규칙(고시·훈령 등)',\n        h('span', { class: 'quiet-count', text: (hier.admin_rule_count || 0) + '건 중 상위 ' + hier.admin_rules.length })\n      ));\n      var al = h('ul', { class: 'rule-list' });\n      hier.admin_rules.forEach(function (r) { al.appendChild(h('li', { text: r })); });\n      hierCard.appendChild(al);\n    }\n    left.appendChild(hierCard);\n\n    // 조문 목차 카드\n    var artCard = h('div', { class: 'card articles-card' });\n    var total = (law.articles && law.articles.total) || 0;\n    var items = (law.articles && law.articles.items) || [];\n    artCard.appendChild(h('div', { class: 'card-top' },\n      h('span', { class: 'tag tag-law acc-navy', text: '조문 목차' }),\n      h('span', { class: 'tag tag-meta', text: '총 ' + total + '개' + (items.length < total ? ' · ' + items.length + '개 표시' : '') })\n    ));\n    var filter = h('input', { class: 'art-filter', type: 'search', placeholder: '조문 번호·제목으로 거르기 (예: 과태료)', 'aria-label': '조문 목록 거르기' });\n    artCard.appendChild(filter);\n    var list = h('div', { class: 'art-list' });\n    var moreWrap = h('div', { style: 'padding:4px 0 2px' });\n    var showCount = 25;\n    function paintList(keyword) {\n      clear(list); clear(moreWrap);\n      var kw = (keyword || '').trim();\n      var matched = items.filter(function (row) {\n        if (!kw) return true;\n        return String(row.no).indexOf(kw) !== -1 || String(row.title).indexOf(kw) !== -1;\n      });\n      var limit = kw ? matched.length : Math.min(matched.length, showCount);\n      matched.slice(0, limit).forEach(function (row) {\n        list.appendChild(h('button', {\n          type: 'button', class: 'art-row',\n          onclick: function () {\n            var parsed = parseArticleNo(row.no) || { no: '', branch: '' };\n            openArticle({\n              law: law.name, no: parsed.no, branch: parsed.branch, article: row.no, title: row.title,\n              mst: (law.current || {}).mst, ef_yd: (law.current || {}).ef_yd, link: law.link\n            });\n          }\n        },\n          h('span', { class: 'no', text: row.no || '' }),\n          h('span', { class: 't', text: row.title || '' })\n        ));\n      });\n      if (!matched.length) list.appendChild(h('div', { class: 'notice', text: '해당하는 조문이 없어요.' }));\n      if (!kw && matched.length > limit) {\n        moreWrap.appendChild(h('button', {\n          type: 'button', class: 'ghost-btn', style: 'width:100%',\n          text: '조문 더 보기 (' + (matched.length - limit) + '개 남음)',\n          onclick: function () { showCount += 40; paintList(''); }\n        }));\n      }\n    }\n    paintList('');\n    filter.addEventListener('input', function () { paintList(filter.value); });\n    artCard.appendChild(list);\n    artCard.appendChild(moreWrap);\n    artCard.appendChild(h('div', { class: 'art-list-foot', text: '조문을 누르면 원문과 law.go.kr 공식 링크를 볼 수 있어요.' }));\n    right.appendChild(artCard);\n\n    grid.appendChild(left);\n    grid.appendChild(right);\n    root.appendChild(grid);\n\n    if (law.errors && Object.keys(law.errors).length) {\n      root.appendChild(h('div', { class: 'notice', style: 'margin-top:12px',\n        text: '일부 조회가 지연되어 덜 담긴 항목이 있어요: ' + Object.keys(law.errors).join(', ') }));\n    }\n  }\n\n  function toggleDept(el) { el.hidden = !el.hidden; }\n\n  // ── SVG 저장 ─────────────────────────────────────────\n  function xmlEscape(s) {\n    return String(s == null ? '' : s)\n      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')\n      .replace(/\"/g, '&quot;').replace(/'/g, '&apos;');\n  }\n  function clip(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }\n\n  function exportLawSvg(law) {\n    var rows = [];\n    var hier = law.hierarchy || {};\n    var root = hier.root || { name: law.name, kind: law.kind, ef_yd: (law.current || {}).ef_yd };\n    rows.push({ depth: 0, kind: root.kind || '법령', name: root.name || law.name, meta: '시행 ' + fmtDate(root.ef_yd), isRoot: true });\n    function walk(nodes, depth) {\n      (nodes || []).forEach(function (n) {\n        rows.push({ depth: depth, kind: n.kind || '', name: n.name || '', meta: '시행 ' + fmtDate(n.ef_yd) });\n        if (n.children && n.children.length) walk(n.children, depth + 1);\n        (n.admin_rules || []).slice(0, 3).forEach(function (r) {\n          rows.push({ depth: depth + 1, kind: '고시·지침', name: r, meta: '', isRule: true });\n        });\n      });\n    }\n    walk(hier.children || [], 1);\n    (hier.admin_rules || []).slice(0, 6).forEach(function (r) {\n      rows.push({ depth: 1, kind: '행정규칙', name: r, meta: '', isRule: true });\n    });\n\n    var W = 1000;\n    var padX = 24;\n    var headH = 78;\n    var rowH = 46;\n    var H = headH + rows.length * rowH + 34;\n    var parts = [];\n    parts.push('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"' + W + '\" height=\"' + H + '\" viewBox=\"0 0 ' + W + ' ' + H + '\" font-family=\"Pretendard, Malgun Gothic, sans-serif\">');\n    parts.push('<rect width=\"' + W + '\" height=\"' + H + '\" fill=\"#F4F5F7\"/>');\n    parts.push('<text x=\"' + padX + '\" y=\"34\" font-size=\"22\" font-weight=\"800\" fill=\"#101828\">' + xmlEscape(law.name + ' 법령 관계도') + '</text>');\n    parts.push('<text x=\"' + padX + '\" y=\"58\" font-size=\"12.5\" fill=\"#5A6474\">' + xmlEscape('법제처 OPEN LAW MCP · 기준일 ' + (law.fetched_date || '') + ' · 법적 효력 없는 참고자료') + '</text>');\n    parts.push('<rect x=\"' + padX + '\" y=\"66\" width=\"' + (W - padX * 2) + '\" height=\"2\" fill=\"#1E3A5F\"/>');\n\n    var lastXAtDepth = {};\n    var left = padX;\n    rows.forEach(function (row, i) {\n      var y = headH + 14 + i * rowH;\n      var x = left + row.depth * 36;\n      var boxH = 34;\n      var boxW = W - padX - x;\n      if (row.isRoot) {\n        parts.push('<rect x=\"' + x + '\" y=\"' + y + '\" width=\"' + boxW + '\" height=\"' + boxH + '\" rx=\"9\" fill=\"#1E3A5F\"/>');\n      } else if (row.isRule) {\n        parts.push('<rect x=\"' + x + '\" y=\"' + y + '\" width=\"' + boxW + '\" height=\"' + boxH + '\" rx=\"9\" fill=\"#FFFFFF\" stroke=\"#DCE2EA\" stroke-dasharray=\"4 3\"/>');\n      } else {\n        parts.push('<rect x=\"' + x + '\" y=\"' + y + '\" width=\"' + boxW + '\" height=\"' + boxH + '\" rx=\"9\" fill=\"#FFFFFF\" stroke=\"#C7D0DC\"/>');\n      }\n      if (row.depth > 0) {\n        var px = lastXAtDepth[row.depth - 1];\n        if (px !== undefined) {\n          var cy = y + boxH / 2;\n          parts.push('<path d=\"M ' + (px + 12) + ' ' + cy + ' L ' + (x - 12) + ' ' + cy + ' L ' + (x - 12) + ' ' + cy + ' L ' + x + ' ' + cy + '\" fill=\"none\" stroke=\"#9AA7B8\" stroke-width=\"1.5\"/>');\n          parts.push('<line x1=\"' + (x - 12) + '\" y1=\"' + (cy - 9) + '\" x2=\"' + (x - 12) + '\" y2=\"' + cy + '\" stroke=\"#9AA7B8\" stroke-width=\"1.5\"/>');\n        }\n      }\n      lastXAtDepth[row.depth] = x;\n      var fg = row.isRoot ? '#FFFFFF' : '#101828';\n      var metaFg = row.isRoot ? '#C9D8EA' : '#5A6474';\n      var kindW = Math.min(86, Math.max(40, row.kind.length * 12 + 14));\n      parts.push('<text x=\"' + (x + 12) + '\" y=\"' + (y + 22) + '\" font-size=\"11.5\" font-weight=\"700\" fill=\"' + metaFg + '\">' + xmlEscape(clip(row.kind, 8)) + '</text>');\n      var nameX = x + 12 + kindW;\n      var maxChars = Math.floor((boxW - (nameX - x) - 200) / 13);\n      parts.push('<text x=\"' + nameX + '\" y=\"' + (y + 22) + '\" font-size=\"14\" font-weight=\"700\" fill=\"' + fg + '\">' + xmlEscape(clip(row.name, Math.max(18, maxChars))) + '</text>');\n      if (row.meta) parts.push('<text x=\"' + (x + boxW - 12) + '\" y=\"' + (y + 22) + '\" font-size=\"11.5\" fill=\"' + metaFg + '\" text-anchor=\"end\">' + xmlEscape(row.meta) + '</text>');\n      parts.push('<line x1=\"' + x + '\" y1=\"' + (y + boxH + 6) + '\" x2=\"' + x + '\" y2=\"' + (y + boxH + 6) + '\" stroke=\"none\"/>');\n    });\n    parts.push('</svg>');\n    var svg = parts.join('\\n');\n    var blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });\n    var url = URL.createObjectURL(blob);\n    var a = document.createElement('a');\n    a.href = url;\n    a.download = (law.name || '법령') + '_관계도.svg';\n    document.body.appendChild(a);\n    a.click();\n    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 1500);\n  }\n\n  // ── 시드 적용·부팅 ──────────────────────────────────\n  function applySeed(seed) {\n    seed = seed || {};\n    state.examples = seed.examples || [];\n    state.lawPresets = seed.law_presets || [];\n    state.situation = seed.default_situation || null;\n    state.situationQuery = seed.default_situation_query || (seed.default_situation && seed.default_situation.query) || '';\n    state.law = seed.default_law || null;\n    state.lawName = seed.default_law_name || (seed.default_law && seed.default_law.name) || '';\n    if (seed.disclaimer) els.footDisclaimer.textContent = seed.disclaimer;\n    if (state.situationQuery) els.sitInput.value = state.situationQuery;\n    if (state.lawName) els.lawInput.value = state.lawName;\n    autoGrowSit();\n  }\n\n  function autoGrowSit() {\n    if (!els.sitInput) return;\n    els.sitInput.style.height = 'auto';\n    els.sitInput.style.height = Math.min(120, Math.max(52, els.sitInput.scrollHeight)) + 'px';\n  }\n\n  function boot() {\n    els = {\n      tabSit: $('tabbtn-situation'), tabLaw: $('tabbtn-law'),\n      sitForm: $('sit-form'), sitInput: $('sit-input'), sitSubmit: $('sit-submit'), sitResult: $('sit-result'),\n      exampleChips: $('example-chips'), recentSits: $('recent-sits'),\n      lawForm: $('law-form'), lawInput: $('law-input'), lawSubmit: $('law-submit'), lawResult: $('law-result'),\n      lawPresets: $('law-presets'), recentLaws: $('recent-laws'), lawSuggest: $('law-suggest'),\n      sheet: $('sheet'), sheetKicker: $('sheet-kicker'), sheetTitle: $('sheet-title'),\n      sheetBody: $('sheet-body'), sheetFoot: $('sheet-foot'), sheetClose: $('sheet-close'),\n      footDisclaimer: $('foot-disclaimer'), footSource: $('foot-source')\n    };\n    state.recentSits = lsGet(LS_SIT, []);\n    state.recentLaws = lsGet(LS_LAW, []);\n    if (!Array.isArray(state.recentSits)) state.recentSits = [];\n    if (!Array.isArray(state.recentLaws)) state.recentLaws = [];\n\n    // 이벤트\n    els.tabSit.addEventListener('click', function () { switchTab('situation'); });\n    els.tabLaw.addEventListener('click', function () { switchTab('law'); });\n    els.sheetClose.addEventListener('click', closeSheet);\n    els.sheet.addEventListener('click', function (ev) {\n      if (ev.target && ev.target.getAttribute && ev.target.getAttribute('data-close') === '1') closeSheet();\n    });\n    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && !els.sheet.hidden) closeSheet(); });\n\n    els.sitForm.addEventListener('submit', function (ev) { ev.preventDefault(); runSituation(els.sitInput.value); });\n    els.sitInput.addEventListener('keydown', function (ev) {\n      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); runSituation(els.sitInput.value); }\n    });\n    els.sitInput.addEventListener('input', autoGrowSit);\n\n    els.lawForm.addEventListener('submit', function (ev) { ev.preventDefault(); submitLawSearch(); });\n    els.lawInput.addEventListener('input', function () {\n      clearTimeout(state.suggestTimer);\n      var q = els.lawInput.value.trim();\n      if (!q) { hideSuggest(); return; }\n      state.suggestTimer = setTimeout(function () {\n        searchLawNames(q).then(function (items) {\n          if (items) showSuggestions(q, items.slice(0, 8));\n        }).catch(function () {});\n      }, 280);\n    });\n    document.addEventListener('click', function (ev) {\n      if (!els.lawSuggest.hidden && !els.lawSuggest.contains(ev.target) && ev.target !== els.lawInput) hideSuggest();\n    });\n\n    // 시드(또는 api/load) 로드\n    var seed = window.initialData;\n    if (typeof seed === 'string') { try { seed = JSON.parse(seed); } catch (e) { seed = null; } }\n    function ready(data) {\n      applySeed(data || {});\n      renderChips();\n      renderLawChips();\n      renderSituation();\n      if (state.law) renderLaw();\n      else if (state.lawName) loadLaw(state.lawName);\n      var savedTab = null;\n      try { savedTab = sessionStorage.getItem('krlaw.tab'); } catch (e) {}\n      switchTab(savedTab === 'law' ? 'law' : 'situation');\n    }\n    if (seed && (seed.default_situation || seed.default_law)) {\n      ready(seed);\n    } else {\n      api('api/load').then(function (data) { ready(data); }).catch(function (err) {\n        ready({});\n        els.sitResult.appendChild(h('div', { class: 'error-card', style: 'margin-top:14px' },\n          h('p', { text: '초기 데이터를 불러오지 못했어요: ' + (err.message || '') })\n        ));\n      });\n    }\n  }\n\n  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);\n  else boot();\n})();\n</script>\n</body>\n</html>\n";
const SEED_JSON_TEXT = "{\n \"generated_at\": \"2026-12-23\",\n \"app\": {\n  \"name\": \"생활법령 AI\",\n  \"subtitle\": \"상황을 적으면 법제처 OPEN LAW MCP가 관련 조문·벌칙·판례를 찾아 줍니다\",\n  \"source\": \"법제처 OPEN LAW MCP (https://www.law.go.kr/lawmcp)\"\n },\n \"examples\": [\n  \"회사가 갑자기 그만두래요\",\n  \"전세 보증금 안 돌려줘요\",\n  \"가게에서 개인정보 유출됐어요\",\n  \"음식점 원산지 표시 안 하면 과태료 얼마예요?\"\n ],\n \"law_presets\": [\n  \"개인정보 보호법\",\n  \"정보통신망 이용촉진 및 정보보호 등에 관한 법률\",\n  \"근로기준법\",\n  \"주택임대차보호법\",\n  \"민법\",\n  \"전자상거래 등에서의 소비자보호에 관한 법률\",\n  \"표시ㆍ광고의 공정화에 관한 법률\",\n  \"산업안전보건법\"\n ],\n \"default_situation_query\": \"가게에서 개인정보 유출됐어요\",\n \"default_situation\": {\n  \"query\": \"가게에서 개인정보 유출됐어요\",\n  \"terms\": null,\n  \"fetched_date\": \"2026-12-23\",\n  \"articles\": [\n   {\n    \"law\": \"개인정보 보호법\",\n    \"law_id\": \"011357\",\n    \"article\": \"제34조\",\n    \"no\": 34,\n    \"branch\": \"\",\n    \"title\": \"개인정보 유출등의 통지ㆍ신고\",\n    \"excerpt\": \"제34조(개인정보 유출등의 통지ㆍ신고)① 개인정보처리자는 개인정보가 유출등이 되었음을 알게 되었을 때에는 지체 없이 해당 정보주체에게 다음 각 호의 사항을 알려야 한다. 다만, 정보주체의 연락처를 알 수 없는 경우 등 정당한 사유가 있는 경우에는 대통령령으로 정하는 바에 따라 통지를 갈음하는 조치를 취할 수 있다. <개정 2023.3.14, 2026.3.10>1. 유출등이 된 개인정보의 항목2. 유출등이 된 시점과 그 경위3. 유출등으로 인하여 발생할 수 있는 피해를 최소화하기 위하여 정보주체가 할 수 있는 방법 등에 관한 구체적인 정보4. 개인정보처리자의 대응조치 및 피해 구제절차5. 정보주체에게 피해가 발생한 경우 신고 등을 접수할 수 있는 담당부서 및 연락처6. 개인정보 유출등으로 인한 제39조에 따른 손해배상과 제39조의2에 따른 법정손해배상의 청구 및 제43조에 따른 분쟁조정 등 피해를 입은 정보주체의 법적 권리와 그 행사 방법 등에 관한 정보7. 그 밖에 개인정보가 유출등…\",\n    \"mst\": \"283839\",\n    \"ef_yd\": \"20260911\",\n    \"link\": \"https://www.law.go.kr/법령/개인정보%20보호법/제34조\",\n    \"full\": \"제34조(개인정보 유출등의 통지ㆍ신고)\\n① 개인정보처리자는 개인정보가 유출등이 되었음을 알게 되었을 때에는 지체 없이 해당 정보주체에게 다음 각 호의 사항을 알려야 한다. 다만, 정보주체의 연락처를 알 수 없는 경우 등 정당한 사유가 있는 경우에는 대통령령으로 정하는 바에 따라 통지를 갈음하는 조치를 취할 수 있다. <개정 2023.3.14, 2026.3.10>\\n1. 유출등이 된 개인정보의 항목\\n2. 유출등이 된 시점과 그 경위\\n3. 유출등으로 인하여 발생할 수 있는 피해를 최소화하기 위하여 정보주체가 할 수 있는 방법 등에 관한 구체적인 정보\\n4. 개인정보처리자의 대응조치 및 피해 구제절차\\n5. 정보주체에게 피해가 발생한 경우 신고 등을 접수할 수 있는 담당부서 및 연락처\\n6. 개인정보 유출등으로 인한 제39조에 따른 손해배상과 제39조의2에 따른 법정손해배상의 청구 및 제43조에 따른 분쟁조정 등 피해를 입은 정보주체의 법적 권리와 그 행사 방법 등에 관한 정보\\n7. 그 밖에 개인정보가 유출등이 된 정보주체의 보호를 위하여 대통령령으로 정하는 사항\\n② 제1항에도 불구하고 개인정보의 유형, 정보주체에게 미치는 영향 및 유출등의 위험 정도를 고려하여 대통령령으로 정하는 유출등의 가능성이 있음을 알게 되었을 때에는 지체 없이 유출등의 가능성이 있는 모든 정보주체에게 피해를 최소화하기 위한 정보 등 대통령령으로 정하는 사항을 알려야 한다. <신설 2026.3.10>\\n③ 개인정보처리자는 개인정보가 유출등이 된 경우에는 해당 개인정보의 회수ㆍ삭제 등 피해 확산을 방지하기 위한 조치를 포함하여 피해를 최소화하기 위한 대책을 마련하고 필요한 조치를 하여야 한다. <개정 2023.3.14, 2026.3.10>\\n④ 개인정보처리자는 개인정보의 유출등이 있음을 알게 되었을 때에는 개인정보의 유형, 유출등의 경로 및 규모 등을 고려하여 대통령령으로 정하는 바에 따라 제1항 각 호의 사항을 지체 없이 보호위원회 또는 대통령령으로 정하는 전문기관에 신고하여야 한다. 이 경우 보호위원회 또는 대통령령으로 정하는 전문기관은 피해 확산방지, 피해 복구 등을 위한 기술을 지원할 수 있다. <개정 2013.3.23, 2014.11.19, 2017.7.26, 2020.2.4, 2023.3.14, 2026.3.10>\\n⑤ 제1항ㆍ제2항에 따른 통지 및 제4항에 따른 유출등의 신고의 시기, 방법, 절차 등에 필요한 사항은 대통령령으로 정한다. <개정 2023.3.14, 2026.3.10>\\n[제목개정 2023.3.14, 2026.3.10]\",\n    \"paragraphs\": [\n     {\n      \"head\": \"①\",\n      \"text\": \"① 개인정보처리자는 개인정보가 유출등이 되었음을 알게 되었을 때에는 지체 없이 해당 정보주체에게 다음 각 호의 사항을 알려야 한다. 다만, 정보주체의 연락처를 알 수 없는 경우 등 정당한 사유가 있는 경우에는 대통령령으로 정하는 바에 따라 통지를 갈음하는 조치를 취할 수 있다. <개정 2023.3.14, 2026.3.10>\",\n      \"items\": [\n       \"1. 유출등이 된 개인정보의 항목\",\n       \"2. 유출등이 된 시점과 그 경위\",\n       \"3. 유출등으로 인하여 발생할 수 있는 피해를 최소화하기 위하여 정보주체가 할 수 있는 방법 등에 관한 구체적인 정보\",\n       \"4. 개인정보처리자의 대응조치 및 피해 구제절차\",\n       \"5. 정보주체에게 피해가 발생한 경우 신고 등을 접수할 수 있는 담당부서 및 연락처\",\n       \"6. 개인정보 유출등으로 인한 제39조에 따른 손해배상과 제39조의2에 따른 법정손해배상의 청구 및 제43조에 따른 분쟁조정 등 피해를 입은 정보주체의 법적 권리와 그 행사 방법 등에 관한 정보\",\n       \"7. 그 밖에 개인정보가 유출등이 된 정보주체의 보호를 위하여 대통령령으로 정하는 사항\"\n      ]\n     },\n     {\n      \"head\": \"②\",\n      \"text\": \"② 제1항에도 불구하고 개인정보의 유형, 정보주체에게 미치는 영향 및 유출등의 위험 정도를 고려하여 대통령령으로 정하는 유출등의 가능성이 있음을 알게 되었을 때에는 지체 없이 유출등의 가능성이 있는 모든 정보주체에게 피해를 최소화하기 위한 정보 등 대통령령으로 정하는 사항을 알려야 한다. <신설 2026.3.10>\",\n      \"items\": []\n     },\n     {\n      \"head\": \"③\",\n      \"text\": \"③ 개인정보처리자는 개인정보가 유출등이 된 경우에는 해당 개인정보의 회수ㆍ삭제 등 피해 확산을 방지하기 위한 조치를 포함하여 피해를 최소화하기 위한 대책을 마련하고 필요한 조치를 하여야 한다. <개정 2023.3.14, 2026.3.10>\",\n      \"items\": []\n     },\n     {\n      \"head\": \"④\",\n      \"text\": \"④ 개인정보처리자는 개인정보의 유출등이 있음을 알게 되었을 때에는 개인정보의 유형, 유출등의 경로 및 규모 등을 고려하여 대통령령으로 정하는 바에 따라 제1항 각 호의 사항을 지체 없이 보호위원회 또는 대통령령으로 정하는 전문기관에 신고하여야 한다. 이 경우 보호위원회 또는 대통령령으로 정하는 전문기관은 피해 확산방지, 피해 복구 등을 위한 기술을 지원할 수 있다. <개정 2013.3.23, 2014.11.19, 2017.7.26, 2020.2.4, 2023.3.14, 2026.3.10>\",\n      \"items\": []\n     },\n     {\n      \"head\": \"⑤\",\n      \"text\": \"⑤ 제1항ㆍ제2항에 따른 통지 및 제4항에 따른 유출등의 신고의 시기, 방법, 절차 등에 필요한 사항은 대통령령으로 정한다. <개정 2023.3.14, 2026.3.10>\",\n      \"items\": []\n     }\n    ],\n    \"article_ef_yd\": \"20260911\"\n   },\n   {\n    \"law\": \"개인정보 보호법\",\n    \"law_id\": \"011357\",\n    \"article\": \"제39조\",\n    \"no\": 39,\n    \"branch\": \"\",\n    \"title\": \"손해배상책임\",\n    \"excerpt\": \"제39조(손해배상책임)① 정보주체는 개인정보처리자가 이 법을 위반한 행위로 손해를 입으면 개인정보처리자에게 손해배상을 청구할 수 있다. 이 경우 그 개인정보처리자는 고의 또는 과실이 없음을 입증하지 아니하면 책임을 면할 수 없다.② 삭제 <2015.7.24>③ 개인정보처리자의 고의 또는 중대한 과실로 인하여 개인정보가 유출등이 된 경우로서 정보주체에게 손해가 발생한 때에는 법원은 그 손해액의 5배를 넘지 아니하는 범위에서 손해배상액을 정할 수 있다. 다만, 개인정보처리자가 고의 또는 중대한 과실이 없음을 증명한 경우에는 그러하지 아니하다. <신설 2015.7.24, 2023.3.14, 2026.3.10>④ 법원은 제3항의 배상액을 정할 때에는 다음 각 호의 사항을 고려하여야 한다. <신설 2015.7.24>1. 고의 또는 손해 발생의 우려를 인식한 정도2. 위반행위로 인하여 입은 피해 규모3. 위법행위로 인하여 개인정보처리자가 취득한 경제적 이익4. 위반행위에 따른 벌금 및 과징금5…\",\n    \"mst\": \"283839\",\n    \"ef_yd\": \"20260911\",\n    \"link\": \"https://www.law.go.kr/법령/개인정보%20보호법/제39조\",\n    \"full\": \"제39조(손해배상책임)\\n① 정보주체는 개인정보처리자가 이 법을 위반한 행위로 손해를 입으면 개인정보처리자에게 손해배상을 청구할 수 있다. 이 경우 그 개인정보처리자는 고의 또는 과실이 없음을 입증하지 아니하면 책임을 면할 수 없다.\\n② 삭제 <2015.7.24>\\n③ 개인정보처리자의 고의 또는 중대한 과실로 인하여 개인정보가 유출등이 된 경우로서 정보주체에게 손해가 발생한 때에는 법원은 그 손해액의 5배를 넘지 아니하는 범위에서 손해배상액을 정할 수 있다. 다만, 개인정보처리자가 고의 또는 중대한 과실이 없음을 증명한 경우에는 그러하지 아니하다. <신설 2015.7.24, 2023.3.14, 2026.3.10>\\n④ 법원은 제3항의 배상액을 정할 때에는 다음 각 호의 사항을 고려하여야 한다. <신설 2015.7.24>\\n1. 고의 또는 손해 발생의 우려를 인식한 정도\\n2. 위반행위로 인하여 입은 피해 규모\\n3. 위법행위로 인하여 개인정보처리자가 취득한 경제적 이익\\n4. 위반행위에 따른 벌금 및 과징금\\n5. 위반행위의 기간ㆍ횟수 등\\n6. 개인정보처리자의 재산상태\\n7. 개인정보처리자가 정보주체의 개인정보 분실ㆍ도난ㆍ유출 후 해당 개인정보를 회수하기 위하여 노력한 정도\\n8. 개인정보처리자가 정보주체의 피해구제를 위하여 노력한 정도\",\n    \"paragraphs\": [\n     {\n      \"head\": \"①\",\n      \"text\": \"① 정보주체는 개인정보처리자가 이 법을 위반한 행위로 손해를 입으면 개인정보처리자에게 손해배상을 청구할 수 있다. 이 경우 그 개인정보처리자는 고의 또는 과실이 없음을 입증하지 아니하면 책임을 면할 수 없다.\",\n      \"items\": []\n     },\n     {\n      \"head\": \"②\",\n      \"text\": \"② 삭제 <2015.7.24>\",\n      \"items\": []\n     },\n     {\n      \"head\": \"③\",\n      \"text\": \"③ 개인정보처리자의 고의 또는 중대한 과실로 인하여 개인정보가 유출등이 된 경우로서 정보주체에게 손해가 발생한 때에는 법원은 그 손해액의 5배를 넘지 아니하는 범위에서 손해배상액을 정할 수 있다. 다만, 개인정보처리자가 고의 또는 중대한 과실이 없음을 증명한 경우에는 그러하지 아니하다. <신설 2015.7.24, 2023.3.14, 2026.3.10>\",\n      \"items\": []\n     },\n     {\n      \"head\": \"④\",\n      \"text\": \"④ 법원은 제3항의 배상액을 정할 때에는 다음 각 호의 사항을 고려하여야 한다. <신설 2015.7.24>\",\n      \"items\": [\n       \"1. 고의 또는 손해 발생의 우려를 인식한 정도\",\n       \"2. 위반행위로 인하여 입은 피해 규모\",\n       \"3. 위법행위로 인하여 개인정보처리자가 취득한 경제적 이익\",\n       \"4. 위반행위에 따른 벌금 및 과징금\",\n       \"5. 위반행위의 기간ㆍ횟수 등\",\n       \"6. 개인정보처리자의 재산상태\",\n       \"7. 개인정보처리자가 정보주체의 개인정보 분실ㆍ도난ㆍ유출 후 해당 개인정보를 회수하기 위하여 노력한 정도\",\n       \"8. 개인정보처리자가 정보주체의 피해구제를 위하여 노력한 정도\"\n      ]\n     }\n    ],\n    \"article_ef_yd\": \"20260911\"\n   },\n   {\n    \"law\": \"개인정보 보호법 시행령\",\n    \"law_id\": \"011468\",\n    \"article\": \"제40조\",\n    \"no\": 40,\n    \"branch\": \"\",\n    \"title\": \"개인정보 유출 등의 신고\",\n    \"excerpt\": \"제40조(개인정보 유출 등의 신고)① 개인정보처리자는 다음 각 호의 어느 하나에 해당하는 경우로서 개인정보가 유출등이 되었음을 알게 되었을 때에는 72시간 이내에 법 제34조제1항 각 호의 사항을 서면등의 방법으로 보호위원회 또는 같은 조 제4항 전단에 따른 전문기관에 신고해야 한다. 다만, 천재지변이나 그 밖에 부득이한 사유로 인하여 72시간 이내에 신고하기 곤란한 경우에는 해당 사유가 해소된 후 즉시 신고할 수 있으며, 개인정보 유출등의 경로가 확인되어 해당 개인정보를 회수ㆍ삭제하는 등의 조치를 통해 정보주체의 권익 침해 가능성이 현저히 낮아진 경우에는 신고하지 않을 수 있다. <개정 2026.9.10>1. 1천명 이상의 정보주체에 관한 개인정보가 유출등이 된 경우2. 민감정보 또는 고유식별정보가 유출등이 된 경우3. 개인정보처리시스템 또는 개인정보취급자가 개인정보 처리에 이용하는 정보기기에 대한 외부로부터의 불법적인 접근에 의해 개인정보가 유출등이 된 경우② 제1항에도 불구하고…\",\n    \"mst\": \"289537\",\n    \"ef_yd\": \"20260911\",\n    \"link\": \"https://www.law.go.kr/법령/개인정보%20보호법%20시행령/제40조\",\n    \"full\": \"제40조(개인정보 유출 등의 신고)\\n① 개인정보처리자는 다음 각 호의 어느 하나에 해당하는 경우로서 개인정보가 유출등이 되었음을 알게 되었을 때에는 72시간 이내에 법 제34조제1항 각 호의 사항을 서면등의 방법으로 보호위원회 또는 같은 조 제4항 전단에 따른 전문기관에 신고해야 한다. 다만, 천재지변이나 그 밖에 부득이한 사유로 인하여 72시간 이내에 신고하기 곤란한 경우에는 해당 사유가 해소된 후 즉시 신고할 수 있으며, 개인정보 유출등의 경로가 확인되어 해당 개인정보를 회수ㆍ삭제하는 등의 조치를 통해 정보주체의 권익 침해 가능성이 현저히 낮아진 경우에는 신고하지 않을 수 있다. <개정 2026.9.10>\\n1. 1천명 이상의 정보주체에 관한 개인정보가 유출등이 된 경우\\n2. 민감정보 또는 고유식별정보가 유출등이 된 경우\\n3. 개인정보처리시스템 또는 개인정보취급자가 개인정보 처리에 이용하는 정보기기에 대한 외부로부터의 불법적인 접근에 의해 개인정보가 유출등이 된 경우\\n② 제1항에도 불구하고 개인정보처리자는 제1항에 따른 신고를 하려는 경우로서 법 제34조제1항제1호 또는 제2호의 사항에 관한 구체적인 내용을 확인하지 못한 경우에는 개인정보가 유출등이 된 사실, 그때까지 확인된 내용 및 같은 항 제3호부터 제5호까지의 사항을 서면등의 방법으로 우선 신고해야 하며, 추가로 확인되는 내용에 대해서는 확인되는 즉시 신고해야 한다.\\n③ 법 제34조제3항 전단 및 후단에서 \\\"대통령령으로 정하는 전문기관\\\"이란 각각 한국인터넷진흥원을 말한다.\\n[전문개정 2023.9.12][제39조에서 이동, 종전 제40조는 제39조로 이동 <2023.9.12>]\",\n    \"paragraphs\": [\n     {\n      \"head\": \"①\",\n      \"text\": \"① 개인정보처리자는 다음 각 호의 어느 하나에 해당하는 경우로서 개인정보가 유출등이 되었음을 알게 되었을 때에는 72시간 이내에 법 제34조제1항 각 호의 사항을 서면등의 방법으로 보호위원회 또는 같은 조 제4항 전단에 따른 전문기관에 신고해야 한다. 다만, 천재지변이나 그 밖에 부득이한 사유로 인하여 72시간 이내에 신고하기 곤란한 경우에는 해당 사유가 해소된 후 즉시 신고할 수 있으며, 개인정보 유출등의 경로가 확인되어 해당 개인정보를 회수ㆍ삭제하는 등의 조치를 통해 정보주체의 권익 침해 가능성이 현저히 낮아진 경우에는 신고하지 않을 수 있다. <개정 2026.9.10>\",\n      \"items\": [\n       \"1. 1천명 이상의 정보주체에 관한 개인정보가 유출등이 된 경우\",\n       \"2. 민감정보 또는 고유식별정보가 유출등이 된 경우\",\n       \"3. 개인정보처리시스템 또는 개인정보취급자가 개인정보 처리에 이용하는 정보기기에 대한 외부로부터의 불법적인 접근에 의해 개인정보가 유출등이 된 경우\"\n      ]\n     },\n     {\n      \"head\": \"②\",\n      \"text\": \"② 제1항에도 불구하고 개인정보처리자는 제1항에 따른 신고를 하려는 경우로서 법 제34조제1항제1호 또는 제2호의 사항에 관한 구체적인 내용을 확인하지 못한 경우에는 개인정보가 유출등이 된 사실, 그때까지 확인된 내용 및 같은 항 제3호부터 제5호까지의 사항을 서면등의 방법으로 우선 신고해야 하며, 추가로 확인되는 내용에 대해서는 확인되는 즉시 신고해야 한다.\",\n      \"items\": []\n     },\n     {\n      \"head\": \"③\",\n      \"text\": \"③ 법 제34조제3항 전단 및 후단에서 \\\"대통령령으로 정하는 전문기관\\\"이란 각각 한국인터넷진흥원을 말한다.\",\n      \"items\": []\n     }\n    ],\n    \"article_ef_yd\": \"20261110\"\n   },\n   {\n    \"law\": \"개인정보 보호법 시행령\",\n    \"law_id\": \"011468\",\n    \"article\": \"제39조\",\n    \"no\": 39,\n    \"branch\": \"\",\n    \"title\": \"개인정보 유출 등의 통지\",\n    \"excerpt\": \"제39조(개인정보 유출 등의 통지)① 개인정보처리자는 개인정보가 유출등이 되었음을 알게 되었을 때에는 서면등의 방법으로 72시간 이내에 법 제34조제1항 각 호의 사항을 정보주체에게 알려야 한다. 다만, 다음 각 호의 어느 하나에 해당하는 경우에는 해당 사유가 해소된 후 즉시 정보주체에게 알릴 수 있다. <개정 2026.9.10>1. 유출등이 된 개인정보의 확산 및 추가 유출등을 방지하기 위하여 접속경로의 차단, 취약점 점검ㆍ보완, 유출등이 된 개인정보의 회수ㆍ삭제 등 긴급한 조치가 필요한 경우2. 천재지변이나 그 밖에 부득이한 사유로 인하여 72시간 이내에 통지하기 곤란한 경우② 제1항에도 불구하고 개인정보처리자는 같은 항에 따른 통지를 하려는 경우로서 법 제34조제1항제1호 또는 제2호의 사항에 관한 구체적인 내용을 확인하지 못한 경우에는 개인정보가 유출등이 된 사실, 그 때까지 확인된 내용 및 같은 항 제3호부터 제6호까지의 사항을 서면등의 방법으로 우선 통지해야 하며, 추가로…\",\n    \"mst\": \"289537\",\n    \"ef_yd\": \"20260911\",\n    \"link\": \"https://www.law.go.kr/LSW/lsInfoP.do?lsId=011468\"\n   },\n   {\n    \"law\": \"개인정보 보호법 시행령\",\n    \"law_id\": \"011468\",\n    \"article\": \"제39조의2\",\n    \"no\": 39,\n    \"branch\": \"2\",\n    \"title\": \"개인정보 유출등의 가능성 통지 대상\",\n    \"excerpt\": \"제39조의2(개인정보 유출등의 가능성 통지 대상)① 법 제34조제2항에서 \\\"대통령령으로 정하는 유출등의 가능성이 있음을 알게 되었을 때\\\"란 다음 각 호의 구분에 따른 때를 말한다.1. 개인정보처리시스템 또는 개인정보취급자가 개인정보 처리에 이용하는 정보기기에 대한 불법적인 접근이 발생하여 개인정보 유출등이 의심되는 정황이 있으나 그 개인정보의 정보주체를 특정하기 곤란한 경우: 해당 불법적인 접근을 알게 된 때2. 개인정보처리자가 처리하는 개인정보가 법, 이 영 또는 개인정보 보호에 관한 다른 법령을 위반하여 제3자에 의해 거래되는 등 일부 개인정보가 유출등이 된 사실이 확인된 경우로서 다른 정보주체에 관한 개인정보도 유출등이 되었을 수 있다고 인정되는 경우: 해당 사실을 알게 된 때② 법 제34조제2항에서 \\\"피해를 최소화하기 위한 정보 등 대통령령으로 정하는 사항\\\"이란 다음 각 호의 사항을 말한다.1. 유출등의 가능성이 있는 개인정보의 항목2. 유출등이 있었을 것으로 의심 또는 인정…\",\n    \"mst\": \"289537\",\n    \"ef_yd\": \"20260911\",\n    \"link\": \"https://www.law.go.kr/LSW/lsInfoP.do?lsId=011468\"\n   },\n   {\n    \"law\": \"개인정보 보호법 시행령\",\n    \"law_id\": \"011468\",\n    \"article\": \"제39조의3\",\n    \"no\": 39,\n    \"branch\": \"3\",\n    \"title\": \"개인정보 유출등의 가능성 통지 시기ㆍ방법 등\",\n    \"excerpt\": \"제39조의3(개인정보 유출등의 가능성 통지 시기ㆍ방법 등)① 개인정보처리자는 법 제34조제2항에 따라 제39조의2제2항 각 호의 사항을 통지하려는 경우 같은 조 제1항 각 호의 구분에 따른 때부터 72시간 이내에 서면등의 방법으로 통지해야 한다. 다만, 천재지변이나 그 밖에 부득이한 사유로 기한 내에 통지하기 곤란한 경우에는 해당 사유가 해소된 후 즉시 통지해야 한다.② 개인정보처리자는 제1항에 따른 기한 내에 개인정보가 실제로 유출등이 된 사실을 확인한 경우에는 법 제34조제2항에 따른 통지에 갈음하여 같은 조 제1항에 따른 통지를 해야 한다.③ 법 제34조제2항에 따른 통지를 한 개인정보처리자는 개인정보가 실제로 유출등이 되지 않은 사실을 확인한 경우 즉시 정보주체에게 그 사실을 통지해야 한다.④ 개인정보처리자는 법 제34조제2항 또는 이 조 제3항에 따른 통지의 대상인 정보주체의 연락처를 알 수 없는 경우 등 정당한 사유가 있는 경우에는 개인정보 유출등의 가능성(제39조의2제2…\",\n    \"mst\": \"289537\",\n    \"ef_yd\": \"20260911\",\n    \"link\": \"https://www.law.go.kr/LSW/lsInfoP.do?lsId=011468\"\n   }\n  ],\n  \"penalties\": {\n   \"law\": \"개인정보 보호법\",\n   \"items\": [\n    {\n     \"article\": \"제64조의2(과징금의 부과)\",\n     \"preview\": \"제64조의2(과징금의 부과)\\n① 보호위원회는 다음 각 호의 어느 하나에 해당하는 경우에는 해당 개인정보처리자에게 전체 매출액의 100분의 3을 초과하지 아니하는 범위에서 과징금을 부과할 수 있다. 다만, 매출액이 없거나 매출액의 산정이 곤란한 경우로서 대통령령으로 정하는 경우에는 20억원을 초과하지 아니하는 범위에서 과징금을 부과할 수 있다. <개정 2026.3.10>\\n1. 제15조제1항, 제17조제1항, 제18조제1항ㆍ제2항(제26조제8항에 따라 준용되는 경우\",\n     \"text\": \"제64조의2(과징금의 부과)\\n① 보호위원회는 다음 각 호의 어느 하나에 해당하는 경우에는 해당 개인정보처리자에게 전체 매출액의 100분의 3을 초과하지 아니하는 범위에서 과징금을 부과할 수 있다. 다만, 매출액이 없거나 매출액의 산정이 곤란한 경우로서 대통령령으로 정하는 경우에는 20억원을 초과하지 아니하는 범위에서 과징금을 부과할 수 있다. <개정 2026.3.10>\\n1. 제15조제1항, 제17조제1항, 제18조제1항ㆍ제2항(제26조제8항에 따라 준용되는 경우를 포함한다) 또는 제19조를 위반하여 개인정보를 처리한 경우\\n2. 제22조의2제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 법정대리인의 동의를 받지 아니하고 만 14세 미만인 아동의 개인정보를 처리한 경우\\n3. 제23조제1항제1호(제26조제8항에 따라 준용되는 경우를 포함한다)를 위반하여 정보주체의 동의를 받지 아니하고 민감정보를 처리한 경우\\n4. 제24조제1항ㆍ제24조의2제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 고유식별정보 또는 주민등록번호를 처리한 경우\\n5. 제26조제4항에 따른 관리ㆍ감독 또는 교육을 소홀히 하여 수탁자가 이 법의 규정을 위반한 경우\\n6. 제28조의5제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 특정 개인을 알아보기 위한 목적으로 정보를 처리한 경우\\n7. 제28조의8제1항(제26조제8항 및 제28조의11에 따라 준용되는 경우를 포함한다)을 위반하여 개인정보를 국외로 이전한 경우\\n8. 제28조의9제1항(제26조제8항 및 제28조의11에 따라 준용되는 경우를 포함한다)을 위반하여 국외 이전 중지 명령을 따르지 아니한 경우\\n9. 개인정보처리자가 처리하는 개인정보가 유출등이 된 경우. 다만, 개인정보가 유출등이 되지 아니하도록 개인정보처리자가 제29조(제26조제8항에 따라 준용되는 경우를 포함한다)에 따른 안전성 확보에 필요한 조치를 다한 경우에는 그러하지 아니하다.\\n② 제1항에도 불구하고 보호위원회는 다음 각 호의 어느 하나에 해당하는 경우에는 해당 개인정보처리자에게 전체 매출액의 100분의 10을 초과하지 아니하는 범위에서 과징금을 부과할 수 있다. 다만, 매출액이 없거나 매출액의 산정이 곤란한 경우로서 대통령령으로 정하는 경우에는 50억원을 초과하지 아니하는 범위에서 과징금을 부과할 수 있다. <신설 2026.3.10>\\n1. 이 조에 따른 과징금 부과처분을 받은 날부터 3년이 경과하기 전에 제1항 같은 호에 해당하는 위반행위를 한 경우(각각 고의 또는 중대한 과실이 있는 경우로 한정한다)\\n2. 고의 또는 중대한 과실로 제1항 각 호의 어느 하나에 해당하는 위반행위를 하고 정보주체의 피해 규모가 1천만명 이상인 경우\\n3. 제64조제1항에 따른 시정조치 명령에 따르지 아니하여 개인정보처리자가 제1항제9호의 위반행위를 한 경우\\n③ 보호위원회는 제1항 및 제2항에 따른 과징금을 부과하려는 경우 전체 매출액에서 위반행위와 관련이 없는 매출액을 제외한 매출액을 기준으로 과징금을 산정한다. <개정 2026.3.10>\\n④ 보호위원회는 제1항 및 제2항에 따른 과징금을 부과하려는 경우 개인정보처리자가 정당한 사유 없이 매출액 산정자료의 제출을 거부하거나 거짓의 자료를 제출한 경우에는 해당 개인정보처리자의 전체 매출액을 기준으로 산정하되 해당 개인정보처리자 및 비슷한 규모의 개인정보처리자의 개인정보 보유 규모, 재무제표 등 회계자료, 상품ㆍ용역의 가격 등 영업현황 자료에 근거하여 매출액을 추정할 수 있다. <개정 2026.3.10>\\n⑤ 보호위원회는 제1항 및 제2항에 따른 과징금을 부과하는 경우에는 위반행위에 상응하는 비례성과 침해 예방에 대한 효과성이 확보될 수 있도록 다음 각 호의 사항을 고려하여야 한다. <개정 2026.3.10>\\n1. 위반행위의 내용 및 정도\\n2. 위반행위의 기간 및 횟수\\n3. 위반행위로 인하여 취득한 이익의 규모\\n4. 암호화 등 안전성 확보 조치 이행 노력\\n5. 개인정보가 유출등이 된 경우 위반행위와의 관련성 및 유출등의 규모\\n6. 위반행위로 인한 피해의 회복 및 피해 확산 방지 조치의 이행 여부\\n7. 개인정보처리자의 업무 형태 및 규모\\n8. 개인정보처리자가 처리하는 개인정보의 유형과 정보주체에게 미치는 영향\\n9. 위반행위로 인한 정보주체의 피해 규모\\n10. 개인정보 보호 인증, 자율적인 보호 활동 등 개인정보 보호를 위한 노력\\n11. 보호위원회와의 협조 등 위반행위를 시정하기 위한 조치 여부\\n⑥ 보호위원회는 개인정보 보호를 위하여 예산ㆍ인력ㆍ설비ㆍ장치 등을 투자하고 운영하는 등 대통령령으로 정하는 사유가 있는 경우에는 제1항 및 제2항에 따른 과징금을 감경한다. 다만, 개인정보처리자의 고의 또는 중대한 과실로 위반행위를 한 경우는 제외한다. <신설 2026.3.10>\\n⑦ 보호위원회는 다음 각 호의 어느 하나에 해당하는 사유가 있는 경우에는 과징금을 부과하지 아니할 수 있다. <개정 2026.3.10>\\n1. 지급불능ㆍ지급정지 또는 자본잠식 등의 사유로 객관적으로 과징금을 낼 능력이 없다고 인정되는 경우\\n2. 본인의 행위가 위법하지 아니한 것으로 잘못 인식할 만한 정당한 사유가 있는 경우\\n3. 위반행위의 내용ㆍ정도가 경미하거나 산정된 과징금이 소액인 경우\\n4. 그 밖에 정보주체에게 피해가 발생하지 아니하였거나 경미한 경우\",\n     \"targets\": [\n      \"제15조제1항\",\n      \"제17조제1항\",\n      \"제18조제1항\",\n      \"제18조제2항\",\n      \"제19조\",\n      \"제22조의2제1항\",\n      \"제23조제1항제1호\",\n      \"제24조제1항\",\n      \"제24조의2제1항\",\n      \"제28조의5제1항\",\n      \"제28조의8제1항\",\n      \"제28조의9제1항\"\n     ],\n     \"upcoming\": false\n    },\n    {\n     \"article\": \"제69조(벌칙 적용 시의 공무원 의제)\",\n     \"preview\": \"제69조(벌칙 적용 시의 공무원 의제)\\n① 보호위원회의 위원 중 공무원이 아닌 위원 및 공무원이 아닌 직원은 「형법」이나 그 밖의 법률에 따른 벌칙을 적용할 때에는 공무원으로 본다. <신설 2020.2.4>\\n② 보호위원회 또는 관계 중앙행정기관의 장의 권한을 위탁한 업무에 종사하는 관계 기관의 임직원은 「형법」 제129조부터 제132조까지의 규정을 적용할 때에는 공무원으로 본다. <신설 2020.2.4>\",\n     \"text\": \"제69조(벌칙 적용 시의 공무원 의제)\\n① 보호위원회의 위원 중 공무원이 아닌 위원 및 공무원이 아닌 직원은 「형법」이나 그 밖의 법률에 따른 벌칙을 적용할 때에는 공무원으로 본다. <신설 2020.2.4>\\n② 보호위원회 또는 관계 중앙행정기관의 장의 권한을 위탁한 업무에 종사하는 관계 기관의 임직원은 「형법」 제129조부터 제132조까지의 규정을 적용할 때에는 공무원으로 본다. <신설 2020.2.4>\",\n     \"targets\": [],\n     \"upcoming\": false\n    },\n    {\n     \"article\": \"제70조(벌칙)\",\n     \"preview\": \"제70조(벌칙) 다음 각 호의 어느 하나에 해당하는 자는 10년 이하의 징역 또는 1억원 이하의 벌금에 처한다. <개정 2015.7.24>\\n1. 공공기관의 개인정보 처리업무를 방해할 목적으로 공공기관에서 처리하고 있는 개인정보를 변경하거나 말소하여 공공기관의 업무 수행의 중단ㆍ마비 등 심각한 지장을 초래한 자\\n2. 거짓이나 그 밖의 부정한 수단이나 방법으로 다른 사람이 처리하고 있는 개인정보를 취득한 후 이를 영리 또는 부정한 목적으로 제3자에게 제공한 자와 이\",\n     \"text\": \"제70조(벌칙) 다음 각 호의 어느 하나에 해당하는 자는 10년 이하의 징역 또는 1억원 이하의 벌금에 처한다. <개정 2015.7.24>\\n1. 공공기관의 개인정보 처리업무를 방해할 목적으로 공공기관에서 처리하고 있는 개인정보를 변경하거나 말소하여 공공기관의 업무 수행의 중단ㆍ마비 등 심각한 지장을 초래한 자\\n2. 거짓이나 그 밖의 부정한 수단이나 방법으로 다른 사람이 처리하고 있는 개인정보를 취득한 후 이를 영리 또는 부정한 목적으로 제3자에게 제공한 자와 이를 교사ㆍ알선한 자\",\n     \"targets\": [],\n     \"upcoming\": false\n    },\n    {\n     \"article\": \"제71조(벌칙)\",\n     \"preview\": \"제71조(벌칙) 다음 각 호의 어느 하나에 해당하는 자는 5년 이하의 징역 또는 5천만원 이하의 벌금에 처한다. <개정 2016.3.29, 2020.2.4, 2023.3.14>\\n1. 제17조제1항제2호에 해당하지 아니함에도 같은 항 제1호(제26조제8항에 따라 준용되는 경우를 포함한다)를 위반하여 정보주체의 동의를 받지 아니하고 개인정보를 제3자에게 제공한 자 및 그 사정을 알면서도 개인정보를 제공받은 자\\n2. 제18조제1항ㆍ제2항, 제27조제3항 또는 제28조\",\n     \"text\": \"제71조(벌칙) 다음 각 호의 어느 하나에 해당하는 자는 5년 이하의 징역 또는 5천만원 이하의 벌금에 처한다. <개정 2016.3.29, 2020.2.4, 2023.3.14>\\n1. 제17조제1항제2호에 해당하지 아니함에도 같은 항 제1호(제26조제8항에 따라 준용되는 경우를 포함한다)를 위반하여 정보주체의 동의를 받지 아니하고 개인정보를 제3자에게 제공한 자 및 그 사정을 알면서도 개인정보를 제공받은 자\\n2. 제18조제1항ㆍ제2항, 제27조제3항 또는 제28조의2(제26조제8항에 따라 준용되는 경우를 포함한다), 제19조 또는 제26조제5항을 위반하여 개인정보를 이용하거나 제3자에게 제공한 자 및 그 사정을 알면서도 영리 또는 부정한 목적으로 개인정보를 제공받은 자\\n3. 제22조의2제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 법정대리인의 동의를 받지 아니하고 만 14세 미만인 아동의 개인정보를 처리한 자\\n4. 제23조제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 민감정보를 처리한 자\\n5. 제24조제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 고유식별정보를 처리한 자\\n6. 제28조의3제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 보호위원회 또는 관계 중앙행정기관의 장으로부터 전문기관으로 지정받지 아니하고 가명정보를 결합한 자\\n7. 제28조의3제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 전문기관의 장의 승인을 받지 아니하고 결합을 수행한 기관 외부로 결합된 정보를 반출하거나 이를 제3자에게 제공한 자 및 그 사정을 알면서도 영리 또는 부정한 목적으로 결합된 정보를 제공받은 자\\n8. 제28조의5제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 특정 개인을 알아보기 위한 목적으로 가명정보를 처리한 자\\n9. 제59조제2호를 위반하여 업무상 알게 된 개인정보를 누설하거나 권한 없이 다른 사람이 이용하도록 제공한 자 및 그 사정을 알면서도 영리 또는 부정한 목적으로 개인정보를 제공받은 자\\n10. 제59조제3호를 위반하여 다른 사람의 개인정보를 이용, 훼손, 멸실, 변경, 위조 또는 유출한 자\",\n     \"targets\": [\n      \"제17조제1항제1호\",\n      \"제18조제1항\",\n      \"제18조제2항\",\n      \"제27조제3항\",\n      \"제28조의2\",\n      \"제19조\",\n      \"제26조제5항\",\n      \"제22조의2제1항\",\n      \"제23조제1항\",\n      \"제24조제1항\",\n      \"제28조의3제1항\",\n      \"제28조의3제2항\",\n      \"제28조의5제1항\",\n      \"제59조제2호\",\n      \"제59조제3호\"\n     ],\n     \"upcoming\": false\n    },\n    {\n     \"article\": \"제72조(벌칙)\",\n     \"preview\": \"제72조(벌칙) 다음 각 호의 어느 하나에 해당하는 자는 3년 이하의 징역 또는 3천만원 이하의 벌금에 처한다. <개정 2023.3.14>\\n1. 제25조제5항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 고정형 영상정보처리기기의 설치 목적과 다른 목적으로 고정형 영상정보처리기기를 임의로 조작하거나 다른 곳을 비추는 자 또는 녹음기능을 사용한 자\\n2. 제59조제1호를 위반하여 거짓이나 그 밖의 부정한 수단이나 방법으로 개인정보를 취득하거나 개인정보 \",\n     \"text\": \"제72조(벌칙) 다음 각 호의 어느 하나에 해당하는 자는 3년 이하의 징역 또는 3천만원 이하의 벌금에 처한다. <개정 2023.3.14>\\n1. 제25조제5항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 고정형 영상정보처리기기의 설치 목적과 다른 목적으로 고정형 영상정보처리기기를 임의로 조작하거나 다른 곳을 비추는 자 또는 녹음기능을 사용한 자\\n2. 제59조제1호를 위반하여 거짓이나 그 밖의 부정한 수단이나 방법으로 개인정보를 취득하거나 개인정보 처리에 관한 동의를 받는 행위를 한 자 및 그 사정을 알면서도 영리 또는 부정한 목적으로 개인정보를 제공받은 자\\n3. 제60조를 위반하여 직무상 알게 된 비밀을 누설하거나 직무상 목적 외에 이용한 자\",\n     \"targets\": [\n      \"제25조제5항\",\n      \"제59조제1호\",\n      \"제60조\"\n     ],\n     \"upcoming\": false\n    },\n    {\n     \"article\": \"제73조(벌칙)\",\n     \"preview\": \"제73조(벌칙)\\n① 다음 각 호의 어느 하나에 해당하는 자는 2년 이하의 징역 또는 2천만원 이하의 벌금에 처한다.\\n1. 제36조제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 정정ㆍ삭제 등 필요한 조치를 하지 아니하고 개인정보를 계속 이용하거나 이를 제3자에게 제공한 자\\n2. 제37조제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 개인정보의 처리를 정지하지 아니하고 개인정보를 계속 이용하거나 제3자에게 제공한 자\\n3. 국내외\",\n     \"text\": \"제73조(벌칙)\\n① 다음 각 호의 어느 하나에 해당하는 자는 2년 이하의 징역 또는 2천만원 이하의 벌금에 처한다.\\n1. 제36조제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 정정ㆍ삭제 등 필요한 조치를 하지 아니하고 개인정보를 계속 이용하거나 이를 제3자에게 제공한 자\\n2. 제37조제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 개인정보의 처리를 정지하지 아니하고 개인정보를 계속 이용하거나 제3자에게 제공한 자\\n3. 국내외에서 정당한 이유 없이 제39조의4에 따른 비밀유지명령을 위반한 자\\n4. 제63조제1항(제26조제8항에 따라 준용되는 경우를 포함한다)에 따른 자료제출 요구에 대하여 법 위반사항을 은폐 또는 축소할 목적으로 자료제출을 거부하거나 거짓의 자료를 제출한 자\\n5. 제63조제2항(제26조제8항에 따라 준용되는 경우를 포함한다)에 따른 출입ㆍ검사 시 자료의 은닉ㆍ폐기, 접근 거부 또는 위조ㆍ변조 등을 통하여 조사를 거부ㆍ방해 또는 기피한 자\\n② 제1항제3호의 죄는 비밀유지명령을 신청한 자의 고소가 없으면 공소를 제기할 수 없다.\",\n     \"targets\": [\n      \"제36조제2항\",\n      \"제37조제2항\"\n     ],\n     \"upcoming\": false\n    },\n    {\n     \"article\": \"제74조(양벌규정)\",\n     \"preview\": \"제74조(양벌규정)\\n① 법인의 대표자나 법인 또는 개인의 대리인, 사용인, 그 밖의 종업원이 그 법인 또는 개인의 업무에 관하여 제70조에 해당하는 위반행위를 하면 그 행위자를 벌하는 외에 그 법인 또는 개인을 7천만원 이하의 벌금에 처한다. 다만, 법인 또는 개인이 그 위반행위를 방지하기 위하여 해당 업무에 관하여 상당한 주의와 감독을 게을리하지 아니한 경우에는 그러하지 아니하다.\\n② 법인의 대표자나 법인 또는 개인의 대리인, 사용인, 그 밖의 종업원이 그 법\",\n     \"text\": \"제74조(양벌규정)\\n① 법인의 대표자나 법인 또는 개인의 대리인, 사용인, 그 밖의 종업원이 그 법인 또는 개인의 업무에 관하여 제70조에 해당하는 위반행위를 하면 그 행위자를 벌하는 외에 그 법인 또는 개인을 7천만원 이하의 벌금에 처한다. 다만, 법인 또는 개인이 그 위반행위를 방지하기 위하여 해당 업무에 관하여 상당한 주의와 감독을 게을리하지 아니한 경우에는 그러하지 아니하다.\\n② 법인의 대표자나 법인 또는 개인의 대리인, 사용인, 그 밖의 종업원이 그 법인 또는 개인의 업무에 관하여 제71조부터 제73조까지의 어느 하나에 해당하는 위반행위를 하면 그 행위자를 벌하는 외에 그 법인 또는 개인에게도 해당 조문의 벌금형을 과(科)한다. 다만, 법인 또는 개인이 그 위반행위를 방지하기 위하여 해당 업무에 관하여 상당한 주의와 감독을 게을리하지 아니한 경우에는 그러하지 아니하다.\",\n     \"targets\": [],\n     \"upcoming\": false\n    },\n    {\n     \"article\": \"제74조의2(몰수ㆍ추징 등)\",\n     \"preview\": \"제74조의2(몰수ㆍ추징 등) 제70조부터 제73조까지의 어느 하나에 해당하는 죄를 지은 자가 해당 위반행위와 관련하여 취득한 금품이나 그 밖의 이익은 몰수할 수 있으며, 이를 몰수할 수 없을 때에는 그 가액을 추징할 수 있다. 이 경우 몰수 또는 추징은 다른 벌칙에 부가하여 과할 수 있다.\",\n     \"text\": \"제74조의2(몰수ㆍ추징 등) 제70조부터 제73조까지의 어느 하나에 해당하는 죄를 지은 자가 해당 위반행위와 관련하여 취득한 금품이나 그 밖의 이익은 몰수할 수 있으며, 이를 몰수할 수 없을 때에는 그 가액을 추징할 수 있다. 이 경우 몰수 또는 추징은 다른 벌칙에 부가하여 과할 수 있다.\",\n     \"targets\": [],\n     \"upcoming\": false\n    },\n    {\n     \"article\": \"제75조(과태료)\",\n     \"preview\": \"제75조(과태료)\\n① 다음 각 호의 어느 하나에 해당하는 자에게는 5천만원 이하의 과태료를 부과한다.\\n1. 제25조제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 고정형 영상정보처리기기를 설치ㆍ운영한 자\\n2. 제25조의2제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 이동형 영상정보처리기기로 사람 또는 그 사람과 관련된 사물의 영상을 촬영한 자\\n② 다음 각 호의 어느 하나에 해당하는 자에게는 3천만원 이하의 과태료를 부과한다.\",\n     \"text\": \"제75조(과태료)\\n① 다음 각 호의 어느 하나에 해당하는 자에게는 5천만원 이하의 과태료를 부과한다.\\n1. 제25조제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 고정형 영상정보처리기기를 설치ㆍ운영한 자\\n2. 제25조의2제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 이동형 영상정보처리기기로 사람 또는 그 사람과 관련된 사물의 영상을 촬영한 자\\n② 다음 각 호의 어느 하나에 해당하는 자에게는 3천만원 이하의 과태료를 부과한다. <개정 2026.3.10>\\n1. 제16조제3항ㆍ제22조제5항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 재화 또는 서비스의 제공을 거부한 자\\n2. 제20조제1항ㆍ제2항을 위반하여 정보주체에게 같은 조 제1항 각 호의 사실을 알리지 아니한 자\\n3. 제20조의2제1항을 위반하여 개인정보의 이용ㆍ제공 내역이나 이용ㆍ제공 내역을 확인할 수 있는 정보시스템에 접속하는 방법을 통지하지 아니한 자\\n4. 제21조제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 개인정보의 파기 등 필요한 조치를 하지 아니한 자\\n5. 제23조제2항ㆍ제24조제3항ㆍ제25조제6항(제25조의2제4항에 따라 준용되는 경우를 포함한다)ㆍ제28조의4제1항ㆍ제29조(제26조제8항에 따라 준용되는 경우를 포함한다)를 위반하여 안전성 확보에 필요한 조치를 하지 아니한 자\\n6. 제23조제3항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 민감정보의 공개 가능성 및 비공개를 선택하는 방법을 알리지 아니한 자\\n7. 제24조의2제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 주민등록번호를 처리한 자\\n8. 제24조의2제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 암호화 조치를 하지 아니한 자\\n9. 제24조의2제3항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 정보주체가 주민등록번호를 사용하지 아니할 수 있는 방법을 제공하지 아니한 자\\n10. 제25조제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 고정형 영상정보처리기기를 설치ㆍ운영한 자\\n11. 제25조의2제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 사람 또는 그 사람과 관련된 사물의 영상을 촬영한 자\\n12. 제26조제3항을 위반하여 정보주체에게 알려야 할 사항을 알리지 아니한 자\\n13. 제28조의5제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 개인을 알아볼 수 있는 정보가 생성되었음에도 이용을 중지하지 아니하거나 이를 회수ㆍ파기하지 아니한 자\\n14. 제28조의8제4항(제26조제8항 및 제28조의11에 따라 준용되는 경우를 포함한다)을 위반하여 보호조치를 하지 아니한 자\\n14의2. 제31조제1항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 개인정보 보호책임자를 지정하지 아니하거나 제31조제10항(제26조제8항에 따라 준용되는 경우를 포함한다)에 따른 개인정보 보호책임자의 자격요건을 갖추지 아니한 자를 개인정보 보호책임자로 지정한 자\\n14의3. 제31조제3항제1호(제26조제8항에 따라 준용되는 경우를 포함한다)를 위반하여 개인정보 보호책임자를 지정하거나 그 지정을 변경 또는 해제할 때에 이사회의 의결을 거치지 아니한 자\\n14의4. 제31조제3항제2호(제26조제8항에 따라 준용되는 경우를 포함한다)를 위반하여 개인정보 보호책임자의 지정ㆍ변경 또는 해제에 관한 사항을 신고하지 아니한 자\\n15. 제32조의2제6항을 위반하여 인증을 받지 아니하였음에도 거짓으로 인증의 내용을 표시하거나 홍보한 자\\n16. 제33조제1항을 위반하여 영향평가를 하지 아니하거나 그 결과를 보호위원회에 제출하지 아니한 자\\n17. 제34조제1항 또는 같은 조 제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 정보주체에게 제34조제1항 각 호의 사항 또는 같은 조 제2항의 피해를 최소화하기 위한 정보 등의 사항을 알리지 아니한 자\\n18. 제34조제4항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 보호위원회 또는 대통령령으로 정하는 전문기관에 신고하지 아니한 자\\n19. 제35조제3항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 열람을 제한하거나 거절한 자\\n20. 제35조의3제1항에 따른 지정을 받지 아니하고 같은 항 제2호의 업무를 수행한 자\\n21. 제35조의3제3항을 위반한 자\\n22. 제36조제2항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 정정ㆍ삭제 등 필요한 조치를 하지 아니한 자\\n23. 제37조제3항 또는 제5항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 파기 등 필요한 조치를 하지 아니한 자\\n24. 제37조의2제3항(제26조제8항에 따라 준용되는 경우를 포함한다)을 위반하여 정당한 사유 없이 정보주체의 요구에 따르지 아니한 자\\n25. 제63조제1항(제26조제8항에 따라 준용되는 경우를 포함한다)에 따른 관계 물품ㆍ서류 등 자료를 제출하지 아니하거나 거짓으로 제출한 자\\n26. 제63조제2항(제26조제8항에 따라 준용되는 경우를 포함한다)에 따른 출입ㆍ검사를 거부ㆍ방해 또는 기피한 자\\n27. 제64조제1항에 따른 시정조치 명령에 따르지 아니한 자\\n③ 다음 각 호의 어느 하나에 해당하는 자에게는 2천만원 이하의 과\",\n     \"targets\": [\n      \"제25조제2항\",\n      \"제25조의2제2항\",\n      \"제16조제3항\",\n      \"제22조제5항\",\n      \"제20조제1항\",\n      \"제20조제2항\",\n      \"제20조의2제1항\",\n      \"제21조제1항\",\n      \"제23조제2항\",\n      \"제24조제3항\",\n      \"제25조제6항\",\n      \"제28조의4제1항\",\n      \"제29조\",\n      \"제23조제3항\",\n      \"제24조의2제1항\",\n      \"제24조의2제2항\",\n      \"제24조의2제3항\",\n      \"제25조제1항\",\n      \"제25조의2제1항\",\n      \"제26조제3항\",\n      \"제28조의5제2항\",\n      \"제28조의8제4항\",\n      \"제31조제1항\",\n      \"제31조제3항제1호\",\n      \"제31조제3항제2호\",\n      \"제32조의2제6항\",\n      \"제33조제1항\",\n      \"제34조제1항\",\n      \"제34조제2항\",\n      \"제34조제4항\",\n      \"제35조제3항\",\n      \"제35조의3제3항\",\n      \"제36조제2항\",\n      \"제37조제3항\",\n      \"제37조제5항\",\n      \"제37조의2제3항\",\n      \"제26조제6항\",\n      \"제31조의2제1항\",\n      \"제31조의2제2항\",\n      \"제31조의2제3항\",\n      \"제11조의2제2항\",\n      \"제21조제3항\",\n      \"제22조제1항\",\n      \"제22조제2항\",\n      \"제22조제3항\",\n      \"제26조제1항\",\n      \"제26조제2항\",\n      \"제27조제1항\",\n      \"제27조제2항\",\n      \"제28조의4제3항\",\n      \"제30조제1항\",\n      \"제30조제2항\",\n      \"제31조의2제4항\",\n      \"제35조제4항\",\n      \"제36조제4항\",\n      \"제37조제4항\"\n     ],\n     \"upcoming\": true\n    },\n    {\n     \"article\": \"제76조(과태료에 관한 규정 적용의 특례)\",\n     \"preview\": \"제76조(과태료에 관한 규정 적용의 특례) 제75조의 과태료에 관한 규정을 적용할 때 제64조의2에 따라 과징금을 부과한 행위에 대하여는 과태료를 부과할 수 없다. <개정 2023.3.14>\",\n     \"text\": \"제76조(과태료에 관한 규정 적용의 특례) 제75조의 과태료에 관한 규정을 적용할 때 제64조의2에 따라 과징금을 부과한 행위에 대하여는 과태료를 부과할 수 없다. <개정 2023.3.14>\",\n     \"targets\": [],\n     \"upcoming\": false\n    }\n   ],\n   \"forms\": [\n    {\n     \"name\": \"별표 1의5\",\n     \"title\": \"과징금의 산정기준과 산정절차(제60조의2제7항 관련)\",\n     \"law\": \"개인정보 보호법 시행령\",\n     \"pdf\": \"https://www.law.go.kr/LSW/flDownload.do?flSeq=171183047\",\n     \"hwp\": \"https://www.law.go.kr/LSW/flDownload.do?flSeq=171183045\"\n    },\n    {\n     \"name\": \"별표 2\",\n     \"title\": \"과태료의 부과기준(제63조 관련)\",\n     \"law\": \"개인정보 보호법 시행령\",\n     \"pdf\": \"https://www.law.go.kr/LSW/flDownload.do?flSeq=171183057\",\n     \"hwp\": \"https://www.law.go.kr/LSW/flDownload.do?flSeq=171183055\"\n    }\n   ],\n   \"upcoming_changes\": [\n    {\n     \"article\": \"제75조(과태료)\",\n     \"kind\": \"개정\"\n    }\n   ],\n   \"upcoming_list\": [\n    {\n     \"시행일자\": \"20270309\",\n     \"공포일자\": \"20260908\",\n     \"공포번호\": \"21910\",\n     \"제개정구분\": \"일부개정\",\n     \"mst\": \"289415\",\n     \"ef_yd\": \"20270309\"\n    },\n    {\n     \"시행일자\": \"20270701\",\n     \"공포일자\": \"20260310\",\n     \"공포번호\": \"21445\",\n     \"제개정구분\": \"일부개정\",\n     \"mst\": \"283839\",\n     \"ef_yd\": \"20270701\"\n    }\n   ],\n   \"duty_map\": {\n    \"제11조의2\": [\n     \"제75조\"\n    ],\n    \"제15조\": [\n     \"제64조의2\"\n    ],\n    \"제16조\": [\n     \"제75조\"\n    ],\n    \"제17조\": [\n     \"제64조의2\",\n     \"제71조\"\n    ],\n    \"제18조\": [\n     \"제64조의2\",\n     \"제71조\"\n    ],\n    \"제19조\": [\n     \"제64조의2\",\n     \"제71조\"\n    ],\n    \"제20조\": [\n     \"제75조\"\n    ],\n    \"제20조의2\": [\n     \"제75조\"\n    ],\n    \"제21조\": [\n     \"제75조\"\n    ],\n    \"제22조\": [\n     \"제75조\"\n    ],\n    \"제22조의2\": [\n     \"제64조의2\",\n     \"제71조\"\n    ],\n    \"제23조\": [\n     \"제64조의2\",\n     \"제71조\",\n     \"제75조\"\n    ],\n    \"제24조\": [\n     \"제64조의2\",\n     \"제71조\",\n     \"제75조\"\n    ],\n    \"제24조의2\": [\n     \"제64조의2\",\n     \"제75조\"\n    ],\n    \"제25조\": [\n     \"제72조\",\n     \"제75조\"\n    ],\n    \"제25조의2\": [\n     \"제75조\"\n    ],\n    \"제26조\": [\n     \"제71조\",\n     \"제75조\"\n    ],\n    \"제27조\": [\n     \"제71조\",\n     \"제75조\"\n    ],\n    \"제28조의2\": [\n     \"제71조\"\n    ],\n    \"제28조의3\": [\n     \"제71조\"\n    ],\n    \"제28조의4\": [\n     \"제75조\"\n    ],\n    \"제28조의5\": [\n     \"제64조의2\",\n     \"제71조\",\n     \"제75조\"\n    ],\n    \"제28조의8\": [\n     \"제64조의2\",\n     \"제75조\"\n    ],\n    \"제28조의9\": [\n     \"제64조의2\"\n    ],\n    \"제29조\": [\n     \"제75조\"\n    ],\n    \"제30조\": [\n     \"제75조\"\n    ],\n    \"제31조\": [\n     \"제75조\"\n    ],\n    \"제31조의2\": [\n     \"제75조\"\n    ],\n    \"제32조의2\": [\n     \"제75조\"\n    ],\n    \"제33조\": [\n     \"제75조\"\n    ],\n    \"제34조\": [\n     \"제75조\"\n    ],\n    \"제35조\": [\n     \"제75조\"\n    ],\n    \"제35조의3\": [\n     \"제75조\"\n    ],\n    \"제36조\": [\n     \"제73조\",\n     \"제75조\"\n    ],\n    \"제37조\": [\n     \"제73조\",\n     \"제75조\"\n    ],\n    \"제37조의2\": [\n     \"제75조\"\n    ],\n    \"제59조\": [\n     \"제71조\",\n     \"제72조\"\n    ],\n    \"제60조\": [\n     \"제72조\"\n    ]\n   },\n   \"link\": \"https://www.law.go.kr/LSW/lsInfoP.do?lsiSeq=283839&efYd=20260911\"\n  },\n  \"precedents\": [\n   {\n    \"id\": \"625219\",\n    \"case_no\": \"2025도15967\",\n    \"name\": \"산업기술의유출방지및보호에관한법률위반·부정경쟁방지및영업비밀보호에관한법률위반(영업비밀누설등)·업무상배임·부정경쟁방지및영업비밀보호에관한법률위반(영업비밀국외누설등)\",\n    \"court\": \"대법원\",\n    \"date\": \"20260514\",\n    \"kind\": \"형사\",\n    \"type\": \"판결\",\n    \"link\": \"https://www.law.go.kr/LSW/precInfoP.do?precSeq=625219\"\n   },\n   {\n    \"id\": \"624065\",\n    \"case_no\": \"2026노212\",\n    \"name\": \"특수공무집행방해, 허위공문서작성, 허위작성공문서행사, 대통령기록물관리에관한법률위반, 공용서류손상, 직권남용권리행사방해, 대통령등의경호에관한법률위반교사, 범인도피교사\",\n    \"court\": \"서울고등법원\",\n    \"date\": \"20260429\",\n    \"kind\": \"형사\",\n    \"type\": \"판결\",\n    \"link\": \"https://www.law.go.kr/LSW/precInfoP.do?precSeq=624065\"\n   },\n   {\n    \"id\": \"619455\",\n    \"case_no\": \"2026도477\",\n    \"name\": \"도박공간개설·개인정보보호법위반\",\n    \"court\": \"대법원\",\n    \"date\": \"20260416\",\n    \"kind\": \"형사\",\n    \"type\": \"판결\",\n    \"link\": \"https://www.law.go.kr/LSW/precInfoP.do?precSeq=619455\"\n   },\n   {\n    \"id\": \"620461\",\n    \"case_no\": \"2025가단108876\",\n    \"name\": \"약정금\",\n    \"court\": \"서울중앙지방법원\",\n    \"date\": \"20260408\",\n    \"kind\": \"민사\",\n    \"type\": \"판결 : 항소\",\n    \"link\": \"https://www.law.go.kr/LSW/precInfoP.do?precSeq=620461\"\n   }\n  ],\n  \"precedent_query\": \"개인정보 유출\",\n  \"maps\": [\n   {\n    \"name\": \"개인정보 보호법\",\n    \"kind\": \"법률\",\n    \"law_id\": \"011357\",\n    \"mst\": \"283839\",\n    \"ef_yd\": \"20260911\",\n    \"ministry\": \"개인정보보호위원회\",\n    \"phone\": \"02-2100-3043\",\n    \"children\": [\n     {\n      \"name\": \"개인정보 보호법 시행령\",\n      \"kind\": \"대통령령\",\n      \"law_id\": \"011468\",\n      \"mst\": \"291731\",\n      \"ef_yd\": \"20261110\",\n      \"admin_rules\": [\n       \"(개인정보보호위원회) 개인정보 보호 자율규제단체 지정 및 운영 등에 관한 규정 (고시, 시행 20250528)\",\n       \"가명정보의 결합 및 반출 등에 관한 고시 (고시, 시행 20250909)\",\n       \"가스 분야 개인정보 전송에 관한 고시 (고시, 시행 20260601)\",\n       \"개인정보 국외 이전 운영 등에 관한 규정 (고시, 시행 20231016)\",\n       \"개인정보 보호 법규 위반에 대한 징계권고 기준 (고시, 시행 20260911)\"\n      ],\n      \"admin_rule_count\": 19,\n      \"ordinance\": {\n       \"count\": 166,\n       \"titles\": [\n        \"개인정보 보호 조례 57건\",\n        \"개인정보 보호에 관한 조례 57건\",\n        \"수수료 징수 조례 35건\",\n        \"제증명 등 수수료 징수 조례 12건\"\n       ]\n      }\n     },\n     {\n      \"name\": \"개인정보 보호위원회 직제\",\n      \"kind\": \"대통령령\",\n      \"law_id\": \"013821\",\n      \"mst\": \"289123\",\n      \"ef_yd\": \"20260828\",\n      \"children\": [\n       {\n        \"name\": \"개인정보 보호위원회 직제 시행규칙\",\n        \"kind\": \"총리령\",\n        \"law_id\": \"013827\",\n        \"mst\": \"292309\",\n        \"ef_yd\": \"20261126\"\n       }\n      ]\n     },\n     {\n      \"name\": \"개인정보 단체소송규칙\",\n      \"kind\": \"대법원규칙\",\n      \"law_id\": \"011467\",\n      \"mst\": \"117412\",\n      \"ef_yd\": \"20110930\"\n     },\n     {\n      \"name\": \"법원 개인정보 보호에 관한 규칙\",\n      \"kind\": \"대법원규칙\",\n      \"law_id\": \"011489\",\n      \"mst\": \"288427\",\n      \"ef_yd\": \"20260911\"\n     },\n     {\n      \"name\": \"헌법재판소 개인정보 보호 규칙\",\n      \"kind\": \"헌법재판소규칙\",\n      \"law_id\": \"011654\",\n      \"mst\": \"255265\",\n      \"ef_yd\": \"20231005\"\n     },\n     {\n      \"name\": \"선거관리위원회 개인정보 보호에 관한 규칙\",\n      \"kind\": \"선거관리위원회규칙\",\n      \"law_id\": \"011704\",\n      \"mst\": \"259323\",\n      \"ef_yd\": \"20240315\"\n     }\n    ],\n    \"admin_rules\": [\n     \"개인정보 보호위원회 운영규칙 (규칙, 시행 20250421)\",\n     \"개인정보보호위원회 개인정보보호지침 (훈령, 시행 20240430)\",\n     \"고용노동부 개인정보 보호지침 (훈령, 시행 20240422)\",\n     \"과학기술정보통신부 개인정보보호지침 (훈령, 시행 20250207)\",\n     \"관세청 개인정보 보호에 관한 훈령 (훈령, 시행 20260126)\",\n     \"교육부 개인정보 보호지침 (훈령, 시행 20240207)\",\n     \"국가보훈부 개인정보 보호지침 (훈령, 시행 20260701)\",\n     \"국무조정실 및 국무총리비서실 개인정보 보호지침 (훈령, 시행 20230101)\"\n    ],\n    \"admin_rule_count\": 51,\n    \"upcoming\": [\n     {\n      \"ef_yd\": \"20270309\",\n      \"pub_yd\": \"20260908\",\n      \"pub_no\": \"21910\",\n      \"rev\": \"일부개정\",\n      \"mst\": \"289415\"\n     },\n     {\n      \"ef_yd\": \"20270701\",\n      \"pub_yd\": \"20260310\",\n      \"pub_no\": \"21445\",\n      \"rev\": \"일부개정\",\n      \"mst\": \"283839\"\n     }\n    ],\n    \"upcoming_target\": {\n     \"ef_yd\": \"20270309\",\n     \"rev\": \"일부개정\"\n    },\n    \"upcoming_changes\": [\n     {\n      \"kind\": \"개정\",\n      \"article\": \"제2조(정의)\"\n     },\n     {\n      \"kind\": \"개정\",\n      \"article\": \"제7조의9(보호위원회의 심의ㆍ의결 사항 등)\"\n     },\n     {\n      \"kind\": \"신설\",\n      \"article\": \"제28조의12(인공지능기술 개발을 위한 개인정보의 이용)\"\n     },\n     {\n      \"kind\": \"신설\",\n      \"article\": \"제28조의13(인공지능기술 개발을 위한 개인정보 처리에 대한 관리ㆍ감독)\"\n     },\n     {\n      \"kind\": \"신설\",\n      \"article\": \"제28조의14(인공지능기술 개발을 위한 개인정보 처리 제한)\"\n     },\n     {\n      \"kind\": \"신설\",\n      \"article\": \"제28조의15(이용 특례에 따른 적용의 일부 제외)\"\n     }\n    ],\n    \"upcoming_summary\": {\n     \"신설\": 4,\n     \"개정\": 2,\n     \"삭제\": 0\n    },\n    \"link\": \"https://www.law.go.kr/LSW/lsInfoP.do?lsId=011357\"\n   }\n  ],\n  \"related_laws\": [\n   {\n    \"name\": \"개인정보 보호법\",\n    \"count\": 8,\n    \"law_id\": \"011357\"\n   },\n   {\n    \"name\": \"개인정보 보호법 시행령\",\n    \"count\": 6,\n    \"law_id\": \"011468\"\n   }\n  ],\n  \"warnings\": [],\n  \"partial\": false,\n  \"source\": \"법제처 OPEN LAW MCP (www.law.go.kr/lawmcp)\"\n },\n \"default_law_name\": \"개인정보 보호법\",\n \"default_law\": {\n  \"name\": \"개인정보 보호법\",\n  \"law_id\": \"011357\",\n  \"kind\": \"법률\",\n  \"ministry\": \"개인정보보호위원회\",\n  \"phone\": \"02-2100-3043\",\n  \"departments\": [\n   {\n    \"name\": \"심사총괄담당관 - 일반 법령해석\",\n    \"phone\": \"02-2100-3043\"\n   },\n   {\n    \"name\": \"분쟁조정과 - 분쟁조정, 손해배상책임\",\n    \"phone\": \"1833-6972, 02-2100-3142\"\n   },\n   {\n    \"name\": \"국제협력담당관 - 국외이전\",\n    \"phone\": \"02-2100-2484, 2499\"\n   },\n   {\n    \"name\": \"개인정보보호정책과 - 법령 제ㆍ개정, 아동ㆍ청소년\",\n    \"phone\": \"02-2100-3057, 3053\"\n   },\n   {\n    \"name\": \"신기술개인정보과 - 영상정보, 안전조치\",\n    \"phone\": \"02-2100-3064, 3028\"\n   }\n  ],\n  \"current\": {\n   \"ef_yd\": \"20260911\",\n   \"pub_yd\": \"20260310\",\n   \"pub_no\": \"21445\",\n   \"rev\": \"일부개정\",\n   \"mst\": \"283839\"\n  },\n  \"upcoming\": {\n   \"list\": [\n    {\n     \"ef_yd\": \"20270309\",\n     \"pub_yd\": \"20260908\",\n     \"pub_no\": \"21910\",\n     \"rev\": \"일부개정\",\n     \"mst\": \"289415\"\n    },\n    {\n     \"ef_yd\": \"20270701\",\n     \"pub_yd\": \"20260310\",\n     \"pub_no\": \"21445\",\n     \"rev\": \"일부개정\",\n     \"mst\": \"283839\"\n    }\n   ],\n   \"changes\": [\n    {\n     \"kind\": \"개정\",\n     \"article\": \"제2조(정의)\"\n    },\n    {\n     \"kind\": \"개정\",\n     \"article\": \"제7조의9(보호위원회의 심의ㆍ의결 사항 등)\"\n    },\n    {\n     \"kind\": \"신설\",\n     \"article\": \"제28조의12(인공지능기술 개발을 위한 개인정보의 이용)\"\n    },\n    {\n     \"kind\": \"신설\",\n     \"article\": \"제28조의13(인공지능기술 개발을 위한 개인정보 처리에 대한 관리ㆍ감독)\"\n    },\n    {\n     \"kind\": \"신설\",\n     \"article\": \"제28조의14(인공지능기술 개발을 위한 개인정보 처리 제한)\"\n    },\n    {\n     \"kind\": \"신설\",\n     \"article\": \"제28조의15(이용 특례에 따른 적용의 일부 제외)\"\n    }\n   ],\n   \"target_ef_yd\": \"20270309\",\n   \"target_rev\": \"일부개정\",\n   \"summary\": {\n    \"신설\": 4,\n    \"개정\": 2,\n    \"삭제\": 0\n   },\n   \"basis_ef_yd\": null,\n   \"link\": \"https://www.law.go.kr/LSW/lsInfoP.do?lsiSeq=289415&efYd=20270309\"\n  },\n  \"hierarchy\": {\n   \"root\": {\n    \"name\": \"개인정보 보호법\",\n    \"kind\": \"법률\",\n    \"law_id\": \"011357\",\n    \"ef_yd\": \"20260911\"\n   },\n   \"children\": [\n    {\n     \"name\": \"개인정보 보호법 시행령\",\n     \"kind\": \"대통령령\",\n     \"law_id\": \"011468\",\n     \"mst\": \"291731\",\n     \"ef_yd\": \"20261110\",\n     \"admin_rules\": [\n      \"(개인정보보호위원회) 개인정보 보호 자율규제단체 지정 및 운영 등에 관한 규정 (고시, 시행 20250528)\",\n      \"가명정보의 결합 및 반출 등에 관한 고시 (고시, 시행 20250909)\",\n      \"가스 분야 개인정보 전송에 관한 고시 (고시, 시행 20260601)\",\n      \"개인정보 국외 이전 운영 등에 관한 규정 (고시, 시행 20231016)\",\n      \"개인정보 보호 법규 위반에 대한 징계권고 기준 (고시, 시행 20260911)\"\n     ],\n     \"admin_rule_count\": 19,\n     \"ordinance\": {\n      \"count\": 166,\n      \"titles\": [\n       \"개인정보 보호 조례 57건\",\n       \"개인정보 보호에 관한 조례 57건\",\n       \"수수료 징수 조례 35건\",\n       \"제증명 등 수수료 징수 조례 12건\"\n      ]\n     }\n    },\n    {\n     \"name\": \"개인정보 보호위원회 직제\",\n     \"kind\": \"대통령령\",\n     \"law_id\": \"013821\",\n     \"mst\": \"289123\",\n     \"ef_yd\": \"20260828\",\n     \"children\": [\n      {\n       \"name\": \"개인정보 보호위원회 직제 시행규칙\",\n       \"kind\": \"총리령\",\n       \"law_id\": \"013827\",\n       \"mst\": \"292309\",\n       \"ef_yd\": \"20261126\"\n      }\n     ]\n    },\n    {\n     \"name\": \"개인정보 단체소송규칙\",\n     \"kind\": \"대법원규칙\",\n     \"law_id\": \"011467\",\n     \"mst\": \"117412\",\n     \"ef_yd\": \"20110930\"\n    },\n    {\n     \"name\": \"법원 개인정보 보호에 관한 규칙\",\n     \"kind\": \"대법원규칙\",\n     \"law_id\": \"011489\",\n     \"mst\": \"288427\",\n     \"ef_yd\": \"20260911\"\n    },\n    {\n     \"name\": \"헌법재판소 개인정보 보호 규칙\",\n     \"kind\": \"헌법재판소규칙\",\n     \"law_id\": \"011654\",\n     \"mst\": \"255265\",\n     \"ef_yd\": \"20231005\"\n    },\n    {\n     \"name\": \"선거관리위원회 개인정보 보호에 관한 규칙\",\n     \"kind\": \"선거관리위원회규칙\",\n     \"law_id\": \"011704\",\n     \"mst\": \"259323\",\n     \"ef_yd\": \"20240315\"\n    }\n   ],\n   \"admin_rules\": [\n    \"개인정보 보호위원회 운영규칙 (규칙, 시행 20250421)\",\n    \"개인정보보호위원회 개인정보보호지침 (훈령, 시행 20240430)\",\n    \"고용노동부 개인정보 보호지침 (훈령, 시행 20240422)\",\n    \"과학기술정보통신부 개인정보보호지침 (훈령, 시행 20250207)\",\n    \"관세청 개인정보 보호에 관한 훈령 (훈령, 시행 20260126)\",\n    \"교육부 개인정보 보호지침 (훈령, 시행 20240207)\",\n    \"국가보훈부 개인정보 보호지침 (훈령, 시행 20260701)\",\n    \"국무조정실 및 국무총리비서실 개인정보 보호지침 (훈령, 시행 20230101)\",\n    \"국민권익위원회 개인정보 보호지침 (훈령, 시행 20250708)\",\n    \"국방 개인정보보호 훈령 (훈령, 시행 20260917)\",\n    \"국세청 개인정보 보호 지침 (훈령, 시행 20250401)\",\n    \"국토교통부 개인정보 보호지침 (훈령, 시행 20240320)\",\n    \"기후에너지환경부 개인정보 보호지침 (훈령, 시행 20251111)\",\n    \"농림축산식품부 개인정보 보호지침 (훈령, 시행 20240318)\"\n   ],\n   \"admin_rule_count\": 51\n  },\n  \"articles\": {\n   \"total\": 127,\n   \"offset\": 0,\n   \"items\": [\n    {\n     \"no\": \"제1조\",\n     \"title\": \"목적\"\n    },\n    {\n     \"no\": \"제2조\",\n     \"title\": \"정의\"\n    },\n    {\n     \"no\": \"제3조\",\n     \"title\": \"개인정보 보호 원칙\"\n    },\n    {\n     \"no\": \"제4조\",\n     \"title\": \"정보주체의 권리\"\n    },\n    {\n     \"no\": \"제5조\",\n     \"title\": \"국가 등의 책무\"\n    },\n    {\n     \"no\": \"제6조\",\n     \"title\": \"다른 법률과의 관계\"\n    },\n    {\n     \"no\": \"제7조\",\n     \"title\": \"개인정보 보호위원회\"\n    },\n    {\n     \"no\": \"제7조의2\",\n     \"title\": \"보호위원회의 구성 등\"\n    },\n    {\n     \"no\": \"제7조의3\",\n     \"title\": \"위원장\"\n    },\n    {\n     \"no\": \"제7조의4\",\n     \"title\": \"위원의 임기\"\n    },\n    {\n     \"no\": \"제7조의5\",\n     \"title\": \"위원의 신분보장\"\n    },\n    {\n     \"no\": \"제7조의6\",\n     \"title\": \"겸직금지 등\"\n    },\n    {\n     \"no\": \"제7조의7\",\n     \"title\": \"결격사유\"\n    },\n    {\n     \"no\": \"제7조의8\",\n     \"title\": \"보호위원회의 소관 사무\"\n    },\n    {\n     \"no\": \"제7조의9\",\n     \"title\": \"보호위원회의 심의ㆍ의결 사항 등\"\n    },\n    {\n     \"no\": \"제7조의10\",\n     \"title\": \"회의\"\n    },\n    {\n     \"no\": \"제7조의11\",\n     \"title\": \"위원의 제척ㆍ기피ㆍ회피\"\n    },\n    {\n     \"no\": \"제7조의12\",\n     \"title\": \"소위원회\"\n    },\n    {\n     \"no\": \"제7조의13\",\n     \"title\": \"사무처\"\n    },\n    {\n     \"no\": \"제7조의14\",\n     \"title\": \"운영 등\"\n    },\n    {\n     \"no\": \"제8조\",\n     \"title\": \"\"\n    },\n    {\n     \"no\": \"제8조의2\",\n     \"title\": \"개인정보 침해요인 평가\"\n    },\n    {\n     \"no\": \"제9조\",\n     \"title\": \"기본계획\"\n    },\n    {\n     \"no\": \"제10조\",\n     \"title\": \"시행계획\"\n    },\n    {\n     \"no\": \"제11조\",\n     \"title\": \"자료제출 요구 등\"\n    },\n    {\n     \"no\": \"제11조의2\",\n     \"title\": \"개인정보 보호수준 평가\"\n    },\n    {\n     \"no\": \"제12조\",\n     \"title\": \"개인정보 보호지침\"\n    },\n    {\n     \"no\": \"제13조\",\n     \"title\": \"자율규제의 촉진 및 지원\"\n    },\n    {\n     \"no\": \"제13조의2\",\n     \"title\": \"개인정보 보호의 날\"\n    },\n    {\n     \"no\": \"제14조\",\n     \"title\": \"국제협력\"\n    },\n    {\n     \"no\": \"제15조\",\n     \"title\": \"개인정보의 수집ㆍ이용\"\n    },\n    {\n     \"no\": \"제16조\",\n     \"title\": \"개인정보의 수집 제한\"\n    },\n    {\n     \"no\": \"제17조\",\n     \"title\": \"개인정보의 제공\"\n    },\n    {\n     \"no\": \"제18조\",\n     \"title\": \"개인정보의 목적 외 이용ㆍ제공 제한\"\n    },\n    {\n     \"no\": \"제19조\",\n     \"title\": \"개인정보를 제공받은 자의 이용ㆍ제공 제한\"\n    },\n    {\n     \"no\": \"제20조\",\n     \"title\": \"정보주체 이외로부터 수집한 개인정보의 수집 출처 등 통지\"\n    },\n    {\n     \"no\": \"제20조의2\",\n     \"title\": \"개인정보 이용ㆍ제공 내역의 통지\"\n    },\n    {\n     \"no\": \"제21조\",\n     \"title\": \"개인정보의 파기\"\n    },\n    {\n     \"no\": \"제22조\",\n     \"title\": \"동의를 받는 방법\"\n    },\n    {\n     \"no\": \"제22조의2\",\n     \"title\": \"아동의 개인정보 보호\"\n    },\n    {\n     \"no\": \"제23조\",\n     \"title\": \"민감정보의 처리 제한\"\n    },\n    {\n     \"no\": \"제24조\",\n     \"title\": \"고유식별정보의 처리 제한\"\n    },\n    {\n     \"no\": \"제24조의2\",\n     \"title\": \"주민등록번호 처리의 제한\"\n    },\n    {\n     \"no\": \"제25조\",\n     \"title\": \"고정형 영상정보처리기기의 설치ㆍ운영 제한\"\n    },\n    {\n     \"no\": \"제25조의2\",\n     \"title\": \"이동형 영상정보처리기기의 운영 제한\"\n    },\n    {\n     \"no\": \"제26조\",\n     \"title\": \"업무위탁에 따른 개인정보의 처리 제한\"\n    },\n    {\n     \"no\": \"제27조\",\n     \"title\": \"영업양도 등에 따른 개인정보의 이전 제한\"\n    },\n    {\n     \"no\": \"제28조\",\n     \"title\": \"개인정보취급자에 대한 감독\"\n    },\n    {\n     \"no\": \"제28조의2\",\n     \"title\": \"가명정보의 처리 등\"\n    },\n    {\n     \"no\": \"제28조의3\",\n     \"title\": \"가명정보의 결합 제한\"\n    },\n    {\n     \"no\": \"제28조의4\",\n     \"title\": \"가명정보에 대한 안전조치의무 등\"\n    },\n    {\n     \"no\": \"제28조의5\",\n     \"title\": \"가명정보 처리 시 금지의무 등\"\n    },\n    {\n     \"no\": \"제28조의6\",\n     \"title\": \"\"\n    },\n    {\n     \"no\": \"제28조의7\",\n     \"title\": \"적용범위\"\n    },\n    {\n     \"no\": \"제28조의8\",\n     \"title\": \"개인정보의 국외 이전\"\n    },\n    {\n     \"no\": \"제28조의9\",\n     \"title\": \"개인정보의 국외 이전 중지 명령\"\n    },\n    {\n     \"no\": \"제28조의10\",\n     \"title\": \"상호주의\"\n    },\n    {\n     \"no\": \"제28조의11\",\n     \"title\": \"준용규정\"\n    },\n    {\n     \"no\": \"제29조\",\n     \"title\": \"안전조치의무\"\n    },\n    {\n     \"no\": \"제30조\",\n     \"title\": \"개인정보 처리방침의 수립 및 공개\"\n    },\n    {\n     \"no\": \"제30조의2\",\n     \"title\": \"개인정보 처리방침의 평가 및 개선권고\"\n    },\n    {\n     \"no\": \"제30조의3\",\n     \"title\": \"사업주 또는 대표자의 책임\"\n    },\n    {\n     \"no\": \"제31조\",\n     \"title\": \"개인정보 보호책임자의 지정 등\"\n    },\n    {\n     \"no\": \"제31조의2\",\n     \"title\": \"국내대리인의 지정\"\n    },\n    {\n     \"no\": \"제32조\",\n     \"title\": \"개인정보파일의 등록 및 공개\"\n    },\n    {\n     \"no\": \"제32조의2\",\n     \"title\": \"개인정보 보호 인증\"\n    },\n    {\n     \"no\": \"제33조\",\n     \"title\": \"개인정보 영향평가\"\n    },\n    {\n     \"no\": \"제34조\",\n     \"title\": \"개인정보 유출등의 통지ㆍ신고\"\n    },\n    {\n     \"no\": \"제34조의2\",\n     \"title\": \"노출된 개인정보의 삭제ㆍ차단\"\n    },\n    {\n     \"no\": \"제35조\",\n     \"title\": \"개인정보의 열람\"\n    },\n    {\n     \"no\": \"제35조의2\",\n     \"title\": \"개인정보의 전송 요구\"\n    },\n    {\n     \"no\": \"제35조의3\",\n     \"title\": \"개인정보관리 전문기관\"\n    },\n    {\n     \"no\": \"제35조의4\",\n     \"title\": \"개인정보 전송 관리 및 지원\"\n    },\n    {\n     \"no\": \"제36조\",\n     \"title\": \"개인정보의 정정ㆍ삭제\"\n    },\n    {\n     \"no\": \"제37조\",\n     \"title\": \"개인정보의 처리정지 등\"\n    },\n    {\n     \"no\": \"제37조의2\",\n     \"title\": \"자동화된 결정에 대한 정보주체의 권리 등\"\n    },\n    {\n     \"no\": \"제38조\",\n     \"title\": \"권리행사의 방법 및 절차\"\n    },\n    {\n     \"no\": \"제39조\",\n     \"title\": \"손해배상책임\"\n    },\n    {\n     \"no\": \"제39조의2\",\n     \"title\": \"법정손해배상의 청구\"\n    },\n    {\n     \"no\": \"제39조의3\",\n     \"title\": \"자료의 제출\"\n    },\n    {\n     \"no\": \"제39조의4\",\n     \"title\": \"비밀유지명령\"\n    },\n    {\n     \"no\": \"제39조의5\",\n     \"title\": \"비밀유지명령의 취소\"\n    },\n    {\n     \"no\": \"제39조의6\",\n     \"title\": \"소송기록 열람 등의 청구 통지 등\"\n    },\n    {\n     \"no\": \"제39조의7\",\n     \"title\": \"손해배상의 보장\"\n    },\n    {\n     \"no\": \"제40조\",\n     \"title\": \"설치 및 구성\"\n    },\n    {\n     \"no\": \"제41조\",\n     \"title\": \"위원의 신분보장\"\n    },\n    {\n     \"no\": \"제42조\",\n     \"title\": \"위원의 제척ㆍ기피ㆍ회피\"\n    },\n    {\n     \"no\": \"제43조\",\n     \"title\": \"조정의 신청 등\"\n    },\n    {\n     \"no\": \"제44조\",\n     \"title\": \"처리기간\"\n    },\n    {\n     \"no\": \"제45조\",\n     \"title\": \"자료의 요청 및 사실조사 등\"\n    },\n    {\n     \"no\": \"제45조의2\",\n     \"title\": \"진술의 원용 제한\"\n    },\n    {\n     \"no\": \"제46조\",\n     \"title\": \"조정 전 합의 권고\"\n    },\n    {\n     \"no\": \"제47조\",\n     \"title\": \"분쟁의 조정\"\n    },\n    {\n     \"no\": \"제48조\",\n     \"title\": \"조정의 거부 및 중지\"\n    },\n    {\n     \"no\": \"제49조\",\n     \"title\": \"집단분쟁조정\"\n    },\n    {\n     \"no\": \"제50조\",\n     \"title\": \"조정절차 등\"\n    },\n    {\n     \"no\": \"제50조의2\",\n     \"title\": \"개선의견의 통보\"\n    },\n    {\n     \"no\": \"제51조\",\n     \"title\": \"단체소송의 대상 등\"\n    },\n    {\n     \"no\": \"제52조\",\n     \"title\": \"전속관할\"\n    },\n    {\n     \"no\": \"제53조\",\n     \"title\": \"소송대리인의 선임\"\n    },\n    {\n     \"no\": \"제54조\",\n     \"title\": \"소송허가신청\"\n    },\n    {\n     \"no\": \"제55조\",\n     \"title\": \"소송허가요건 등\"\n    },\n    {\n     \"no\": \"제56조\",\n     \"title\": \"확정판결의 효력\"\n    },\n    {\n     \"no\": \"제57조\",\n     \"title\": \"「민사소송법」의 적용 등\"\n    },\n    {\n     \"no\": \"제58조\",\n     \"title\": \"적용의 일부 제외\"\n    },\n    {\n     \"no\": \"제58조의2\",\n     \"title\": \"적용제외\"\n    },\n    {\n     \"no\": \"제59조\",\n     \"title\": \"금지행위\"\n    },\n    {\n     \"no\": \"제60조\",\n     \"title\": \"비밀유지 등\"\n    },\n    {\n     \"no\": \"제61조\",\n     \"title\": \"의견제시 및 개선권고\"\n    },\n    {\n     \"no\": \"제62조\",\n     \"title\": \"침해 사실의 신고 등\"\n    },\n    {\n     \"no\": \"제63조\",\n     \"title\": \"자료제출 요구 및 검사\"\n    },\n    {\n     \"no\": \"제63조의2\",\n     \"title\": \"사전 실태점검\"\n    },\n    {\n     \"no\": \"제64조\",\n     \"title\": \"시정조치 등\"\n    },\n    {\n     \"no\": \"제64조의2\",\n     \"title\": \"과징금의 부과\"\n    },\n    {\n     \"no\": \"제65조\",\n     \"title\": \"고발 및 징계권고\"\n    },\n    {\n     \"no\": \"제66조\",\n     \"title\": \"결과의 공표\"\n    },\n    {\n     \"no\": \"제67조\",\n     \"title\": \"연차보고\"\n    },\n    {\n     \"no\": \"제68조\",\n     \"title\": \"권한의 위임ㆍ위탁\"\n    },\n    {\n     \"no\": \"제69조\",\n     \"title\": \"벌칙 적용 시의 공무원 의제\"\n    },\n    {\n     \"no\": \"제70조\",\n     \"title\": \"벌칙\"\n    },\n    {\n     \"no\": \"제71조\",\n     \"title\": \"벌칙\"\n    },\n    {\n     \"no\": \"제72조\",\n     \"title\": \"벌칙\"\n    },\n    {\n     \"no\": \"제73조\",\n     \"title\": \"벌칙\"\n    },\n    {\n     \"no\": \"제74조\",\n     \"title\": \"양벌규정\"\n    },\n    {\n     \"no\": \"제74조의2\",\n     \"title\": \"몰수ㆍ추징 등\"\n    },\n    {\n     \"no\": \"제75조\",\n     \"title\": \"과태료\"\n    },\n    {\n     \"no\": \"제76조\",\n     \"title\": \"과태료에 관한 규정 적용의 특례\"\n    }\n   ]\n  },\n  \"link\": \"https://www.law.go.kr/LSW/lsInfoP.do?lsId=011357\",\n  \"fetched_date\": \"2026-12-23\",\n  \"errors\": {},\n  \"source\": \"법제처 OPEN LAW MCP (www.law.go.kr/lawmcp)\"\n },\n \"disclaimer\": \"이 화면의 법령 정보는 법제처 OPEN LAW MCP 조회 결과를 정리한 참고자료로, 법적 효력이 없습니다. 구체적인 사건은 변호사 등 전문가 상담이나 법제처 국가법령정보센터(law.go.kr) 원문을 확인하세요.\"\n}";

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
class MCPError extends Error {}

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

async function mcpPost(payload, timeout) {
  const ms = Math.max(200, Math.round((timeout || DEFAULT_TIMEOUT) * 1000));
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
    throw new MCPError("요청 실패: " + (e && e.message ? e.message : String(e)));
  }
  let raw = "";
  try {
    raw = await resp.text();
  } catch (e) {
    throw new MCPError("요청 실패: " + (e && e.message ? e.message : String(e)));
  }
  if (!resp.ok) throw new MCPError("요청 실패: HTTP " + resp.status);
  try {
    return parseBody(raw);
  } catch (e) {
    throw new MCPError("응답 파싱 실패: " + (e && e.message ? e.message : String(e)));
  }
}

async function callTool(name, args, timeout) {
  const data = await mcpPost({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: name, arguments: args || {} },
  }, timeout);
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

/** MCP 도구 호출 + 도구 단위 캐시. */
async function mcp(tool, args, timeout, ttl) {
  const to = timeout === undefined || timeout === null ? 5.5 : timeout;
  const life = ttl === undefined || ttl === null ? TTL_MCP : ttl;
  const key = "m:" + keyHash(tool + ":" + stableArgs(args));
  const hit = await cacheGet(key, life);
  if (hit !== null) return hit;
  const value = await callTool(tool, args, to);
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

async function fetchArticle(lawName, no, branch, mst, efYd, timeout) {
  branch = branch || "";
  timeout = timeout === undefined || timeout === null ? 5.0 : timeout;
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
  const art = await mcp("get_article", args, timeout, TTL_ARTICLE);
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

  // ① 기본 의미검색
  let base = null;
  try {
    const baseTimeout = Math.max(1.5, Math.min(6.0, deadline - nowSec() - 0.8));
    base = await mcp("search_situation", { query: q }, baseTimeout);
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
    if (term && nowSec() < deadline - 3.4) {
      try {
        const termTimeout = Math.max(1.5, Math.min(5.0, deadline - nowSec() - 2.4));
        const second = await mcp("search_situation", { query: q, terms: term }, termTimeout);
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

  chosen.slice(0, 3).forEach(function (item, idx) {
    addTask(["article", idx], function () {
      return fetchArticle(
        item["법령명"] || "", item["조문번호"], item["가지번호"] || "",
        item["mst"], item["ef_yd"], Math.max(1.0, Math.min(5.0, remaining))
      );
    });
  });
  addTask(["penalties", 0], function () { return mcp("get_penalties", { law_name: penaltyLaw }, Math.max(1.0, Math.min(6.0, remaining))); });
  addTask(["hierarchy", 0], function () { return mcp("get_law_hierarchy", { law_name: penaltyLaw }, Math.max(1.0, Math.min(8.0, remaining))); });
  addTask(["upcoming", 0], function () { return mcp("get_upcoming_changes", { law_name: penaltyLaw }, Math.max(1.0, Math.min(6.0, remaining))); });
  addTask(["info", 0], function () { return mcp("get_law_info", { law_name: penaltyLaw }, Math.max(1.0, Math.min(6.0, remaining))); });
  if (precQ) {
    addTask(["prec", 0], function () {
      return mcp("search_precedent", { query: precQ, full_text: true, display: 4 }, Math.max(1.0, Math.min(5.0, remaining)));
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
    { key: "info", promise: Promise.resolve().then(function () { return mcp("get_law_info", { law_name: name }, Math.min(6.0, remaining)); }) },
    { key: "hier", promise: Promise.resolve().then(function () { return mcp("get_law_hierarchy", { law_name: name }, Math.min(8.0, remaining)); }) },
    { key: "upc", promise: Promise.resolve().then(function () { return mcp("get_upcoming_changes", { law_name: name }, Math.min(6.0, remaining)); }) },
    { key: "list", promise: Promise.resolve().then(function () { return mcp("get_article_list", { law_name: name, limit: 200, offset: 0 }, Math.min(6.0, remaining)); }) },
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
      const raw = await mcp("search_law_name", { query: q, display: 20 }, 5.0);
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
      const art = await fetchArticle(law, no, branch, mst, efYd, 6.0);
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
      const raw = await mcp("get_article_list", { law_name: law, limit: 200, offset: offsetInt }, 6.0);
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
      const raw = await mcp("get_precedent", { prec_id: precId }, 6.5);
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
      const raw = await mcp("verify_citations", { text: text }, 6.0);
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
