"""Produce the daily public-source batch for the hosted engine."""
import argparse
import datetime as dt
import json
import os
import re
import tempfile
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
from pathlib import Path

import engine

GRANTS = 'https://api.grants.gov/v1/api/search2'
TENDERS = 'https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages'
PAGES = (
    ('Granola', 'competitor', 'Meeting transcripts through MCP',
     'https://docs.granola.ai/help-center/sharing/integrations/mcp', r'Search notes and transcripts[^.]+\.'),
    ('Fireflies', 'competitor', 'Meeting transcripts through MCP',
     'https://guide.fireflies.ai/articles/3039542843-learn-about-fireflies-mcp-server-connect-your-ai-tool?lang=en',
     r'Retrieves a full transcript using a transcript ID'),
    ('Y Combinator', 'fundraising', 'Accelerator applications',
     'https://www.ycombinator.com/apply', r'(?:accepting|apply).{0,140}(?:batch|applications)'),
    ('Techstars', 'fundraising', 'Accelerator directory',
     'https://www.techstars.com/accelerators', r'(?:accelerator|program).{0,100}(?:application|funding)'),
    ('Accel Atoms', 'fundraising', 'AI pre-seed investor program',
     'https://atoms.accel.com/faqs', r'Accel Atoms AI is a pre-seed program[^.]+\.'),
)


class VisibleText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.hidden = 0
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'):
            self.hidden += 1

    def handle_endtag(self, tag):
        if tag in ('script', 'style') and self.hidden:
            self.hidden -= 1

    def handle_data(self, data):
        if not self.hidden and data.strip():
            self.parts.append(data.strip())


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def request(url, *, data=None, token=None, accept='application/json', retry_analysis=False):
    headers = {'User-Agent': '8mynd-intelligence/1', 'Accept': accept}
    if data is not None:
        headers['Content-Type'] = 'application/json'
        data = json.dumps(data).encode()
    if token:
        headers['Authorization'] = f'Bearer {token}'
    if retry_analysis:
        headers['X-Intelligence-Retry-Analysis'] = '1'
    with urllib.request.build_opener(NoRedirect()).open(urllib.request.Request(url, data, headers), timeout=45 if token else 15) as response:
        body = response.read(2_000_001)
        if len(body) > 2_000_000:
            raise ValueError('response exceeds limit')
        return body.decode('utf-8')


def item(title, url, category, source, excerpt, *, status='primary_source', deadline=None):
    title, excerpt = engine.compact(title, 180), engine.compact(excerpt, 400)
    if not title:
        raise ValueError('title missing')
    return {'id': engine.digest(f'{source}|{url}|{title}'), 'title': title, 'url': engine.safe_url(url),
            'category': category, 'source': source, 'excerpt': excerpt, 'status': status, 'deadline': deadline}


def page(source, category, title, url, pattern, fetch=request):
    parser = VisibleText()
    parser.feed(fetch(url, accept='text/html'))
    content = engine.compact(' '.join(parser.parts), 1_500_000)
    match = re.search(pattern, content, re.IGNORECASE)
    result = item(title, url, category, source, match.group()[:200] if match else '',
                  status='primary_source' if match else 'unknown')
    result['observed_at'] = engine.now()
    result['content_hash'] = engine.digest(content)
    return [result]


def grants(fetch=request):
    output = []
    for keyword in ('artificial intelligence', 'digital government'):
        data = json.loads(fetch(GRANTS, data={'rows': 15, 'keyword': keyword, 'oppStatuses': 'posted'}))
        if data.get('errorcode') != 0:
            raise ValueError('grant search failed')
        for row in data['data']['oppHits']:
            if row.get('oppStatus') != 'posted' or not str(row.get('id', '')).isdigit() or not row.get('title'):
                continue
            try:
                deadline = dt.datetime.strptime(row.get('closeDate') or '', '%m/%d/%Y').date().isoformat()
            except ValueError:
                deadline = None
            if deadline and deadline < dt.date.today().isoformat():
                continue
            output.append(item(row['title'], f"https://grants.gov/search-results-detail/{row['id']}",
                               'fundraising', 'Grants.gov', row.get('agencyName'), deadline=deadline))
    return output


def tenders(fetch=request):
    start = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=2)
    query = urllib.parse.urlencode({'updatedFrom': start.strftime('%Y-%m-%dT%H:%M:%S'), 'limit': '25', 'stages': 'tender'})
    output = []
    for row in json.loads(fetch(f'{TENDERS}?{query}'))['releases']:
        tender = row.get('tender') or {}
        text = f"{tender.get('title', '')} {tender.get('description', '')}"
        if tender.get('status') != 'active' or not re.search(r'\b(?:artificial intelligence|software|automation|data analytics|digital transformation)\b', text, re.I):
            continue
        notice = str(row.get('id', ''))
        if not re.fullmatch(r'\d{6}-\d{4}', notice) or not tender.get('title'):
            continue
        deadline = (tender.get('tenderPeriod') or {}).get('endDate')
        if deadline:
            try:
                if dt.datetime.fromisoformat(deadline) <= dt.datetime.now(dt.timezone.utc):
                    continue
            except (ValueError, TypeError):
                deadline = None
        buyer = (row.get('buyer') or {}).get('name') or 'Buyer unknown'
        output.append(item(tender['title'], f'https://www.find-tender.service.gov.uk/Notice/{notice}',
                           'sales', 'Find a Tender', buyer, deadline=deadline))
    return output


def collect():
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as temporary:
        path = Path(temporary) / 'signals.sqlite'
        run = engine.ingest(path, include_releases=True)
        signals = engine.intelligence(path, limit=70)['signals']
    rows = [item(s['title'], s['url'], category, s['source'],
                 'Published release listing' if s['source'] == 'github-release' else '',
                 status='primary_source' if s['source'] == 'github-release' else 'reported')
            for s in signals if s['assessment']['score'] >= 30
            for category in ['engineering' if s['source'] == 'github-release' else
                             next(iter(s['assessment']['categories']), 'engineering')]]
    health = {key: 'unavailable' if value.get('error') else 'partial' if value.get('stale') or
              value.get('upstream_errors') or value.get('rejected') else 'ok' for key, value in run['sources'].items()}
    with ThreadPoolExecutor(max_workers=6) as pool:
        jobs = {source: pool.submit(page, source, category, title, url, pattern)
                for source, category, title, url, pattern in PAGES}
        jobs.update({'Grants.gov': pool.submit(grants), 'Find a Tender': pool.submit(tenders)})
        for source, job in jobs.items():
            try:
                found = job.result()
                health[source] = 'partial' if any(r['status'] == 'unknown' for r in found) else 'ok'
                rows.extend(found)
            except (OSError, ValueError, KeyError, TypeError):
                health[source] = 'unavailable'
    by_id = {row['id']: row for row in rows}
    evidence = sorted(by_id.values(), key=lambda row: row['status'] == 'reported')[:100]
    return {'version': 1, 'evidence': evidence, 'health': health}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--publish', action='store_true', help='Send the batch to the configured deployment')
    parser.add_argument('--retry-analysis', action='store_true', help='Retry analysis of today’s stored evidence once')
    args = parser.parse_args()
    if args.retry_analysis and not args.publish:
        parser.error('--retry-analysis requires --publish')
    if args.publish:
        target = engine.safe_url(os.environ['INTELLIGENCE_INGEST_URL'])
        if urllib.parse.urlsplit(target).path != '/api/intelligence/ingest':
            parser.error('invalid ingestion endpoint')
        token = os.environ['INTELLIGENCE_INGEST_TOKEN']
        if len(token) < 32:
            parser.error('invalid ingestion credential')
    batch = collect()
    counts = {category: sum(row['category'] == category and row['status'] == 'primary_source' for row in batch['evidence'])
              for category in ('competitor', 'fundraising', 'sales')}
    print(json.dumps({'health': batch['health'], 'records': len(batch['evidence']), 'primary_by_category': counts}), flush=True)
    if not batch['evidence'] or all(status == 'unavailable' for status in batch['health'].values()):
        return 2
    if args.publish:
        receipt = json.loads(request(target, data=batch, token=token, retry_analysis=args.retry_analysis))
        print(json.dumps({key: receipt[key] for key in ('day', 'status', 'records')}))
        if args.retry_analysis and receipt['status'] != 'ready':
            return 2
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
