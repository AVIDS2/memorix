# Equipment and verification

Run the commands from the repository checkout after building the SDK. The serial client and its offline commands are described in [the user guide](../../clients/edge_capture/README.md).

## Hands-off CI

```sh
python -B scripts/edge-capture/test_capture.py
python -B scripts/edge-capture/test_alignment.py
python -B scripts/edge-capture/test_outbox.py
python -B scripts/edge-capture/test_station.py
python -B scripts/edge-capture/soak.py
```

Clock checks require a closed batch with no evictions. Include wrap, gap, stalled tick, reconnect, timestamp, duplicate and foreign-session cases. Test the optional frame index with deliberately shuffled input. Never infer exposure by row order. A synthetic index tests association rules only. It cannot establish physical camera synchronization.

The first suite uses synthetic frames, fake USB enumeration, actual SQLite transactions, a process-exit test and the real SDK. The second advances the clock by 700 ms per packet for a simulated day and commits in batches. It measures bounded retention, not wall-clock uptime, endurance, throughput or power-loss behavior. With pySerial installed on Linux, `python3 -B scripts/edge-capture/posix_serial.py` exercises the actual POSIX serial reader against a pseudo-terminal. Only enumeration is substituted.

## Replay a fault without touching the board

Run against an export with at least eight consecutive clean packets and a fresh output path. Redirect with a shell that writes ASCII or UTF-8.

```sh
python -B scripts/edge-capture/inject.py clean/packets.bin > faults.jsonl
python -B clients/edge_capture/capture.py import replay.db --input faults.jsonl --device test --environment bench --profile trigger20 --firmware fixture --calibration fixture
python -B clients/edge_capture/capture.py inspect replay.db --export review --memory test-memory
```

Expect one CRC error, one missing ID, one duplicate, one stale sequence, one wall clock rollback, one silence and seven bytes of incomplete tail. The timing is invented for this test. Only copied bytes are modified. For regression, repeat with a new recording and the same memory directory. Confirm that the earlier anomaly summary is listed under `related`. Changing calibration must suppress it.

## Optional station deployment

On a dedicated Linux account, keep this checkout at `~/memorix/current`, a private Python environment at `~/memorix/.venv`, and create private `tmp`, `data`, `outbox` and `delivered` directories under `~/memorix`. Use Python 3.10+ with pySerial for compatible serial sources. The SSH pull client expects the station.sh wrapper on this path and a verified host alias. A deployment must use its own account and paths in the sample service file. Installation, clock adjustments and service activation are never automatic.

Only one application may own a port. All readers must agree on the same lock. The sample uses `/tmp/memorix-station.lock`. Do not mix it with private deployments using a different lock. A blocked flock waiter can trigger a handoff. Each restart begins a fresh attempt. The supervisor allows three attempts, up to 30 minutes of waiting per interval and 30 seconds without a ready packet. A 60-second systemd watchdog requires the matching script. Never add partial intervals across a restart.

Run `python3 -B scripts/edge-capture/test_endurance.py` for Linux fault simulations and `node scripts/edge-capture/test_visual.mjs` for SDK review checks. Neither opens a device.

## Remaining physical gates

Record an independent board/firmware identifier, sensor reference and calibration before accepting sensor measurements. Log an externally supervised unplug/replug, power cycle, static fixture change and real idle period. Use the recorded boot ID only when firmware supplies one. On a target Linux board measure full-load disk use, dropped frames, clock stability and recovery over 24 actual hours. Test filesystem power loss only on a dedicated disposable volume and approved device. Do not connect outputs to machinery for this test.
