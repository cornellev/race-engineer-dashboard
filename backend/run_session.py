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

TIMESTAMP_UNITS_PER_SECOND = 1e6          # DAQ `global_ts` is microseconds on the car's clock
# A longer gap between samples (an outage) adds no energy or distance, as in the frontend.
MAX_TELEMETRY_GAP_US = 5 * TIMESTAMP_UNITS_PER_SECOND
WGS84_A = 6378137.0
WGS84_F = 1 / 298.257223563
WGS84_E2 = WGS84_F * (2 - WGS84_F)
# A status older than this when a run shows up means we may have missed its start.
MISSED_START_AFTER_SEC = 10.0


def _dict(v: Any) -> dict:
    return v if isinstance(v, dict) else {}


def _number(v: Any) -> float:
    """A finite JSON number, else NaN (unavailable), like the frontend's toNumber."""
    if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v):
        return float(v)
    return math.nan


def read_sample(data: dict) -> dict | None:
    """The fields the run totals need, read the way the frontend's normalizeSocketData does.
    A sample without `global_ts` is dropped, as the browser drops it."""
    root = _dict(data)
    power, gps, filtered = _dict(root.get("power")), _dict(root.get("gps")), _dict(root.get("filtered"))
    ts = _number(root.get("global_ts"))
    if not ts >= 0:
        return None
    watts = _number(power.get("current")) * _number(power.get("voltage"))
    return {
        "ts": ts,
        "power_kw": max(0.0, watts / 1000) if math.isfinite(watts) else math.nan,
        "speed_mps": _number(filtered.get("speed")),
        "lat": _number(gps.get("lat")),
        "lon": _number(gps.get("long")),
    }


def valid_gps(lat: float, lon: float) -> bool:
    return math.isfinite(lat) and math.isfinite(lon) and -90 <= lat <= 90 and -180 <= lon <= 180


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
    """Trapezoid between two samples; nothing across a missing reading or an outage."""
    elapsed = t1 - t0
    if not (math.isfinite(p0_kw) and math.isfinite(p1_kw)) or not 0 < elapsed <= MAX_TELEMETRY_GAP_US:
        return 0.0
    return (p0_kw + p1_kw) / 2 * (elapsed / TIMESTAMP_UNITS_PER_SECOND / 3600)


class RunTracker:
    """Thread-safe: samples arrive from the telemetry thread, bag status from the event loop."""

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
        self.distance_m = self.energy_kwh = 0.0
        self.has_distance = self.has_energy = False      # "--" until something was measured
        self.max_speed_mps: float | None = None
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
            self._take_speed(s["speed_mps"])
            if valid_gps(s["lat"], s["lon"]):
                self._last_lat, self._last_lon = s["lat"], s["lon"]

    def _take_speed(self, speed: float):
        if math.isfinite(speed):
            self.max_speed_mps = speed if self.max_speed_mps is None else max(speed, self.max_speed_mps)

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

    def on_sample(self, data: dict) -> None:
        s = read_sample(data)
        if s is None:
            return
        with self._lock:
            self._last_sample = s
            if not self.recording:
                return
            if self.start_ts is None:                      # recording began before any sample
                self.start_ts = s["ts"]
            elif s["ts"] == self.last_ts:
                return
            elif s["ts"] < self.last_ts:
                # The car rebooted and its clock restarted: carry on from here without joining
                # across the reset (the browser clears its charts at the same point). The start
                # and lap marks move to the new clock so the run timer keeps counting.
                shift = self.last_ts - s["ts"]
                self.start_ts -= shift
                self.laps = [lap - shift for lap in self.laps]
                self._last_power = self._last_lat = self._last_lon = None
            elif (self._last_power is not None and math.isfinite(self._last_power)
                  and math.isfinite(s["power_kw"]) and s["ts"] - self.last_ts <= MAX_TELEMETRY_GAP_US):
                self.energy_kwh += energy_kwh_between(self._last_power, s["power_kw"], self.last_ts, s["ts"])
                self.has_energy = True
            if self.last_ts is not None and s["ts"] - self.last_ts > MAX_TELEMETRY_GAP_US:
                self._last_lat = self._last_lon = None     # no distance across an outage
            self._take_speed(s["speed_mps"])
            self._last_power = s["power_kw"]
            if valid_gps(s["lat"], s["lon"]):
                if self._last_lat is not None:
                    self.distance_m += local_tangent_distance_m(self._last_lat, self._last_lon, s["lat"], s["lon"])
                    self.has_distance = True
                self._last_lat, self._last_lon = s["lat"], s["lon"]
            else:
                self._last_lat = self._last_lon = None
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
                "has_distance": self.has_distance,
                "has_energy": self.has_energy,
                "max_speed_mps": self.max_speed_mps,
                "laps": list(self.laps),
                "bag_reachable": self.bag_reachable,
            }
