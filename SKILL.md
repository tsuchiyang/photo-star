---
name: photo-star
description: Direct original photo shoots and short series from a brief and caller-supplied reference images. Compile shots, hand them to the selected renderer, review returned pixels, prepare contact sheets and finish selected photographs.
---

# Photo-Star

Work from the user's brief and reference files. Use medium, scale, lens perspective, pose, light direction, framing, finish and output count when the brief calls for them. Ask for a missing file or a decision only when it prevents the requested result.

1. Prepare a request with a stable local ID and an output directory in the user's project. Use `node <skill-dir>/scripts/photo-star-skill.mjs prepare INPUT.json`. For a series, prepare the requested count and work within each returned shot directory. For distinct briefs per frame, prepare separate named requests.
2. Reference files belong to the caller. In the context JSON, bind each requested role to a visible feature and supply the renderer permission for each original. Reuse the same project IDs to hold identity or wardrobe across shots. Use `requireReference` when a matched photograph is essential. Read the saved intent and pack before dispatch.
3. Dispatch once per shot. Use the returned attempt ID and exact argument object to call the chosen image host. Collect the observed PNG or the host error. Preserve the original candidate for review.
4. Inspect the actual return. Record a note and state for identity, wardrobe, pose, composition, lighting, photo look and artifacts. Include lens when directed. Use `not_applicable` for an inapplicable axis and `unobservable` when the image provides insufficient evidence. Use `reviewer.kind` of `human` or `model` according to who inspected it.
5. Follow the recorded decision. A permitted correction uses `prepare-retry`, followed by `retry` and collection of the second actual outcome. Use `contact-sheet` when the user wants to compare existing candidate files by blind label.
6. Finish the chosen candidate as requested. `finish` produces a local grade and measurements. `editorial` exports an editable PSD. Use Photoshop or a locally configured super-resolution service when the requested work includes that integration.

The CLI accepts UTF-8 JSON files or standard input. The completed geometric example shows all request and review fields and marks its generated pixels as synthetic. [CLI example](examples/offline-demo.mjs) · [Input formats](README.md) · [Finishing](docs/finishing.md)
