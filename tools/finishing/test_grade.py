import hashlib
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib

import numpy as np
from PIL import Image, ImageCms, PngImagePlugin

import grade


def asset(path):
    return {"path": str(path), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}


class GradeTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.preview = self.root / "preview.png"
        ramp = np.tile(np.arange(30, 210, 2, dtype=np.uint8), (21, 1))
        self.rgb = np.stack([ramp, ramp // 2, ramp // 4], axis=-1)
        self.source = self.save("candidate", self.rgb)

    def save(self, stem, rgb, **options):
        path = self.root / (stem + ".png")
        Image.fromarray(rgb).save(path, **options)
        return asset(path)

    def request(self, targets, tags=()):
        return {"source": self.source, "targets": targets, "lookTags": list(tags),
                "previewPath": str(self.preview)}

    def pixels(self):
        with Image.open(self.preview) as image:
            return np.array(image)

    def test_eligible_saturation_converges_without_recoloring(self):
        for tag, candidate, reference, sign in [
            ("muted", (150, 80, 100), (110, 110, 110), -1),
            ("high_saturation", (125, 95, 111), (145, 58, 115), 1),
        ]:
            with self.subTest(tag=tag):
                self.source = self.save("candidate", np.full((8, 9, 3), candidate, np.uint8))
                target = self.save("target", np.full((13, 8, 3), reference, np.uint8))
                report = grade.run(self.request([{**target, "id": "look", "roles": ["photo_look"]}], [tag]))
                self.assertTrue(0 < sign * report["global"]["saturation"] <= 12)
                stats = report["measurement"]
                self.assertGreater(sign * (stats["after"]["saturationP50"] - stats["source"]["saturationP50"]), 0)
                self.assertNotIn("lumaSpread", stats["targets"][0])
                colors = self.pixels()[0, 0].astype(float)
                self.assertLess(abs((colors[2] - colors[1]) / (colors[0] - colors[1]) -
                                    (candidate[2] - candidate[1]) / (candidate[0] - candidate[1])), 0.03)

    def test_unsupported_roles_never_drive_grade_or_disclose_pixel_metrics(self):
        bad = self.root / "not-an-image"
        bad.write_bytes(b"not intended to be decoded")
        target = {**asset(bad), "id": "identity", "roles": ["pose", "composition", "identity", "wardrobe"],
                  "recorded": {"tone": {"p10": 0, "p90": 1}, "color": {"p50": 0}},
                  "cues": [{"role": "photo_look", "field": "black_white"}]}
        report = grade.run(self.request([target], ["black_white"]))
        self.assertEqual(set(report["measurement"]["targets"][0]), {"id", "sha256", "roles"})
        self.assertTrue(report["checks"]["noOp"])
        np.testing.assert_array_equal(self.pixels(), self.rgb)
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            grade.run(self.request([{**target, "sha256": "0" * 64}]))

    def test_lighting_converges_without_reproducing_reference_colors(self):
        ramp = np.tile(np.arange(70, 176, dtype=np.uint8), (27, 1))
        self.rgb = np.stack([ramp, ramp - 10, ramp - 20], axis=-1)
        self.source = self.save("candidate", self.rgb)
        target = self.save("hard-light", np.tile(np.array([[(20, 5, 30), (245, 245, 185)]], dtype=np.uint8), (9, 23, 1)))
        request = self.request([{**target, "id": "light", "roles": ["lighting"]}], ["black_white", "muted"])
        a = grade.run(request)
        outfile = self.preview.read_bytes()
        b = grade.run(request)
        self.assertEqual(a, b)
        self.assertEqual(outfile, self.preview.read_bytes())
        self.assertEqual(a["global"], {})
        self.assertTrue(a["checks"]["sameDimensions"] and a["checks"]["monotoneToneCurve"])
        s = a["measurement"]
        self.assertGreater(s["after"]["lumaSpread"], s["source"]["lumaSpread"])
        self.assertLess(abs(s["after"]["saturationP50"] - s["source"]["saturationP50"]), 0.01)
        self.assertNotIn("saturationP50", s["targets"][0])
        self.assertGreater(a["delta"]["changedPixels"], 0)
        self.assertEqual(self.pixels().shape, self.rgb.shape)
        self.assertTrue((np.diff(self.pixels()[0].astype(int), axis=0) >= 0).all())
        with Image.open(self.preview) as im:
            self.assertIn("srgb", im.info)
            self.assertNotIn("exif", im.info)

    def test_equal_target_and_unsupported_or_opposing_directions_hold(self):
        equal = {**self.source, "id": "match", "roles": ["lighting", "photo_look"]}
        self.assertTrue(grade.run(self.request([equal], ["muted"]))["checks"]["noOp"])
        neutral = self.save("neutral", np.full((5, 5, 3), 150, dtype=np.uint8))
        target = {**neutral, "id": "neutral", "roles": ["photo_look"], "cues": ["black_white"]}
        for tags in [[], ["high_saturation"], ["monochrome"], ["grain"]]:
            self.assertTrue(grade.run(self.request([target], tags))["checks"]["noOp"])
        np.testing.assert_array_equal(self.pixels(), self.rgb)

    def test_explicit_black_white_and_already_achromatic(self):
        target = {**self.source, "id": "look", "roles": ["photo_look"]}
        report = grade.run(self.request([target], ["black_white"]))
        self.assertEqual(report["global"]["saturation"], -100)
        pixels = self.pixels()
        np.testing.assert_array_equal(pixels[..., 0], pixels[..., 1])
        np.testing.assert_array_equal(pixels[..., 1], pixels[..., 2])
        self.source = self.save("gray", pixels)
        report = grade.run(self.request([target], ["black_white"]))
        self.assertTrue(report["checks"]["noOp"])
        self.assertEqual(report["global"], {})

    def test_failed_or_ineffective_tone_check_holds(self):
        # Both percentiles lie below the curve's first knee, where a proposed
        # contrast increase darkens both patches and *shrinks* their linear span.
        raw = np.tile(np.array([[(10, 10, 10), (45, 45, 45)]], dtype=np.uint8), (8, 12, 1))
        self.source = self.save("dark", raw)
        bright = np.tile(np.array([[(0, 0, 0), (230, 230, 230)]], dtype=np.uint8), (8, 12, 1))
        target = {**self.save("light", bright), "id": "light", "roles": ["lighting"]}
        report = grade.run(self.request([target]))
        self.assertTrue(report["checks"]["noOp"])
        self.assertTrue(any("Withheld" in n for n in report["notes"]))

    def test_sources_and_existing_preview_survive_failures(self):
        req = self.request([])
        self.preview.write_bytes(b"older valid output")
        bad = {**self.source, "sha256": "1" * 64}
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            grade.run({**req, "source": bad})
        self.assertEqual(self.preview.read_bytes(), b"older valid output")
        with self.assertRaisesRegex(ValueError, "overwrite"):
            grade.run({**req, "previewPath": self.source["path"]})
        self.assertEqual(asset(Path(self.source["path"])), self.source)

    def test_icc_precision_transparency_and_gamma_handling(self):
        profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
        self.source = self.save("tagged", self.rgb, icc_profile=profile)
        report = grade.run(self.request([]))
        np.testing.assert_array_equal(self.pixels(), self.rgb)
        self.assertIn("ICC converted", report["measurement"]["source"]["colorHandling"])
        self.source = self.save("bad-profile", self.rgb, icc_profile=b"not an ICC")
        with self.assertRaisesRegex(ValueError, "ICC"):
            grade.run(self.request([]))
        self.source = self.save("rgba", np.zeros((3, 4, 4), np.uint8))
        with self.assertRaisesRegex(ValueError, "mode"):
            grade.run(self.request([]))
        png = PngImagePlugin.PngInfo()
        png.add(b"gAMA", struct.pack(">I", 100000))
        self.source = self.save("linear", self.rgb, pnginfo=png)
        with self.assertRaisesRegex(ValueError, "gamma"):
            grade.run(self.request([]))
        # A real RGB16 PNG, which Pillow's mode alone would misreport as RGB8.
        def chunk(name, data):
            return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))
        path = self.root / "deeper.png"
        path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 16, 2, 0, 0, 0)) +
                         chunk(b"IDAT", zlib.compress(b"\0" * 7)) + chunk(b"IEND", b""))
        self.source = asset(path)
        with self.assertRaisesRegex(ValueError, "bit depth 16"):
            grade.run(self.request([]))

    def test_jpeg_precision_and_rotated_candidate_fail_before_preview_write(self):
        path = self.root / "photo.jpg"
        exif = Image.Exif()
        exif[274] = 6
        Image.fromarray(self.rgb).save(path, exif=exif)
        self.source = asset(path)
        with self.assertRaisesRegex(ValueError, "orientation"):
            grade.run(self.request([]))
        # Mutate only the precision byte in a real JPEG frame header.
        jpeg = bytearray(path.read_bytes())
        sof = jpeg.index(b"\xff\xc0")
        jpeg[sof + 4] = 12
        path.write_bytes(jpeg)
        self.source = asset(path)
        with self.assertRaisesRegex(ValueError, "12-bit"):
            grade.run(self.request([]))
        self.assertFalse(self.preview.exists())

    def test_cli_returns_one_utf8_json_receipt_and_clean_failure(self):
        req = self.request([])
        req["previewPath"] = str(self.root / "预览.png")
        cli = [sys.executable, str(Path(grade.__file__))]
        proc = subprocess.run(cli, input=json.dumps(req, ensure_ascii=False).encode(), capture_output=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(json.loads(proc.stdout)["checks"]["noOp"])
        self.assertTrue(Path(req["previewPath"]).is_file())
        proc = subprocess.run(cli, input=b"{", capture_output=True)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("error", json.loads(proc.stdout))


if __name__ == "__main__":
    unittest.main()
