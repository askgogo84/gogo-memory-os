"""8mynd public-source intelligence pilot. No external actions or remote prompts."""
import argparse
import datetime as dt
import hashlib
import hmac
import html
import json
import os
import re
import sqlite3
import time
import urllib.request
import urllib.parse
import urllib.error
import base64
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

ROOT = Path(__file__).resolve().parent
FEED_BASE = "https://raw.githubusercontent.com/zarazhangrui/follow-builders/main/"
FEEDS = {"x": "feed-x.json", "podcasts": "feed-podcasts.json", "blogs": "feed-blogs.json"}
MAX_BYTES = 16 * 1024 * 1024
GITHUB_REPOS = ("OpenGigantic/hachi", "deeplethe/utopia", "NVIDIA/auto-ontology", "langchain-ai/design-agent")
GITHUB_API = "https://api.github.com/repos/"
PRODUCTS = {
    "AskGogo": ["personal assistant", "personal agent", "whatsapp", "persistent memory", "proactive", "browser agent", "dots", "duet", "muse", "instinct", "wajo"],
    "SecondBrain": ["enterprise", "governance", "agent orchestration", "multi-agent", "agent collaboration", "slack", "permission", "ontology", "workflow", "mcp", "audit"],
    "Gogo Meet": ["meeting", "transcription", "granola", "fireflies", "meeting notes", "audio", "speech"],
    "CreditIQ": ["credit card", "fintech", "rewards", "banking", "payment", "issuer", "cashback"],
    "FolioIQ": ["mutual fund", "portfolio", "amc", "sebi", "investment research"],
    "Sarala": ["government", "public service", "grievance", "digital governance", "citizen"],
    "8mynd": ["fundraising", "seed round", "venture capital", "accelerator", "inference", "open source", "open-source", "model release", "pricing", "api deprecation"],
}
CATEGORIES = {
    "competitor": ["launch", "shipped", "release", "dots", "duet", "muse", "granola", "fireflies"],
    "engineering": ["github", "open source", "open-source", "model", "api", "architecture", "agent", "mcp", "memory", "security"],
    "fundraising": ["fundraising", "venture capital", "seed round", "accelerator", "funding"],
    "sales": ["enterprise", "customer", "adoption", "deployment", "procurement"],
    "regulatory": ["sebi", "regulation", "compliance", "government"],
}
SCHEMA = """
CREATE TABLE IF NOT EXISTS signals (
 id TEXT PRIMARY KEY, source TEXT NOT NULL, author TEXT NOT NULL, title TEXT NOT NULL,
 url TEXT NOT NULL, published_at TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
 excerpt TEXT NOT NULL, fingerprint TEXT NOT NULL, assessment TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS revisions (
 signal_id TEXT NOT NULL, fingerprint TEXT NOT NULL, observed_at TEXT NOT NULL,
 excerpt TEXT NOT NULL, assessment TEXT NOT NULL, PRIMARY KEY(signal_id,fingerprint)
);
CREATE TABLE IF NOT EXISTS runs (
 id INTEGER PRIMARY KEY, started_at TEXT NOT NULL, completed_at TEXT, status TEXT NOT NULL, health TEXT
);
CREATE TABLE IF NOT EXISTS reviews (
 id INTEGER PRIMARY KEY, signal_id TEXT NOT NULL REFERENCES signals(id), fingerprint TEXT NOT NULL,
 decision TEXT NOT NULL, note TEXT NOT NULL, reviewed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS signals_date ON signals(published_at);
CREATE INDEX IF NOT EXISTS reviews_signal ON reviews(signal_id,id);
"""
def now():
    return dt.datetime.now(dt.timezone.utc).isoformat()

def stamp(value):
    if not isinstance(value, str):
        raise ValueError("missing timestamp")
    parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("timestamp must include timezone")
    if parsed > dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=15):
        raise ValueError("future timestamp")
    return parsed.astimezone(dt.timezone.utc).isoformat()

@contextmanager
def db(path):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=20)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript(SCHEMA)
        with conn:
            yield conn

def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()

def compact(value, limit=500):
    return " ".join(str(value or "").split())[:limit]

def safe_url(value):
    p = urllib.parse.urlsplit(str(value or ""))
    if p.scheme != "https" or not p.hostname or p.username or p.password:
        raise ValueError("invalid source URL")
    if len(value) > 2048:
        raise ValueError("oversized URL")
    return value

def fetch_json(url, allow_list=False):
    # Fetch only caller-selected hardcoded public upstream URLs. No redirects.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    headers = {"User-Agent": "8mynd-intelligence-pilot/1", "Accept": "application/json"}
    token = os.environ.get("INTELLIGENCE_GITHUB_TOKEN")
    if token and url in {GITHUB_API + repo + "/releases?per_page=10" for repo in GITHUB_REPOS}:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=25) as res:
        body = res.read(MAX_BYTES + 1)
        if len(body) > MAX_BYTES:
            raise ValueError("feed exceeds size limit")
        data = json.loads(body)
        if not isinstance(data, list if allow_list else dict):
            raise ValueError("unexpected JSON shape")
        return data

def hits(text, words):
    return [w for w in words if re.search(r"(?<!\w)" + re.escape(w) + r"(?!\w)", text, re.I)]

def assess(title, content):
    text = (title + " " + content[:60000]).lower()
    matches = {p: hits(text, words) for p, words in PRODUCTS.items()}
    matches = {p: m for p, m in matches.items() if m}
    cats = [c for c, words in CATEGORIES.items() if hits(text, words)]
    score = min(100, 15 * max((len(m) for m in matches.values()), default=0) + 5 * len(cats))
    return {"products": matches, "categories": cats, "score": score,
            "priority": "high" if score >= 60 else "medium" if score >= 30 else "low",
            "method": "keyword-v1", "evidence_status": "upstream_reported",
            "recommended_action": "Verify original source and compare with current product evidence before proposing work."}

def record(source, author, item, feed_at):
    title = compact(item.get("title") or item.get("text"), 180)
    content = str(item.get("text") or item.get("transcript") or item.get("content") or item.get("description") or item.get("summary") or title)
    url = safe_url(item.get("url") or item.get("link"))
    published = stamp(item.get("createdAt") or item.get("publishedAt") or item.get("date"))
    key = digest(source + "|" + url)
    excerpt = compact(content, 500)
    assessment = assess(title, content)
    fingerprint = digest(json.dumps([title, author, published, content, assessment], sort_keys=True, ensure_ascii=False))
    return (key, source, compact(author, 120), title, url, published, excerpt, fingerprint, assessment)

def normalize(kind, feed):
    feed_at = stamp(feed.get("generatedAt"))
    items = feed.get(kind)
    if not isinstance(items, list):
        raise ValueError("missing feed array: " + kind)
    output, rejected = [], 0
    for obj in items:
        try:
            if not isinstance(obj, dict):
                raise ValueError("invalid item")
            if kind == "x":
                tweets = obj.get("tweets")
                if not isinstance(tweets, list):
                    raise ValueError("invalid tweets")
                for tweet in tweets:
                    try:
                        output.append(record("x", obj.get("name") or obj.get("handle"), tweet, feed_at))
                    except (ValueError, TypeError, AttributeError):
                        rejected += 1
            else:
                output.append(record(kind, obj.get("name") or obj.get("source"), obj, feed_at))
        except (ValueError, TypeError, AttributeError):
            rejected += 1
    stale = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(feed_at) > dt.timedelta(hours=48)
    errors = feed.get("errors") or []
    return output, {"generated_at": feed_at, "items": len(output), "rejected": rejected,
                    "stale": stale, "upstream_errors": bool(errors)}

def ingest(path, fetcher=fetch_json, include_releases=False):
    started = now()
    with db(path) as conn:
        run_id = conn.execute("INSERT INTO runs(started_at,status) VALUES(?,?)", (started, "running")).lastrowid
    health = {}
    jobs = {kind: (lambda k=kind, f=filename: normalize(k, fetcher(FEED_BASE + f))) for kind, filename in FEEDS.items()}
    if include_releases:
        for repo in GITHUB_REPOS:
            def release_job(name=repo):
                raw = fetcher(GITHUB_API + name + "/releases?per_page=10", allow_list=True)
                rows, rejected = [], 0
                for item in raw:
                    try:
                        if item.get("draft"):
                            continue
                        rows.append(record("github-release", name, {
                            "title": name + " " + (item.get("name") or item.get("tag_name") or "release"),
                            "url": item.get("html_url"),
                            "publishedAt": item.get("published_at"),
                            "content": item.get("body") or "",
                        }, started))
                    except (ValueError, TypeError, AttributeError):
                        rejected += 1
                return rows, {"generated_at": started, "items": len(rows), "rejected": rejected, "stale": False}
            jobs["github:" + repo] = release_job
    for kind, job in jobs.items():
        try:
            rows, meta = job()
            with db(path) as conn:
                for key, source, author, title, url, published, excerpt, fp, assessment in rows:
                    a = json.dumps(assessment, ensure_ascii=False, sort_keys=True)
                    conn.execute("""INSERT INTO signals VALUES(?,?,?,?,?,?,?,?,?,?,?)
                     ON CONFLICT(id) DO UPDATE SET author=excluded.author,title=excluded.title,
                     published_at=excluded.published_at,last_seen=excluded.last_seen,excerpt=excluded.excerpt,
                     fingerprint=excluded.fingerprint,assessment=excluded.assessment""",
                     (key,source,author,title,url,published,started,started,excerpt,fp,a))
                    conn.execute("INSERT OR IGNORE INTO revisions VALUES(?,?,?,?,?)", (key,fp,started,excerpt,a))
            health[kind] = meta
        except Exception as exc:
            health[kind] = {"error": type(exc).__name__}
    bad = sum(bool(v.get("error")) for v in health.values())
    degraded = any(v.get("stale") or v.get("upstream_errors") or v.get("rejected") for v in health.values())
    status = "failed" if bad == len(jobs) else "partial" if bad or degraded else "ok"
    with db(path) as conn:
        conn.execute("UPDATE runs SET completed_at=?,status=?,health=? WHERE id=?", (now(),status,json.dumps(health),run_id))
    return {"run_id":run_id,"status":status,"sources":health}

def intelligence(path, product=None, days=7, query="", limit=50):
    if product is not None and product not in PRODUCTS:
        raise ValueError("unknown product")
    days = max(1, min(int(days),90))
    limit = max(1,min(int(limit),200))
    cutoff = (dt.datetime.now(dt.timezone.utc)-dt.timedelta(days=days)).isoformat()
    with db(path) as conn:
        rows = conn.execute("""SELECT s.*,r.decision,r.note,r.reviewed_at,r.fingerprint AS reviewed_fingerprint
            FROM signals s LEFT JOIN reviews r ON r.id=(SELECT MAX(id) FROM reviews WHERE signal_id=s.id)
            WHERE s.published_at>=? ORDER BY s.published_at DESC""",(cutoff,)).fetchall()
        run = conn.execute("SELECT * FROM runs ORDER BY id DESC LIMIT 1").fetchone()
    signals = []
    for row in rows:
        item = dict(row)
        item["assessment"] = json.loads(item["assessment"])
        if product and product not in item["assessment"]["products"]:
            continue
        if query and query.lower() not in (item["title"]+" "+item["excerpt"]+" "+item["author"]).lower():
            continue
        if item["reviewed_fingerprint"] != item["fingerprint"]:
            item.update(decision=None,note=None,reviewed_at=None)
        if item["decision"] == "reject":
            continue
        signals.append(item)
    signals.sort(key=lambda item:(item["assessment"]["score"],item["published_at"]),reverse=True)
    latest = dict(run) if run else None
    if latest and latest["health"]:
        latest["health"] = json.loads(latest["health"])
    return {"schema_version":1,"generated_at":now(),"scope":"internal-public-intelligence",
            "latest_run":latest,"count":len(signals),"signals":signals[:limit]}

def review(path, signal_id, decision, note):
    if decision not in ("research","reject","verified-source"):
        raise ValueError("invalid decision")
    if not note.strip():
        raise ValueError("review requires evidence or reasoning")
    with db(path) as conn:
        row = conn.execute("SELECT fingerprint FROM signals WHERE id=?",(signal_id,)).fetchone()
        if not row:
            raise ValueError("unknown signal")
        conn.execute("INSERT INTO reviews(signal_id,fingerprint,decision,note,reviewed_at) VALUES(?,?,?,?,?)",
                     (signal_id,row["fingerprint"],decision,note[:2000],now()))

def briefing(data):
    rows = ["# 8mynd founder intelligence briefing", "", "Generated: "+data["generated_at"],
            "Upstream-reported signals; not independent verification. No actions executed.",
            "Source health: "+json.dumps(data["latest_run"],ensure_ascii=False), ""]
    for s in data["signals"]:
        if s["assessment"]["score"] < 30:
            continue
        rows.extend(["## "+s["title"], "Products: "+", ".join(s["assessment"]["products"]),
                     "Priority: "+s["assessment"]["priority"]+" | "+s["published_at"],
                     "Source: "+s["url"], "Excerpt: "+s["excerpt"],
                     "Next: "+s["assessment"]["recommended_action"], ""])
    if len(rows) == 6:
        rows.append("No medium/high relevance signals in this period; inspect source health.")
    return "\n".join(rows)

def handoffs(data):
    output=[]
    for s in data["signals"]:
        a=s["assessment"]
        if a["score"] < 30:
            continue
        output.append({"id":s["id"],"fingerprint":s["fingerprint"],"source_url":s["url"],
          "published_at":s["published_at"],"products":list(a["products"]),"categories":a["categories"],
          "priority":a["priority"],"status":"proposal_only","review_decision":s["decision"],
          "engineering_task":"Verify the source, inspect current capabilities, document the gap and propose an isolated test: "+s["title"],
          "journal_angle":"Evaluate the implications of "+s["title"]+" for relevant products; corroborate claims and write original analysis.",
          "approval_required":True,"execution_allowed":False})
    return {"schema_version":1,"proposals":output}

def dashboard(data):
    esc=lambda x:html.escape(str(x),quote=True)
    cards=[]
    for s in data["signals"]:
        a=s["assessment"]
        cards.append("<article><small>"+esc(s["source"]+" | "+s["published_at"])+"</small><h3><a rel='noreferrer noopener' href='"+esc(s["url"])+"'>"+esc(s["title"])+"</a></h3><p>"+esc(s["excerpt"])+"</p><p>"+esc(", ".join(a["products"]) or "Unclassified")+" · "+esc(a["priority"])+" · "+esc(s["decision"] or "unreviewed")+"</p></article>")
    options="".join("<option>"+esc(p)+"</option>" for p in PRODUCTS)
    return """<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>8mynd Intelligence</title><style>
    body{font:16px system-ui;background:#111;color:#eee;max-width:1050px;margin:auto;padding:24px}h1,a{color:#ff8244}article{border:1px solid #444;border-radius:12px;padding:16px;margin:12px 0}small{color:#aaa}input,select,button{padding:10px;margin:4px;background:#222;color:#eee;border:1px solid #666;border-radius:5px}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>
    <h1>8mynd Intelligence</h1><p>Internal public-source research · Evidence and proposals, not automatic execution.</p>
    <form><select name="product"><option value="">All products</option>"""+options+"""</select><input name="q" placeholder="Search signals"><button>Filter</button></form>
    <p><a href="/api/signals">JSON signals</a> · <a href="/api/handoffs">Proposal export</a> · <a href="/briefing">Founder briefing</a></p><details><summary>Source health</summary><pre>"""+esc(json.dumps(data["latest_run"],indent=2))+"</pre></details><h2>"+esc(data["count"])+" signals</h2>"+"".join(cards)+"</html>"

def serve(path, host, port, token):
    if len(token)<32:
        raise ValueError("INTELLIGENCE_TOKEN must be at least 32 characters")
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            auth=self.headers.get("Authorization","")
            expected="Basic "+base64.b64encode(("intelligence:"+token).encode()).decode()
            if not (hmac.compare_digest(auth,"Bearer "+token) or hmac.compare_digest(auth,expected)):
                self.send_response(401)
                self.send_header("WWW-Authenticate",'Basic realm="8mynd Intelligence"')
                self.end_headers()
                return
            p=urllib.parse.urlsplit(self.path)
            q=urllib.parse.parse_qs(p.query)
            try:
                data=intelligence(path,q.get("product",[None])[0],q.get("days",["7"])[0],q.get("q",[""])[0][:200],q.get("limit",["50"])[0])
                if p.path=="/":
                    body,typ=dashboard(data),"text/html; charset=utf-8"
                elif p.path=="/briefing":
                    body,typ=briefing(data),"text/plain; charset=utf-8"
                elif p.path=="/api/signals":
                    body,typ=json.dumps(data,ensure_ascii=False),"application/json"
                elif p.path=="/api/handoffs":
                    body,typ=json.dumps(handoffs(data),ensure_ascii=False),"application/json"
                else:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header("Content-Type",typ)
                self.send_header("Cache-Control","no-store")
                self.send_header("X-Content-Type-Options","nosniff")
                self.send_header("Content-Security-Policy","default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
                self.end_headers()
                self.wfile.write(body.encode())
            except ValueError:
                self.send_error(400)
        def log_message(self, format, *args):
            pass
    ThreadingHTTPServer((host,port),Handler).serve_forever()

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--db",default=os.environ.get("INTELLIGENCE_DB",str(ROOT/"data"/"intelligence.sqlite")))
    sub=p.add_subparsers(dest="command",required=True)
    i=sub.add_parser("ingest")
    i.add_argument("--releases",action="store_true",help="Include public release monitoring for four curated GitHub repositories")
    for name in ("briefing","signals","handoffs"):
        c=sub.add_parser(name)
        c.add_argument("--product",choices=PRODUCTS)
        c.add_argument("--days",type=int,default=7)
        c.add_argument("--query",default="")
    r=sub.add_parser("review")
    r.add_argument("id")
    r.add_argument("decision",choices=["research","reject","verified-source"])
    r.add_argument("note")
    s=sub.add_parser("serve")
    s.add_argument("--host",default="127.0.0.1")
    s.add_argument("--port",type=int,default=8765)
    s.add_argument("--schedule",action="store_true",help="Ingest on startup and every 24 hours; internal pilot only")
    s.add_argument("--releases",action="store_true",help="Include public GitHub release monitoring")
    a=p.parse_args()
    if a.command=="ingest":
        result=ingest(a.db,include_releases=a.releases)
        print(json.dumps(result,indent=2))
        return 0 if result["status"]=="ok" else 2
    if a.command=="review":
        review(a.db,a.id,a.decision,a.note)
        return 0
    if a.command=="serve":
        token=os.environ.get("INTELLIGENCE_TOKEN","")
        if len(token)<32:
            p.error("INTELLIGENCE_TOKEN must be at least 32 characters")
        if a.schedule:
            def loop():
                while True:
                    try:
                        print(json.dumps(ingest(a.db,include_releases=a.releases)),flush=True)
                    except Exception as exc:
                        print("ingest failed: "+type(exc).__name__,flush=True)
                    time.sleep(86400)
            Thread(target=loop,daemon=True).start()
        serve(a.db,a.host,a.port,token)
        return 0
    data=intelligence(a.db,a.product,a.days,a.query)
    print(briefing(data) if a.command=="briefing" else json.dumps(handoffs(data) if a.command=="handoffs" else data,indent=2,ensure_ascii=False))
    return 0

if __name__=="__main__":
    raise SystemExit(main())
