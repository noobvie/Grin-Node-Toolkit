"""Tiny HTTP layer shared by the public and the admin server: a router, JSON
helpers and the client IP.

Stdlib `http.server` only. A route function takes a `Request` and returns
`(status, body_dict)`; raising `HttpError` answers with that status. The client IP
comes from `X-Real-IP` and nothing else: the servers bind loopback, so the only
peer is nginx, which overwrites that header on every proxied request. A header
the client sent itself can therefore never reach a route.
"""

import json
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import ThreadingMixIn

NOT_FOUND = {"ok": False, "message": "Not found."}


class HttpError(Exception):
    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status = status
        self.body = dict(extra, ok=False, message=message)


def json_response(handler, status, body, headers=None, cors=True):
    raw = json.dumps(body).encode()
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(raw)))
    if cors:
        handler.send_header("Access-Control-Allow-Origin", "*")
    for k, v in (headers or {}).items():
        handler.send_header(k, v)
    handler.end_headers()
    handler.wfile.write(raw)


def client_ip(handler):
    """The address nginx saw (X-Real-IP), else the socket peer."""
    real = (handler.headers.get("X-Real-IP") or "").strip()
    return real or handler.client_address[0]


class Request:
    def __init__(self, handler):
        self.handler = handler
        parsed = urllib.parse.urlsplit(handler.path)
        self.path = parsed.path
        self.query = dict(urllib.parse.parse_qsl(parsed.query))
        self.headers = handler.headers
        self.ip = client_ip(handler)

    def read_form(self, limit):
        """The urlencoded body as a dict. 400 on a bad Content-Length, 413 over
        `limit` bytes."""
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            raise HttpError(400, "Bad Content-Length.")
        if length < 0:
            raise HttpError(400, "Bad Content-Length.")
        if length > limit:
            raise HttpError(413, "Request body too large.")
        body = self.handler.rfile.read(length).decode("utf-8", errors="replace")
        return dict(urllib.parse.parse_qsl(body))


class Router:
    def __init__(self, allow_methods="GET, POST, OPTIONS"):
        self.routes = {}
        self.allow_methods = allow_methods

    def add(self, method, path, fn):
        self.routes[(method, path)] = fn

    def handler_class(self):
        router = self

        class Handler(BaseHTTPRequestHandler):
            timeout = 30  # a stalled client frees its thread instead of holding it forever

            def log_message(self, fmt, *args):
                pass  # no access log: addresses must not reach the journal

            def _dispatch(self, method):
                req = Request(self)
                fn = router.routes.get((method, req.path))
                if fn is None:
                    json_response(self, 404, NOT_FOUND)
                    return
                try:
                    status, body = fn(req)
                except HttpError as exc:
                    status, body = exc.status, exc.body
                except Exception as exc:
                    print(f"[ERROR] {method} {req.path}: {type(exc).__name__}: {exc}",
                          file=sys.stderr, flush=True)
                    status, body = 500, {"ok": False, "message": "Server error."}
                json_response(self, status, body)

            def do_GET(self):
                self._dispatch("GET")

            def do_POST(self):
                self._dispatch("POST")

            def do_DELETE(self):
                self._dispatch("DELETE")

            def do_OPTIONS(self):
                self.send_response(204)
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Access-Control-Allow-Methods", router.allow_methods)
                self.send_header("Access-Control-Allow-Headers", "Content-Type")
                self.end_headers()

        return Handler


class ThreadedServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True
