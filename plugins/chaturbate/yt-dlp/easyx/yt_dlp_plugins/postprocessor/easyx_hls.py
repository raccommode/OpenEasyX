"""Keep Chaturbate's HLS requests on the extractor's HTTP client during capture."""
import hashlib
import os
import re
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urljoin, urlsplit

from curl_cffi.requests import Session
from curl_cffi.requests.exceptions import RequestException
from yt_dlp.postprocessor.common import PostProcessor


SEQUENCE = re.compile(rb"(?m)^#EXT-X-MEDIA-SEQUENCE:(\d{1,20})$")
INIT = re.compile(rb'(?m)^#EXT-X-MAP:URI="([^"]+)"\n')
SEGMENT = re.compile(rb"(?m)^(?:#EXT-X-PROGRAM-DATE-TIME:[^\n]*\n)?#EXTINF:[^\n]*\n[^#\n][^\n]*\n")


def extend_window(previous, current):
    """Give FFmpeg time to open segments that just left a short live playlist."""
    # Only join contiguous full fragments of the same fMP4 rendition. Keep
    # the latest signed URLs for overlapping entries and never replay LL parts.
    if any(tag in previous or tag in current for tag in (
        b"#EXT-X-DISCONTINUITY", b"#EXT-X-KEY", b"#EXT-X-BYTERANGE", b"#EXT-X-GAP", b"#EXT-X-SKIP",
    )):
        return current
    old, new = SEQUENCE.search(previous), SEQUENCE.search(current)
    init = INIT.search(current)
    if not old or not new or not init or init.start() < new.end():
        return current
    if INIT.findall(previous) != [init[1]] or current.count(b"#EXT-X-MAP:") != 1:
        return current
    entries = SEGMENT.findall(previous)
    advance = int(new[1]) - int(old[1])
    if not 0 < advance <= len(entries) or previous.count(b"#EXTINF:") != len(entries):
        return current
    # Bound history even on an hours-long recording. These are references,
    # so a fragment the origin no longer serves still uses normal HTTP retries.
    keep = entries[max(0, advance - 12):advance]
    prefix = SEQUENCE.sub(b"#EXT-X-MEDIA-SEQUENCE:%d" % (int(new[1]) - len(keep)), current[:init.end()])
    return prefix + b"".join(keep) + current[init.end():]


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
        self.latest = {}
        self.init_paths = {}
        self.init_cache = OrderedDict()
        self.stopping = threading.Event()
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

    def follow(self, url, body):
        # Poll each rendition independently of FFmpeg's probes and media GETs.
        # A slow request on either input can otherwise cost an entire live window.
        target = re.search(rb"(?m)^#EXT-X-TARGETDURATION:(\d{1,4})$", body)
        interval = max(0.5, int(target[1]) / 2) if target else 1
        delay = interval
        while not self.stopping.wait(delay):
            start = time.monotonic()
            status, update = self.snapshot(url)
            delay = max(0.25, interval - (time.monotonic() - start))
            if status == 200:
                body = extend_window(body, update)
                self.latest[url] = (200, body)
                if b"#EXT-X-ENDLIST" in update:
                    return
            elif status in (401, 403, 404, 410):
                self.latest[url] = (status, None)
                return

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

        result = ("\n".join(map(rewrite, body.decode("utf-8-sig").splitlines())) + "\n").encode()
        if base in self.roots.values():
            init = INIT.search(result)
            if init:
                self.init_paths[base] = urlsplit(init[1].decode()).path
        return result

    def close(self):
        self.stopping.set()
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

    def media_headers(self, status, fields):
        self.send_response(status)
        for key, value in fields.items():
            self.send_header(key, value)
        if "Content-Length" not in fields:
            self.send_header("Connection", "close")
        self.end_headers()

    def do_GET(self):
        relay = self.server
        url = relay.roots.get(self.path) or relay.resources.get(self.path)
        if not url:
            return self.send_error(404)
        snapshot = relay.initial.pop(url, None) or relay.latest.get(url)
        if snapshot is not None:
            status, body = snapshot
            return self.send_playlist(body) if status == 200 else self.send_error(status)
        headers = {"Range": self.headers["Range"]} if "Range" in self.headers else {}
        cache_key = (self.path, headers.get("Range"))
        cached = relay.init_cache.get(cache_key)
        if cached:
            status, fields, data = cached
            self.media_headers(status, fields)
            return self.wfile.write(data)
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
                fields = {"Content-Type": kind}
                for key in ("Content-Length", "Content-Range", "Accept-Ranges"):
                    if key in response.headers:
                        fields[key] = response.headers[key]
                self.media_headers(response.status_code, fields)
                started = True
                # FFmpeg reopens the same init file on every playlist refresh.
                length = int(fields.get("Content-Length", "0"))
                data = bytearray() if self.path in relay.init_paths.values() and 0 < length <= 512 * 1024 else None
                for chunk in response.iter_content():
                    self.wfile.write(chunk)
                    if data is not None:
                        data.extend(chunk)
                if data is not None and len(data) == length:
                    with relay.lock:
                        relay.init_cache[cache_key] = (response.status_code, fields, data)
                        if len(relay.init_cache) > 4:
                            relay.init_cache.popitem(last=False)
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
        # Only the first GET uses the snapshot, even when the window advances.
        urls = [track["url"] for track in tracks]
        for track in tracks:
            track["url"] = relay.register(track["url"], root=True)
        if len(tracks) == 2:
            with ThreadPoolExecutor(max_workers=2) as pool:
                relay.initial.update(zip(urls, pool.map(relay.snapshot, urls)))
            for url, (status, body) in relay.initial.items():
                if status == 200 and b"#EXT-X-ENDLIST" not in body and INIT.search(body) and SEQUENCE.search(body):
                    relay.latest[url] = (status, body)
                    threading.Thread(target=relay.follow, args=(url, body), daemon=True).start()
        return [], info
