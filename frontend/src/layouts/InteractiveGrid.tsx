import { BACKEND_URL } from "../utils/backend";
import { useEffect, useMemo, useState } from "react";
import { GaugeContainer, GaugeReferenceArc } from "@mui/x-charts/Gauge";
import MapComponent from "../components/MapComponent";
import DashboardCard from "../components/DashboardCard";
import MetricPanel from "../components/MetricPanel";
import SignalTile from "../components/SignalTile";
import EmptyTelemetryState from "../components/EmptyTelemetryState";
import CompactChart from "../components/CompactChart";
import GaugePointer from "../components/GaugePointer";
import type { SocketData } from "../utils/Socket";
import { useServerRun } from "../utils/runState";
import { LinearProgress } from "@mui/material";
import {
  calculateEfficiency,
  calculateEnergyKilowattHoursBetween,
  calculateLapTimes,
  calculateLocalTangentDistanceMeters,
  calculatePowerKilowatts,
  formatDistanceMiles,
  formatEfficiency,
  formatElapsed,
  formatEnergyWattHours,
  formatRunTimer,
  formatDuty,
  formatValue,
  isValidGpsCoordinate,
  metersToMiles,
  roundTo,
  MAX_TELEMETRY_GAP_US,
} from "../utils/telemetry";

const HISTORY_LIMIT = 1200;
const SPEEDOMETER_MAX_MPH = 40;

type RunAverageState = {
  average: number | null;
  sampleCount: number;
  lastProcessedTimestamp: number | null;
};

type RunSummaryState = {
  distanceMeters: number;
  energyKilowattHours: number;
  hasDistanceData: boolean;
  hasEnergyData: boolean;
  lastGpsLatitude: number | null;
  lastGpsLongitude: number | null;
  lastPowerKilowatts: number | null;
  lastSpeed: number | null;
  lapTimes: number[];
};

type RunSessionState = RunAverageState &
  RunSummaryState & {
    startTimestamp: number | null;
    isRunning: boolean;
  };

/** What the page shows about the run, from the backend (live) or this tab (replay). */
type RunView = {
  isRunning: boolean;
  startTimestamp: number | null;
  lastProcessedTimestamp: number | null;
  distanceMeters: number;
  energyKilowattHours: number;
  hasDistanceData: boolean;
  hasEnergyData: boolean;
  maxSpeed: number | null;
  lapTimes: number[];
};

export default function InteractiveGrid({
  data,
  mode = "live",
  telemetryAvailable = true,
  telemetryStatusLabel,
}: {
  data: SocketData[];
  mode?: "live" | "replay";
  telemetryAvailable?: boolean;
  telemetryStatusLabel?: string;
}) {
  const [isChartPaused, setIsChartPaused] = useState(false);
  const [pausedHistory, setPausedHistory] = useState<SocketData[]>([]);

  const history = useMemo(() => {
    if (isChartPaused) return pausedHistory;
    return data.slice(-HISTORY_LIMIT);
  }, [data, isChartPaused, pausedHistory]);

  const latest = history[history.length - 1] ?? null;
  const latestTimestamp = latest?.global_ts ?? null;
  const latestSpeed = (latest?.filtered.speed ?? Number.NaN) * 2.23694;
  const latestPowerKw = latest ? calculatePowerKilowatts(latest) : Number.NaN;
  const instantEfficiency = latest ? calculateEfficiency(latest) : null;

  const [warn, setWarn] = useState<{
    value: boolean;
    message: string;
    timerId: number | null;
  }>({
    value: false,
    message: "",
    timerId: null,
  });

  // A start or stop is on its way to the bag service; one at a time.
  const [pending, setPending] = useState(false);

  const [runSession, setRunSession] = useState<RunSessionState>({
    startTimestamp: null,
    isRunning: false,
    average: null,
    sampleCount: 0,
    lastProcessedTimestamp: null,
    distanceMeters: 0,
    energyKilowattHours: 0,
    hasDistanceData: false,
    hasEnergyData: false,
    lastGpsLatitude: null,
    lastGpsLongitude: null,
    lastPowerKilowatts: null,
    lastSpeed: null,
    lapTimes: [],
  });

  // Live: the backend keeps the run, following the car's bag service (every tab and laptop
  // sees the same one). Replay: tracked here in the browser over the replayed samples.
  const [serverRun, refreshServerRun] = useServerRun(mode === "live");
  const run: RunView =
    mode === "live"
      ? {
          isRunning: serverRun?.recording ?? false,
          startTimestamp: serverRun?.start_ts ?? null,
          lastProcessedTimestamp: serverRun?.last_ts ?? null,
          distanceMeters: serverRun?.distance_m ?? 0,
          energyKilowattHours: serverRun?.energy_kwh ?? 0,
          hasDistanceData: serverRun?.has_distance ?? false,
          hasEnergyData: serverRun?.has_energy ?? false,
          maxSpeed: serverRun?.max_speed_mps ?? null,
          lapTimes: serverRun?.laps ?? [],
        }
      : { ...runSession, maxSpeed: runSession.lastSpeed };

  // The backend joined this run mid-way (a refresh is fine; a backend started mid-run is not),
  // so its totals count from `since`.
  const sinceLabel =
    mode === "live" && serverRun?.recording && serverRun.partial && serverRun.since
      ? `since ${new Date(serverRun.since * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
      : null;
  const activeLabel =
    mode === "replay"
      ? "Run tracking active"
      : !serverRun?.bag_reachable
        ? "Recorder unreachable"
        : sinceLabel
          ? `Recorder Active · ${sinceLabel}`
          : "Recorder Active";
  const idleLabel =
    mode === "live" ? "start recording to track" : "start a run to track";

  // The car rebooted and its clock restarted: hold the timer until the run catches up.
  const sourceClockReset =
    latestTimestamp !== null &&
    run.lastProcessedTimestamp !== null &&
    latestTimestamp < run.lastProcessedTimestamp;
  const runTimerTimestamp =
    run.isRunning && !sourceClockReset
      ? latestTimestamp
      : run.lastProcessedTimestamp;
  const lapTimerTimestamp = run.isRunning
    ? (run.lastProcessedTimestamp ?? latestTimestamp)
    : (run.lastProcessedTimestamp ??
      run.lapTimes[run.lapTimes.length - 1] ??
      latestTimestamp);

  const runTimerLabel =
    run.startTimestamp !== null && runTimerTimestamp !== null
      ? formatRunTimer(run.startTimestamp, runTimerTimestamp)
      : "0:00.0";

  const runDistanceMiles = metersToMiles(run.distanceMeters);
  const runEfficiencyRatio =
    run.hasDistanceData &&
    run.hasEnergyData &&
    run.energyKilowattHours > 0
      ? runDistanceMiles / run.energyKilowattHours
      : null;

  const handlePauseChart = () => {
    setPausedHistory(data.slice(-HISTORY_LIMIT));
    setIsChartPaused(true);
  };

  const handleResumeChart = () => {
    setIsChartPaused(false);
  };

  const speedHistory = history.map((sample) =>
    roundTo(sample.filtered.speed, 1),
  );

  const powerHistory = history.map((sample) =>
    roundTo(calculatePowerKilowatts(sample), 2),
  );

  const xAxisLabels = history.map((_, index) => index.toString());

  const xAxisTimestamps = history.map((sample) =>
    formatElapsed(
      sample.global_ts,
      history[history.length - 1]?.global_ts ?? sample.global_ts,
    ),
  );

  useEffect(() => {
    if (!runSession.isRunning || runSession.lastProcessedTimestamp === null) {
      return;
    }

    const lastProcessedTimestamp = runSession.lastProcessedTimestamp;
    if (
      (data[data.length - 1]?.global_ts ?? lastProcessedTimestamp) <
      lastProcessedTimestamp
    ) {
      setRunSession((previous) => ({ ...previous, isRunning: false }));
      return;
    }
    const incomingSamples = data.filter(
      (sample) => sample.global_ts > lastProcessedTimestamp,
    );

    if (incomingSamples.length === 0) {
      return;
    }

    setRunSession((previous) => {
      if (!previous.isRunning || previous.lastProcessedTimestamp === null) {
        return previous;
      }

      const previousLastProcessedTimestamp = previous.lastProcessedTimestamp;
      const pendingSamples = incomingSamples.filter(
        (sample) => sample.global_ts > previousLastProcessedTimestamp,
      );

      if (pendingSamples.length === 0) {
        return previous;
      }

      let average = previous.average;
      let sampleCount = previous.sampleCount;
      let lastProcessedTimestamp = previous.lastProcessedTimestamp;
      let distanceMeters = previous.distanceMeters;
      let energyKilowattHours = previous.energyKilowattHours;
      let hasDistanceData = previous.hasDistanceData;
      let hasEnergyData = previous.hasEnergyData;
      let lastGpsLatitude = previous.lastGpsLatitude;
      let lastGpsLongitude = previous.lastGpsLongitude;
      let lastPowerKilowatts = previous.lastPowerKilowatts;
      let lastSpeed = previous.lastSpeed;

      for (const sample of pendingSamples) {
        const currentTimestamp = sample.global_ts;
        const currentPowerKilowatts = calculatePowerKilowatts(sample);

        if (
          lastPowerKilowatts !== null &&
          Number.isFinite(lastPowerKilowatts) &&
          Number.isFinite(currentPowerKilowatts) &&
          currentTimestamp - lastProcessedTimestamp <= MAX_TELEMETRY_GAP_US
        ) {
          energyKilowattHours += calculateEnergyKilowattHoursBetween(
            lastPowerKilowatts,
            currentPowerKilowatts,
            lastProcessedTimestamp,
            currentTimestamp,
          );
          hasEnergyData = true;
        }

        if (Number.isFinite(sample.filtered.speed)) {
          lastSpeed = Math.max(sample.filtered.speed, lastSpeed ?? 0);
        }
        lastPowerKilowatts = currentPowerKilowatts;
        if (currentTimestamp - lastProcessedTimestamp > MAX_TELEMETRY_GAP_US) {
          lastGpsLatitude = null;
          lastGpsLongitude = null;
        }

        const currentLatitude = sample.gps.lat;
        const currentLongitude = sample.gps.long;

        if (isValidGpsCoordinate(currentLatitude, currentLongitude)) {
          if (lastGpsLatitude !== null && lastGpsLongitude !== null) {
            hasDistanceData = true;
            distanceMeters += calculateLocalTangentDistanceMeters(
              lastGpsLatitude,
              lastGpsLongitude,
              currentLatitude,
              currentLongitude,
            );
          }

          lastGpsLatitude = currentLatitude;
          lastGpsLongitude = currentLongitude;
        } else {
          lastGpsLatitude = null;
          lastGpsLongitude = null;
        }

        lastProcessedTimestamp = currentTimestamp;

        const efficiency = calculateEfficiency(sample);

        if (efficiency === null) {
          continue;
        }

        sampleCount += 1;
        average =
          average === null
            ? efficiency
            : average + (efficiency - average) / sampleCount;
      }

      return {
        ...previous,
        average,
        sampleCount,
        lastProcessedTimestamp,
        distanceMeters,
        energyKilowattHours,
        hasDistanceData,
        hasEnergyData,
        lastGpsLatitude,
        lastGpsLongitude,
        lastPowerKilowatts,
        lastSpeed,
      };
    });
  }, [data, runSession.isRunning, runSession.lastProcessedTimestamp]);

  const showWarning = (message: string) => {
    console.warn(message);
    if (warn.timerId) clearTimeout(warn.timerId);
    setWarn({
      value: true,
      message,
      timerId: setTimeout(() => {
        setWarn((prev) => ({ ...prev, value: false, timerId: null }));
      }, 1000),
    });
  };

  const canStart = latestTimestamp !== null && telemetryAvailable;

  const toggleRunTracking = async () => {
    if (!run.isRunning && !canStart) return;

    if (mode === "replay") {
      setRunSession((previous) => {
        if (previous.isRunning) return { ...previous, isRunning: false };
        const startingLatitude = latest?.gps.lat ?? Number.NaN;
        const startingLongitude = latest?.gps.long ?? Number.NaN;
        const hasValidStartingGps = isValidGpsCoordinate(
          startingLatitude,
          startingLongitude,
        );
        return {
          startTimestamp: latestTimestamp,
          isRunning: true,
          average: instantEfficiency,
          sampleCount: instantEfficiency === null ? 0 : 1,
          lastProcessedTimestamp: latestTimestamp,
          distanceMeters: 0,
          energyKilowattHours: 0,
          hasDistanceData: false,
          hasEnergyData: false,
          lastGpsLatitude: hasValidStartingGps ? startingLatitude : null,
          lastGpsLongitude: hasValidStartingGps ? startingLongitude : null,
          lastPowerKilowatts: latestPowerKw,
          lastSpeed:
            latest && Number.isFinite(latest.filtered.speed)
              ? latest.filtered.speed
              : null,
          lapTimes: [],
        };
      });
      return;
    }

    // Start or stop by what the car's bag service says (via the backend), not by what this tab
    // last did; the page changes only once the backend has the new state.
    setPending(true);
    try {
      const response = await fetch(
        `${BACKEND_URL}/bag/${run.isRunning ? "stop" : "start"}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
        },
      );

      if (!response.ok) {
        throw new Error(`bag service returned ${response.status}`);
      }
    } catch (error) {
      console.error("Could not start or stop the recorder:", error);
      showWarning("Recorder did not respond");
    }
    await refreshServerRun();
    setPending(false);
  };

  const handleLap = async () => {
    if (mode === "live") {
      try {
        const response = await fetch(`${BACKEND_URL}/run/lap`, { method: "POST" });
        if (!response.ok) throw new Error(`lap returned ${response.status}`);
      } catch (error) {
        console.error("Could not mark the lap:", error);
        showWarning("Lap not recorded");
      }
      await refreshServerRun();
      return;
    }

    setRunSession((previous) => {
      if (previous.lastProcessedTimestamp === null) {
        return previous;
      }

      const lapTimes = [...previous.lapTimes, previous.lastProcessedTimestamp];

      return {
        ...previous,
        lapTimes,
      };
    });
  };

  return (
    <div className="grid min-h-full w-full grid-cols-1 gap-3 px-3 pt-2 pb-3.5 text-white sm:px-4 lg:grid-cols-12 lg:grid-rows-[minmax(100,1fr)_minmax(100,1fr)] lg:px-5">
      <DashboardCard
        className="min-h-42.5 auto-rows-fr lg:col-span-3 lg:row-start-1 lg:min-h-100"
        title="Speed"
      >
        <div className="flex h-full max-h-full flex-col justify-end gap-0 xl:gap-3">
          <div className="flex flex-wrap items-center justify-center xl:flex-nowrap">
            <GaugeContainer
              width={180}
              height={180}
              startAngle={-110}
              endAngle={110}
              value={
                Number.isFinite(latestSpeed)
                  ? Math.max(0, Math.min(latestSpeed, SPEEDOMETER_MAX_MPH)) *
                    (100 / SPEEDOMETER_MAX_MPH)
                  : null
              }
              sx={{ flexWrap: "wrap" }}
            >
              <GaugeReferenceArc />
              <GaugePointer />
            </GaugeContainer>

            <div className="mb-3 flex flex-1 flex-col items-center text-right xl:items-end">
              <strong
                className="text-5xl leading-none font-semibold tabular-nums text-white lg:text-4xl 2xl:text-6xl"
                data-testid="speed-mph"
              >
                {formatValue(latestSpeed, 1)}
              </strong>
              <span className="mt-1 text-sm uppercase tracking-[0.2em] text-white/55">
                MPH
              </span>
            </div>
          </div>

          <div className="h-1/3">
            <MetricPanel
              testId="max-speed"
              label="Max"
              value={
                run.maxSpeed !== null
                  ? `${formatValue(run.maxSpeed * 2.23694, 1)} mph`
                  : "--"
              }
              helper={run.isRunning ? activeLabel : idleLabel}
            />
          </div>
        </div>
      </DashboardCard>

      <DashboardCard
        className="min-h-42.5 lg:col-span-5 lg:row-start-1 lg:min-h-100"
        title="Run Summary"
        headerRight={
          telemetryStatusLabel ? (
            <div className="flex items-center gap-2 text-xs text-white/55">
              <span className="w-12 shrink-0 text-right tabular-nums">
                {latest?.latency_ms != null
                  ? `${Math.round(latest.latency_ms)}ms`
                  : ""}
              </span>
              {mode === "live" ? (
                <>
                  <span aria-hidden="true" className="text-white/55">
                    ·
                  </span>
                  <span
                    role="status"
                    className={
                      telemetryAvailable ? "text-white/60" : "text-amber-300"
                    }
                  >
                    {telemetryStatusLabel}
                  </span>
                </>
              ) : null}
            </div>
          ) : null
        }
      >
        <div className="flex h-full flex-col justify-between gap-4 lg:gap-2">
          <div className="grid grid-cols-2 gap-3">
            <MetricPanel
              testId="instant-efficiency"
              label="Instant Efficiency"
              value={
                instantEfficiency !== null
                  ? instantEfficiency >= 100
                    ? "MAX"
                    : `${formatEfficiency(instantEfficiency)}`
                  : "--"
              }
              helper={
                instantEfficiency !== null
                  ? instantEfficiency >= 100
                    ? `${formatEfficiency(instantEfficiency)}`
                    : "speed / power"
                  : "no data to display"
              }
            />

            <MetricPanel
              testId="average-efficiency"
              label="Average Efficiency"
              value={
                runEfficiencyRatio !== null
                  ? formatEfficiency(runEfficiencyRatio)
                  : "--"
              }
              helper={
                runEfficiencyRatio !== null
                  ? run.isRunning
                    ? (sinceLabel ?? "distance / energy")
                    : "distance / energy (last run)"
                  : run.isRunning
                    ? "waiting for distance + energy"
                    : idleLabel
              }
            />

            <MetricPanel
              testId="run-distance"
              label="Distance"
              value={
                run.hasDistanceData
                  ? formatDistanceMiles(runDistanceMiles)
                  : "--"
              }
              helper={
                run.startTimestamp !== null
                  ? run.isRunning
                    ? (sinceLabel ??
                      (run.hasDistanceData
                        ? "measured GPS samples"
                        : "waiting for GPS samples"))
                    : "last run"
                  : idleLabel
              }
            />

            <MetricPanel
              testId="run-energy"
              label="Energy Used"
              value={
                run.hasEnergyData
                  ? formatEnergyWattHours(run.energyKilowattHours * 1000)
                  : "--"
              }
              helper={
                run.startTimestamp !== null
                  ? run.isRunning
                    ? (sinceLabel ?? "measured samples only")
                    : "last run"
                  : idleLabel
              }
            />
          </div>

          {run.lapTimes.length >= 1 ? (
            <div className="flex w-full justify-start px-3">
              <h2 className="text-sm font-semibold uppercase tracking-[0.26em] text-white/78">
                Laps
              </h2>

              <div className="flex flex-row-reverse justify-start overflow-x-scroll [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
                {calculateLapTimes(
                  run.lapTimes,
                  run.startTimestamp ?? 0,
                  lapTimerTimestamp ?? 0,
                ).map((lapTime) => {
                  return (
                    <p
                      key={`${lapTime.value}-${lapTime.color}`}
                      className={`ml-3 text-sm font-semibold uppercase tracking-[0.26em] ${lapTime.color}`}
                    >
                      {formatRunTimer(0, lapTime.value).slice(0, -2)}{" "}
                    </p>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-0 rounded-[0.95rem] border border-white/8 bg-white/4 px-3 py-2.5 sm:gap-2">
            <strong
              className="text-3xl leading-none font-semibold tabular-nums text-white sm:5xl 2xl:text-6xl"
              data-testid="run-timer"
            >
              {runTimerLabel}
            </strong>

            <p
              data-testid="record-warning"
              className={`wrap hidden overflow-x-scroll text-center text-sm text-white/55 opacity-0 transition-opacity duration-1000 ease-in-out [scrollbar-width:none] [-ms-overflow-style:none] sm:block lg:hidden xl:block [&::-webkit-scrollbar]:hidden ${warn.value ? "opacity-100" : "opacity-0"}`}
            >
              {warn.message}
            </p>

            <div className="flex items-center justify-between gap-3">
              {run.isRunning ? (
                <button
                  className="rounded-full border px-3 py-1.5 text-xs font-semibold uppercase tracking-[0.18em] transition focus:outline-0"
                  style={{ backgroundColor: "#242424" }}
                  onClick={handleLap}
                  data-testid="lap-button"
                >
                  Lap
                </button>
              ) : null}

              <button
                type="button"
                className="rounded-full border px-3 py-1.5 text-xs font-semibold uppercase tracking-[0.18em] transition focus:outline-0"
                style={{
                  backgroundColor: "#242424",
                  opacity: !run.isRunning && !canStart ? 0.5 : 1,
                }}
                onClick={toggleRunTracking}
                disabled={pending || (!run.isRunning && !canStart)}
                data-testid="record-button"
                data-recording={run.isRunning ? "true" : "false"}
              >
                {run.isRunning ? "Stop" : "Start"}
              </button>
            </div>
          </div>
        </div>
      </DashboardCard>

      <DashboardCard className="min-h-200 lg:col-span-4 lg:row-start-1 lg:row-span-2 lg:min-h-100">
        <MapComponent
          latitude={latest?.gps.lat ?? null}
          longitude={latest?.gps.long ?? null}
          className="min-h-0"
        />
      </DashboardCard>

      <DashboardCard
        className="min-h-100 lg:col-span-4 lg:row-start-2 lg:min-h-55 2xl:col-span-5"
        title="Power & Speed"
      >
        {history.length > 0 ? (
          <CompactChart
            testId="speed-power-chart"
            accentColor="#fb923c"
            currentValue={`${formatValue(latestSpeed, 1)} mph`}
            unit="mph"
            data={speedHistory.map((speed) => roundTo(speed * 2.23694, 1))}
            rawTimestamps={history.map((sample) => sample.global_ts)}
            timestamps={xAxisTimestamps}
            labels={xAxisLabels}
            isPaused={isChartPaused}
            onTogglePause={isChartPaused ? handleResumeChart : handlePauseChart}
            yMax={Math.max(
              SPEEDOMETER_MAX_MPH,
              Number.isFinite(latestSpeed)
                ? Math.ceil(latestSpeed / 10) * 10
                : 0,
            )}
            secondarySeries={{
              data: powerHistory,
              currentValue: `${formatValue(latestPowerKw, 2)} kW`,
              unit: "kW",
              accentColor: "#c41e3a99",
              yMax: Math.max(
                4.5,
                Math.ceil(Math.max(0, ...powerHistory.filter(Number.isFinite))),
              ),
            }}
          />
        ) : (
          <EmptyTelemetryState compact />
        )}
      </DashboardCard>

      <DashboardCard
        className="min-h-100 lg:col-span-4 lg:row-start-2 lg:min-h-55 2xl:col-span-3"
        title="Signals"
      >
        <div className="grid h-full grid-cols-2 gap-3 rows-auto-fr">
          <SignalTile
            label="Duty Cycle"
            value={`${formatDuty(latest?.motor.duty_cycle ?? Number.NaN)}%`}
          >
            {Number.isFinite(latest?.motor.duty_cycle) && (
              <LinearProgress
                variant="determinate"
                value={Math.max(
                  0,
                  Math.min((latest?.motor.duty_cycle ?? 0) * 100, 100),
                )}
                sx={{ height: 10, borderRadius: 2 }}
              />
            )}
          </SignalTile>

          <SignalTile
            label="Brake"
            value={`${formatValue(latest?.steering.brake_pressure ?? Number.NaN, 1)} bar`}
          />

          <SignalTile label="Power">
            <div className="grid h-full grid-rows-2 gap-3 rows-auto-fr">
              <SignalTile
                testId="current-a"
                label="Current"
                value={`${formatValue(latest?.power.current ?? Number.NaN, 1)} A`}
              />
              <SignalTile
                testId="voltage-v"
                label="Voltage"
                value={`${formatValue(latest?.power.voltage ?? Number.NaN, 1)} V`}
              />
            </div>
          </SignalTile>

          <SignalTile label="RPM">
            <div className="grid h-full grid-rows-2 gap-3 rows-auto-fr">
              <SignalTile
                label="Left"
                value={`${formatValue(latest?.rpm_back.rpm_left ?? Number.NaN, 0)}`}
              />
              <SignalTile
                label="Right"
                value={`${formatValue(latest?.rpm_back.rpm_right ?? Number.NaN, 0)}`}
              />
            </div>
          </SignalTile>
        </div>
      </DashboardCard>
    </div>
  );
}
