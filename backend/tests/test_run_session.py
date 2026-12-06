"""The recording run kept by the backend (run_session.py): it follows the car's bag service,
sums the totals from the samples, keeps lap marks, and says when it joined a run mid-way.
Then the endpoints: GET /run, POST /run/lap, and /bag/start|stop updating the run at once."""

import http.server
import json
import math
import sys
import threading
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import run_session  # noqa: E402
from run_session import RunTracker  # noqa: E402

# Two IMS points ~100 m apart along the front straight; DAQ ts in microseconds.
P0 = (39.79500, -86.23450)
P1 = (39.79590, -86.23450)


def sample(ts_s, amps=8.0, volts=50.0, lat_lon=P0, speed=10.0):
    lat, lon = lat_lon
    return {"global_ts": int(ts_s * 1e6), "power": {"current": amps, "voltage": volts},
            "gps": {"lat": lat, "long": lon, "speed": speed}, "filtered": {"speed": speed}}


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def running(bag_id="c1"):
    return 200, {"id": bag_id, "name": "rosbag", "status": "running"}


def exited(bag_id="c1"):
    return 200, {"id": bag_id, "name": "rosbag", "status": "exited"}


@pytest.fixture
def tracker():
    clock = Clock()
    t = RunTracker(clock=clock, wall=lambda: 1_700_000_000.0)
    t.clock = clock
    t.observe_bag(404, {"detail": "container not found: rosbag"})    # backend up, nothing recording
    return t


# ---- the run follows the bag service -----------------------------------------------------------

def test_a_run_starts_and_stops_with_the_bag(tracker):
    tracker.on_sample(sample(10))
    tracker.observe_bag(*running())
    snap = tracker.snapshot()
    assert snap["recording"] and snap["id"] == "c1" and not snap["partial"]
    assert snap["start_ts"] == 10e6                                     # counted from the newest sample
    tracker.on_sample(sample(11, lat_lon=P1))
    tracker.observe_bag(*exited())
    snap = tracker.snapshot()
    assert not snap["recording"]
    assert snap["distance_m"] > 0 and snap["last_ts"] == 11e6         # totals kept as the last run


def test_a_new_recording_id_is_a_new_run(tracker):
    tracker.observe_bag(*running("c1"))
    tracker.on_sample(sample(1))
    tracker.on_sample(sample(2, lat_lon=P1))
    assert tracker.snapshot()["distance_m"] > 0
    tracker.observe_bag(*running("c2"))               # stopped and restarted between two polls
    snap = tracker.snapshot()
    assert snap["id"] == "c2" and snap["distance_m"] == 0 and snap["laps"] == []


def test_the_same_recording_seen_again_keeps_its_totals(tracker):
    tracker.observe_bag(*running())
    tracker.on_sample(sample(1))
    tracker.on_sample(sample(2, lat_lon=P1))
    before = tracker.snapshot()["distance_m"]
    tracker.observe_bag(*running())
    assert tracker.snapshot()["distance_m"] == before


def test_joining_a_run_already_going_is_partial(tracker):
    fresh = RunTracker(clock=tracker.clock, wall=lambda: 1_700_000_123.0)
    fresh.observe_bag(*running())                     # first thing this backend ever sees
    snap = fresh.snapshot()
    assert snap["recording"] and snap["partial"] and snap["since"] == 1_700_000_123.0


def test_a_run_that_starts_while_the_bag_service_was_unreachable_is_partial(tracker):
    tracker.clock.t += run_session.MISSED_START_AFTER_SEC + 1
    tracker.bag_unreachable()
    tracker.observe_bag(*running())
    assert tracker.snapshot()["partial"]


def test_a_run_seen_on_the_next_poll_is_not_partial(tracker):
    tracker.clock.t += 2
    tracker.observe_bag(*running())
    assert not tracker.snapshot()["partial"]


@pytest.mark.parametrize("unreachable", ["no answer", "500"])
def test_an_unreachable_bag_service_keeps_the_run(tracker, unreachable):
    tracker.observe_bag(*running())
    if unreachable == "no answer":
        tracker.bag_unreachable()
    else:
        tracker.observe_bag(500, {"detail": "docker error"})
    snap = tracker.snapshot()
    assert snap["recording"] and not snap["bag_reachable"]


def test_never_started_is_not_recording(tracker):
    assert not tracker.snapshot()["recording"] and tracker.snapshot()["bag_reachable"]


# ---- totals: the frontend's formulas ----------------------------------------------------------

def test_energy_is_the_trapezoid_of_power_over_daq_time(tracker):
    tracker.on_sample(sample(1, amps=10, volts=50))              # 0.5 kW
    tracker.observe_bag(*running())
    assert not tracker.snapshot()["has_energy"]
    tracker.on_sample(sample(4.6, amps=30, volts=50))            # 1.5 kW 3.6 s later
    snap = tracker.snapshot()
    assert snap["energy_kwh"] == pytest.approx(0.001) and snap["has_energy"]   # (0.5 + 1.5) / 2 kW x 3.6 s


def test_an_outage_adds_no_energy_or_distance(tracker):
    tracker.observe_bag(*running())
    tracker.on_sample(sample(1, lat_lon=P0))
    tracker.on_sample(sample(7, lat_lon=P1))                     # 6 s without data
    snap = tracker.snapshot()
    assert snap["energy_kwh"] == 0 and snap["distance_m"] == 0
    assert not snap["has_energy"] and not snap["has_distance"]
    tracker.on_sample(sample(8, lat_lon=P0))                     # and counting resumes
    assert tracker.snapshot()["distance_m"] == pytest.approx(100.0, abs=0.5)


def test_a_missing_power_reading_adds_no_energy(tracker):
    tracker.observe_bag(*running())
    tracker.on_sample(sample(1))
    tracker.on_sample(sample(2, amps=None))
    tracker.on_sample(sample(3))
    assert not tracker.snapshot()["has_energy"]
    tracker.on_sample(sample(4))
    assert tracker.snapshot()["energy_kwh"] == pytest.approx(0.4 / 3600)


def test_a_car_clock_reset_keeps_the_run_without_joining_across_it(tracker):
    tracker.observe_bag(*running())
    tracker.on_sample(sample(100, lat_lon=P0))
    tracker.on_sample(sample(101, lat_lon=P1))
    before = tracker.snapshot()                                         # 100 -> 101: 1 s
    tracker.on_sample(sample(1, lat_lon=P0))                     # the car rebooted
    tracker.on_sample(sample(2, lat_lon=P1))
    snap = tracker.snapshot()
    assert snap["recording"] and snap["last_ts"] == 2e6
    assert snap["last_ts"] - snap["start_ts"] == 2e6                  # 1 s before the reboot, 1 s after
    assert snap["distance_m"] == pytest.approx(2 * before["distance_m"])
    assert snap["energy_kwh"] == pytest.approx(2 * before["energy_kwh"])


def test_negative_power_counts_as_zero(tracker):
    tracker.on_sample(sample(1, amps=-10))
    tracker.observe_bag(*running())
    tracker.on_sample(sample(2, amps=-10))
    assert tracker.snapshot()["energy_kwh"] == 0 and tracker.snapshot()["has_energy"]


def test_distance_is_the_local_tangent_plane_between_fixes(tracker):
    tracker.on_sample(sample(1, lat_lon=P0))
    tracker.observe_bag(*running())
    tracker.on_sample(sample(2, lat_lon=P1))
    assert tracker.snapshot()["distance_m"] == pytest.approx(100.0, abs=0.5)
    assert tracker.snapshot()["has_distance"]


@pytest.mark.parametrize("bad", [(91.0, -86.2), (math.nan, -86.2), (None, None)])
def test_missing_or_impossible_gps_adds_no_distance(tracker, bad):
    tracker.observe_bag(*running())
    tracker.on_sample(sample(1, lat_lon=P0))
    tracker.on_sample(sample(2, lat_lon=bad))
    tracker.on_sample(sample(3, lat_lon=P0))
    assert tracker.snapshot()["distance_m"] == 0 and not tracker.snapshot()["has_distance"]


def test_max_speed_is_filtered_speed(tracker):
    tracker.observe_bag(*running())
    assert tracker.snapshot()["max_speed_mps"] is None                 # "--" until a speed arrives
    for ts, v in ((1, 5.0), (2, 12.5), (3, None), (4, 9.0)):
        tracker.on_sample(sample(ts, speed=v))
    assert tracker.snapshot()["max_speed_mps"] == 12.5


def test_repeated_samples_are_ignored(tracker):
    tracker.observe_bag(*running())
    tracker.on_sample(sample(5, amps=10))
    tracker.on_sample(sample(6, amps=10))
    energy = tracker.snapshot()["energy_kwh"]
    tracker.on_sample(sample(6, amps=10))
    assert tracker.snapshot()["energy_kwh"] == energy and tracker.snapshot()["last_ts"] == 6e6


def test_nothing_counts_while_not_recording(tracker):
    tracker.on_sample(sample(1))
    tracker.on_sample(sample(2, lat_lon=P1))
    snap = tracker.snapshot()
    assert snap["distance_m"] == 0 and snap["energy_kwh"] == 0 and snap["start_ts"] is None


def test_samples_follow_the_cars_json_contract():
    """global_ts (microseconds, 0 included) is required, as in the browser; null is unavailable."""
    assert run_session.read_sample({"gps": {"ts": 5_000_000, "lat": 1, "long": 1}}) is None
    s = run_session.read_sample({"global_ts": 0, "gps": {"lat": 0.0, "long": -76.5},
                                 "power": {"current": None, "voltage": 48}})
    assert s["ts"] == 0 and run_session.valid_gps(s["lat"], s["lon"]) and math.isnan(s["power_kw"])


# ---- laps -------------------------------------------------------------------------------------

def test_laps_are_kept_on_the_run(tracker):
    tracker.observe_bag(*running())
    assert not tracker.lap()                                            # no sample yet: nothing to mark
    tracker.on_sample(sample(100))
    assert tracker.lap()
    tracker.on_sample(sample(200))
    assert tracker.lap()
    assert tracker.snapshot()["laps"] == [100e6, 200e6]


def test_no_lap_without_a_recording(tracker):
    tracker.on_sample(sample(1))
    assert not tracker.lap()


# ---- endpoints --------------------------------------------------------------------------------

@pytest.fixture
def main_module(monkeypatch):
    import main
    monkeypatch.setattr(main, "run_tracker", RunTracker())
    return main


@pytest.fixture
def bag_service():
    """The car's bag service API with real state: 404 until the first start."""
    state = {"id": None, "status": None, "n": 0}

    class Handler(http.server.BaseHTTPRequestHandler):
        def _reply(self, code, body):
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(data)

        def _info(self, action=None):
            body = {"id": state["id"], "name": "rosbag", "status": state["status"]}
            return {**body, "action": action} if action else body

        def do_GET(self):
            if state["status"] is None:
                self._reply(404, {"detail": "container not found: rosbag"})
            else:
                self._reply(200, self._info())

        def do_POST(self):
            if self.path == "/bag/start":
                if state["status"] == "running":
                    self._reply(200, self._info("noop"))
                    return
                state["n"] += 1
                state["id"], state["status"] = f"c{state['n']}", "running"
                self._reply(200, self._info("started"))
            else:
                state["status"] = "exited"
                self._reply(200, self._info("stopped"))

        def log_message(self, *a):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", state
    server.shutdown()


def test_start_and_stop_update_the_run_at_once(main_module, monkeypatch, bag_service):
    from fastapi.testclient import TestClient

    url, _ = bag_service
    monkeypatch.setenv("BAG_SERVICE_URL", url)
    client = TestClient(main_module.app)          # no `with`: the ROS lifespan is not started
    assert client.get("/run").json()["recording"] is False
    client.post("/bag/start")
    run = client.get("/run").json()
    assert run["recording"] is True and run["id"] == "c1"
    client.post("/bag/stop")
    assert client.get("/run").json()["recording"] is False


def test_a_recording_started_elsewhere_is_picked_up_by_the_poll(main_module, monkeypatch, bag_service):
    """Another laptop pressed record: this backend learns it from /bag/status."""
    import asyncio

    from fastapi.testclient import TestClient

    url, state = bag_service
    monkeypatch.setenv("BAG_SERVICE_URL", url)
    asyncio.run(main_module.check_bag_status())
    state.update(id="c9", status="running")
    asyncio.run(main_module.check_bag_status())
    run = TestClient(main_module.app).get("/run").json()
    assert run["recording"] is True and run["id"] == "c9" and run["partial"] is False


def test_an_unreachable_bag_service_is_reported_not_raised(main_module, monkeypatch):
    import asyncio

    monkeypatch.setenv("BAG_SERVICE_URL", "http://127.0.0.1:9")      # nothing listens there
    asyncio.run(main_module.check_bag_status())
    assert main_module.run_tracker.snapshot()["bag_reachable"] is False


def test_lap_endpoint(main_module, monkeypatch, bag_service):
    from fastapi.testclient import TestClient

    url, _ = bag_service
    monkeypatch.setenv("BAG_SERVICE_URL", url)
    client = TestClient(main_module.app)
    assert client.post("/run/lap").status_code == 409                 # nothing recording
    client.post("/bag/start")
    main_module.run_tracker.on_sample(sample(42))
    response = client.post("/run/lap")
    assert response.status_code == 200 and response.json()["laps"] == [42e6]
