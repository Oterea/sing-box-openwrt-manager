"""Exercise installed manager jobs against a private OpenWrt loopback server."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import subprocess
from threading import Event, Thread
import time

pkg = "sing-box-openwrt-manager"
service = "/etc/init.d/" + pkg
state = Path("/tmp") / pkg
calls = []
started = Event()
send_quota = True
status = 200


class Source(BaseHTTPRequestHandler):
    def do_GET(self):
        calls.append(self.path)
        started.set()
        time.sleep(.5)
        self.send_response(status)
        if send_quota:
            self.send_header("Subscription-Userinfo", "upload=8;download=12")
            self.send_header("Subscription-Userinfo", "total=100")
        self.end_headers()
        self.wfile.write(Path("/tmp/original.json").read_bytes())


def set_option(option, value):
    subprocess.run(["uci", "set", pkg + "." + option + "=" + value], check=True)


def commit():
    subprocess.run(["uci", "commit", pkg], check=True)


def run(*args):
    subprocess.run([service, *args], check=True, timeout=25)


def concurrent_refresh(expected):
    started.clear()
    calls.clear()
    with subprocess.Popen([service, "refresh", "demo"]) as first:
        assert started.wait(5)
        with subprocess.Popen([service, "refresh", "demo"]) as second:
            assert first.wait(timeout=10) == expected
            assert second.wait(timeout=10) == expected
    assert calls == ["/config"], calls


with HTTPServer(("127.0.0.1", 0), Source) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    set_option("demo.url", "http://127.0.0.1:%d/config" % server.server_port)
    set_option("demo.retries", "0")
    set_option("main.profile", "subscription:demo")
    commit()
    concurrent_refresh(0)
    quota = state / "quota.demo"
    before = quota.read_text()
    assert '"total":100' in before and '"upload":8' in before
    send_quota = False
    run("refresh", "demo")
    assert quota.read_text() == before
    status = 404
    concurrent_refresh(1)
    run("start")
    assert len(calls) == 1
    status = 200
    calls.clear()
    # The installed procd clock also fires at minute boundaries. Keep the
    # three explicit ticks inside one minute, then disarm both schedules.
    remaining = 60 - time.time() % 60
    if remaining < 15:
        time.sleep(remaining + 1)
    set_option("demo.update_cron", "* * * * *")
    set_option("main.restart_cron", "* * * * *")
    commit()
    run("tick")
    assert calls == ["/config"], calls
    status = 404
    run("tick")
    assert "定时重启完成，demo 远程更新失败，已使用同源缓存" in (state / "app.log").read_text()
    set_option("demo.auto_apply", "0")
    set_option("demo.prefer", "cache")
    commit()
    combined = subprocess.run([service, "tick"], capture_output=True, text=True, timeout=20)
    assert combined.returncode == 1 and "定时重启完成" in combined.stdout and "订阅更新失败" in combined.stdout, combined
    for option in ("demo.update_cron", "main.restart_cron"):
        subprocess.run(["uci", "delete", pkg + "." + option], check=True)
    commit()
    run("running")
    # Simulate a slow updater. Restart must not wait for a fresh download.
    with subprocess.Popen(["flock", str(state / "subscription.demo.lock"), "sh", "-c",
                           "echo ready; read end"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as holder:
        assert holder.stdout.readline().strip() == b"ready"
        try:
            result = subprocess.check_output([service, "restart"], timeout=25)
            assert "更新仍在进行，已使用同源缓存" in result.decode()
        finally:
            holder.communicate(b"end\n")
    print("PASS same-source lock fallback and separate restart/refresh results")
    set_option("demo.prefer", "remote")
    commit()
    calls.clear()
    # Hold both slots while the service waits out the real 30-second deadline.
    with subprocess.Popen(["flock", str(state / "download0.lock"), "flock",
                           str(state / "download1.lock"), "sh", "-c",
                           "echo ready; read end"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as holder:
        assert holder.stdout.readline().strip() == b"ready"
        try:
            result = subprocess.check_output([service, "restart"], timeout=50)
            assert "已使用同源缓存" in result.decode() and not calls
            assert "下载队列已满" in (state / "sub.demo").read_text()
        finally:
            holder.communicate(b"end\n")
    run("stop")
    set_option("demo.user_agent", "different")
    commit()
    status = 404
    assert subprocess.run([service, "start"], timeout=15).returncode == 1
    assert not (state / "active").exists()
    server.shutdown()
print("PASS concurrent success and failure reuse, quota retention, cache isolation and combined tick")
