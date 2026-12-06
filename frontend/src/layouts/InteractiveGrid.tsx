import { useEffect, useMemo, useRef, useState } from "react";
import { GaugeContainer, GaugeReferenceArc } from "@mui/x-charts/Gauge";
import MapComponent from "../components/MapComponent";
import DashboardCard from "../components/DashboardCard";
import MetricPanel from "../components/MetricPanel";
import SignalTile from "../components/SignalTile";
import EmptyTelemetryState from "../components/EmptyTelemetryState";
import CompactChart from "../components/CompactChart";
import GaugePointer from "../components/GaugePointer";
import type { SocketData } from "../utils/Socket";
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
  const [isRunControlPending, setIsRunControlPending] = useState(false);
  const [runControlMessage, setRunControlMessage] = useState("");
  const [isRunControlMessageVisible, setIsRunControlMessageVisible] =
    useState(false);
  const runControlRequestInFlight = useRef(false);
  const lastRunControlClickAt = useRef<number | null>(null);
  const runControlMessageTimeout = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  useEffect(
    () => () => {
      if (runControlMessageTimeout.current !== null) {
        clearTimeout(runControlMessageTimeout.current);
      }
    },
    [],
  );

  const history = useMemo(() => {
    if (isChartPaused) return pausedHistory;
    return data.slice(-HISTORY_LIMIT);
  }, [data, isChartPaused, pausedHistory]);

  const latest = history[history.length - 1] ?? null;
  const latestTimestamp = latest?.global_ts ?? null;
  const latestSpeed = (latest?.filtered.speed ?? Number.NaN) * 2.23694;
  const latestPowerKw = latest ? calculatePowerKilowatts(latest) : Number.NaN;
  const instantEfficiency = latest ? calculateEfficiency(latest) : null;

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

  const sourceClockReset =
    latestTimestamp !== null &&
    runSession.lastProcessedTimestamp !== null &&
    latestTimestamp < runSession.lastProcessedTimestamp;
  const runTimerTimestamp =
    runSession.isRunning && !sourceClockReset
      ? latestTimestamp
      : runSession.lastProcessedTimestamp;
  const lapTimerTimestamp = runSession.isRunning
    ? (runSession.lastProcessedTimestamp ?? latestTimestamp)
    : (runSession.lastProcessedTimestamp ??
      runSession.lapTimes[runSession.lapTimes.length - 1] ??
      latestTimestamp);

  const runTimerLabel =
    runSession.startTimestamp !== null && runTimerTimestamp !== null
      ? formatRunTimer(runSession.startTimestamp, runTimerTimestamp)
      : "0:00.0";

  const runDistanceMiles = metersToMiles(runSession.distanceMeters);
  const runEfficiencyRatio =
    runSession.hasDistanceData &&
    runSession.hasEnergyData &&
    runSession.energyKilowattHours > 0
      ? runDistanceMiles / runSession.energyKilowattHours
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
    if (!runSession.isRunning) return;

    if (runSession.lastProcessedTimestamp === null) {
      const startingSample = data[data.length - 1];
      if (!startingSample) return;

      setRunSession((previous) => {
        if (!previous.isRunning || previous.lastProcessedTimestamp !== null) {
          return previous;
        }

        const startingEfficiency = calculateEfficiency(startingSample);
        const startingLatitude = startingSample.gps.lat;
        const startingLongitude = startingSample.gps.long;
        const hasValidStartingGps = isValidGpsCoordinate(
          startingLatitude,
          startingLongitude,
        );

        return {
          ...previous,
          startTimestamp: previous.startTimestamp ?? startingSample.global_ts,
          average: startingEfficiency,
          sampleCount: startingEfficiency === null ? 0 : 1,
          lastProcessedTimestamp: startingSample.global_ts,
          lastGpsLatitude: hasValidStartingGps ? startingLatitude : null,
          lastGpsLongitude: hasValidStartingGps ? startingLongitude : null,
          lastPowerKilowatts: calculatePowerKilowatts(startingSample),
          lastSpeed: Number.isFinite(startingSample.filtered.speed)
            ? startingSample.filtered.speed
            : null,
        };
      });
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

  const showRunControlMessage = (message: string) => {
    if (runControlMessageTimeout.current !== null) {
      clearTimeout(runControlMessageTimeout.current);
    }

    setRunControlMessage(message);
    setIsRunControlMessageVisible(true);
    runControlMessageTimeout.current = setTimeout(() => {
      setIsRunControlMessageVisible(false);
    }, 2500);
  };

  const toggleRunTracking = async () => {
    const now = Date.now();
    if (
      lastRunControlClickAt.current !== null &&
      now - lastRunControlClickAt.current < 2000
    ) {
      showRunControlMessage("Stop spamming the fucking button");
      return;
    }
    if (runControlRequestInFlight.current) {
      showRunControlMessage("Run control request is still in progress");
      return;
    }

    lastRunControlClickAt.current = now;
    const shouldStop = runSession.isRunning;

    runControlRequestInFlight.current = true;
    setIsRunControlPending(true);

    try {
      const action = shouldStop ? "stop" : "start";
      const response = await fetch(`http://localhost:8000/bag/${action}`, {
        method: "POST",
      });

      if (!response.ok) {
        throw new Error(
          `Bag ${action} request failed with status ${response.status}.`,
        );
      }

      if (shouldStop) {
        setRunSession((previous) => ({ ...previous, isRunning: false }));
      } else {
        const startingLatitude = latest?.gps.lat ?? Number.NaN;
        const startingLongitude = latest?.gps.long ?? Number.NaN;
        const hasValidStartingGps = isValidGpsCoordinate(
          startingLatitude,
          startingLongitude,
        );
        setRunSession({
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
        });
      }
    } catch (error) {
      console.error("Failed to toggle run tracking:", error);
      showRunControlMessage(
        error instanceof Error
          ? error.message
          : "Failed to toggle run tracking.",
      );
    } finally {
      runControlRequestInFlight.current = false;
      setIsRunControlPending(false);
    }
  };

  const handleLap = () => {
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
              <strong className="text-5xl leading-none font-semibold tabular-nums text-white lg:text-4xl 2xl:text-6xl">
                {formatValue(latestSpeed, 1)}
              </strong>
              <span className="mt-1 text-sm uppercase tracking-[0.2em] text-white/55">
                MPH
              </span>
            </div>
          </div>

          <div className="h-1/3">
            <MetricPanel
              label="Max"
              value={
                runSession.lastSpeed !== null
                  ? `${formatValue(runSession.lastSpeed * 2.23694, 1)} mph`
                  : "--"
              }
              helper={
                runSession.isRunning
                  ? "Run tracking active"
                  : "start a run to track"
              }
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
              label="Average Efficiency"
              value={
                runEfficiencyRatio !== null
                  ? formatEfficiency(runEfficiencyRatio)
                  : "--"
              }
              helper={
                runEfficiencyRatio !== null
                  ? runSession.isRunning
                    ? "distance / energy"
                    : "distance / energy (last run)"
                  : runSession.isRunning
                    ? "waiting for distance + energy"
                    : "start a run to track"
              }
            />

            <MetricPanel
              label="Distance"
              value={
                runSession.hasDistanceData
                  ? formatDistanceMiles(runDistanceMiles)
                  : "--"
              }
              helper={
                runSession.startTimestamp !== null
                  ? runSession.isRunning
                    ? runSession.hasDistanceData
                      ? "measured GPS samples"
                      : "waiting for GPS samples"
                    : "last run"
                  : "start a run to track"
              }
            />

            <MetricPanel
              label="Energy Used"
              value={
                runSession.hasEnergyData
                  ? formatEnergyWattHours(runSession.energyKilowattHours * 1000)
                  : "--"
              }
              helper={
                runSession.startTimestamp !== null
                  ? runSession.isRunning
                    ? "measured samples only"
                    : "last run"
                  : "start a run to track"
              }
            />
          </div>

          {runSession.lapTimes.length >= 1 ? (
            <div className="flex w-full justify-start px-3">
              <h2 className="text-sm font-semibold uppercase tracking-[0.26em] text-white/78">
                Laps
              </h2>

              <div className="flex flex-row-reverse justify-start overflow-x-scroll [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
                {calculateLapTimes(
                  runSession.lapTimes,
                  runSession.startTimestamp ?? 0,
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
            <strong className="text-3xl leading-none font-semibold tabular-nums text-white sm:5xl 2xl:text-6xl">
              {runTimerLabel}
            </strong>

            <p
              role="status"
              className={`min-w-0 flex-1 px-2 text-center text-xs leading-tight text-white/55 transition-opacity duration-500 ${
                isRunControlMessageVisible ? "opacity-100" : "opacity-0"
              }`}
            >
              {runControlMessage}
            </p>

            <div className="flex items-center justify-between gap-3">
              {runSession.isRunning ? (
                <button
                  className="rounded-full border px-3 py-1.5 text-xs font-semibold uppercase tracking-[0.18em] transition focus:outline-0"
                  style={{ backgroundColor: "#242424" }}
                  onClick={handleLap}
                >
                  Lap
                </button>
              ) : null}

              <button
                type="button"
                className="rounded-full border px-3 py-1.5 text-xs font-semibold uppercase tracking-[0.18em] transition focus:outline-0"
                style={{
                  opacity: isRunControlPending ? 0.5 : 1,
                }}
                onClick={toggleRunTracking}
                aria-busy={isRunControlPending}
              >
                {runSession.isRunning ? "Stop" : "Start"}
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
                label="Current"
                value={`${formatValue(latest?.power.current ?? Number.NaN, 1)} A`}
              />
              <SignalTile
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
