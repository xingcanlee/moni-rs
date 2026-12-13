#!/usr/bin/env python3
"""Exercise the OpenWrt installer with signed fixtures and an isolated filesystem."""
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile


scripts = Path(__file__).resolve().parent
with tempfile.TemporaryDirectory(prefix="moni-openwrt-test-") as directory:
    root = Path(directory)
    mock = root / "mock"
    dist = root / "release"
    conf = root / "etc/moni"
    binary = root / "usr/bin/moni-agent"
    service = root / "etc/init.d/moni-agent"
    for path in [mock, dist, root / "tmp", root / "scripts", binary.parent, service.parent, root / "lib/functions"]:
        path.mkdir(parents=True)
    env = {**os.environ, "ROOT": directory, "PATH": f"{mock}:/usr/bin:/bin"}

    def stub(name, contents):
        path = mock / name
        path.write_text("#!/bin/sh\nset -e\n" + contents)
        path.chmod(0o755)

    stub("uname", 'echo "${ARCH:-x86_64}"')
    stub("id", 'if [ "$#" = 1 ]; then echo 0; else echo 32768; fi')
    stub("chown", '[ "$1" = root:moni ]')
    stub("wget", '''
for arg; do url=$arg; done
echo "$url" >> "$ROOT/requests"
case "$url" in
  https://panel.test/agent/*) [ -z "$OFFLINE" ] || exit 1 ;;
  https://github.com/test/project/releases/download/*) ;;
  *) exit 2 ;;
esac
cat "$ROOT/release/${url##*/}"
''')
    stub("gh", 'cp "$ROOT"/release/* "$5/"')
    (root / "comm").write_text("procd\n")
    (root / "lib/functions/procd.sh").touch()
    (root / "lib/functions.sh").write_text('''
group_add_next() { echo 32768; }
user_exists() { test -e "$ROOT/user"; }
user_add() { touch "$ROOT/user"; }
''')
    (root / "etc/rc.common").write_text('''
. "$1"
if [ "$2" = running ]; then grep -qx start "$ROOT/actions"; exit; fi
echo "$2" >> "$ROOT/actions"
procd_open_instance() { :; }
procd_close_instance() { :; }
procd_set_param() {
  echo "$@" >> "$ROOT/params"
  if [ "$1" = command ]; then shift; "$@"; fi
}
if [ "$2" = start ] || [ "$2" = restart ]; then start_service; fi
''')
    key = root / "private.pem"
    pub = root / "scripts/release-public.pem"
    subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072",
                    "-out", key], check=True, capture_output=True)
    subprocess.run(["openssl", "pkey", "-in", key, "-pubout", "-out", pub], check=True, capture_output=True)
    source = (scripts / "install-openwrt.sh").read_text()
    original = (scripts / "release-public.pem").read_text()
    assert source.count(original) == 1, "OpenWrt public key must match the release key"
    source = source.replace(original, pub.read_text()).replace("/proc/1/comm", str(root / "comm"))
    source = re.sub(r"^export PATH=.*$", "", source, flags=re.M).replace("-user 0", f"-user {os.getuid()}")
    for path in ["/etc/moni", "/etc/init.d", "/etc/rc.common", "/usr/bin/moni-agent", "/lib/functions", "/tmp/moni."]:
        source = source.replace(path, directory + path)
    installer = root / "install.sh"
    installer.write_text(source)

    def release(version):
        lines = []
        for arch in ("amd64", "arm64"):
            file = dist / f"moni-agent-linux-{arch}"
            file.write_text(f'''#!/bin/sh
# {arch}
if [ "$1" = --version ]; then echo "moni-agent {version}"; exit 0; fi
test "$MONI_SERVER" = wss://panel.test/ws/agent && test -n "$MONI_TOKEN" && test -z "$MONI_UPDATE_REPO"
''')
            lines.append(hashlib.sha256(file.read_bytes()).hexdigest() + "  " + file.name + "\n")
        (dist / "SHA256SUMS").write_text("".join(lines))
        subprocess.run(["openssl", "dgst", "-sha256", "-sign", key, "-out", dist / "SHA256SUMS.sig",
                        dist / "SHA256SUMS"], check=True, capture_output=True)

    def run(*args, token="", success=True, **options):
        current = conf / "install.sh" if (conf / "install.sh").exists() else installer
        result = subprocess.run(["sh", current, *args], env={**env, **options},
                                input=token + "\n", text=True, capture_output=True)
        assert "mn_" not in result.stdout + result.stderr
        assert (result.returncode == 0) == success, result.stdout + result.stderr
        assert not list(binary.parent.glob("moni-agent.*")) and not list(conf.glob(".install.*"))
        assert not list((root / "tmp").iterdir())

    def stage(success=True):
        result = subprocess.run(["bash", scripts / "stage-agent-assets.sh", "v0.1.4"], env=env, cwd=root,
                                capture_output=True)
        assert (result.returncode == 0) == success, result.stderr

    release("0.1.4")
    stage()
    assert len(list((root / "web/dist/agent/v0.1.4").iterdir())) == 4
    first = ["--server", "wss://panel.test/ws/agent", "--repo", "test/project", "--version", "v0.1.4", "--token-stdin"]
    run(*first, ARCH="mips", success=False)
    run(*first, "--version", "../bad", success=False)
    run(*first, "--server", "ws://panel.test/ws/agent", success=False)
    assert not (root / "requests").exists()
    run(*first, token="bad", success=False)
    run(*first, token="mn_router_test")
    assert (conf / "token").read_text() == "mn_router_test\n" and (conf / "token").stat().st_mode & 0o777 == 0o640
    assert (root / "actions").read_text().splitlines() == ["enable", "start"]
    assert "amd64" in binary.read_text() and "github.com" not in (root / "requests").read_text()
    assert "user moni" in (root / "params").read_text() and "respawn" in (root / "params").read_text()
    assert "mn_" not in service.read_text() + (root / "params").read_text() + (root / "requests").read_text()
    assert "MONI_UPDATE_REPO" not in service.read_text()

    before = [binary, service, conf / "token", conf / "release.pub", root / "actions"]
    saved = [file.read_bytes() for file in before]
    pinned = conf / "release.pub"
    pinned.rename(root / "saved.pub")
    run("--version", "v0.1.4", success=False)
    pinned.symlink_to(root / "saved.pub")
    run("--version", "v0.1.4", success=False)
    pinned.unlink()
    (root / "saved.pub").rename(pinned)
    for args in [["--repo", "other/project"], ["--server", "wss://other.test/ws/agent"], ["--version", "v0.1.3"]]:
        run("--version", "v0.1.4", *args, success=False)
    run("--version", "v0.1.5", success=False)
    (dist / "moni-agent-linux-amd64").write_bytes(b"corrupt")
    stage(False)
    run("--version", "v0.1.4", success=False)
    (dist / "SHA256SUMS.sig").write_bytes(b"corrupt")
    stage(False)
    run("--version", "v0.1.4", success=False)
    assert saved == [file.read_bytes() for file in before]
    assert "github.com" not in (root / "requests").read_text()

    release("0.1.10")
    run("--version", "v0.1.10", ARCH="aarch64", OFFLINE="1")
    assert (root / "actions").read_text().splitlines()[-1] == "restart"
    assert "arm64" in binary.read_text() and "github.com/test/project/releases/download/v0.1.10/" in (root / "requests").read_text()
    assert (conf / "token").read_bytes() == saved[2]
    run("--version", "v0.1.10", "--token-stdin", token="mn_router_rotated")
    assert (conf / "token").read_text() == "mn_router_rotated\n"
    run("--uninstall")
    assert not binary.exists() and not service.exists() and not conf.exists()
    assert (root / "actions").read_text().splitlines()[-2:] == ["stop", "disable"]
    print("OpenWrt passed: signed mirror, both architectures, procd, release pins, fallback, upgrade, token rotation, uninstall")
