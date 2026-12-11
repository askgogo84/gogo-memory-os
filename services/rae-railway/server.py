"""Private Railway health/download worker. RAE itself is an operator CLI, not an HTTP agent."""
import hmac
import http.server
import ipaddress
import json
import os
import socket
import subprocess
import tempfile
from urllib.parse import urlsplit

VERSION = subprocess.check_output(["reverse-api-engineer", "--version"], text=True, timeout=15).strip()
MAX_BYTES = 10 * 1024 * 1024
ALLOWED = {s.strip().lower() for s in os.getenv("DOWNLOAD_ALLOWED_HOSTS", "").split(",") if s.strip()}
TOKEN = os.getenv("DOWNLOAD_TOKEN", "")

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        # Do not log URLs, queries, tokens or downloaded content.
        pass

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            return self.reply(200, {"status": "ok", "rae": VERSION, "download_enabled": bool(TOKEN and ALLOWED)})
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/download":
            return self.reply(404, {"error": "not found"})
        if not TOKEN or not ALLOWED:
            return self.reply(503, {"error": "downloads disabled"})
        if not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + TOKEN):
            return self.reply(401, {"error": "unauthorized"})
        try:
            n = int(self.headers.get("Content-Length", "0"))
            if not 0 < n <= 4096:
                raise ValueError()
            url = json.loads(self.rfile.read(n))["url"]
            if not isinstance(url, str) or any(ord(c) < 33 or ord(c) > 126 for c in url):
                raise ValueError()
            p = urlsplit(url)
            host = p.hostname or ""
            if p.scheme != "https" or host not in ALLOWED or p.netloc.lower() != host or p.fragment:
                raise ValueError()
            # Resolve once and pin the public address; do not follow redirects or use proxies.
            ips = {a[4][0] for a in socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM)}
            if not ips or any(not ipaddress.ip_address(ip).is_global for ip in ips):
                raise ValueError()
            ip = sorted(ips)[0]
        except (ValueError, KeyError, TypeError, OSError, AttributeError):
            return self.reply(400, {"error": "URL denied or invalid"})
        try:
            with tempfile.TemporaryFile() as f:
                res = subprocess.run(["curl", "-q", "--silent", "--show-error", "--noproxy", "*",
                    "--proto", "=https", "--resolve", host + ":443:" + ip,
                    "--connect-timeout", "5", "--max-time", "20", "--max-filesize", str(MAX_BYTES),
                    "--output", "/dev/fd/" + str(f.fileno()), "--write-out", "%{http_code}",
                    "--", url], pass_fds=(f.fileno(),), capture_output=True, text=True, timeout=25)
                if res.returncode or res.stdout != "200" or f.tell() > MAX_BYTES:
                    return self.reply(502, {"error": "source unavailable, restricted or too large"})
                f.seek(0)
                data = f.read(MAX_BYTES + 1)
                if len(data) > MAX_BYTES:
                    return self.reply(502, {"error": "source too large"})
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", "attachment; filename=download")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (OSError, subprocess.TimeoutExpired):
            self.reply(502, {"error": "download failed"})

# Single request at a time; no public domain. Never execute generated code through this server.
http.server.HTTPServer(("0.0.0.0", int(os.getenv("PORT", "8080"))), Handler).serve_forever()
