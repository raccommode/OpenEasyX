"""Exercise the live window independently of FFmpeg's refresh timing."""
import runpy
import unittest
from pathlib import Path


extend_window = runpy.run_path(str(
    Path(__file__).parent / "yt-dlp/easyx/yt_dlp_plugins/postprocessor/easyx_hls.py"
))["extend_window"]


def playlist(first, token="new"):
    return (
        f'#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:{first}\n#EXT-X-MAP:URI="init.mp4"\n'
        + "".join(
            f'#EXT-X-PART:DURATION=0.25,URI="{i}.part"\n#EXTINF:1,\n{i}.m4s?{token}\n'
            for i in range(first, first + 4)
        )
    ).encode()


class LiveWindowTests(unittest.TestCase):
    def test_overlap_prefers_new_urls_and_omits_old_parts(self):
        result = extend_window(playlist(10, "old"), playlist(12))
        self.assertEqual(result, playlist(12).replace(b"SEQUENCE:12", b"SEQUENCE:10").replace(
            b'#EXT-X-PART:', b"#EXTINF:1,\n10.m4s?old\n#EXTINF:1,\n11.m4s?old\n#EXT-X-PART:", 1))

    def test_adjacent_windows_keep_bounded_history_through_the_last_segment(self):
        result = playlist(0)
        for seq in range(4, 101, 4):
            result = extend_window(result, playlist(seq))
        result = extend_window(result, playlist(100) + b"#EXT-X-ENDLIST\n")
        self.assertIn(b"#EXT-X-MEDIA-SEQUENCE:88\n", result)
        self.assertEqual([line for line in result.splitlines() if not line.startswith(b"#")],
                         [f"{i}.m4s?new".encode() for i in range(88, 104)])
        self.assertTrue(result.endswith(b"#EXT-X-ENDLIST\n"))

    def test_does_not_bridge_a_gap_reset_or_change_in_stream_format(self):
        for update in (playlist(8), playlist(20), playlist(12).replace(b"init.mp4", b"new-init.mp4"),
                       playlist(12).replace(b"#EXTINF:", b"#EXT-X-DISCONTINUITY\n#EXTINF:", 1),
                       playlist(12).replace(b"#EXTINF:", b"#EXT-X-KEY:METHOD=AES-128\n#EXTINF:", 1)):
            with self.subTest(update=update):
                self.assertEqual(extend_window(playlist(10), update), update)


if __name__ == "__main__":
    unittest.main()
