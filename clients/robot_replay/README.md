# Robot episode replay

This optional client inspects recordings of G1 Dex1 ColorArrangement from [George Karani / found 34](https://huggingface.co/datasets/palontologist/found34-unibot-live-flights/tree/5257a49ad6cbc1da9aa8398b34fc6310080c8fda) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The report aligns and annotates the recordings. Retain attribution when sharing. Use a trusted local copy. The viewer is in Chinese. The CLI emits JSON.

There is no connection to a live robot. No model, Git project binding, ROS installation, cloud service or GPU is required. Replaying files never drives hardware.

With a local component installation, run `memorix-robot-replay` in place of `python -B clients/robot_replay/replay.py` below. Install the matching `@memorix/runtime` for memory writes. Fetch and benchmark scripts are checkout-only tools.

## Run from a repository checkout

Use Python 3.11+ from the repository root. The optional fetch step downloads the pinned manifest, data card and logs into a dedicated directory. Add `--mcap` for embedded images. Choose a non-system drive for recordings and temporary files. No dataset code runs. The remaining steps work offline with installed dependencies.

```sh
python -B scripts/robot-replay/fetch.py ./recordings --mcap
python -B clients/robot_replay/replay.py ./recordings --expect clients/robot_replay/found34.expected.json
```

The default JSONL reader uses the standard library and keeps no database. To include camera images, install the optional Python reader in an isolated environment. Choose an unused output path.

```sh
python -m pip install mcap==1.7.0
python -B clients/robot_replay/replay.py ./recordings --source both --html review.html --timeline > timeline.json
```

Open `review.html` locally. It embeds the recorded PNGs, telemetry and any included notes. Treat it as a snapshot of the data. A later withdrawal cannot remove copies already exported. The first highlighted conflict occurs at zero-based step 115. Scrub, play at 1×, 4× or 10×, filter the episodes or follow a review back to its source. The chart uses step indices. Playback follows the recorded millisecond intervals. The viewer marks held frames and leaves the first missing frame blank. The right panel uses the complete recording, including later evidence.

## Remember and retrieve a diagnostic check

From source, install the normal npm dependencies and run `npm run build` once for the SDK. Choose a dedicated local data directory, a device, an environment and a profile that identifies the actual policy, calibration, controller, camera mapping and scoring setup. Change the profile when these change. The example profile groups records for diagnostic comparison. It does not certify identical hardware.

```sh
python -B clients/robot_replay/replay.py ./recordings --source both --memory ./replay-db --device g1 --environment unibot --profile found34-v1 --review 20261222T031119Z-ep0002 --note "Inspect the last clear view of the yellow block alongside release telemetry."
python -B clients/robot_replay/replay.py ./recordings --source both --memory ./replay-db --device g1 --environment unibot --profile found34-v1 --html reviewed.html
python -B clients/robot_replay/replay.py ./recordings --source both --memory ./replay-db --device g1 --environment unibot --profile found34-v1 --retire 20261222T031119Z-ep0002
```

- To review a new batch on its own, supply the original directory with `--history` while the review is active. For example, add `--history ./recordings` to the second command above and replace its input directory with `./new-recordings`. The archive must start every episode before the new batch begins. Both directories count toward the input limits. Only the new batch contributes to the report and writes. Use the original directory to edit or withdraw a note.
- You can also use a cumulative manifest. Missing or edited sources, different rule versions, scope changes or incompatible profiles withhold earlier notes. The raw case fingerprint includes the start time, episode ID and control rows. The MCAP modes additionally bind image content. Switching to JSONL alone cannot reuse a camera-backed note.
- Node uses the public `memorix/sdk` device client to save summaries and review notes in SQLite. Raw images, actions and full timelines stay outside the store. A repeated import of unchanged evidence reuses existing IDs. A changed source gets a distinct record. Use a single writer per directory.
- A prior case is descriptive. Only explicit `--review` adds a diagnostic hint. Repeating the command revises the note. Withdrawal resolves the matching note, preserving the underlying observation. Use the original source, profile and mode for withdrawal.
- Matching requires a shared task, rule, finding and ordered list of unfinished stages. The earlier episode must end before the next starts, allowing a second for timestamp uncertainty. Notes are applied retrospectively in episode order. This cannot measure what the policy knew at execution time. No hint becomes a success label, autonomous action or robot instruction.
- An explicit review is an operator assertion. Use an isolated test store for example notes. IDs select a scope, they do not authenticate an operator.

## Input and test contracts

`--source mcap` reads found34 JSON records on `/brain/flight` and `/cam_left_high`, checking timestamps and frame links. If present, `/clock` must agree. `both` also compares every flight payload with JSONL. The reader handles this profile only. The batch limits are 256 episodes, 20,000 steps per episode, 100,000 steps total and 96 MiB of embedded base64 images per page. Split larger recordings. Use only trusted, bounded files.

For a corresponding LeRobot data shard, add `--parquet PATH --episode 20261222T031119Z-ep0002 --index 1` with PyArrow installed. Supply the actual mapped index. The reader compares frame indices, state, first action and brain phase and requires increasing timestamps. A single shard must contain the whole episode. Resampled frames and policy rows cannot reconstruct the contact or score evidence. This check intentionally needs the source recording.

Use `--expect FILE` to check a JSON mapping of episode IDs to expected summary fields. Mismatches stop the run before memory writes. Edit a copy of [the sample](found34.expected.json) to add a new regression. CI runs the synthetic tests without network access to the dataset. The acceptance script uses a disposable directory and the real SDK. It replays identical files while changing one scope label at a time (device, environment or profile). Each new scope must start without the previous review. Reopening the original scope must restore the same evidence without duplicate writes. This tests isolation on recorded data only.

```sh
python -B scripts/robot-replay/test_replay.py
python -B scripts/robot-replay/verify.py ./recordings
python -m pip install pyarrow==23.0.1
python -B scripts/robot-replay/verify.py ./recordings --parquet
```

See [measurements and limits](../../docs/COMPONENTS.md#robot-episode-replay).
