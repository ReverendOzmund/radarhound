"""Start Radarhound's server on port 8686 (PORT to change it), on IPv4 and IPv6 at once when the machine has
IPv6, and IPv4 alone when it doesn't (Docker's default network).

Uvicorn's own --host :: listens on IPv6 only (asyncio sets IPV6_V6ONLY), so 127.0.0.1 got nothing; and with
--host 0.0.0.0 rootless Podman's ::1 for "localhost" got an empty reply. One dual-stack socket answers both."""
import logging
import os
import socket
import sys

import uvicorn


def _reuse(s: socket.socket):
    # On Windows SO_REUSEADDR lets a second server bind the same port (both "work", requests go to either);
    # there SO_EXCLUSIVEADDRUSE is what makes a second copy fail cleanly instead.
    if sys.platform == "win32":
        s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    else:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)


def listen_socket(port: int) -> socket.socket:
    try:
        s = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
        _reuse(s)
        s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)      # IPv4 too, as ::ffff:a.b.c.d
        s.bind(("::", port))
        where = f"http://[::]:{port} (IPv4 and IPv6)"
    except OSError:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        _reuse(s)
        s.bind(("0.0.0.0", port))
        where = f"http://0.0.0.0:{port} (IPv4)"
    s.listen(2048)
    s.set_inheritable(True)
    logging.getLogger("uvicorn.error").info("Radarhound listening on %s", where)
    return s


def main():
    port = int(os.getenv("PORT", "8686"))
    config = uvicorn.Config("app.main:app", log_level="info", proxy_headers=True)
    server = uvicorn.Server(config)
    server.run(sockets=[listen_socket(port)])


if __name__ == "__main__":
    main()
