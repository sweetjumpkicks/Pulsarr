import os, re, unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(p):
    with open(os.path.join(ROOT, p)) as f:
        return f.read()


def service_blocks(text):
    body = text.split("\nservices:\n", 1)[1].split("\nnetworks:\n", 1)[0]
    parts = re.split(r"(?m)^  ([a-z][a-z0-9-]*):\n", body)
    return {parts[i]: parts[i + 1] for i in range(1, len(parts), 2)}


class SidecarCompose(unittest.TestCase):
    text = read("compose/docker-compose.sidecars.yml")
    svcs = service_blocks(text)

    def test_services_present(self):
        self.assertEqual(set(self.svcs), {"plex-relay", "plex-gateway", "plex-worker"})

    def test_no_dangerous_options_anywhere(self):
        low = self.text.lower()
        for bad in ("privileged", "docker.sock", "network_mode", "cap_add", "pid:", "ipc:", "devices:", "/mnt", "/opt", "/data",
                    "nomad", "ports:", "expose:"):
            self.assertNotIn(bad, low, bad)

    def test_hardening_template(self):
        tpl = self.text.split("x-hardened: &hardened\n", 1)[1].split("\nservices:", 1)[0]
        for need in ("cap_drop: [ALL]", "no-new-privileges:true", 'user: "10001:10001"', "pids_limit", "mem_limit"):
            self.assertIn(need, tpl)
        for name, blk in self.svcs.items():
            self.assertIn("<<: *hardened", blk, name)

    def test_internal_networks_and_single_egress_holder(self):
        nets = self.text.split("\nnetworks:\n", 1)[1]
        self.assertRegex(nets, r"gw-net:\n    internal: true")
        self.assertRegex(nets, r"avail-link:\n    internal: true")
        self.assertEqual([n for n, b in self.svcs.items() if re.search(r"\begress\b", b)], ["plex-relay"])

    def test_credential_volumes_are_scoped(self):
        self.assertNotIn("read_only", self.svcs["plex-gateway"])  # approved exception, gateway only
        for other in ("plex-worker", "plex-relay"):
            self.assertIn("read_only: true", self.svcs[other])
        self.assertNotIn("/secrets", self.svcs["plex-worker"])
        self.assertNotIn("/secrets", self.svcs["plex-relay"])
        self.assertIn("ingest_secret:/ingest-secret", self.svcs["plex-worker"])
        self.assertNotIn("ingest_secret", self.svcs["plex-gateway"])
        self.assertNotIn("PLEX_TOKEN", self.svcs["plex-worker"])
        self.assertNotRegex(self.text, r"PLEX_TOKEN\s*:\s*[\"']?[A-Za-z0-9]{10,}")

    def test_images_pinned_by_digest(self):
        for name, blk in self.svcs.items():
            self.assertRegex(blk, r"image: \S+@sha256:", name)

    def test_worker_defaults_to_report_only(self):
        self.assertIn('WORKER_MODE: "report-only"', self.svcs["plex-worker"])

    def test_gateway_not_on_link_network(self):
        self.assertNotIn("avail-link", self.svcs["plex-gateway"])
        self.assertNotIn("avail-link", self.svcs["plex-relay"])

    def test_forwarder_is_pinned_to_one_destination(self):
        self.assertEqual(len(re.findall(r"TCP:192\.168\.20\.100:32400", self.svcs["plex-relay"])), 1)


class PulsarrSnippet(unittest.TestCase):
    text = read("compose/pulsarr-compose-snippet.yml")

    def test_minimal_and_safe(self):
        for bad in ("privileged", "docker.sock", "network_mode", "cap_add", "/mnt", "/opt", "nomad"):
            self.assertNotIn(bad, self.text.lower())
        self.assertIn("plex-avail-ingest-secret:/run/avail:ro", self.text)
        self.assertIn('PLEX_AVAILABILITY_MODE: "dry-run"', self.text)
        self.assertRegex(self.text, r"image: \S+@sha256:")
        self.assertNotRegex(self.text, r"(?i)plex[_-]?token")


class Dockerfile(unittest.TestCase):
    text = read("Dockerfile.sidecars")

    def test_nonroot_digest_pinned_no_pip(self):
        self.assertRegex(self.text, r"FROM python:\S+@sha256:")
        self.assertIn("USER 10001:10001", self.text)
        for bad in ("pip install", "curl", "wget"):
            self.assertNotIn(bad, self.text)


if __name__ == "__main__":
    unittest.main()
