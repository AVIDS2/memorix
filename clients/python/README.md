# Memorix Python Client (Zero-Dependency Local Memory IPC)

`memorix_ipc.py` connects directly to the local Memorix daemon over a **POSIX Unix Domain Socket** or **Windows Named Pipe** using Python's standard library only — zero pip dependencies, zero cloud latency, sub-millisecond local round-trips.

Built for **embodied robotics (ROS2 / Isaac / LeRobot)**, **edge AI hardware (Jetson / Raspberry Pi / RK3588)**, and Python agents needing Git-free, Bi-Temporal local memory.

## Quick Start

1. Start the local Memorix daemon:

```bash
memorix background start
```

2. Import `memorix_ipc.py` and use a Git-free `device_id` anchor:

```python
from memorix_ipc import MemorixIPCClient

mem = MemorixIPCClient(device_id="unitree-g1-01", environment_id="kitchen")

# Record a physical-world observation with 3D pose & outcome
obs1 = mem.store(
    entity_name="ceramic-mug",
    title="Mug on living room coffee table",
    narrative="RGB-D detector localized the white ceramic mug.",
    valid_from="2026-12-12T10:00:00.000Z",
    spatial_context={
        "frameId": "map",
        "zone": "living-room",
        "pose": {"x": 1.4, "y": -0.8, "z": 0.45, "yaw": 0.2},
    },
)

# Move the mug -> supersede the stale spatial state
obs2 = mem.store(
    entity_name="ceramic-mug",
    title="Mug placed in kitchen sink",
    narrative="Manipulator moved ceramic mug into kitchen sink.",
    valid_from="2026-12-12T10:15:00.000Z",
    spatial_context={"frameId": "map", "zone": "kitchen", "location": "sink-basin"},
    execution_outcome={"status": "success", "rewardSignal": 1.0},
)
mem.invalidate([obs1["id"]], superseded_by=obs2["id"], valid_until="2026-12-12T10:15:00.000Z")

# Query current physical truth (zone-filtered) or time-travel with as_of
current = mem.search("ceramic mug", zone="kitchen")
before = mem.search("ceramic mug", status="all", as_of="2026-12-12T10:05:00.000Z")

# Trigger Sleep-Time consolidation while docked/charging
reflection = mem.reflect()
```

## Protocol Controls

- `MEMORIX_MEMORY_IPC=0` disables the local Memory IPC listener on the daemon.
- `MEMORIX_MEMORY_IPC_ENDPOINT` overrides the Named Pipe / Unix Socket path (useful inside Docker or ROS2 containers).
