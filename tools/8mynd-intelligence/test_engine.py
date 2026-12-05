import datetime as dt
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import engine

class EngineTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.path=str(Path(self.tmp.name)/"test.sqlite")
        self.date=engine.now()
        self.feed={"generatedAt":self.date,"x":[{"name":"Builder","tweets":[
            {"text":"Enterprise agent collaboration with Slack and permissions, MCP audit workflow.","url":"https://x.com/b/status/1","createdAt":self.date}
        ]}]}
    def tearDown(self):
        self.tmp.cleanup()
    def fetch(self,url):
        if url.endswith("feed-x.json"):
            return self.feed
        kind="podcasts" if url.endswith("feed-podcasts.json") else "blogs"
        return {"generatedAt":self.date,kind:[]}
    def test_pipeline_idempotent_and_scoped(self):
        self.assertEqual(engine.ingest(self.path,self.fetch)["status"],"ok")
        engine.ingest(self.path,self.fetch)
        data=engine.intelligence(self.path,"SecondBrain")
        self.assertEqual(data["count"],1)
        signal=data["signals"][0]
        self.assertEqual(signal["assessment"]["evidence_status"],"upstream_reported")
        self.assertEqual(engine.intelligence(self.path,"CreditIQ")["count"],0)
        self.assertIn(signal["url"],engine.briefing(data))
        proposal=engine.handoffs(data)["proposals"][0]
        self.assertFalse(proposal["execution_allowed"])
        self.assertTrue(proposal["approval_required"])
        with engine.db(self.path) as c:
            self.assertEqual(c.execute("SELECT COUNT(*) FROM revisions").fetchone()[0],1)
    def test_revision_invalidates_review(self):
        engine.ingest(self.path,self.fetch)
        s=engine.intelligence(self.path)["signals"][0]
        engine.review(self.path,s["id"],"reject","Not independently corroborated")
        self.assertEqual(engine.intelligence(self.path)["count"],0)
        self.feed["x"][0]["tweets"][0]["text"]+=" Updated announcement."
        engine.ingest(self.path,self.fetch)
        self.assertIsNone(engine.intelligence(self.path)["signals"][0]["decision"])
        with engine.db(self.path) as c:
            self.assertEqual(c.execute("SELECT COUNT(*) FROM revisions").fetchone()[0],2)
    def test_partial_failure_retains_history(self):
        engine.ingest(self.path,self.fetch)
        def failing(url):
            if url.endswith("feed-x.json"):
                raise OSError("offline")
            return self.fetch(url)
        self.assertEqual(engine.ingest(self.path,failing)["status"],"partial")
        self.assertEqual(engine.intelligence(self.path)["count"],1)
    def test_stale_and_malformed(self):
        self.feed["generatedAt"]=(dt.datetime.now(dt.timezone.utc)-dt.timedelta(days=3)).isoformat()
        self.feed["x"][0]["tweets"].append({"url":"javascript:alert(1)","createdAt":self.date,"text":"invalid"})
        result=engine.ingest(self.path,self.fetch)
        self.assertEqual(result["status"],"partial")
        self.assertTrue(result["sources"]["x"]["stale"])
        self.assertEqual(result["sources"]["x"]["rejected"],1)
    def test_podcast_and_blog(self):
        for kind in ("podcasts","blogs"):
            rows,meta=engine.normalize(kind,{"generatedAt":self.date,kind:[{"name":"Source","title":"Persistent memory","url":"https://example.com/article","publishedAt":self.date,"transcript":"Personal agent with persistent memory"}]})
            self.assertEqual(len(rows),1)
            self.assertIn("AskGogo",rows[0][-1]["products"])
    def test_injection_is_display_data(self):
        self.feed["x"][0]["tweets"][0]["text"]="<script>alert(1)</script> enterprise agent collaboration with Slack"
        engine.ingest(self.path,self.fetch)
        data=engine.intelligence(self.path)
        page=engine.dashboard(data)
        self.assertNotIn("<script>",page)
        self.assertIn("&lt;script&gt;",page)
        self.assertFalse(engine.handoffs(data)["proposals"][0]["execution_allowed"])
    def test_optional_release_adapter(self):
        def fetch(url, allow_list=False):
            if allow_list:
                return [{"name":"Agent orchestration release","html_url":"https://github.com/example/repo/releases/tag/v1","published_at":self.date,"body":"Enterprise governance, permission and MCP audit"}]
            return self.fetch(url)
        result=engine.ingest(self.path,fetch,include_releases=True)
        self.assertEqual(result["status"],"ok")
        self.assertEqual(len(result["sources"]),7)
        self.assertTrue(any(s["source"]=="github-release" for s in engine.intelligence(self.path,"SecondBrain")["signals"]))
    def test_invalid_product_and_review(self):
        with self.assertRaises(ValueError):
            engine.intelligence(self.path,"unknown")
        with self.assertRaises(ValueError):
            engine.review(self.path,"unknown","research","")

if __name__=="__main__":
    unittest.main()
