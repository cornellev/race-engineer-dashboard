"""Verify the car's JSON contract over real Zenoh TCP sessions."""

import json
import os
import signal
import socket
import subprocess
import sys
import time
from contextlib import ExitStack
from pathlib import Path

import pytest
import zenoh
from fastapi.testclient import TestClient

from main import app
from subscriber import DataSubscriber, client_config


def wait_for(predicate, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError("Timed out waiting for telemetry")


@pytest.fixture
def publisher(monkeypatch):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        endpoint = f"tcp/127.0.0.1:{sock.getsockname()[1]}"
    config = zenoh.Config.from_json5(json.dumps({
        "mode": "router",
        "listen": {"endpoints": [endpoint]},
        "scouting": {"multicast": {"enabled": False}},
    }))
    monkeypatch.setenv("ZENOH_CONNECT", endpoint)
    with ExitStack() as stack:
        stack.enter_context(zenoh.open(config))
        session = stack.enter_context(zenoh.open(client_config()))
        publisher = session.declare_publisher(
            "spi_data",
            encoding=zenoh.Encoding.APPLICATION_JSON,
            congestion_control=zenoh.CongestionControl.BLOCK,
        )
        stack.callback(publisher.undeclare)
        yield publisher


@pytest.fixture
def snapshot():
    # Matches read_shm.py's nested names/units, including unavailable values.
    return {
        "seq": 8, "global_ts": 123456789, "errcount": 2,
        "power": {"ts": 101, "current": 3.5, "voltage": 48.0},
        "steering": {"ts": 102, "brake_pressure": 2.5, "turn_angle": -1.5},
        "rpm_front": {"ts": 103, "rpm_left": 100.0, "rpm_right": 101.0},
        "rpm_back": {"ts": 104, "rpm_left": 102.0, "rpm_right": 103.0},
        "gps": {"ts": 105, "lat": 42.5, "long": -76.5, "heading": 90.0, "speed": 12.5},
        "motor": {"ts": 0, "rpm": float("nan"), "duty_cycle": float("nan")},
        "filtered": {"speed": 12.25},
        "_t_publish_ns": time.time_ns(),
    }


def test_client_config(monkeypatch):
    monkeypatch.delenv("ZENOH_CONNECT", raising=False)
    config = client_config()
    assert json.loads(config.get_json("mode")) == "client"
    assert json.loads(config.get_json("connect/endpoints")) == ["tcp/127.0.0.1:7447"]
    assert json.loads(config.get_json("connect/timeout_ms")) == 10000
    assert json.loads(config.get_json("scouting/multicast/enabled")) is False

    monkeypatch.setenv("ZENOH_CONNECT", "tcp/100.64.0.1:7447, tcp/100.64.0.2:7447")
    assert json.loads(client_config().get_json("connect/endpoints")) == [
        "tcp/100.64.0.1:7447", "tcp/100.64.0.2:7447",
    ]
    monkeypatch.setenv("ZENOH_CONNECT", " , ")
    with pytest.raises(ValueError, match="ZENOH_CONNECT"):
        client_config()


def test_subscriber_retains_good_data_and_recovers(publisher, caplog):
    subscriber = DataSubscriber()
    try:
        wait_for(lambda: publisher.matching_status.matching)
        assert subscriber.get_latest() == (None, None)
        before_ns = time.time_ns()
        publisher.put('{"power": {"voltage": 48}}')
        wait_for(lambda: subscriber.get_latest()[0] is not None)
        latest = subscriber.get_latest()
        assert latest[0] == {"power": {"voltage": 48}}
        assert before_ns <= latest[1] <= time.time_ns()

        for payload in (b"\xff", "not JSON", "[]", "null", "42"):
            publisher.put(payload)
        publisher.delete()
        wait_for(lambda: len(caplog.records) == 5)
        assert subscriber.get_latest() == latest

        publisher.put('{"power": {"voltage": 49}}')
        wait_for(lambda: subscriber.get_latest()[0] == {"power": {"voltage": 49}})
        assert subscriber.get_latest()[1] > latest[1]
    finally:
        subscriber.close()
        subscriber.close()
    assert subscriber.session.is_closed()


def test_websocket_contract_and_lifespan(publisher, snapshot):
    with TestClient(app) as client:
        assert client.get("/").json()["status"] == "running"
        with client.websocket_connect("/ws/stream") as first, \
                client.websocket_connect("/ws/stream") as second:
            wait_for(lambda: publisher.matching_status.matching)
            before_ns = time.time_ns()
            publisher.put(json.dumps(snapshot))
            first_message = first.receive_json()
            assert second.receive_json() == first_message
            assert set(first_message) == {"seq", "data", "stamp_ns"}
            expected = {**snapshot, "motor": {"ts": 0, "rpm": None, "duty_cycle": None}}
            assert first_message["data"] == expected
            assert before_ns <= first_message["stamp_ns"] <= time.time_ns()

            # Sensor sequence/timestamps may reset when the car restarts.
            restarted = {**snapshot, "seq": 0, "global_ts": 1}
            publisher.put(json.dumps(restarted))
            message = first.receive_json()
            assert second.receive_json() == message
            assert message["seq"] == first_message["seq"] + 1
            assert message["data"]["seq"] == 0
            assert message["data"]["global_ts"] == 1

            # No repeated broadcasts/history entries when the publisher stops.
            size = len(app.state.history)
            time.sleep(0.15)
            assert len(app.state.history) == size
        wait_for(lambda: not app.state.clients)
    assert not app.state.telemetry_thread.is_alive()
    assert app.state.broadcaster_task.done()
    assert app.state.subscriber.session.is_closed()


def test_sampling_keeps_latest_without_queueing(publisher):
    with TestClient(app):
        wait_for(lambda: publisher.matching_status.matching)
        started = time.monotonic()
        for seq in range(100):
            publisher.put(json.dumps({"seq": seq}))
            time.sleep(0.001)
        wait_for(lambda: app.state.history and app.state.history[-1][0]["seq"] == 99)
        elapsed = time.monotonic() - started
        history = list(app.state.history)
        assert 1 <= len(history) <= 1 + elapsed * 40
        assert len(history) < 100
        assert [data["seq"] for data, _ in history] == sorted({data["seq"] for data, _ in history})


@pytest.mark.parametrize("stop_signal", [signal.SIGINT, signal.SIGTERM])
def test_standalone_subscriber_shutdown(publisher, tmp_path, stop_signal):
    log_path = tmp_path / "subscriber.log"
    with log_path.open("w") as log:
        process = subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve().parents[1] / "subscriber.py")],
            stdout=log,
            stderr=log,
            env={**os.environ, "PYTHONUNBUFFERED": "1"},
        )
        try:
            wait_for(lambda: publisher.matching_status.matching)
            publisher.put('{"power": {"voltage": 48}}')
            wait_for(lambda: "Received telemetry" in log_path.read_text())
            process.send_signal(stop_signal)
            assert process.wait(timeout=5) == 0, log_path.read_text()
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
    assert "Traceback" not in log_path.read_text()
