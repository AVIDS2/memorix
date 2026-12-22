"""
Zero-Dependency Python Client for Memorix Local Memory IPC.

Designed for embodied robotics (ROS2 / Isaac / LeRobot), edge AI hardware
(Jetson / Raspberry Pi / RK3588), and Python agents needing sub-millisecond
local Bi-Temporal memory without running Node.js in-process.

Protocol: NDJSON v1 over POSIX Unix Domain Socket or Windows Named Pipe.

Example:
    from memorix_ipc import MemorixIPCClient

    client = MemorixIPCClient(device_id="unitree-g1-01", environment_id="kitchen")
    rec = client.store(
        entity_name="ceramic-mug",
        title="Mug placed in kitchen sink",
        narrative="Manipulator moved ceramic mug into the sink basin.",
        spatial_context={"frameId": "map", "zone": "kitchen", "pose": {"x": 4.2, "y": 1.1, "z": 0.82}},
        execution_outcome={"status": "success", "rewardSignal": 1.0},
    )
    hits = client.search("ceramic mug", zone="kitchen")
"""

from __future__ import annotations

import hashlib
import json
import os
import posixpath
import socket
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional

PROTOCOL_VERSION = 1
MAX_POSIX_SOCKET_PATH_BYTES = 96


def resolve_memory_ipc_endpoint(env: Optional[Dict[str, str]] = None) -> str:
    """Resolve the exact same Named Pipe / Unix Socket path as Memorix daemon."""
    environ = env if env is not None else os.environ
    explicit = (environ.get("MEMORIX_MEMORY_IPC_ENDPOINT") or "").strip()
    if explicit:
        return explicit

    home = environ.get("HOME") or environ.get("USERPROFILE") or str(Path.home())
    raw_data_dir = (environ.get("MEMORIX_DATA_DIR") or "").strip() or os.path.join(home, ".memorix", "data")
    normalized = os.path.abspath(raw_data_dir)
    hash_input = normalized.lower() if sys.platform == "win32" else normalized
    digest = hashlib.sha256(hash_input.encode("utf-8")).hexdigest()[:16]

    if sys.platform == "win32":
        return f"\\\\.\\pipe\\memorix-memory-{digest}"

    preferred = (
        os.path.join(normalized, "memorix-memory.sock")
        if (environ.get("MEMORIX_DATA_DIR") or "").strip()
        else os.path.join(home, ".memorix", "memorix-memory.sock")
    )
    if len(preferred.encode("utf-8")) <= MAX_POSIX_SOCKET_PATH_BYTES:
        return preferred
    filename = f"memorix-memory-{digest}.sock"
    fallback = os.path.join(tempfile.gettempdir(), filename)
    # macOS can supply a per-user temp path longer than the socket budget.
    return (
        fallback
        if len(fallback.encode("utf-8")) <= MAX_POSIX_SOCKET_PATH_BYTES
        else posixpath.join("/tmp", filename)
    )


class MemorixIPCError(RuntimeError):
    """Raised when the local Memorix Memory IPC daemon returns an error."""


class MemorixIPCClient:
    """Minimal, zero-dependency local client for the Memorix Memory Kernel."""

    def __init__(
        self,
        *,
        endpoint: Optional[str] = None,
        device_id: Optional[str] = None,
        environment_id: Optional[str] = None,
        project_id: Optional[str] = None,
        timeout_sec: float = 5.0,
    ) -> None:
        self.endpoint = endpoint or resolve_memory_ipc_endpoint()
        self.device_id = device_id
        self.environment_id = environment_id
        self.project_id = project_id
        self.timeout_sec = timeout_sec
        self._seq = 0

    def _request(self, op: str, params: Optional[Dict[str, Any]] = None) -> Any:
        self._seq += 1
        payload: Dict[str, Any] = {"v": PROTOCOL_VERSION, "id": self._seq, "op": op}
        if self.device_id:
            payload["deviceId"] = self.device_id
        if self.environment_id:
            payload["environmentId"] = self.environment_id
        if self.project_id:
            payload["projectId"] = self.project_id
        if params is not None:
            payload["params"] = params

        raw_line = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
        response_line = self._exchange(raw_line)
        if not response_line:
            raise MemorixIPCError("Empty response from Memorix IPC server")
        try:
            parsed = json.loads(response_line.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise MemorixIPCError(f"Invalid response from Memorix IPC server: {exc}") from exc
        if not isinstance(parsed, dict):
            raise MemorixIPCError("Invalid response payload from Memorix IPC server")
        if not parsed.get("ok"):
            raise MemorixIPCError(parsed.get("error") or "Unknown Memorix IPC error")
        return parsed.get("data")

    @staticmethod
    def _write_all_fd(fd: int, data: bytes) -> None:
        view = memoryview(data)
        total = 0
        while total < len(view):
            written = os.write(fd, view[total:])
            if written <= 0:
                raise MemorixIPCError("Short write to Memorix IPC pipe")
            total += written

    def _exchange(self, raw_line: bytes) -> bytes:
        if sys.platform == "win32" and self.endpoint.lower().startswith("\\\\.\\pipe\\"):
            with open(self.endpoint, "r+b", buffering=0) as pipe:
                fd = pipe.fileno()
                self._write_all_fd(fd, raw_line)
                buf = bytearray()
                while True:
                    chunk = os.read(fd, 4096)
                    if not chunk:
                        break
                    nl = chunk.find(b"\n")
                    if nl >= 0:
                        buf.extend(chunk[:nl])
                        break
                    buf.extend(chunk)
                return bytes(buf)

        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout_sec)
        try:
            sock.connect(self.endpoint)
            sock.sendall(raw_line)
            buf = bytearray()
            while True:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                nl = chunk.find(b"\n")
                if nl >= 0:
                    buf.extend(chunk[:nl])
                    break
                buf.extend(chunk)
            return bytes(buf)
        finally:
            sock.close()

    def ping(self) -> Dict[str, Any]:
        return self._request("ping")

    def store(
        self,
        *,
        entity_name: str,
        title: str,
        narrative: str,
        obs_type: str = "discovery",
        facts: Optional[List[str]] = None,
        concepts: Optional[List[str]] = None,
        topic_key: Optional[str] = None,
        valid_from: Optional[str] = None,
        valid_until: Optional[str] = None,
        spatial_context: Optional[Dict[str, Any]] = None,
        execution_outcome: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {
            "entityName": entity_name,
            "type": obs_type,
            "title": title,
            "narrative": narrative,
        }
        if facts is not None:
            params["facts"] = facts
        if concepts is not None:
            params["concepts"] = concepts
        if topic_key is not None:
            params["topicKey"] = topic_key
        if valid_from is not None:
            params["validFrom"] = valid_from
        if valid_until is not None:
            params["validUntil"] = valid_until
        if spatial_context is not None:
            params["spatialContext"] = spatial_context
        if execution_outcome is not None:
            params["executionOutcome"] = execution_outcome
        return self._request("store", params)

    def device_state(
        self,
        *,
        entity_name: str,
        frame_id: str,
        calibration_id: str,
        fixture_id: Optional[str] = None,
        as_of: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Read a device observation or an explicit reason to observe again."""
        params = {"entityName": entity_name, "frameId": frame_id, "calibrationId": calibration_id}
        if fixture_id is not None:
            params["fixtureId"] = fixture_id
        if as_of is not None:
            params["asOf"] = as_of
        return self._request("deviceState", params)

    def search(
        self,
        query: str,
        *,
        limit: int = 20,
        status: str = "active",
        quality: str = "fast",
        as_of: Optional[str] = None,
        include_expired: bool = False,
        zone: Optional[str] = None,
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {
            "query": query,
            "limit": limit,
            "status": status,
            "quality": quality,
            "includeExpired": include_expired,
        }
        if as_of is not None:
            params["asOf"] = as_of
        if zone is not None:
            params["zone"] = zone
        return self._request("search", params)

    def get(self, observation_id: int) -> Optional[Dict[str, Any]]:
        result = self._request("get", {"id": observation_id})
        return result.get("observation")

    def invalidate(
        self,
        ids: List[int],
        *,
        status: str = "resolved",
        superseded_by: Optional[int] = None,
        valid_until: Optional[str] = None,
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {"ids": ids, "status": status}
        if superseded_by is not None:
            params["supersededBy"] = superseded_by
        if valid_until is not None:
            params["validUntil"] = valid_until
        return self._request("invalidate", params)

    def reflect(self) -> Dict[str, Any]:
        """Trigger deterministic idle Sleep-Time consolidation (e.g. while charging)."""
        return self._request("reflect")
