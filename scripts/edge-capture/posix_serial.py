"""Optional Linux PTY transport check. No attached hardware is opened."""
import os
from pathlib import Path
import pty
import sys
import tempfile
import threading
from types import SimpleNamespace
from unittest.mock import patch

from soak import packet
from capture import Monitor, Journal, listen, read, summary
from serial.tools import list_ports


def run():
    master, slave = pty.openpty()
    tty = os.ttyname(slave)
    stop = threading.Event()

    def publisher():
        for i in range(9):
            if stop.wait(0.18):
                break
            data = packet(100 + i, 65000 + i*180)
            os.write(master, data[:9])
            os.write(master, data[9:])

    t = threading.Thread(target=publisher)
    try:
        with tempfile.TemporaryDirectory(prefix="edge-pty-") as tmp:
            path = Path(tmp) / "pty.db"
            j = Journal(path, {"source": "fixture"}, 32)
            m = Monitor()
            try:
                port = SimpleNamespace(vid=0x303a, pid=0x1001, device=tty, location="pty", serial_number="fixture")
                # Fake only USB enumeration. Use the actual POSIX serial reader.
                with patch.object(list_ports, "comports", return_value=[port]):
                    t.start()
                    listen(SimpleNamespace(port=tty, seconds=2, reconnects=0), j, m)
                j.append([], "closed")
            finally:
                j.close()
            result = summary(read(path))
            print(result["counts"])
            if result["valid"] != 9 or result["retained_ready"] != 8 or result["counts"]["tick-wrap"] != 1:
                raise RuntimeError("PTY replay mismatch")
    finally:
        stop.set()
        if t.is_alive():
            t.join()
        os.close(master)
        os.close(slave)


if __name__ == "__main__":
    run()
