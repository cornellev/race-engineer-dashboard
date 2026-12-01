import asyncio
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
from subscriber import DataSubscriber
from contextlib import asynccontextmanager
import math
import racegpt as racegpt_module
import httpx

from rosbag_replay import parse_rosbag_to_csv_rows

DEQUE_SIZE = 1000 # for snapshot
SAMPLE_RATE_HZ = 40  # rate at which we send data to frontend
RACEGPT_REQUEST_TIMEOUT_SEC = float(os.getenv("RACEGPT_REQUEST_TIMEOUT_SEC", "20"))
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

def telemetry_loop(subscriber: DataSubscriber, stop_evt: threading.Event, history: collections.deque, data_ready: threading.Event):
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
        daemon=True
    )
    app.state.telemetry_thread.start()

    app.state.broadcaster_task = asyncio.create_task(broadcaster(app))
    try:
        yield
    finally:
        app.state.stop_evt.set()
        await asyncio.to_thread(app.state.telemetry_thread.join, 5.0)

        app.state.broadcaster_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await app.state.broadcaster_task
        
        try:
            await racegpt_module.close()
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
    tailscale_ip = os.getenv("TAILSCALE_IP")
    return f"http://{tailscale_ip}:8080"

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

racegpt_lock = asyncio.Lock()

@app.post("/racegpt")
async def racegpt(data: dict):
    if racegpt_lock.locked():
        raise HTTPException(status_code=409, detail="RaceGPT reasoning already in progress")

    async with racegpt_lock:
        try:
            print("called race-gpt...",flush=True)
            response = await racegpt_module.get_response(data)
        except RuntimeError as exc:
            message = str(exc)
            if "timed out" in message.lower():
                raise HTTPException(status_code=504, detail="RaceGPT device did not respond") from exc
            raise HTTPException(status_code=502, detail="RaceGPT request failed") from exc

    return response

@app.post("/bag/start")
async def bag_start():
    return await forward_bag_request("POST", "/bag/start")

@app.post("/bag/stop")
async def bag_stop():
    return await forward_bag_request("POST", "/bag/stop")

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
