import InteractiveGrid from "../layouts/InteractiveGrid";
import type { SocketData, TelemetryStatus } from "../utils/Socket";

const statusLabels: Record<TelemetryStatus, string> = {
  connecting: "Connecting to telemetry…",
  waiting: "Connected. Waiting for telemetry from the car…",
  live: "Receiving telemetry · Missing readings are shown as --",
  stale: "No telemetry for 5 seconds. Displaying the last received readings.",
  disconnected:
    "Telemetry disconnected. Reconnecting; readings may be out of date.",
};

export default function Data({
  data,
  status,
}: {
  data: SocketData[];
  status: TelemetryStatus;
}) {
  return (
    <section className="h-[min(92.5vh,calc(100vh-67px))] w-full overflow-y-scroll [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]">
      <p
        role="status"
        className={`px-5 pt-3 text-sm ${status === "live" ? "text-white/60" : "text-amber-300"}`}
      >
        {statusLabels[status]}
      </p>
      <InteractiveGrid data={data} telemetryAvailable={status === "live"} />
    </section>
  );
}
