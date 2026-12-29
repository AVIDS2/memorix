"""Public file and USB recording interface for external Python applications."""
from pathlib import Path
from types import SimpleNamespace

from capture import label, record
from journal import read, summary
from alignment import timeline, associate

__all__ = ["capture_batch", "label", "read", "summary", "timeline", "associate"]


def capture_batch(path, port, device, environment, count):
    """Record up to count synchronized triggers, then release the port before returning."""
    if type(count) is not int or not 1 <= count <= 128:
        raise ValueError("Use 1..128 triggers")
    args = SimpleNamespace(command="capture", path=Path(path), port=port, device=label(device),
                           environment=label(environment), profile="trigger20-v1", firmware="unknown",
                           calibration="unknown", limit=4096, reconnects=0, seconds=10+2*count)
    record(args, take=count)
    return read(args.path)
