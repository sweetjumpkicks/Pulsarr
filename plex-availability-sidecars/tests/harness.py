"""Test harness: certs, mock Plex (TLS), mock Pulsarr ingest, gateway launcher. Mocks only; no live Plex."""
import json, os, re, socket, ssl, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOKEN = "TESTTOKEN_abcdefghijklmnop"
INGEST_SECRET = "s" * 40


def sh(*args, cwd=None):
    subprocess.run(args, cwd=cwd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def make_certs(d):
    for prefix in ("good", "evil"):
        sh("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", prefix + "_ca.key",
           "-out", prefix + "_ca.pem", "-subj", "/CN=%s CA" % prefix, "-days", "2",
           "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign", cwd=d)
        sh("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", prefix + "_srv.key",
           "-out", prefix + "_srv.csr", "-subj", "/CN=localhost", cwd=d)
        with open(os.path.join(d, prefix + ".ext"), "w") as f:
            f.write("subjectAltName=DNS:localhost,DNS:plex.test\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n")
        sh("openssl", "x509", "-req", "-in", prefix + "_srv.csr", "-CA", prefix + "_ca.pem", "-CAkey",
           prefix + "_ca.key", "-CAcreateserial", "-out", prefix + "_srv.pem", "-days", "2",
           "-extfile", prefix + ".ext", cwd=d)


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


def movie(rk, title, guids, legacy=None):
    return {"ratingKey": str(rk), "type": "movie", "title": title, "guid": legacy or "plex://movie/%024x" % rk,
            "Guid": [{"id": g} for g in guids]}


def show(rk, title, guids):
    return {"ratingKey": str(rk), "type": "show", "title": title, "guid": "plex://show/%024x" % rk,
            "Guid": [{"id": g} for g in guids]}


class PlexState:
    def __init__(self):
        self.reset()

    def reset(self):
        self.requests = []
        self.mode = "ok"  # ok | redirect | notjson | big | err500
        self.sections = [
            {"key": "1", "type": "movie", "title": "Movies", "updatedAt": 100, "scannedAt": 100, "contentChangedAt": 100,
             "Location": [{"path": "/media/movies"}]},
            {"key": "2", "type": "show", "title": "TV", "updatedAt": 100, "scannedAt": 100, "contentChangedAt": 100},
            {"key": "3", "type": "artist", "title": "Music", "updatedAt": 1, "scannedAt": 1, "contentChangedAt": 1},
        ]
        self.items = {
            "1": [movie(1, "Alpha", ["tmdb://11", "imdb://tt0000011"]),
                  movie(2, "Beta", ["tmdb://12"], legacy="com.plexapp.agents.imdb://tt0000012?lang=en"),
                  movie(3, "Unmatched", [], legacy="local://99"),
                  {"ratingKey": "9", "type": "collection", "title": "A Collection", "Guid": []}],
            "2": [show(20, "One Episode Show", ["tvdb://200", "tmdb://2000"]),
                  show(21, "Partial Seasons Show", ["tvdb://201"])],
        }
        self.total_override = None

    def item_requests(self):
        return [r for r in self.requests if "/all?" in r[1]]


def make_plex_handler(state):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _rec(self):
            state.requests.append((self.command, self.path, {k.lower(): v for k, v in self.headers.items()}))

        def _json(self, obj, code=200, ctype="application/json"):
            b = json.dumps(obj).encode() if not isinstance(obj, bytes) else obj
            self.send_response(code); self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)

        def do_GET(self):
            self._rec()
            if state.mode == "redirect":
                self.send_response(302); self.send_header("Location", "/library/sections/1/refresh")
                self.send_header("Content-Length", "0"); self.end_headers(); return
            if state.mode == "err500":
                return self._json({"e": 1}, 500)
            if state.mode == "notjson":
                return self._json(b"<html/>", 200, "text/html")
            if state.mode == "big":
                return self._json({"MediaContainer": {"pad": "x" * 5000}})
            p = self.path
            if p == "/identity":
                return self._json({"MediaContainer": {"machineIdentifier": "MACHINE-1"}})
            if self.headers.get("X-Plex-Token") != TOKEN:
                return self._json({"error": "unauthorized"}, 401)
            if p == "/library/sections":
                return self._json({"MediaContainer": {"Directory": state.sections}})
            m = re.fullmatch(r"/library/sections/(\d+)/all\?includeGuids=1&X-Plex-Container-Start=(\d+)&X-Plex-Container-Size=(\d+)", p)
            if m:
                sec, start, size = m.group(1), int(m.group(2)), int(m.group(3))
                items = state.items.get(sec, [])
                total = state.total_override if state.total_override is not None else len(items)
                page = items[start:start + size]
                return self._json({"MediaContainer": {"size": len(page), "totalSize": total, "Metadata": page}})
            if "/refresh" in p or "scrobble" in p:
                state.requests.append(("WRITE-PATH-HIT", p, {}))
            return self._json({"error": "nf"}, 404)

        def _other(self):
            self._rec(); state.requests.append(("WRITE-METHOD-HIT", self.path, {})); self._json({}, 200)
        do_POST = do_PUT = do_DELETE = do_PATCH = _other
    return H


class MockPlex:
    def __init__(self, certdir, prefix="good"):
        self.state = PlexState()
        self.port = free_port()
        self.srv = HTTPServer(("127.0.0.1", self.port), make_plex_handler(self.state))
        self.srv.handle_error = lambda *a: None
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(os.path.join(certdir, prefix + "_srv.pem"), os.path.join(certdir, prefix + "_srv.key"))
        self.srv.socket = ctx.wrap_socket(self.srv.socket, server_side=True)
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while True:
            try:
                self.srv.handle_request()
            except Exception:
                pass

    def stop(self):
        try:
            self.srv.server_close()
        except Exception:
            pass


class IngestState:
    def __init__(self):
        self.posts = []; self.reply = None; self.known_hash = None


class MockIngest:
    def __init__(self):
        self.state = IngestState()
        self.port = free_port()
        st = self.state

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
                st.posts.append({"secret": self.headers.get("X-Availability-Secret"), "body": body})
                code, out = 200, {"ok": True}
                if st.reply:
                    code, out = st.reply
                elif body.get("kind") == "heartbeat" and body.get("contentHash") != st.known_hash:
                    code, out = 409, {"error": "need_snapshot"}
                elif body.get("kind") == "snapshot":
                    st.known_hash = body.get("contentHash")
                b = json.dumps(out).encode()
                self.send_response(code); self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)

        self.srv = HTTPServer(("127.0.0.1", self.port), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def stop(self):
        self.srv.shutdown(); self.srv.server_close()


class Gateway:
    """Runs the real gateway.py as a subprocess."""

    def __init__(self, tmp, plex_port, ca_file=None, host="localhost", token=TOKEN, max_body=None, connect_host=None):
        self.port = free_port()
        self.tokfile = os.path.join(tmp, "tok_%d" % self.port)
        if token is not None:
            with open(self.tokfile, "w") as f:
                f.write(token + "\n")
        env = dict(os.environ, PLEX_DIRECT_HOST=host, PLEX_PORT=str(plex_port), PLEX_TOKEN_FILE=self.tokfile,
                   GATEWAY_LISTEN_HOST="127.0.0.1", GATEWAY_LISTEN_PORT=str(self.port), UPSTREAM_TIMEOUT="5")
        if ca_file:
            env["PLEX_CA_FILE"] = ca_file
        if connect_host:
            env["PLEX_CONNECT_HOST"] = connect_host
        if max_body:
            env["MAX_BODY_BYTES"] = str(max_body)
        self.proc = subprocess.Popen([sys.executable, os.path.join(ROOT, "gateway", "gateway.py")], env=env,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.2).close(); return
            except OSError:
                time.sleep(0.05)
        raise RuntimeError("gateway did not start")

    def raw(self, request_bytes):
        s = socket.create_connection(("127.0.0.1", self.port), timeout=10)
        s.sendall(request_bytes)
        data = b""
        while True:
            try:
                chunk = s.recv(65536)
            except socket.timeout:
                break
            if not chunk:
                break
            data += chunk
        s.close()
        head, _, body = data.partition(b"\r\n\r\n")
        try:
            status = int(head.split(b" ", 2)[1])
        except Exception:
            status = 0
        return status, head.decode("latin-1"), body

    def get(self, target, extra_headers=""):
        return self.raw(("GET %s HTTP/1.1\r\nHost: gw\r\n%sConnection: close\r\n\r\n" % (target, extra_headers)).encode())

    def stop(self):
        self.proc.terminate()
        try:
            out, err = self.proc.communicate(timeout=5)
        except Exception:
            self.proc.kill(); out, err = self.proc.communicate()
        self.log = (out or b"").decode() + (err or b"").decode()
        return self.log
