"""Receive the car's shared-memory JSON snapshots over Zenoh."""

import json
import logging
import os
import signal
import threading
import time

import zenoh


logger = logging.getLogger("telemetry.subscriber")


def client_config():
    """Use the same explicit router connection as car/telem/zenoh-telemetry."""
    endpoints = [
        endpoint.strip()
        for endpoint in os.getenv("ZENOH_CONNECT", "tcp/127.0.0.1:7447").split(",")
        if endpoint.strip()
    ]
    if not endpoints:
        raise ValueError("ZENOH_CONNECT must contain at least one Zenoh endpoint")
    return zenoh.Config.from_json5(json.dumps({
        "mode": "client",
        "connect": {"endpoints": endpoints, "timeout_ms": 10000},
        "scouting": {"multicast": {"enabled": False}},
    }))


class DataSubscriber:
    def __init__(self, key="spi_data"):
        self._latest_data = None
        self._latest_stamp_ns = None
        self._lock = threading.Lock()
        self._closed = False

        self.session = zenoh.open(client_config())
        try:
            self.subscription = self.session.declare_subscriber(
                key, self.listener_callback
            )
        except Exception:
            self.session.close()
            raise
        logger.info("Subscribed to Zenoh key: %s", key)

    def listener_callback(self, sample):
        if sample.kind != zenoh.SampleKind.PUT:
            return
        try:
            data = json.loads(sample.payload.to_string())
        except ValueError:  # Invalid UTF-8 or JSON; retain the last good snapshot.
            logger.warning("Failed to decode telemetry message")
            return
        if not isinstance(data, dict):
            logger.warning("Telemetry message must be a JSON object")
            return

        with self._lock:
            self._latest_data = data
            # Keep the existing WebSocket receive timestamp in Unix nanoseconds.
            self._latest_stamp_ns = time.time_ns()
        logger.debug("Received telemetry: %s", data)

    def get_latest(self):
        """Return (latest snapshot, receive timestamp) atomically."""
        with self._lock:
            return self._latest_data, self._latest_stamp_ns

    def close(self):
        if self._closed:
            return
        self._closed = True
        try:
            self.subscription.undeclare()
        finally:
            self.session.close()


def main():
    logging.basicConfig(level=logging.DEBUG, format="[%(name)s] %(message)s")
    stop = threading.Event()
    previous_handlers = {}
    for sig in (signal.SIGINT, signal.SIGTERM):
        previous_handlers[sig] = signal.signal(sig, lambda *_: stop.set())
    try:
        subscriber = DataSubscriber()
        try:
            stop.wait()
        finally:
            subscriber.close()
    finally:
        for sig, handler in previous_handlers.items():
            signal.signal(sig, handler)


if __name__ == "__main__":
    main()
