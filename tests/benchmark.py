"""Compare fresh processes inside the same OpenWrt root, including file I/O."""
import subprocess
import shutil
import statistics
import sys
import time
from pathlib import Path

root = Path(sys.argv[1])
chroot = shutil.which("chroot")
profile = "/etc/sing-box-openwrt-manager/profiles/bench.json"
inspect = {
    "ucode-1.0.4": ["ucode", "/opt/manager-tests/tests/baseline/check.uc", profile],
    "go-2.2.18": ["/usr/bin/sing-box-openwrt-manager", "inspect", profile],
}


def measure(command):
    # GNU time forks after exec, so Python's own peak RSS stays out of the sample.
    rss = root.parent / "peak-kib"
    start = time.monotonic_ns()
    subprocess.run(["/usr/bin/time", "-f", "%M", "-o", str(rss),
                    chroot, str(root), *command], check=True,
                   env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin"},
                   stdout=subprocess.DEVNULL)
    elapsed = (time.monotonic_ns() - start) / 1e6
    return elapsed, int(rss.read_text())


check = {
    "shell-1.0.4": ["/bin/sh", "-c", ". /lib/functions.sh; "
                    ". /opt/manager-tests/tests/baseline/manager.sh; "
                    "LIB=/opt/manager-tests/tests/baseline; manage check"],
    "go-2.2.18": ["/usr/bin/sing-box-openwrt-manager", "check"],
}

for size in (1, 5, 8):
    prefix = (b'{"inbounds":[{"type":"mixed","listen_port":31789}],'
              b'"route":{"rules":[{"action":"reject","domain":[')
    item = b'"test000000.example.org",'
    count = (size * 2**20 - len(prefix) - 32) // len(item)
    payload = prefix + b','.join(b'"test%06d.example.org"' % i for i in range(count))
    path = root / profile.lstrip("/")
    path.write_bytes((payload + b']}]}}').ljust(size * 2**20))
    for stage, commands in [("inspect", inspect), ("check", check)]:
        for name, command in commands.items():
            measure(command)
            ms, rss = zip(*(measure(command) for _ in range(5)))
            print(f"BENCH {stage} {size}MiB {name} median={statistics.median(ms):.2f}ms "
                  f"median_peak_rss={statistics.median(rss)}KiB", flush=True)
    path.unlink()
