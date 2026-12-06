import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";
import { SocketService } from "../src/utils/Socket";

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() {
    FakeWebSocket.instances.push(this);
  }
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
  deliver(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

describe("telemetry stream lifecycle", () => {
  let service: SocketService;
  const originalWebSocket = globalThis.WebSocket;
  beforeEach(() => {
    jest.useFakeTimers();
    FakeWebSocket.instances = [];
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    spyOn(console, "warn").mockImplementation(() => {});
    service = new SocketService();
  });
  afterEach(() => {
    service.disconnect();
    globalThis.WebSocket = originalWebSocket;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test("connection waits for data, reports a stall, and recovers", () => {
    service.connect();
    service.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(service.getStatus()).toBe("connecting");
    const connection = FakeWebSocket.instances[0];
    connection.open();
    expect(service.getStatus()).toBe("waiting");
    jest.advanceTimersByTime(5000);
    expect(service.getStatus()).toBe("stale");
    connection.deliver({ data: { global_ts: 1000 } });
    expect(service.getStatus()).toBe("live");
    jest.advanceTimersByTime(5000);
    expect(service.getStatus()).toBe("stale");
    connection.deliver({ data: { global_ts: 2000 } });
    expect(service.getStatus()).toBe("live");
  });

  test("malformed messages do not mark the stream live or replace valid data", () => {
    const handler = mock();
    service.subscribe(handler);
    service.connect();
    const connection = FakeWebSocket.instances[0];
    connection.open();
    connection.deliver({ data: { global_ts: 123 } });
    jest.advanceTimersByTime(5000);
    connection.onmessage?.({ data: "invalid JSON" });
    connection.deliver(null);
    connection.deliver({ data: [] });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(service.getLatestData()?.global_ts).toBe(123);
    expect(service.getStatus()).toBe("stale");
  });

  test("source clock reset clears chart history, but a board counter wrap does not", () => {
    service.connect();
    const connection = FakeWebSocket.instances[0];
    connection.open();
    connection.deliver({
      data: { global_ts: 1000, power: { ts: 0xffffffff } },
    });
    connection.deliver({ data: { global_ts: 2000, power: { ts: 0 } } });
    expect(service.getData()).toHaveLength(2);
    connection.deliver({ data: { global_ts: 0 } });
    expect(service.getData()).toHaveLength(1);
    expect(service.getLatestData()?.global_ts).toBe(0);
  });

  test("disconnect cancels reconnection and ignores callbacks from old sockets", () => {
    service.connect();
    const oldConnection = FakeWebSocket.instances[0];
    oldConnection.close();
    expect(service.getStatus()).toBe("disconnected");
    jest.advanceTimersByTime(5000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const newConnection = FakeWebSocket.instances[1];
    newConnection.open();
    oldConnection.deliver({ data: { global_ts: 123 } });
    expect(service.getData()).toHaveLength(0);
    service.disconnect();
    jest.advanceTimersByTime(10000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(service.getStatus()).toBe("disconnected");
  });
});
