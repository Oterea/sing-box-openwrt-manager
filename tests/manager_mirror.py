"""Serve only disposable test feeds on the isolated OpenWrt loopback."""
import functools
import http.server
import ssl
from pathlib import Path


class TestFeed(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        flag = Path("tmp/interrupt-luci")
        if "/luci-app-" in self.path and flag.exists():
            flag.unlink()
            self.send_response(200)
            self.send_header("Content-Length", "16384")
            self.end_headers()
            self.wfile.write(b"interrupted download")
            self.close_connection = True
            return
        super().do_GET()


context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("tmp/manager-tls.pem", "tmp/manager-tls.key")
handler = functools.partial(TestFeed, directory="tmp/feed")
with http.server.ThreadingHTTPServer(("127.0.0.1", 443), handler) as server:
    server.socket = context.wrap_socket(server.socket, server_side=True)
    server.serve_forever()
