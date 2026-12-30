"""Compare fresh processes inside the same OpenWrt root, including file I/O."""
import os
import shutil
import statistics
import sys
import time
from pathlib import Path

root = Path(sys.argv[1])
chroot = shutil.which("chroot")
commands = {
    "ucode-1.0.4": ["ucode", "/opt/manager-tests/tests/baseline/check.uc"],
    "go-2.0.0": ["/usr/bin/sing-box-openwrt-manager", "inspect"],
}


def measure(command):
    start = time.monotonic_ns()
    pid = os.posix_spawn(chroot, [chroot, str(root), *command, "/tmp/bench.json"],
                         {"PATH": "/usr/bin:/bin"}, file_actions=[
                             (os.POSIX_SPAWN_OPEN, 1, "/dev/null", os.O_WRONLY, 0)])
    _, status, usage = os.wait4(pid, 0)
    if status:
        raise RuntimeError(command)
    return (time.monotonic_ns() - start) / 1e6, usage.ru_maxrss


for size in (1, 5, 8):
    prefix = b'{"inbounds":[{"type":"mixed","listen_port":31789}],"outbounds":['
    item = b'{"type":"socks","server":"example.org","server_port":1080},'
    payload = prefix + item * ((size * 2**20 - len(prefix) - 32) // len(item))
    path = root / "tmp/bench.json"
    path.write_bytes((payload + b'{"type":"direct"}]}').ljust(size * 2**20))
    for name, command in commands.items():
        measure(command)
        ms, rss = zip(*(measure(command) for _ in range(5)))
        print(f"BENCH inspect {size}MiB {name} median={statistics.median(ms):.2f}ms "
              f"median_peak_rss={statistics.median(rss)}KiB")
    path.unlink()
