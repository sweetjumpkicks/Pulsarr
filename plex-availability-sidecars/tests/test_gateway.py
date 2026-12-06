import os, shutil, tempfile, unittest
import harness as h

TMP = MOCK = GW = None


def setUpModule():
    global TMP, MOCK, GW
    TMP = tempfile.mkdtemp(); h.make_certs(TMP)
    MOCK = h.MockPlex(TMP, "good")
    GW = h.Gateway(TMP, MOCK.port, ca_file=os.path.join(TMP, "good_ca.pem"))


def tearDownModule():
    GW.stop(); MOCK.stop(); shutil.rmtree(TMP, ignore_errors=True)


class AllowedRoutes(unittest.TestCase):
    def setUp(self):
        MOCK.state.reset()

    def test_identity_has_no_token_and_is_get(self):
        st, _, _ = GW.get("/identity")
        self.assertEqual(st, 200)
        m, p, hdr = MOCK.state.requests[-1]
        self.assertEqual((m, p), ("GET", "/identity"))
        self.assertNotIn("x-plex-token", hdr)

    def test_sections_sends_configured_token_only(self):
        self.assertEqual(GW.get("/sections")[0], 200)
        m, p, hdr = MOCK.state.requests[-1]
        self.assertEqual((m, p), ("GET", "/library/sections"))
        self.assertEqual(hdr["x-plex-token"], h.TOKEN)

    def test_items_upstream_path_is_built_from_integers(self):
        self.assertEqual(GW.get("/sections/001/all?start=000&size=0200")[0], 200)
        self.assertEqual(MOCK.state.requests[-1][1],
                         "/library/sections/1/all?includeGuids=1&X-Plex-Container-Start=0&X-Plex-Container-Size=200")

    def test_only_fixed_upstream_headers(self):
        GW.get("/sections")
        hdr = MOCK.state.requests[-1][2]
        allowed = {"host", "accept", "x-plex-client-identifier", "x-plex-product", "x-plex-version",
                   "x-plex-token", "accept-encoding"}
        self.assertLessEqual(set(hdr), allowed, set(hdr) - allowed)


class BypassAttempts(unittest.TestCase):
    TARGETS = [
        "/library/sections", "/library/sections/1/refresh", "/sections/1/refresh", "/sections/1/all",
        "/sections/1/all?start=0&size=10&force=1", "/sections/1/all?size=10&start=0",
        "/sections/1/all?start=0&size=10&start=1", "/sections/1/all?start=0&size=10%0a",
        "/sections/1/all?start=0&size=10&X-Plex-Token=abc", "/sections/1/all/../refresh?start=0&size=1",
        "/sections/1%2fall?start=0&size=1", "/sections/%31/all?start=0&size=1", "//sections", "/sections/",
        "/sections?x=1", "/identity?x=1", "/sections;x=1", "/sections\\..", "/:/scrobble?key=1",
        "/sections/1/all?start=-1&size=1", "/sections/1/all?start=0&size=1#frag",
        "/sections/1/all?start=0&size=501", "/sections/1/all?start=0&size=0",
        "/sections/1234567/all?start=0&size=1", "/" + "a" * 200, "http://evil.example/sections",
        "/identity/../library/sections/1/refresh", "/%2e%2e/identity", "/healthz/x", "/SECTIONS",
        "/sections/1/all?start=0&size=1&includeGuids=0",
    ]

    def setUp(self):
        MOCK.state.reset()

    def test_all_rejected_without_upstream_traffic(self):
        for t in self.TARGETS:
            st, _, _ = GW.get(t)
            self.assertIn(st, (400, 403, 404), "%r returned %s" % (t, st))
        self.assertEqual(MOCK.state.requests, [], "gateway contacted Plex for a rejected request")

    def test_write_methods_rejected(self):
        for method in ("POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "TRACE", "CONNECT"):
            st, _, _ = GW.raw(("%s /sections HTTP/1.1\r\nHost: gw\r\nConnection: close\r\n\r\n" % method).encode())
            self.assertEqual(st, 405, method)
        st, _, _ = GW.raw(b"FOO /sections HTTP/1.1\r\nHost: gw\r\nConnection: close\r\n\r\n")
        self.assertGreaterEqual(st, 400)
        self.assertEqual(MOCK.state.requests, [])

    def test_get_with_body_rejected(self):
        self.assertEqual(GW.raw(b"GET /sections HTTP/1.1\r\nHost: gw\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello")[0], 400)
        self.assertEqual(GW.raw(b"GET /sections HTTP/1.1\r\nHost: gw\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n")[0], 400)
        self.assertEqual(MOCK.state.requests, [])

    def test_override_and_credential_headers_are_never_forwarded(self):
        hdrs = ("X-HTTP-Method-Override: DELETE\r\nX-Method-Override: POST\r\nX-HTTP-Method: PUT\r\n"
                "X-Plex-Token: attacker\r\nCookie: a=b\r\nAuthorization: Bearer x\r\nX-Forwarded-For: 1.2.3.4\r\n"
                "X-Plex-Client-Identifier: evil\r\nHost: evil.example\r\n")
        self.assertEqual(GW.get("/sections", hdrs)[0], 200)
        m, p, hdr = MOCK.state.requests[-1]
        self.assertEqual(m, "GET")
        self.assertEqual(hdr["x-plex-token"], h.TOKEN)
        self.assertEqual(hdr["x-plex-client-identifier"], "plex-availability-gateway")
        for bad in ("x-http-method-override", "x-method-override", "x-http-method", "cookie", "authorization", "x-forwarded-for"):
            self.assertNotIn(bad, hdr)
        self.assertNotEqual(hdr["host"], "evil.example")

    def test_no_write_path_or_method_ever_reaches_plex(self):
        for t in self.TARGETS:
            GW.get(t)
        for m in ("POST", "PUT", "DELETE"):
            GW.raw(("%s /sections/1/refresh HTTP/1.1\r\nHost: gw\r\nConnection: close\r\n\r\n" % m).encode())
        self.assertEqual([r for r in MOCK.state.requests if r[0].startswith("WRITE")], [])
        self.assertEqual(MOCK.state.requests, [])


class UpstreamHandling(unittest.TestCase):
    def setUp(self):
        MOCK.state.reset()

    def test_redirects_are_not_followed(self):
        MOCK.state.mode = "redirect"
        self.assertEqual(GW.get("/sections")[0], 502)
        self.assertEqual(len(MOCK.state.requests), 1)
        self.assertFalse(any("refresh" in r[1] for r in MOCK.state.requests))

    def test_non_json_and_error_statuses_refused(self):
        MOCK.state.mode = "notjson"; self.assertEqual(GW.get("/sections")[0], 502)
        MOCK.state.mode = "err500"; self.assertEqual(GW.get("/sections")[0], 502)

    def test_oversize_body_refused(self):
        gw = h.Gateway(TMP, MOCK.port, ca_file=os.path.join(TMP, "good_ca.pem"), max_body=1000)
        try:
            MOCK.state.mode = "big"
            self.assertEqual(gw.get("/sections")[0], 502)
        finally:
            gw.stop()


class TlsAndSecrets(unittest.TestCase):
    def setUp(self):
        MOCK.state.reset()

    def test_untrusted_ca_is_refused_and_token_not_sent(self):
        evil = h.MockPlex(TMP, "evil")
        gw = h.Gateway(TMP, evil.port, ca_file=os.path.join(TMP, "good_ca.pem"))
        try:
            self.assertEqual(gw.get("/sections")[0], 502)
            self.assertEqual(evil.state.requests, [], "request reached an untrusted server")
        finally:
            gw.stop(); evil.stop()

    def test_default_trust_store_refuses_test_ca(self):
        gw = h.Gateway(TMP, MOCK.port, ca_file=None)
        try:
            self.assertEqual(gw.get("/sections")[0], 502)
            self.assertEqual(MOCK.state.requests, [])
        finally:
            gw.stop()

    def test_hostname_mismatch_refused(self):
        gw = h.Gateway(TMP, MOCK.port, ca_file=os.path.join(TMP, "good_ca.pem"), host="127.0.0.1")
        try:
            self.assertEqual(gw.get("/sections")[0], 502)
            self.assertEqual(MOCK.state.requests, [])
        finally:
            gw.stop()

    def test_connect_host_is_separate_from_the_verified_name(self):
        # plex.test does not resolve; the connection goes to 127.0.0.1 but the certificate is checked for plex.test
        gw = h.Gateway(TMP, MOCK.port, ca_file=os.path.join(TMP, "good_ca.pem"), host="plex.test", connect_host="127.0.0.1")
        try:
            self.assertEqual(gw.get("/sections")[0], 200)
        finally:
            gw.stop()

    def test_connect_host_never_weakens_verification(self):
        # connecting to a reachable name must not make a certificate for a different name acceptable
        gw = h.Gateway(TMP, MOCK.port, ca_file=os.path.join(TMP, "good_ca.pem"), host="other.example", connect_host="localhost")
        try:
            before = len(MOCK.state.requests)
            self.assertEqual(gw.get("/sections")[0], 502)
            self.assertEqual(len(MOCK.state.requests), before)
        finally:
            gw.stop()

    def test_missing_or_malformed_token_fails_closed(self):
        for tok in (None, "short", "has space in it 1234567890"):
            gw = h.Gateway(TMP, MOCK.port, ca_file=os.path.join(TMP, "good_ca.pem"), token=tok)
            try:
                self.assertEqual(gw.get("/sections")[0], 503)
                self.assertEqual([r for r in MOCK.state.requests if r[1].startswith("/library")], [])
            finally:
                gw.stop()

    def test_token_never_in_responses_or_logs(self):
        gw = h.Gateway(TMP, MOCK.port, ca_file=os.path.join(TMP, "good_ca.pem"))
        try:
            for t in ("/sections", "/identity", "/sections/1/all?start=0&size=5", "/nope"):
                st, head, body = gw.get(t)
                self.assertNotIn(h.TOKEN, head); self.assertNotIn(h.TOKEN.encode(), body)
        finally:
            log = gw.stop()
        self.assertNotIn(h.TOKEN, log)


if __name__ == "__main__":
    unittest.main()
