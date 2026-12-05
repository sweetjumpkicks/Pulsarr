import io, json, os, re, shutil, sys, tempfile, unittest
from contextlib import redirect_stdout
import harness as h

sys.path.insert(0, os.path.join(h.ROOT, "worker"))
import worker as w  # noqa: E402

TMP = MOCK = GW = ING = None


def setUpModule():
    global TMP, MOCK, GW, ING
    TMP = tempfile.mkdtemp(); h.make_certs(TMP)
    MOCK = h.MockPlex(TMP, "good")
    GW = h.Gateway(TMP, MOCK.port, ca_file=os.path.join(TMP, "good_ca.pem"))
    ING = h.MockIngest()
    secret = os.path.join(TMP, "ingest_secret")
    with open(secret, "w") as f:
        f.write(h.INGEST_SECRET)
    w.GATEWAY_URL = "http://127.0.0.1:%d" % GW.port
    w.INGEST_URL = "http://127.0.0.1:%d/v1/plex-availability/ingest" % ING.port
    w.INGEST_SECRET_FILE = secret
    w.PAGE_SIZE = 2
    w.HTTP_TIMEOUT = 10


def tearDownModule():
    GW.stop(); MOCK.stop(); ING.stop(); shutil.rmtree(TMP, ignore_errors=True)


def read(path):
    with open(path) as f:
        return f.read()


class Base(unittest.TestCase):
    def setUp(self):
        MOCK.state.reset(); ING.state.__init__()
        w.MODE = "push"; w.FULL_RECONCILE = 3600; w.MACHINE_ID = ""; w.DROP_GUARD = 0.7
        self.state = w.State()

    def kinds(self):
        return [p["body"]["kind"] for p in ING.state.posts]


class Normalization(Base):
    def test_snapshot_contents(self):
        snap = w.build_snapshot(self.state)
        by_ref = {i["ref"]: i for i in snap["items"]}
        self.assertEqual({i["type"] for i in snap["items"]}, {"movie", "show"})
        self.assertEqual(by_ref["1@1"]["ids"]["tmdb"], "11")
        self.assertEqual(by_ref["1@1"]["ids"]["imdb"], "tt0000011")
        self.assertEqual(by_ref["2@1"]["ids"]["imdb"], "tt0000012")
        self.assertNotIn("3@1", by_ref)
        self.assertEqual(snap["noIdentifierItems"], 1)
        self.assertFalse(any(i["title"] == "A Collection" for i in snap["items"]))
        self.assertEqual(sum(1 for i in snap["items"] if i["type"] == "show"), 2)
        self.assertEqual({s["type"] for s in snap["sections"]}, {"movie", "show"})

    def test_show_level_only_no_season_or_episode_requests(self):
        w.build_snapshot(self.state)
        for _, path, _ in MOCK.state.requests:
            self.assertNotRegex(path, r"children|allLeaves|/metadata/|season|episode")

    def test_pagination_and_no_media_paths_in_payload(self):
        snap = w.build_snapshot(self.state)
        self.assertGreaterEqual(len(MOCK.state.item_requests()), 3)
        blob = json.dumps(snap)
        self.assertNotIn("/media/movies", blob); self.assertNotIn(h.TOKEN, blob)

    def test_wrong_server_identity_fails_closed(self):
        w.MACHINE_ID = "SOMEONE-ELSE"
        with self.assertRaises(w.CycleError) as c:
            w.build_snapshot(self.state)
        self.assertEqual(c.exception.code, "wrong_server")

    def test_guid_forms(self):
        n = w.normalize_guid
        self.assertEqual(n("tmdb://0123"), ("tmdb", "123"))
        self.assertEqual(n("imdb://TT0944947"), ("imdb", "tt0944947"))
        self.assertEqual(n("com.plexapp.agents.thetvdb://121361/1/2?lang=en"), ("tvdb", "121361"))
        for bad in ("local://123", "imdb://abc", None, "tmdb://12x"):
            self.assertIsNone(n(bad))


class Cycles(Base):
    def test_first_cycle_pushes_snapshot_with_scoped_secret(self):
        self.assertTrue(w.run_cycle(self.state))
        self.assertEqual(self.kinds(), ["snapshot"])
        p = ING.state.posts[0]
        self.assertEqual(p["secret"], h.INGEST_SECRET)
        self.assertTrue(p["body"]["complete"]); self.assertNotIn(h.TOKEN, json.dumps(p))

    def test_unchanged_library_sends_heartbeat_without_refetch(self):
        w.run_cycle(self.state); n = len(MOCK.state.item_requests())
        w.run_cycle(self.state)
        self.assertEqual(self.kinds(), ["snapshot", "heartbeat"])
        self.assertEqual(len(MOCK.state.item_requests()), n)

    def test_changed_section_signature_triggers_refetch_and_new_snapshot(self):
        w.run_cycle(self.state)
        MOCK.state.sections[0]["updatedAt"] = 200
        MOCK.state.items["1"].append(h.movie(4, "Gamma", ["tmdb://13"]))
        w.run_cycle(self.state)
        self.assertEqual(self.kinds(), ["snapshot", "snapshot"])
        self.assertNotEqual(ING.state.posts[0]["body"]["contentHash"], ING.state.posts[1]["body"]["contentHash"])

    def test_forced_full_reconcile_refetches_but_stays_idempotent(self):
        w.run_cycle(self.state); w.FULL_RECONCILE = 0; n = len(MOCK.state.item_requests())
        w.run_cycle(self.state)
        self.assertGreater(len(MOCK.state.item_requests()), n)
        self.assertEqual(self.kinds(), ["snapshot", "heartbeat"])

    def test_pulsarr_restart_409_triggers_full_snapshot(self):
        w.run_cycle(self.state); ING.state.known_hash = None
        w.run_cycle(self.state)
        self.assertEqual(self.kinds(), ["snapshot", "heartbeat", "snapshot"])

    def test_repeated_cycles_are_stable(self):
        for _ in range(5):
            self.assertTrue(w.run_cycle(self.state))
        self.assertEqual(self.kinds(), ["snapshot"] + ["heartbeat"] * 4)


class Failures(Base):
    def last_failure(self):
        f = [p["body"] for p in ING.state.posts if p["body"]["kind"] == "failure"]
        return f[-1] if f else None

    def test_plex_down_reports_failure_and_never_a_snapshot(self):
        MOCK.state.mode = "err500"
        self.assertFalse(w.run_cycle(self.state))
        self.assertNotIn("snapshot", self.kinds())
        self.assertEqual(self.last_failure()["error"], "gateway_http_502")

    def test_gateway_down(self):
        old = w.GATEWAY_URL; w.GATEWAY_URL = "http://127.0.0.1:1"
        try:
            self.assertFalse(w.run_cycle(self.state))
        finally:
            w.GATEWAY_URL = old
        self.assertEqual(self.last_failure()["error"], "gateway_unreachable")
        self.assertNotIn("snapshot", self.kinds())

    def test_pulsarr_down_is_survived(self):
        old = w.INGEST_URL; w.INGEST_URL = "http://127.0.0.1:1/x"
        try:
            self.assertFalse(w.run_cycle(self.state))
        finally:
            w.INGEST_URL = old

    def test_incomplete_section_is_not_pushed(self):
        MOCK.state.total_override = 50
        self.assertFalse(w.run_cycle(self.state))
        self.assertNotIn("snapshot", self.kinds())
        self.assertEqual(self.last_failure()["error"], "incomplete_section")

    def test_suspect_mass_drop_is_not_pushed(self):
        self.state.last_count = 100
        self.assertFalse(w.run_cycle(self.state))
        self.assertNotIn("snapshot", self.kinds())
        self.assertEqual(self.last_failure()["error"], "suspect_drop")

    def test_no_sections_is_failure_not_empty_snapshot(self):
        MOCK.state.sections = []
        self.assertFalse(w.run_cycle(self.state))
        self.assertEqual(self.last_failure()["error"], "no_sections")

    def test_missing_ingest_secret_fails_closed(self):
        old = w.INGEST_SECRET_FILE; w.INGEST_SECRET_FILE = "/nonexistent"
        try:
            self.assertFalse(w.run_cycle(self.state))
        finally:
            w.INGEST_SECRET_FILE = old
        self.assertEqual(ING.state.posts, [])

    def test_ingest_rejection_does_not_advance_state(self):
        ING.state.reply = (403, {"error": "forbidden"})
        self.assertFalse(w.run_cycle(self.state))
        self.assertIsNone(self.state.last_hash)


class ReportOnly(Base):
    def test_report_only_never_contacts_pulsarr(self):
        w.MODE = "report-only"; buf = io.StringIO()
        with redirect_stdout(buf):
            self.assertTrue(w.run_cycle(self.state))
        rep = json.loads(buf.getvalue())
        self.assertEqual((rep["movies"], rep["shows"], rep["noIdentifierItems"]), (2, 2, 1))
        self.assertEqual(ING.state.posts, [])


class StructuralIsolation(unittest.TestCase):
    def test_worker_has_no_plex_credential_or_tls_code(self):
        src = read(os.path.join(h.ROOT, "worker", "worker.py"))
        self.assertNotRegex(src, r"PLEX_TOKEN|X-Plex-Token|plex_token")
        self.assertNotRegex(src, r"(?m)^import ssl|^from ssl")
        self.assertNotRegex(src, r"plex\.tv|plex\.direct")

    def test_gateway_forwards_no_client_headers(self):
        src = read(os.path.join(h.ROOT, "gateway", "gateway.py"))
        self.assertNotRegex(src, r"self\.headers\.items|self\.headers\.keys|dict\(self\.headers")
        self.assertEqual(len(re.findall(r"conn\.request\(", src)), 1)
        self.assertIn('conn.request("GET"', src)


if __name__ == "__main__":
    unittest.main()
