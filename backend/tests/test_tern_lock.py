"""RED's one-question-at-a-time lock around /tern and /tern/stream. The streamed answer holds it
for the response's whole life, so it must come free however that life ends: finished, the
browser gone before the first byte or partway through, or an error. A leaked lock left both
endpoints answering 409 until the backend restarted.

uvicorn speaks ASGI spec 2.3, where Starlette listens for the disconnect next to the stream
and cancels the stream when it comes, possibly before the body generator ever started (so
the generator's own `finally` never ran: the leak). Spec 2.4 servers find out on send instead.

main.py imports rclpy at module level, so ROS is stubbed (as in test_bag_proxy.py)."""

import asyncio
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_bag_proxy import _stub_ros  # noqa: E402

BODY = json.dumps({"question": "laps?"}).encode()


@pytest.fixture
def main_module():
    _stub_ros()
    import main
    main.tern_lock = asyncio.Lock()        # fresh per test: a leak must not spill into the next one
    return main


def fake_stream(record, delay=0.0, events=({"type": "answer", "text": "3 laps."},)):
    """Stands in for tern_client.stream; records whether it was closed."""
    async def stream(data):
        try:
            for event in events:
                if delay:
                    await asyncio.sleep(delay)
                yield event
        finally:
            record["closed"] = True
    return stream


def browser(disconnect_after: float | None):
    """receive() for one POST: the body, then a disconnect after `disconnect_after` s (None: never;
    0: already queued, returned without yielding to the event loop, like a server that saw it)."""
    messages = [{"type": "http.request", "body": BODY, "more_body": False}]

    async def receive():
        if messages:
            return messages.pop(0)
        if disconnect_after != 0:
            await asyncio.sleep(3600 if disconnect_after is None else disconnect_after)
        return {"type": "http.disconnect"}
    return receive


async def call_stream(main, receive, send=None, spec="2.3"):
    sent = []

    async def default_send(message):
        sent.append(message)

    scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": spec}, "http_version": "1.1",
             "method": "POST", "scheme": "http", "path": "/tern/stream", "raw_path": b"/tern/stream",
             "root_path": "", "query_string": b"", "server": ("test", 80), "client": ("test", 1),
             "headers": [(b"content-type", b"application/json"), (b"host", b"test")]}
    await asyncio.wait_for(main.app(scope, receive, send or default_send), timeout=5)
    return sent


async def send_fails_at_headers(message):
    """The browser is gone before the first byte: sending the response start fails, so the
    body generator never starts (its own `finally` never runs)."""
    if message["type"] == "http.response.start":
        raise OSError("connection reset")


def early_disconnect(main, spec="2.3"):
    async def go():
        with pytest.raises(Exception):
            await call_stream(main, browser(disconnect_after=None), send=send_fails_at_headers, spec=spec)
    asyncio.run(go())


def test_browser_gone_already_frees_the_lock(main_module, monkeypatch):
    main = main_module
    monkeypatch.setattr(main.tern_client, "stream", fake_stream({}, delay=2))
    asyncio.run(call_stream(main, browser(disconnect_after=0)))
    assert not main.tern_lock.locked()


@pytest.mark.parametrize("spec", ["2.3", "2.4"])
def test_send_failing_before_the_first_byte_frees_the_lock(main_module, monkeypatch, spec):
    main = main_module
    monkeypatch.setattr(main.tern_client, "stream", fake_stream({}, delay=2))
    early_disconnect(main, spec)
    assert not main.tern_lock.locked()


@pytest.mark.parametrize("spec", ["2.3", "2.4"])
def test_browser_gone_mid_stream_frees_the_lock_and_closes_the_tern_request(main_module, monkeypatch, spec):
    main = main_module
    record = {}
    events = [{"type": "thinking", "turn": 1}, {"type": "answer", "text": "late"}]
    monkeypatch.setattr(main.tern_client, "stream", fake_stream(record, delay=0.2, events=events))

    async def send(message):
        if message["type"] == "http.response.body" and message.get("body"):
            raise OSError("connection reset")          # what a closed socket looks like on send

    async def go():
        with pytest.raises(Exception):
            await call_stream(main, browser(disconnect_after=None), send=send, spec=spec)

    asyncio.run(go())
    assert not main.tern_lock.locked()
    assert record.get("closed") is True                 # the request to Tern is not left running


def test_after_an_early_disconnect_the_next_question_is_answered(main_module, monkeypatch):
    from fastapi.testclient import TestClient

    main = main_module
    monkeypatch.setattr(main.tern_client, "stream", fake_stream({}, delay=2))
    early_disconnect(main)

    monkeypatch.setattr(main.tern_client, "stream", fake_stream({}))
    response = TestClient(main.app).post("/tern/stream", json={"question": "laps?"})
    assert response.status_code == 200
    assert [json.loads(line) for line in response.text.splitlines()] == [{"type": "answer", "text": "3 laps."}]


def test_a_finished_stream_frees_the_lock(main_module, monkeypatch):
    from fastapi.testclient import TestClient

    main = main_module
    monkeypatch.setattr(main.tern_client, "stream", fake_stream({}))
    client = TestClient(main.app)
    assert client.post("/tern/stream", json={"question": "laps?"}).status_code == 200
    assert client.post("/tern/stream", json={"question": "laps?"}).status_code == 200
    assert not main.tern_lock.locked()


def test_a_second_question_while_one_streams_gets_409(main_module, monkeypatch):
    main = main_module
    monkeypatch.setattr(main.tern_client, "stream", fake_stream({}, delay=0.5))

    async def go():
        first = asyncio.create_task(call_stream(main, browser(disconnect_after=None)))
        await asyncio.sleep(0.1)                          # the first one is streaming now
        second = await call_stream(main, browser(disconnect_after=None))
        await first
        return second[0]["status"]

    assert asyncio.run(go()) == 409
    assert not main.tern_lock.locked()
