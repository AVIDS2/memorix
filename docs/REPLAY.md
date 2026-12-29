# Embodied memory · experimental preview

[中文](REPLAY.zh-CN.md) · [Components](COMPONENTS.md) · [Agent compatibility](AGENT_CLIENT_ACCEPTANCE.md)

## Try the offline example

Use Node 22+ and npm. The first command downloads the package if needed. With Memorix 2.7.0 installed globally, run `memorix-replay-demo` directly.

```sh
npx --yes --package=memorix@2.7.0 memorix-replay-demo
```

The example writes synthetic fingerprints through the local SDK and opens fresh clients to retrieve them. It creates a temporary directory and removes it on exit. No model, Python, camera or physical device is required. It never starts a recorder.

| Event | Expected response |
| --- | --- |
| Record the same shelf twice | One receipt, with the historical count of two |
| Change the fingerprint | A reference to review, without a current count |
| Switch to a different aisle | No record |
| Add a conflicting observation | Withhold the decision and ask for a fresh check |

Look for `PASS`. If the command is missing, check `memorix --version` or use the pinned invocation above. The example does not measure recognition accuracy.

## Bring a recording

From a source checkout, build the SDK with `npm ci` and `npm run build`. The [episode reader](../clients/robot_replay/README.md) can inspect a local JSONL recording with Python 3.11+. The [event client](../clients/edge_capture/README.md) uses Python 3.10+ to inspect bounded journals and identify gaps, replays or interruptions. Inspecting a file does not require a live connection. Write summaries only to an explicit, dedicated memory directory. Keep original images, calibration and trajectories in the application. Treat fingerprints as sensitive data.

An exact receipt identifies historical evidence. The optional visual matcher compares the first and last thumbnails of a window and requires both to favor the same candidate. Conflicts suppress reuse. The host owns current measurements, actions and safety checks. This preview does not control equipment or guarantee recovery after loss of power.

## What the chart measures

![Correct matches in 95 archived windows](../assets/visual-replay.svg)

The [aggregate results](benchmarks/visual-replay.json) cover 95 distinct windows from ten local replay batches. The unchanged two-pass input yielded 190 matching historical results. Applying gamma 1.35 to the thumbnails gave 37 correct references with the old DCT and gradient method and 94 with local intensity ordering. Altering decoded frames before downsampling gave 92. Shadows alone gave 84. Shadow, noise and gamma together gave 61 correct, 34 withheld and zero wrong references.

No hints were returned for 188 development images, 535 additional images screened for exact duplicate files, or 95 deliberately mismatched windows. A separate exercise paired 534 of those images into 267 artificial windows. The matcher retrieved 203 under a shadow, tone and noise change and 160 under a brightness gradient with noise. The remainder received no suggestion. Both clean database runs agreed.

These development samples informed tuning. They do not establish independent field accuracy, object detection quality, or continuous hardware uptime. The input images are private. The [figure script](../scripts/plot-visual-replay.py) regenerates the chart from aggregates. Run `node scripts/edge-capture/test_visual.mjs` from a built checkout for public synthetic regressions.
