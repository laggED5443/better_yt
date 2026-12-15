#!/usr/bin/env python3
"""Receives debug logs from the app's "Send to PC" button.

Run in WSL:  python3 tools/log_receiver.py
Each upload is saved to logs/latest.log and logs/<timestamp>.log (the newest 50 are kept).
Opening http://<this PC's address>:8765/ in Safari on the phone checks that it's reachable.
"""
import datetime
import http.server
import pathlib
import socket
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
LOG_DIR = pathlib.Path(__file__).resolve().parent.parent / "logs"
KEEP = 50
MAX_BYTES = 5 * 1024 * 1024


def lan_address():
    # Picks the interface that routes outward; a UDP connect sends no packets.
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("192.168.0.1", 9))
        return s.getsockname()[0]
    except OSError:
        return "this PC's IP"
    finally:
        s.close()


class Handler(http.server.BaseHTTPRequestHandler):
    def _reply(self, code, text):
        body = text.encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        # Printed so a reachability check from the phone's Safari shows up here.
        print(f"GET {self.path} from {self.client_address[0]}", flush=True)
        self._reply(200, "BetterYT log receiver is running.\n")

    def do_POST(self):
        if self.path != "/log":
            return self._reply(404, "not found\n")
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BYTES:
            return self._reply(413, "bad length\n")
        text = self.rfile.read(length).decode("utf-8", errors="replace")
        LOG_DIR.mkdir(exist_ok=True)
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        (LOG_DIR / f"{stamp}.log").write_text(text)
        (LOG_DIR / "latest.log").write_text(text)
        for old in sorted(LOG_DIR.glob("2*.log"))[:-KEEP]:
            old.unlink()
        lines = text.count("\n") + 1
        print(f"{stamp}  {lines} lines from {self.client_address[0]} -> logs/latest.log", flush=True)
        self._reply(200, "ok\n")

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    server = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"Listening. In the app's debug overlay, the PC address is {lan_address()}"
          f"{'' if PORT == 8765 else f':{PORT}'}  (Ctrl+C to stop)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
