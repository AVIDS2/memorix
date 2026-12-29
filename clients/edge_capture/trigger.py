"""Passive decoder for the 20-byte sensor v1 test trigger."""
from collections import Counter
import struct

SYNC = b"\xaa\x55\x01"
FRAME = struct.Struct("<3sBIIIHH")
QUIET_NS = 3_000_000_000


def crc16(data):
    result = 0xffff
    for value in data:
        result ^= value
        for _ in range(8):
            result = (result >> 1) ^ (0xa001 if result & 1 else 0)
    return result


def fields(packet):
    header, lane, seq, speed, distance, tick, crc = FRAME.unpack(packet)
    if header != SYNC or crc != crc16(packet[:18]) or not 1 <= lane <= 8:
        raise ValueError("Invalid trigger packet")
    return dict(seq=seq, tick16_ms=tick, lane=lane, simulated_speed_x100=speed,
                simulated_distance_x100=distance)


class Monitor:
    """Synchronous byte-stream state machine with injectable host clocks."""

    def __init__(self):
        self.buffer = bytearray()
        self.counts = Counter()
        self.segment = 0
        self.last = self.wall = self.monotonic = self.idle_since = None
        self.quiet = self.synced = False

    def reset(self):
        self.last = None
        self.synced = False
        self.segment += 1

    def observe(self, data, mono, wall, boundary=None):
        events = []

        def record(kind, packet=None, amount=1, **info):
            self.counts[kind] += amount
            events.append(dict(kind=kind, segment=self.segment, host_ns=mono, utc_ns=wall,
                               amount=amount, packet=packet.hex() if packet else None, **info))

        if self.monotonic is not None:
            if mono < self.monotonic:
                raise ValueError("Monotonic host time regressed")
            if wall < self.wall:
                record("wall-rollback")
        self.monotonic, self.wall = mono, wall
        if boundary:
            if self.buffer:
                record("partial-bytes", amount=len(self.buffer))
                self.buffer.clear()
            self.reset()
            self.idle_since, self.quiet = mono, False
            record(boundary)
            return events
        if self.idle_since is None:
            self.idle_since = mono
        if mono - self.idle_since > QUIET_NS and not self.quiet:
            if self.buffer:
                record("partial-bytes", amount=len(self.buffer))
                self.buffer.clear()
            self.reset()
            self.quiet = True
            record("silence")
        self.buffer.extend(data)
        dropped = 0
        while len(self.buffer) >= 3:
            if not self.buffer.startswith(SYNC):
                del self.buffer[0]
                dropped += 1
                continue
            # Preserve wire order. A boot banner may end in the same read as
            # the first packet. Logging it after warmup would invalidate that anchor.
            if dropped:
                record("discarded-bytes", amount=dropped)
                dropped = 0
            if len(self.buffer) < FRAME.size:
                break
            packet = bytes(self.buffer[:FRAME.size])
            if crc16(packet[:18]) != int.from_bytes(packet[18:], "little"):
                record("crc-error")
                del self.buffer[0]
                continue
            del self.buffer[:FRAME.size]
            if not 1 <= packet[3] <= 8:
                record("invalid-lane")
                continue
            sample = fields(packet)
            seq, tick = sample["seq"], sample["tick16_ms"]
            self.counts["valid"] += 1
            if self.last:
                previous, prev_tick, host = self.last
                delta = (seq - previous) & 0xffffffff
                if delta == 0:
                    record("duplicate", packet)
                    continue
                if delta >= 0x80000000:
                    record("stale-or-reset", packet)
                    continue
                elapsed = mono - host
                device_ms = (tick - prev_tick) & 0xffff
                if delta > 1:
                    record("missing-ids", amount=delta - 1)
                    self.synced = False
                if not 0 < device_ms < 32768:
                    # No tick progress, half-range ambiguity or rollback on this slow stream.
                    self.reset()
                    record("clock-discontinuity")
                else:
                    if tick < prev_tick:
                        record("tick-wrap")
                    if seq < previous:
                        record("seq-wrap")
                    if delta == 1 and elapsed >= 100_000_000:
                        self.synced = True
                    if self.synced:
                        record("ready", packet, interval_ns=elapsed, device_delta_ms=device_ms)
            if not self.synced:
                record("warmup", packet)
            self.last = seq, tick, mono
            self.quiet, self.idle_since = False, mono
        if dropped:
            record("discarded-bytes", amount=dropped)
        return events
