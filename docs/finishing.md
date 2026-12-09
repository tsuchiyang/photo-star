# Finishing a selected photograph

Run each command with `node scripts/photo-star-skill.mjs ACTION INPUT.json`. The selected exposure is checked against its SHA-256 and its review. For a separate output destination, set `outputDir` in the operation input.

## Pixel grade

Pass `{"runDir":"runs/paper-study"}` to `finish`. Python reads the selected image and the originals assigned lighting or photo-look roles. It measures luminance spread and saturation, proposes a bounded adjustment and checks whether the measured result moved toward the requested target. The grade accepts single-frame opaque 8-bit PNG or JPEG inputs. It writes an RGB sRGB PNG, before/after measurements, a recipe and an HTML parameter sheet.

`apply` applies the selected recipe as adjustment layers in a local Windows Photoshop installation. It records the reopened document and exported composite. Use `request.photoshopFinishing` of `recipe` or `apply` to request the associated action when a real review accepts a candidate. The default is `off`.

## Editable cover

Pass `runDir` and `layoutFile` to `editorial`. The layout has `version: 1`, the selected `sourceSha256` and an ordered `layers` array. Layers may be live point text, a halftone pattern or a supplied texture. A text layer needs `name`, `contents`, installed font `family`, `postScriptName`, pixel coordinates `x` and `y`, `size` and a hexadecimal `color`. A halftone uses `rect` as an x/y/width/height tuple, `pitch`, `radius` and `color`. A texture supplies a layout-relative `file` and its `sha256`.

Use a polygon of pixel-coordinate pairs in `subjectOutline` and `behindSubject: true` on layers that should pass behind the subject. Optional `edgeSoftnessPx`, blend mode and opacity are retained in the resulting document. The standard writer saves and reopens the PSD to check the base pixels, layers, composite and masks. With `photoshop: true`, the Windows host performs an additional native finish. [Runnable layout example](../examples/offline-demo.mjs)

## Local 2× processing

Pass `runDir`, `recipeFile` and an optional `serverUrl` to `upscale`. The default is HTTP loopback on port 8188. The service must expose the standard upload, prompt, history, view and model-list endpoints, plus local model-folder discovery at `/experiment/models`. The Node process needs read access to the same model files as the service. It verifies each model hash before submitting.

For a whole-image 2× pass, build a recipe with this shape. Replace the placeholders with your selected image hash and your locally installed 2× model's filename and hash.

```json
{
  "version": 1,
  "sourceSha256": "SELECTED_IMAGE_SHA256",
  "models": {
    "upscaler": {"name": "YOUR_UPSCALER_FILE", "sha256": "MODEL_FILE_SHA256"}
  },
  "regions": {}
}
```

A regional pass may include `skin` and/or `hair` in `regions`. Each region supplies a recipe-relative opaque grayscale `mask`, `maskSha256` and an `adapter` key. In `models`, add the `checkpoint` with a relative name and SHA-256 and add `adapters[KEY]` with `name`, `sha256`, `role`, `weight` and optional prompt `trigger`. The model identifiers and all model files come from the caller. The generated workflow traces the adapter-on and control branches using matching noise. Results include editable texture layers, hashes and the retained base image. Optional `retainSource` accepts `mask`, `maskSha256` and `mix` to preserve a selected region. Supply `coverFile` to rebuild a compatible layered cover through the Windows Photoshop host.

The integration test starts a temporary loopback HTTP fixture and supplies generated pixels and inert test bytes. It checks model hash rejection, 2× output geometry and retry behaviour. [Loopback test](../tests/photostar/skill/upscale-workflow.test.mjs)
