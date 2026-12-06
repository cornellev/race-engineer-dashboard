import { backendWsUrl } from "./backend";
// Unavailable numeric measurements are NaN internally and render as "--".
export interface SocketData {
  seq: number;
  // Local monotonic microseconds from the car; never a Unix timestamp.
  global_ts: number;
  power: {
    ts: number;
    current: number;
    voltage: number;
  };
  steering: {
    ts: number;
    brake_pressure: number;
    turn_angle: number;
  };
  rpm_front: {
    ts: number;
    rpm_left: number;
    rpm_right: number;
  };
  rpm_back: {
    ts: number;
    rpm_left: number;
    rpm_right: number;
  };
  gps: {
    ts: number;
    lat: number;
    long: number;
    heading: number;
    speed: number;
  };
  motor: {
    ts: number;
    rpm: number;
    duty_cycle: number;
  };
  filtered: {
    speed: number;
  };
  latency_ms: number | null;
}

export type TelemetryStatus =
  "connecting" | "waiting" | "live" | "stale" | "disconnected";

type MessageHandler = (data: SocketData) => void;
type StatusHandler = (status: TelemetryStatus) => void;
type LooseRecord = Record<string, unknown>;

const asRecord = (value: unknown): LooseRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as LooseRecord)
    : {};

const toNumber = (value: unknown, fallback = Number.NaN): number => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return fallback;
};

// Both global_ts and board ts values are microseconds. Board counters can wrap
// through zero; their magnitude cannot identify their unit or freshness.
const sensorTimestamp = (value: unknown): number => {
  const timestamp = toNumber(value);
  return timestamp >= 0 ? timestamp : Number.NaN;
};

export const normalizeSocketData = (
  payload: unknown,
  envelope?: LooseRecord,
  recvMs?: number,
): SocketData => {
  const root = asRecord(payload);
  const power = asRecord(root.power);
  const steering = asRecord(root.steering);
  const gps = asRecord(root.gps);
  const motor = asRecord(root.motor);
  const filtered = asRecord(root.filtered);
  const rpmFront = asRecord(root.rpm_front);
  const rpmBack = asRecord(root.rpm_back);
  const publishNs = toNumber(root._t_publish_ns);

  return {
    seq: toNumber(root.seq, toNumber(envelope?.seq)),
    global_ts: sensorTimestamp(root.global_ts),
    power: {
      ts: sensorTimestamp(power.ts),
      current: toNumber(power.current),
      voltage: toNumber(power.voltage),
    },
    steering: {
      ts: sensorTimestamp(steering.ts),
      brake_pressure: toNumber(steering.brake_pressure),
      turn_angle: toNumber(steering.turn_angle),
    },
    rpm_front: {
      ts: sensorTimestamp(rpmFront.ts),
      rpm_left: toNumber(rpmFront.rpm_left),
      rpm_right: toNumber(rpmFront.rpm_right),
    },
    rpm_back: {
      ts: sensorTimestamp(rpmBack.ts),
      rpm_left: toNumber(rpmBack.rpm_left),
      rpm_right: toNumber(rpmBack.rpm_right),
    },
    gps: {
      ts: sensorTimestamp(gps.ts),
      lat: toNumber(gps.lat),
      long: toNumber(gps.long),
      heading: toNumber(gps.heading),
      speed: toNumber(gps.speed),
    },
    motor: {
      ts: sensorTimestamp(motor.ts),
      rpm: toNumber(motor.rpm),
      duty_cycle: toNumber(motor.duty_cycle),
    },
    filtered: { speed: toNumber(filtered.speed) },
    latency_ms:
      recvMs != null && Number.isFinite(publishNs) && publishNs > 0
        ? recvMs - publishNs / 1e6
        : null,
  };
};

export class SocketService {
  private static instance: SocketService;
  private socket: WebSocket | null = null;
  private url = backendWsUrl("/ws/stream");
  private handlers: Set<MessageHandler> = new Set();
  private statusHandlers: Set<StatusHandler> = new Set();
  private status: TelemetryStatus = "disconnected";
  private data: SocketData[] = [];
  private dataTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
  private reconnectHandle: ReturnType<typeof setTimeout> | null = null;
  private readonly DATA_TIMEOUT_MS = 5000;
  private lastMessageAt: number | null = null;

  public static getInstance(): SocketService {
    if (!SocketService.instance) SocketService.instance = new SocketService();
    return SocketService.instance;
  }

  public connect(): void {
    if (this.socket && this.socket.readyState !== WebSocket.CLOSED) return;
    if (this.reconnectHandle) clearTimeout(this.reconnectHandle);
    this.setStatus("connecting");
    const connection = new WebSocket(this.url);
    this.socket = connection;

    connection.onopen = () => {
      if (this.socket !== connection) return;
      this.setStatus("waiting");
      this.resetDataTimeout();
    };

    connection.onmessage = (event: MessageEvent) => {
      if (this.socket !== connection) return;
      let data: SocketData;
      try {
        const envelope = asRecord(JSON.parse(event.data));
        data = normalizeSocketData(
          envelope.data ?? envelope,
          envelope,
          Date.now(),
        );
        if (!Number.isFinite(data.global_ts)) {
          throw new Error("Telemetry requires a global_ts in microseconds");
        }
      } catch (error) {
        console.warn("Ignoring invalid telemetry message:", error);
        return;
      }
      // A reboot resets the car's clock. Do not mix two time bases in charts.
      if (data.global_ts < (this.getLatestData()?.global_ts ?? 0))
        this.data = [];
      this.data = [...this.data.slice(-1199), data];
      this.lastMessageAt = Date.now();
      this.setStatus("live");
      this.handlers.forEach((handler) => handler(data));
      this.resetDataTimeout();
    };

    connection.onclose = () => {
      if (this.socket !== connection) return;
      this.socket = null;
      this.clearDataTimeout();
      this.setStatus("disconnected");
      this.reconnectHandle = setTimeout(() => this.connect(), 5000);
    };

    connection.onerror = () => connection.close();
  }

  private clearDataTimeout(): void {
    if (this.dataTimeoutHandle) clearTimeout(this.dataTimeoutHandle);
    this.dataTimeoutHandle = null;
  }

  private resetDataTimeout(): void {
    this.clearDataTimeout();
    this.dataTimeoutHandle = setTimeout(() => {
      this.setStatus("stale");
      console.warn(
        "No telemetry for 5 seconds. Check the car publisher, Tailscale connection, " +
          "and the backend ZENOH_CONNECT router endpoint (TCP port 7447).",
      );
    }, this.DATA_TIMEOUT_MS);
  }

  private setStatus(status: TelemetryStatus): void {
    if (status === this.status) return;
    this.status = status;
    this.statusHandlers.forEach((handler) => handler(status));
  }

  public getStatus(): TelemetryStatus {
    return this.status;
  }

  public subscribeStatus(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  public subscribe(handler: MessageHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  public getData(): SocketData[] {
    return this.data;
  }

  /** Epoch ms of the last live message, or null if none arrived yet. */
  public getLastMessageAt(): number | null {
    return this.lastMessageAt;
  }

  public getLatestData(): SocketData | null {
    return this.data[this.data.length - 1] ?? null;
  }

  public send(data: unknown): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(data));
    }
  }

  public disconnect(): void {
    if (this.reconnectHandle) clearTimeout(this.reconnectHandle);
    this.reconnectHandle = null;
    this.clearDataTimeout();
    const connection = this.socket;
    this.socket = null;
    connection?.close();
    this.setStatus("disconnected");
  }
}

export default SocketService.getInstance();
