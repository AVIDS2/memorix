"""Inject deterministic faults into a COPY of the first 8 valid packets in a clean export."""
import json
from pathlib import Path
import sys



def faults(path):
    with path.open("rb") as source:
        frames = [source.read(20) for _ in range(8)]
    if len(frames[-1]) != 20:
        raise ValueError("Use at least eight clean packets")
    corrupted = bytearray(frames[1])
    corrupted[10] ^= 1
    # Discard one corrupt frame, repeat #3, deliver #2 late, pause, cut the last frame.
    for n, (time_ms, data) in enumerate(zip(
        [0, 710, 1420, 2130, 2840, 3550, 4260, 4970, 8870, 9580, 10290],
        [frames[0], corrupted, frames[2], frames[3], frames[3], frames[2],
         frames[4], frames[5], b"", frames[6], frames[7][:7]], strict=True)):
        yield [time_ms*1000000, (time_ms if n != 6 else 3500)*1000000, data.hex()]


if __name__ == "__main__":
    for row in faults(Path(sys.argv[1])):
        print(json.dumps(row))
