# Backend

FastAPI service that subscribes to the Zenoh `spi_data` key and streams snapshots to the frontend over WebSocket. It also proxies legacy rosbag control requests, keeps the recording run that every tab shows, and forwards questions to Tern (tern-llm). Live telemetry does not require ROS or DDS.

## Telemetry contract

In `car/telem/shm`, the C++ writer collects CAN-FD and UART GPS data into a
100-byte shared-memory block at 200 Hz. The Python reader uses the block's
sequence lock to read consistent snapshots. The `zenoh-telemetry` publisher
reads those snapshots at about 50 Hz and publishes UTF-8 JSON on `spi_data`
(without a leading slash), adding `_t_publish_ns` in Unix-epoch nanoseconds.

This backend uses the same `eclipse-zenoh==1.9.0` client and explicit TCP router
configuration as the car. It retains only the latest valid JSON object and
samples it at up to 40 Hz. The WebSocket envelope remains
`{"seq": ..., "data": {...}, "stamp_ns": ...}`. Sensor fields and units are
passed through; non-finite floats become `null` for browser-safe JSON.
`stamp_ns` is the backend's Unix-epoch receive time; `_t_publish_ns` remains
inside `data` for latency calculations. The sensor `global_ts` and nested `ts`
fields are local microsecond counters, not Unix timestamps.

The stream has no retained messages or outage replay. The writer also caches
missing nodes' last values, so continued snapshots do not guarantee that each
sensor is fresh. Motor values and uncalibrated steering/brake values may be NaN.

## Running the backend

### Local development

Use Python 3.10 or newer and run from the `backend/` directory:

```bash
pip install -r requirements.txt
export ZENOH_CONNECT='tcp/<publisher-tailscale-ip>:7447'
uvicorn main:app --host 0.0.0.0 --port 8000
```

The car's Zenoh router must be reachable on TCP port 7447, usually over
Tailscale. Without `ZENOH_CONNECT`, local development connects to
`tcp/127.0.0.1:7447`. Multicast discovery is disabled; startup fails if the
initial connection cannot be established within 10 seconds. Zenoh handles
reconnecting after an established connection drops.

For a standalone subscriber that logs received snapshots, run
`python subscriber.py` with the same environment.

### Docker

From the project root:

```bash
docker compose up --build
```

The backend shares the Tailscale service network and is exposed on port `8000`.
Compose defaults `ZENOH_CONNECT` to `tcp/${TAILSCALE_IP}:7447`, using the existing
DAQ host default when `TAILSCALE_IP` is unset. Set `ZENOH_CONNECT` in the project
`.env` or shell to override it, including when using a separate router host.

## Main endpoints

- `GET /` basic health response
- `WS /ws/stream` live telemetry stream for the frontend
- `POST /tern` asks Tern (tern-llm on thor) a question (`{"question": "..."}`, or a default "most recent run" question if omitted) and returns `{"answer": ...}`; Tern busy -> 503 with `Retry-After`. Any telemetry sent is ignored
- `POST /tern/stream` asks the same question and streams Tern's progress and answer as NDJSON (the sidebar's Tern panel); one question at a time, a second gets 409
- `POST /bag/start`, `POST /bag/stop`, and `GET /bag/status` proxy rosbag controls
- `GET /run` is the recording run every tab shows: recording or not (following the bag service, whoever pressed record), totals so far (distance, energy, max speed), lap marks, and `partial` when this backend joined a run already going
- `POST /run/lap` marks a lap on the recording run (409 when nothing is recording)
- `GET /healthz` reports backend and remote bag-service health
- `POST /replay/rosbag` converts uploaded legacy `.db3` files for replay

The car's bag service remains legacy ROS tooling and does not record the Zenoh
stream. Existing bag controls and `.db3` replay remain available; a successful
`/bag/start` does not mean live Zenoh telemetry is being recorded. The record button still
starts and stops it, and `GET /run` follows it, because EVIL's live run opens and closes with it.

## Environment

- `ZENOH_CONNECT` is one router endpoint or a comma-separated list of endpoints
  (for example `tcp/100.64.0.1:7447,tcp/100.64.0.2:7447`)
- `TAILSCALE_IP` is used for remote rosbag API requests (the bag service at `http://$TAILSCALE_IP:$ROSBAG_API_PORT`, port default 8080); `BAG_SERVICE_URL` overrides the whole URL (e.g. mock-daq's bag service in a test stack)
- `TERN_LLM_URL` is tern-llm's `/ask` endpoint (default `http://thor.tail4ccb95.ts.net:8000/ask`, the Jetson Thor by tailnet name)
- `TERN_LLM_CLIENT` (default `red`) identifies RED to Tern: priority in its queue, and "now / this lap" questions go to the run being recorded
- `TERN_LLM_CONNECT_TIMEOUT_SEC` (3), `TERN_LLM_RESPONSE_TIMEOUT_SEC` (280, above Tern's own 120 s queue wait + 150 s answer limits, so Tern's clean 503/504 arrives first), `TERN_LLM_CONNECT_RETRIES` (3, connection failures and connect timeouts only), and `TERN_LLM_DEFAULT_QUESTION` tune the bridge
- `BAG_POLL_SEC` (2) is how often the backend checks the bag service for the recording run

## Tests

From `backend/`:

```bash
python -m pip install -r requirements.txt pytest
python -m pytest tests -q
```

Tests run an isolated Zenoh router and independent clients over loopback TCP.
They exercise telemetry delivery, invalid messages, WebSocket compatibility,
sampling, and shutdown without Tailscale, ROS, or vehicle hardware.
