"""The recording run, kept by the backend so every tab, a refresh and a second laptop see the
same run. The car's bag service decides whether a run is recording: `GET /bag/status` gives
{"id", "status": "running" | "exited"} (404 before the first recording) and the id is new per
recording. The totals (distance, energy, max speed) are summed here from the same 40 Hz samples
the backend sends to the browser, with the same formulas the frontend used (utils/telemetry.ts).

The bag service gives no start time, so a backend that first sees a run already going (it
started mid-run, or the bag service was unreachable for a while) only counts from then on and
marks the run `partial`, with `since` = when it joined."""

from __future__ import annotations

import math
import threading
import time
from typing import Any

TIMESTAMP_UNITS_PER_SECOND = 1e6          # DAQ `ts` / `global_ts` are microseconds
WGS84_A = 6378137.0
WGS84_F = 1 / 298.257223563
WGS84_E2 = WGS84_F * (2 - WGS84_F)
# A status older than this when a run shows up means we may have missed its start.
MISSED_START_AFTER_SEC = 10.0


def _value(v: Any) -> Any:
    """JSON-ish value with NaN/inf as missing (the browser gets NaN as null)."""
    if isinstance(v, float) and not math.isfinite(v):
        return None
    return v


def _first(*values: Any) -> Any:
    for v in values:
        v = _value(v)
        if v is not None:
            return v
    return None


def _number(v: Any, fallback: float = 0.0) -> float:
    v = _value(v)
    if isinstance(v, bool):
        return fallback
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, str) and v.strip():
        try:
            n = float(v)
        except ValueError:
            return fallback
        return n if math.isfinite(n) else fallback
    return fallback


def _timestamp(v: Any) -> float | None:
    """Same scaling as the frontend's toTimestampMs."""
    n = _number(v, math.nan)
    if not math.isfinite(n) or n <= 0:
        return None
    if n > 10e12:
        return n / 1e6
    if n > 1e12:
        return n / 1e3
    return n


def _dict(v: Any) -> dict:
    return v if isinstance(v, dict) else {}


def read_sample(data: dict, stamp_ns: int | None) -> dict | None:
    """The fields the run totals need, read the way the frontend's normalizeSocketData does."""
    root = _dict(data)
    power, gps, location = _dict(root.get("power")), _dict(root.get("gps")), _dict(root.get("location"))
    motor, steering, filtered = _dict(root.get("motor")), _dict(root.get("steering")), _dict(root.get("filtered"))
    ts = next((t for t in (_timestamp(c) for c in (
        root.get("global_ts"), root.get("ts"), gps.get("ts"), location.get("ts"), power.get("ts"),
        motor.get("ts"), steering.get("ts"), filtered.get("ts"), stamp_ns)) if t is not None), None)
    if ts is None:
        return None
    speed = _number(_first(filtered.get("speed"), gps.get("speed"), motor.get("velocity"),
                           motor.get("speed"), root.get("speed")))
    return {
        "ts": ts,
        "power_kw": max(0.0, _number(power.get("current")) * _number(power.get("voltage")) / 1000),
        "speed_mps": speed,
        # Missing GPS is skipped. (The frontend fills in a fixed Ithaca point for its map, which
        # would add a jump of hundreds of km to the distance.)
        "lat": _number(_first(gps.get("lat"), location.get("lat")), math.nan),
        "lon": _number(_first(gps.get("long"), location.get("long")), math.nan),
    }


def valid_gps(lat: float, lon: float) -> bool:
    return math.isfinite(lat) and math.isfinite(lon) and lat != 0 and lon != 0


def _ecef(lat: float, lon: float) -> tuple[float, float, float]:
    la, lo = math.radians(lat), math.radians(lon)
    n = WGS84_A / math.sqrt(1 - WGS84_E2 * math.sin(la) ** 2)
    return (n * math.cos(la) * math.cos(lo), n * math.cos(la) * math.sin(lo), n * (1 - WGS84_E2) * math.sin(la))


def local_tangent_distance_m(lat0: float, lon0: float, lat1: float, lon1: float) -> float:
    (x0, y0, z0), (x1, y1, z1) = _ecef(lat0, lon0), _ecef(lat1, lon1)
    dx, dy, dz = x1 - x0, y1 - y0, z1 - z0
    la, lo = math.radians(lat0), math.radians(lon0)
    east = -math.sin(lo) * dx + math.cos(lo) * dy
    north = -math.sin(la) * math.cos(lo) * dx - math.sin(la) * math.sin(lo) * dy + math.cos(la) * dz
    return math.hypot(east, north)


def energy_kwh_between(p0_kw: float, p1_kw: float, t0: float, t1: float) -> float:
    hours = max(0.0, t1 - t0) / TIMESTAMP_UNITS_PER_SECOND / 3600
    return (p0_kw + p1_kw) / 2 * hours if hours > 0 else 0.0


class RunTracker:
    """Thread-safe: samples arrive from the ROS thread, bag status from the event loop."""

    def __init__(self, clock=time.monotonic, wall=time.time):
        self._lock = threading.Lock()
        self._clock, self._wall = clock, wall
        self._last_sample: dict | None = None
        self._last_seen: float | None = None          # monotonic time of the last good bag status
        self.bag_reachable = False
        self._reset(recording=False, bag_id=None)

    def _reset(self, recording: bool, bag_id: str | None, partial: bool = False):
        self.recording, self.bag_id, self.partial = recording, bag_id, partial
        self.since = self._wall() if recording else None
        self.start_ts = self.last_ts = None
        self.distance_m = self.energy_kwh = self.max_speed_mps = 0.0
        self.laps: list[float] = []
        self._last_power = None
        self._last_lat = self._last_lon = None

    def _start(self, bag_id: str):
        missed = self._last_seen is None or self._clock() - self._last_seen > MISSED_START_AFTER_SEC
        self._reset(recording=True, bag_id=bag_id, partial=missed)
        s = self._last_sample                           # count from the newest sample, as the browser did
        if s is not None:
            self.start_ts = self.last_ts = s["ts"]
            self._last_power = s["power_kw"]
            if valid_gps(s["lat"], s["lon"]):
                self._last_lat, self._last_lon = s["lat"], s["lon"]

    def observe_bag(self, status_code: int, body: Any) -> None:
        """A /bag/status (or start/stop) answer from the car's bag service."""
        body = _dict(body)
        with self._lock:
            if status_code == 200 and body.get("status") == "running" and body.get("id"):
                if not self.recording or body["id"] != self.bag_id:
                    self._start(str(body["id"]))
            elif status_code == 200 or status_code == 404:   # exited, or never started
                self.recording = False
            else:                                            # the service itself is failing
                self.bag_reachable = False
                return
            self.bag_reachable = True
            self._last_seen = self._clock()

    def bag_unreachable(self) -> None:
        with self._lock:
            self.bag_reachable = False

    def on_sample(self, data: dict, stamp_ns: int | None) -> None:
        s = read_sample(data, stamp_ns)
        if s is None:
            return
        with self._lock:
            self._last_sample = s
            if not self.recording:
                return
            if self.start_ts is None:                      # recording began before any sample
                self.start_ts = s["ts"]
            elif s["ts"] <= self.last_ts:
                return
            elif self._last_power is not None:
                self.energy_kwh += energy_kwh_between(self._last_power, s["power_kw"], self.last_ts, s["ts"])
            self.max_speed_mps = max(s["speed_mps"], self.max_speed_mps)
            self._last_power = s["power_kw"]
            if valid_gps(s["lat"], s["lon"]):
                if self._last_lat is not None:
                    self.distance_m += local_tangent_distance_m(self._last_lat, self._last_lon, s["lat"], s["lon"])
                self._last_lat, self._last_lon = s["lat"], s["lon"]
            self.last_ts = s["ts"]

    def lap(self) -> bool:
        with self._lock:
            if not self.recording or self.last_ts is None:
                return False
            self.laps.append(self.last_ts)
            return True

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "recording": self.recording,
                "id": self.bag_id,
                "partial": self.partial,
                "since": self.since,
                "start_ts": self.start_ts,
                "last_ts": self.last_ts,
                "distance_m": self.distance_m,
                "energy_kwh": self.energy_kwh,
                "max_speed_mps": self.max_speed_mps,
                "laps": list(self.laps),
                "bag_reachable": self.bag_reachable,
            }
