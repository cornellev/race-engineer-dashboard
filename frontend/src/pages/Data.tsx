import InteractiveGrid from "../layouts/InteractiveGrid";
import StaleTelemetryBanner from "../components/StaleTelemetryBanner";
import type { SocketData, TelemetryStatus } from "../utils/Socket";

const statusLabels: Record<TelemetryStatus, string> = {
  connecting: "Connecting",
  waiting: "Connected",
  live: "Live",
  stale: "Stale",
  disconnected: "Disconnected",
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
      <StaleTelemetryBanner />
      <InteractiveGrid
        data={data}
        telemetryAvailable={status === "live"}
        telemetryStatusLabel={statusLabels[status]}
      />
    </section>
  );
}
