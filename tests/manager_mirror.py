"""Serve only disposable test feeds on the isolated OpenWrt loopback."""
import functools
import http.server
import ssl

context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("tmp/manager-tls.pem", "tmp/manager-tls.key")
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory="tmp/feed")
with http.server.ThreadingHTTPServer(("127.0.0.1", 443), handler) as server:
    server.socket = context.wrap_socket(server.socket, server_side=True)
    server.serve_forever()
