import { useCallback, useEffect, useState } from "react";
import { BACKEND_URL } from "./backend";

/** The recording run as the backend keeps it (GET /run). It follows the car's bag service,
 * so every tab, a refresh and a second laptop show the same run. `partial`: the backend
 * joined a run already going, so totals only count from `since` (epoch seconds). */
export type ServerRun = {
  recording: boolean;
  id: string | null;
  partial: boolean;
  since: number | null;
  start_ts: number | null;
  last_ts: number | null;
  distance_m: number;
  energy_kwh: number;
  /** false until two measured samples in a row: the total shows "--", not 0. */
  has_distance: boolean;
  has_energy: boolean;
  max_speed_mps: number | null;
  laps: number[];
  bag_reachable: boolean;
};

const POLL_MS = 2000;

export async function fetchRun(): Promise<ServerRun> {
  const response = await fetch(`${BACKEND_URL}/run`);
  if (!response.ok) throw new Error(`GET /run returned ${response.status}`);
  return (await response.json()) as ServerRun;
}

/** Polls /run while `enabled`; keeps the last answer if the backend does not respond.
 * Returns the run and a function to refresh it now (after start, stop or a lap). */
export function useServerRun(
  enabled: boolean,
): [ServerRun | null, () => Promise<void>] {
  const [run, setRun] = useState<ServerRun | null>(null);

  const refresh = useCallback(async () => {
    try {
      setRun(await fetchRun());
    } catch (error) {
      console.warn("Could not read the recording run:", error);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const poll = () =>
      fetchRun()
        .then((next) => {
          if (!cancelled) setRun(next);
        })
        .catch((error) =>
          console.warn("Could not read the recording run:", error),
        );
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [enabled]);

  return [run, refresh];
}
