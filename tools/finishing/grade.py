"""Photo-Star local photographic grading. Read one UTF-8 JSON request on stdin, emit one JSON receipt."""

import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile

import numpy as np
from PIL import Image, ImageCms, JpegImagePlugin, PngImagePlugin


LUMA = np.array([0.2126, 0.7152, 0.0722], dtype=np.float64)
CODES = np.arange(256, dtype=np.float32) / 255
LINEAR = np.where(CODES <= 0.04045, CODES / 12.92, ((CODES + 0.055) / 1.055) ** 2.4)
CURVE_X = [0.0, 0.25, 0.5, 0.75, 1.0]
TONE_DEADBAND = 0.06
CHROMA_DEADBAND = 0.02
MAX_TONE_SHIFT = 0.025
MAX_SATURATION_CHANGE = 0.12
MIN_METRIC_IMPROVEMENT = 0.001


def verified_input(item):
    path = Path(item["path"])
    expected = item["sha256"]
    if not isinstance(expected, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", expected):
        raise ValueError("Missing or malformed SHA-256 for " + str(path))
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected.lower():
        raise ValueError("SHA-256 mismatch for " + str(path))
    return data


def png_color_info(data):
    # PIL exposes 16-bit RGB PNG as mode RGB, quantized to 8 bits. Check IHDR.
    if data[24] != 8:
        raise ValueError(f"Unsupported PNG bit depth {data[24]}. An 8-bit input is required.")
    offset = 8
    chunks = set()
    while offset + 12 <= len(data):
        size = int.from_bytes(data[offset:offset + 4], "big")
        kind = data[offset + 4:offset + 8]
        chunks.add(kind)
        if kind == b"IDAT":
            break
        offset += 12 + size
    if chunks.intersection({b"cICP", b"cLLI", b"mDCV"}):
        raise ValueError("Unsupported PNG HDR or non-ICC color encoding")
    return chunks


def open_srgb(data, candidate):
    # Generic format discovery swallows the JPEG decoder's unsupported-precision
    # detail. Keep the actual diagnostic for e.g. 12-bit JPEG candidates.
    stream = io.BytesIO(data)
    try:
        decoded = JpegImagePlugin.JpegImageFile(stream) if data.startswith(b"\xff\xd8\xff") else Image.open(stream)
    except (SyntaxError, OSError) as error:
        raise ValueError(f"Cannot decode input as a supported 8-bit image: {error}") from error
    with decoded as image:
        mode = image.mode
        if image.format not in {"PNG", "JPEG"} or getattr(image, "n_frames", 1) != 1:
            raise ValueError("Expected a single-frame PNG or JPEG")
        if mode not in {"RGB", "L"} or "transparency" in image.info:
            raise ValueError(f"Unsupported input mode {mode} or transparency")
        if candidate and image.getexif().get(274, 1) != 1:
            raise ValueError("Candidate has a non-identity EXIF orientation")
        chunks = png_color_info(data) if image.format == "PNG" else set()
        if image.format == "JPEG" and image.bits != 8:
            raise ValueError(f"Unsupported JPEG precision {image.bits}")
        info = image.info
        profile = info.get("icc_profile")
        if ("icc_profile" in info or b"iCCP" in chunks) and not profile:
            raise ValueError("Embedded ICC profile could not be decoded")
        if profile:
            try:
                rgb = ImageCms.profileToProfile(
                    image, io.BytesIO(profile), ImageCms.createProfile("sRGB"),
                    outputMode="RGB", renderingIntent=ImageCms.Intent.RELATIVE_COLORIMETRIC,
                )
            except (ImageCms.PyCMSError, OSError, ValueError) as error:
                raise ValueError("Unsupported or invalid embedded ICC profile") from error
            handling = "embedded ICC converted to sRGB (relative colorimetric)"
        else:
            if "gamma" in info and abs(info["gamma"] - 0.45455) > 0.0001:
                raise ValueError("Unsupported PNG gamma without ICC")
            srgb_xy = (0.3127, 0.3290, 0.6400, 0.3300, 0.3000, 0.6000, 0.1500, 0.0600)
            if "chromaticity" in info and not np.allclose(info["chromaticity"], srgb_xy, atol=0.0001):
                raise ValueError("Unsupported PNG primaries without ICC")
            if image.format == "JPEG":
                # EXIF ColorSpace 65535 = uncalibrated, 2 = Adobe RGB.
                exif = image.getexif()
                color_space = exif.get_ifd(34665).get(40961, exif.get(40961))
                if color_space not in {None, 1}:
                    raise ValueError("JPEG has non-sRGB EXIF color space without ICC")
            rgb = image.convert("RGB")
            handling = "declared sRGB" if "srgb" in info else "untagged or sRGB-compatible, assumed sRGB"
        return rgb, {"width": image.width, "height": image.height, "inputMode": mode,
                     "inputFormat": image.format, "inputBitDepth": 8, "colorHandling": handling}


def measure(image, tone=True, color=True):
    # Work in strips to limit intermediates while using *every* input pixel.
    sample = np.asarray(image)
    values = np.empty(sample.shape[:2], dtype=np.float32)
    result = {"samplePixels": image.width * image.height}
    if tone:
        for start in range(0, image.height, 128):
            rgb = sample[start:start + 128]
            values[start:start + 128] = (0.2126 * LINEAR[rgb[..., 0]] + 0.7152 * LINEAR[rgb[..., 1]]
                                         + 0.0722 * LINEAR[rgb[..., 2]])
        p10, p50, p90 = np.percentile(values, [10, 50, 90], overwrite_input=True)
        result.update({key: round(float(value), 8) for key, value in
                       zip(("lumaP10", "lumaP50", "lumaP90", "lumaSpread"), (p10, p50, p90, p90 - p10))})
    if color:
        for start in range(0, image.height, 128):
            rgb = CODES[sample[start:start + 128]]
            high = rgb.max(axis=2)
            values[start:start + 128] = np.divide(high - rgb.min(axis=2), high,
                                                   out=np.zeros_like(high), where=high > 0)
        result["achromatic"] = not bool(np.any(values))
        result["saturationP50"] = round(float(np.median(values, overwrite_input=True)), 8)
    return result


def strings(value, name):
    if not isinstance(value, list) or not all(isinstance(x, str) for x in value):
        raise ValueError(name + " must be a string array")
    return set(value)


def target_measurement(target, data):
    roles = strings(target["roles"], "roles")
    evidence = {"id": target["id"], "sha256": target["sha256"].lower(), "roles": sorted(roles)}
    tone, color = "lighting" in roles, "photo_look" in roles
    if tone or color:
        reference, metadata = open_srgb(data, False)
        with reference:
            evidence.update(metadata)
            evidence.update(measure(reference, tone, color))
        if tone:
            evidence["toneOrigin"] = "selected_reference_pixels"
        if color:
            evidence["colorOrigin"] = "selected_reference_pixels"
    return evidence


def recipe(source, targets, tags):
    lighting = [t["lumaSpread"] for t in targets if "lumaSpread" in t]
    looks = [t["saturationP50"] for t in targets if "saturationP50" in t]
    shift, saturation = 0.0, 0.0
    notes = []
    if lighting:
        difference = float(np.median(lighting)) - source["lumaSpread"]
        if abs(difference) > TONE_DEADBAND:
            shift = round(math.copysign(min(MAX_TONE_SHIFT, (abs(difference) - TONE_DEADBAND) * 0.14), difference), 6)
    if "high_saturation" in tags and tags.intersection({"muted", "black_white"}):
        raise ValueError("Conflicting requested saturation directions")
    if looks and "black_white" in tags and not source["achromatic"]:
        saturation = -100.0
        notes.append("Explicit black_white direction authorizes achromatic output.")
    elif looks and tags.intersection({"muted", "high_saturation"}):
        difference = float(np.median(looks)) - source["saturationP50"]
        sign = -1 if "muted" in tags else 1
        distance = sign * difference - CHROMA_DEADBAND
        if distance > 0 and source["saturationP50"] > 0:
            fraction = min(MAX_SATURATION_CHANGE, 0.35 * distance / source["saturationP50"])
            saturation = round(100 * sign * fraction, 4)
    if not shift:
        notes.append("Tone curve held at identity.")
    if not saturation:
        notes.append("Saturation held at its source setting.")
    curve = [[x, round(y, 6)] for x, y in zip(CURVE_X, (0, 0.25 - shift, 0.5, 0.75 + shift, 1))]
    return curve, saturation, notes


def apply_grade(image, curve, saturation):
    source = np.asarray(image)
    output = source.copy()
    changed = total = maximum = 0
    knots = [pair[1] for pair in curve]
    do_tone = knots != CURVE_X
    if do_tone or saturation:
        for start in range(0, source.shape[0], 128):
            original = source[start:start + 128]
            rgb = original.astype(np.float64) / 255
            y = (rgb @ LUMA)[:, :, None]
            if saturation == -100:
                rgb = np.repeat(y, 3, axis=2)
            elif saturation:
                chroma = rgb - y
                extra = (saturation / 100) * chroma
                # Scale all three chroma components together at a gamut boundary.
                headroom = np.where(extra > 0, 1 - rgb, rgb)
                ratios = np.divide(headroom, np.abs(extra), out=np.ones_like(extra), where=extra != 0)
                rgb += np.minimum(1, ratios.min(axis=2, keepdims=True)) * extra
            if do_tone:
                requested = np.interp(y, CURVE_X, knots) - y
                # Change value along the same RGB ray. This preserves hue and HSV
                # saturation up to 8-bit rounding, including for lighting-only refs.
                gain = np.divide(y + requested, y, out=np.ones_like(y), where=y > 0)
                high = rgb.max(axis=2, keepdims=True)
                gamut = np.divide(1, high, out=np.ones_like(high), where=high > 0)
                rgb *= np.minimum(gain, gamut)
            result = np.rint(np.clip(rgb, 0, 1) * 255).astype(np.uint8)
            output[start:start + 128] = result
            delta = np.abs(result.astype(np.int16) - original)
            changed += int(np.any(delta, axis=2).sum())
            total += int(delta.sum())
            maximum = max(maximum, int(delta.max()))
    return Image.fromarray(output), {
        "domain": "sRGB 8-bit RGB after input profile normalization",
        "changedPixelFraction": round(changed / (image.width * image.height), 8),
        "changedPixels": changed, "meanAbsChannel8": round(total / source.size, 6),
        "maxAbsChannel8": maximum,
    }


def checked_grade(image, before, measured, curve, saturation, notes):
    identity = [[x, x] for x in CURVE_X]
    # Prefer the requested color direction when the combined adjustments conflict.
    proposals = [(curve, saturation)]
    if curve != identity and saturation:
        proposals.append((identity, saturation))
        if saturation != -100:
            proposals.append((curve, 0.0))
    if curve != identity or saturation:
        proposals.append((identity, 0.0))
    for candidate_curve, candidate_saturation in proposals:
        result, delta = apply_grade(image, candidate_curve, candidate_saturation)
        after = {"width": result.width, "height": result.height, **measure(result)}
        for field, active in [("lumaSpread", candidate_curve != identity),
                              ("saturationP50", bool(candidate_saturation) and candidate_saturation != -100)]:
            if active:
                target = float(np.median([t[field] for t in measured if field in t]))
                improvement = abs(before[field] - target) - abs(after[field] - target)
                if improvement < MIN_METRIC_IMPROVEMENT:
                    notes.append(f"Withheld proposed adjustment without measured progress on {field}.")
                    break
        else:
            return result, delta, after, candidate_curve, candidate_saturation
        result.close()
    raise RuntimeError("No valid local grade")


def run(request):
    source = request["source"]
    targets = request["targets"]
    if not isinstance(targets, list):
        raise ValueError("targets must be an array")
    tags = strings(request["lookTags"], "lookTags")
    preview = Path(request["previewPath"]).resolve()
    if preview.suffix.lower() != ".png":
        raise ValueError("Preview path must end in .png")
    for item in [source, *targets]:
        path = Path(item["path"]).resolve()
        if path == preview or (preview.exists() and path.samefile(preview)):
            raise ValueError("Preview may not overwrite input")
    image, metadata = open_srgb(verified_input(source), True)
    before = {**metadata, "sha256": source["sha256"].lower(), **measure(image)}
    seen_ids = set()
    measured = []
    for target in targets:
        asset_id = target["id"]
        if not isinstance(asset_id, str) or not asset_id or asset_id in seen_ids:
            raise ValueError("Invalid or duplicate target id")
        seen_ids.add(asset_id)
        measured.append(target_measurement(target, verified_input(target)))
    curve, saturation, notes = recipe(before, measured, tags)
    result, delta, after, curve, saturation = checked_grade(image, before, measured, curve, saturation, notes)
    domain = "sRGB-encoded Rec.709 luma, normalized 0..1"
    receipt = {
        "version": "0.1", "global": {"saturation": saturation} if saturation else {},
        "toneCurve": curve, "curves": {"toneCurve": curve, "domain": domain},
        "measurement": {"source": before, "targets": measured, "after": after},
        "model": {"algorithm": "bounded-luma-and-chroma-v1", "lumaWeights": LUMA.tolist(),
                  "toneDeadband": TONE_DEADBAND, "chromaDeadband": CHROMA_DEADBAND,
                  "maxToneShift": MAX_TONE_SHIFT, "maxSaturationFraction": MAX_SATURATION_CHANGE,
                  "minimumMetricImprovement": MIN_METRIC_IMPROVEMENT,
                  "toneMetric": "linear sRGB Rec.709 p90 minus p10", "colorMetric": "median HSV saturation",
                  "targetAggregation": "equal-asset median", "lookTags": sorted(tags)},
        "delta": delta, "checks": {"sameDimensions": result.size == image.size,
            "monotoneToneCurve": all(a[1] < b[1] for a, b in zip(curve, curve[1:])),
            "inputHashesVerified": True, "outputMode": "RGB", "outputBitDepth": 8,
            "outputColorSpace": "sRGB", "noOp": delta["changedPixels"] == 0},
        "notes": notes,
        "limitations": ["Image-wide tone statistics include scene and background. No subject or skin mask is available.",
                        "Hue-preserving gamut limits can reduce the requested change. Identity and wardrobe fidelity require visual review.",
                        "Preview is a local approximation. Photoshop rendering may differ."],
    }
    preview.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".grade-", suffix=".png", dir=preview.parent)
    try:
        png = PngImagePlugin.PngInfo()
        png.add(b"sRGB", b"\x01")
        with os.fdopen(fd, "wb") as handle:
            result.save(handle, format="PNG", pnginfo=png)
        os.replace(temporary, preview)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return receipt


if __name__ == "__main__":
    try:
        request = json.loads(sys.stdin.buffer.read().decode("utf-8-sig"))
        print(json.dumps(run(request), ensure_ascii=True, allow_nan=False))
    except Exception as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=True))
        sys.exit(1)
