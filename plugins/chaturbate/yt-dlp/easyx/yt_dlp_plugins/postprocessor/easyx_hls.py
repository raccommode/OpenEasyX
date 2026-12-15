"""Keep Chaturbate's HLS requests on the extractor's HTTP client during capture."""
import hashlib
import os
import re
import threading
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urljoin, urlsplit

from curl_cffi.requests import Session
from curl_cffi.requests.exceptions import RequestException
from yt_dlp.postprocessor.common import PostProcessor


class Relay(ThreadingHTTPServer):
    def __init__(self, downloader, tracks):
        super().__init__(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server_port}"
        self.client = Session(
            impersonate=downloader.params["impersonate"].client,
            interface=downloader.params.get("source_address"),
            headers={"Referer": "https://chaturbate.com/", "Origin": "https://chaturbate.com"},
            timeout=12, allow_redirects=False,
        )
        self.key = os.urandom(32)
        self.origins = {urlsplit(track["url"])[:2] for track in tracks}
        self.roots = {}
        self.initial = {}
        self.resources = OrderedDict()
        self.lock = threading.Lock()

    def register(self, url, *, root=False):
        # No arbitrary target URL in the loopback API. Keep playlist URLs stable
        # across reloads and bound the segment history on long recordings.
        token = hashlib.blake2s(url.encode(), key=self.key, digest_size=16).hexdigest()
        ext = re.search(r"\.[a-zA-Z0-9]{1,8}$", urlsplit(url).path)
        path = "/" + token + (ext[0] if ext else "")
        if root:
            self.roots[path] = url
        else:
            with self.lock:
                self.resources[path] = url
                self.resources.move_to_end(path)
                if len(self.resources) > 2048:
                    self.resources.popitem(last=False)
        return self.base + path

    def snapshot(self, url):
        try:
            with self.client.stream("GET", url, accept_encoding="identity") as response:
                if response.status_code not in (200, 206):
                    return response.status_code, None
                return 200, self.playlist(response, url)
        except (RequestException, ValueError, OSError):
            return 502, None

    def playlist(self, response, base):
        body = bytearray()
        for chunk in response.iter_content():
            body.extend(chunk)
            if len(body) > 2 * 1024 * 1024:
                raise ValueError("Oversized playlist")
        if not body.startswith(b"#EXTM3U"):
            raise ValueError("Invalid playlist")

        def local(uri):
            url = urljoin(base, uri)
            if urlsplit(url)[:2] not in self.origins:
                raise ValueError("Unexpected HLS origin")
            return self.register(url)

        def rewrite(line):
            if line.startswith("#"):
                return re.sub(r'URI="([^"]+)"', lambda m: f'URI="{local(m[1])}"', line)
            return local(line.strip()) if line.strip() else ""

        return ("\n".join(map(rewrite, body.decode("utf-8-sig").splitlines())) + "\n").encode()

    def close(self):
        self.shutdown()
        self.server_close()
        self.client.close()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass  # Do not log signed URLs or loopback tokens.

    def send_playlist(self, body):
        self.send_response(200)
        self.send_header("Content-Type", "application/vnd.apple.mpegurl")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        relay = self.server
        url = relay.roots.get(self.path) or relay.resources.get(self.path)
        if not url:
            return self.send_error(404)
        initial = relay.initial.pop(url, None)
        if initial is not None:
            status, body = initial
            return self.send_playlist(body) if status == 200 else self.send_error(status)
        headers = {"Range": self.headers["Range"]} if "Range" in self.headers else {}
        started = False
        try:
            with relay.client.stream("GET", url, headers=headers, accept_encoding="identity") as response:
                if response.status_code not in (200, 206):
                    return self.send_error(response.status_code)
                kind = response.headers.get("content-type", "application/octet-stream")
                if self.path.endswith(".m3u8") or "mpegurl" in kind.lower():
                    body = relay.playlist(response, url)
                    started = True
                    return self.send_playlist(body)
                self.send_response(response.status_code)
                self.send_header("Content-Type", kind)
                for key in ("Content-Length", "Content-Range", "Accept-Ranges"):
                    if key in response.headers:
                        self.send_header(key, response.headers[key])
                if "Content-Length" not in response.headers:
                    self.send_header("Connection", "close")
                self.end_headers()
                started = True
                for chunk in response.iter_content():
                    self.wfile.write(chunk)
        except (RequestException, ValueError, OSError):
            # A truncated segment must stay truncated so FFmpeg can resume it.
            self.close_connection = True
            if not started:
                self.send_error(502)


class EasyXHlsPP(PostProcessor):
    def run(self, info):
        tracks = info.get("requested_formats") or [info]
        relay = Relay(self._downloader, tracks)
        threading.Thread(target=relay.serve_forever, daemon=True).start()
        self._downloader.add_close_hook(relay.close)
        # FFmpeg probes video before opening audio. Read both live windows now
        # so a slow first probe cannot advance the starting point of one track.
        # Only the first GET uses the snapshot. All refreshes go to the edge.
        if len(tracks) == 2:
            urls = [track["url"] for track in tracks]
            with ThreadPoolExecutor(max_workers=2) as pool:
                relay.initial.update(zip(urls, pool.map(relay.snapshot, urls)))
        for track in tracks:
            track["url"] = relay.register(track["url"], root=True)
        return [], info
