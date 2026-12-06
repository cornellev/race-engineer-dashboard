import asyncio
import json
import threading
import contextlib
import collections
import logging
import time
import os
import tempfile
from pathlib import Path
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Body, HTTPException, Response, Header
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from subscriber import DataSubscriber
from contextlib import asynccontextmanager
import math
import tern as tern_client
from run_session import RunTracker
import httpx

from rosbag_replay import parse_rosbag_to_csv_rows

DEQUE_SIZE = 1000 # for snapshot
SAMPLE_RATE_HZ = 40  # rate at which we send data to frontend
logger = logging.getLogger("telemetry")

def sanitize_json(x):
    if isinstance(x, float):
        if math.isnan(x) or math.isinf(x):
            return None
        return x
    if isinstance(x, dict):
        return {k: sanitize_json(v) for k, v in x.items()}
    if isinstance(x, list):
        return [sanitize_json(v) for v in x]
    if isinstance(x, tuple):
        return [sanitize_json(v) for v in x]
    return x

def telemetry_loop(subscriber: DataSubscriber, stop_evt: threading.Event, history: collections.deque, data_ready: threading.Event,
                   run: RunTracker | None = None):
    # Zenoh invokes callbacks on its own threads. Sample the latest snapshot at
    # the dashboard rate rather than queueing every publication from the car.
    last_stamp = None
    last_data_time = time.monotonic()
    sample_interval = 1.0 / SAMPLE_RATE_HZ
    DATA_TIMEOUT_SEC = 5.0
    warned = False
    while not stop_evt.wait(sample_interval):
        data, stamp = subscriber.get_latest()
        now = time.monotonic()
        if data is None or stamp is None or stamp == last_stamp:
            if not warned and now - last_data_time > DATA_TIMEOUT_SEC:
                logger.warning("No Zenoh telemetry received for >%ss", DATA_TIMEOUT_SEC)
                warned = True
            continue

        last_stamp = stamp
        last_data_time = now
        warned = False
        history.append((data, stamp))
        data_ready.set()
        if run is not None:
            try:
                run.on_sample(data)
            except Exception:
                logger.exception("Could not add a sample to the run totals")

# broadcasts new messages to all clients without re-collecting telemetry per client
# use a single producer to wait for next snapshot and then broadcast to all active sockets
async def broadcaster(app: FastAPI):
    seq = 0
    last_stamp = None

    while True:
        await asyncio.to_thread(app.state.data_ready.wait, 1.0)
        app.state.data_ready.clear()
        if not app.state.history:
            continue
        data, stamp = app.state.history[-1]

        # only send new data
        if stamp == last_stamp:
            continue
        last_stamp = stamp
        
        # Preserve the backend receive timestamp for debugging purposes.
        payload = {"seq": seq, "data": data, "stamp_ns": stamp}
        payload = sanitize_json(payload)
        seq += 1

        dead = []
        for ws in list(app.state.clients):
            try:
                # print(payload)
                await ws.send_json(payload)
            except WebSocketDisconnect:
                dead.append(ws)
            # treat all send failures as dead (optional)
            except Exception:
                dead.append(ws)
            
        for ws in dead:
            app.state.clients.discard(ws)

@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.subscriber = await asyncio.to_thread(DataSubscriber)
    app.state.stop_evt = threading.Event()

    app.state.clients = set()

    # deque: history for snapshot; [-1] is latest for frontend
    app.state.history = collections.deque(maxlen=DEQUE_SIZE)
    app.state.data_ready = threading.Event()

    app.state.telemetry_thread = threading.Thread(
        target=telemetry_loop,
        args=(app.state.subscriber, app.state.stop_evt, app.state.history, app.state.data_ready),
        kwargs={"run": run_tracker},
        daemon=True
    )
    app.state.telemetry_thread.start()

    app.state.broadcaster_task = asyncio.create_task(broadcaster(app))
    app.state.bag_follow_task = asyncio.create_task(follow_bag_service())
    try:
        yield
    finally:
        app.state.stop_evt.set()
        await asyncio.to_thread(app.state.telemetry_thread.join, 5.0)

        for task in (app.state.broadcaster_task, app.state.bag_follow_task):
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        
        try:
            await tern_client.close()
        finally:
            await asyncio.to_thread(app.state.subscriber.close)

app = FastAPI(lifespan=lifespan)

# Add CORS middleware to allow frontend connections
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # In production, specify exact origins
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.get("/")
def root():
    """Health check endpoint."""
    return {"message": "Race Telemetry API", "status": "running"}

def get_remote_bag_base_url() -> str:
    """The car's bag service (tailscale-ros-telemetry api/server.py), which the record
    button starts and stops. BAG_SERVICE_URL wins (e.g. mock-daq's bag service in the
    end-to-end stack); otherwise the car's TAILSCALE_IP on ROSBAG_API_PORT (default 8080)."""
    explicit = os.getenv("BAG_SERVICE_URL", "").strip()
    if explicit:
        return explicit.rstrip("/")
    tailscale_ip = os.getenv("TAILSCALE_IP")
    port = os.getenv("ROSBAG_API_PORT", "8080").strip() or "8080"
    return f"http://{tailscale_ip}:{port}"

async def forward_bag_request(method: str, path: str) -> Response:
    url = f"{get_remote_bag_base_url()}{path}"
    timeout = httpx.Timeout(5.0, connect=2.0)
    async with httpx.AsyncClient(timeout=timeout) as client:
        remote_response = await client.request(method, url)
    content_type = remote_response.headers.get("content-type", "application/json")
    return Response(
        content=remote_response.content,
        status_code=remote_response.status_code,
        media_type=content_type,
    )

# The recording run, shared by every tab: follows the car's bag service, whoever pressed record.
run_tracker = RunTracker()
BAG_POLL_SEC = float(os.getenv("BAG_POLL_SEC", "2"))

def _json_body(response: Response):
    try:
        return json.loads(response.body)
    except (ValueError, TypeError):
        return None

async def check_bag_status():
    try:
        response = await forward_bag_request("GET", "/bag/status")
    except Exception:
        run_tracker.bag_unreachable()
        return
    run_tracker.observe_bag(response.status_code, _json_body(response))

async def follow_bag_service():
    while True:
        await check_bag_status()
        await asyncio.sleep(BAG_POLL_SEC)

tern_lock = asyncio.Lock()

@app.post("/tern")
async def ask_tern(data: dict):
    if tern_lock.locked():
        raise HTTPException(status_code=409, detail="A Tern question is already in progress")

    async with tern_lock:
        try:
            response = await tern_client.get_response(data)
        except tern_client.TernLLMBusy as exc:
            headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after else None
            raise HTTPException(
                status_code=503, detail="Tern is busy answering other questions, try again shortly",
                headers=headers,
            ) from exc
        except tern_client.TernLLMTimeout as exc:
            raise HTTPException(status_code=504, detail="Tern did not respond in time") from exc
        except tern_client.TernLLMUnavailable as exc:
            raise HTTPException(status_code=502, detail="Tern request failed") from exc

    return response

class LockedStreamingResponse(StreamingResponse):
    """Holds `lock` for the response's whole life and releases it however that ends: finished,
    the browser gone (before the first byte or partway), or an error. Releasing from the body
    generator's own `finally` is not enough: if sending the headers fails, the generator never
    starts and the lock stayed held, so every later question got 409 until a restart. The body
    is closed too, which cancels the request to Tern if the browser left mid-answer."""

    def __init__(self, body, lock: asyncio.Lock, **kwargs):
        super().__init__(body, **kwargs)
        self._body = body
        self._lock = lock

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            try:
                await self._body.aclose()
            finally:
                self._lock.release()

@app.post("/tern/stream")
async def ask_tern_stream(data: dict):
    """The Tern panel's question, streamed: Tern's progress events (thinking, tool calls) and
    then the answer, one JSON object per line (application/x-ndjson)."""
    if tern_lock.locked():
        raise HTTPException(status_code=409, detail="A Tern question is already in progress")
    await tern_lock.acquire()

    async def body():
        async with contextlib.aclosing(tern_client.stream(data)) as events:
            async for event in events:
                yield json.dumps(event) + "\n"

    return LockedStreamingResponse(body(), tern_lock, media_type="application/x-ndjson",
                                   headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

@app.post("/bag/start")
async def bag_start():
    response = await forward_bag_request("POST", "/bag/start")
    run_tracker.observe_bag(response.status_code, _json_body(response))
    return response

@app.post("/bag/stop")
async def bag_stop():
    response = await forward_bag_request("POST", "/bag/stop")
    run_tracker.observe_bag(response.status_code, _json_body(response))
    return response

@app.get("/run")
async def get_run():
    """The recording run as this backend sees it: recording or not (from the car's bag
    service), its totals so far, lap marks, and whether it joined mid-run (`partial`)."""
    return sanitize_json(run_tracker.snapshot())

@app.post("/run/lap")
async def mark_lap():
    if not run_tracker.lap():
        raise HTTPException(status_code=409, detail="No run is recording")
    return sanitize_json(run_tracker.snapshot())

@app.get("/bag/status")
async def bag_status():
    return await forward_bag_request("GET", "/bag/status")

@app.get("/healthz")
async def healthz():
    # forward request if good, otherwise report "unreachable"
    try:
        bag_response = await forward_bag_request("GET", "/healthz")
        bag_status = "ok" if bag_response.status_code == 200 else "error"
    except Exception:
        bag_status = "unreachable"
    return {"local": "ok", "bag_service": bag_status}

@app.post("/replay/rosbag")
async def replay_rosbag(
    payload: bytes = Body(..., media_type="application/octet-stream"),
    x_file_name: str | None = Header(default=None),
):
    lower_name = (x_file_name or "").lower()

    if not lower_name.endswith(".db3"):
        raise HTTPException(
            status_code=400,
            detail="Replay currently supports ROS bag SQLite files with a .db3 extension.",
        )

    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=".db3") as temp_file:
            temp_file.write(payload)
            temp_path = temp_file.name

        rows, warnings = parse_rosbag_to_csv_rows(Path(temp_path))

        return {
            "rows": sanitize_json(rows),
            "warnings": warnings,
            "message_count": len(rows),
        }
    except Exception as exc:
        raise HTTPException(
            status_code=400,
            detail="That .db3 file could not be parsed with the rosbag replay converter.",
        ) from exc
    finally:
        if temp_path is not None:
            with contextlib.suppress(OSError):
                os.remove(temp_path)

@app.websocket("/ws/stream")
async def websocket_stream(websocket: WebSocket):
    await websocket.accept()
    app.state.clients.add(websocket)
    
    try:
        # The broadcaster sends data; receive here to observe client disconnects
        # so Uvicorn can shut down without waiting on abandoned socket tasks.
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally: 
        app.state.clients.discard(websocket)

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
