import { describe, expect, test } from "bun:test";
import { normalizeSocketData } from "../src/utils/Socket";
import {
  calculateEfficiency,
  calculateEnergyKilowattHoursBetween,
  calculatePowerKilowatts,
  formatDuty,
  formatEfficiency,
  formatRunTimer,
  formatValue,
  isValidGpsCoordinate,
} from "../src/utils/telemetry";

describe("car telemetry contract", () => {
  test.each([0, 123456789, 1e12, 1e13])(
    "preserves microseconds at %p",
    (timestamp) => {
      const sample = normalizeSocketData(
        {
          global_ts: timestamp,
          power: { ts: 0, current: 0, voltage: 48 },
          rpm_back: { ts: 0xffffffff, rpm_left: 100, rpm_right: 101 },
          steering: { ts: 123, brake_pressure: 2.5, turn_angle: -1.5 },
        },
        { stamp_ns: 1_800_000_000_000_000_000 },
      );
      expect(sample.global_ts).toBe(timestamp);
      expect(sample.power.ts).toBe(0);
      expect(sample.rpm_back.ts).toBe(0xffffffff);
      expect(sample.steering.ts).toBe(123);
      expect(sample.steering.brake_pressure).toBe(2.5);
      expect(formatRunTimer(timestamp, timestamp + 1_500_000)).toBe("0:01.5");
    },
  );

  test("missing timestamps never fall back to the backend wall clock", () => {
    const sample = normalizeSocketData(
      {},
      { stamp_ns: 1_800_000_000_000_000_000 },
    );
    expect(sample.global_ts).toBeNaN();
    expect(sample.power.ts).toBeNaN();
  });

  test("missing sensors remain unavailable and never create a GPS fix", () => {
    const sample = normalizeSocketData({
      global_ts: 10,
      power: { current: null, voltage: 48 },
      gps: { lat: null, long: null, speed: null },
      motor: { rpm: null, duty_cycle: null },
      steering: { brake_pressure: null, turn_angle: null },
      filtered: { speed: 12.5 },
    });
    expect(sample.power.current).toBeNaN();
    expect(sample.gps.speed).toBeNaN();
    expect(sample.filtered.speed).toBe(12.5);
    expect(isValidGpsCoordinate(sample.gps.lat, sample.gps.long)).toBe(false);
    expect(formatDuty(sample.motor.duty_cycle)).toBe("--");
    expect(formatValue(sample.steering.brake_pressure, 1)).toBe("--");
    expect(calculatePowerKilowatts(sample)).toBeNaN();
    expect(calculateEfficiency(sample)).toBeNull();
    expect(formatEfficiency(null)).toBe("--");
  });

  test("valid zeros are measurements, including at a board timestamp wrap", () => {
    const sample = normalizeSocketData({
      global_ts: 0,
      motor: { ts: 0, duty_cycle: 0 },
      gps: { lat: 0, long: -76 },
      power: { current: 10, voltage: 100 },
      filtered: { speed: 0 },
    });
    expect(formatDuty(sample.motor.duty_cycle)).toBe("0");
    expect(calculateEfficiency(sample)).toBe(0);
    expect(isValidGpsCoordinate(sample.gps.lat, sample.gps.long)).toBe(true);
    expect(isValidGpsCoordinate(91, -76)).toBe(false);
  });

  test("only Unix publish nanoseconds are converted for signed latency", () => {
    const sample = normalizeSocketData(
      {
        global_ts: 123,
        _t_publish_ns: 1_800_000_000_000_000_000,
      },
      { stamp_ns: 1_800_000_000_050_000_000 },
      1_800_000_000_075,
    );
    expect(sample.latency_ms).toBe(75);
    expect(
      normalizeSocketData({ _t_publish_ns: 1e9 }, {}, 990).latency_ms,
    ).toBe(-10);
  });

  test("energy uses microseconds and resumes after unavailable intervals", () => {
    expect(
      calculateEnergyKilowattHoursBetween(1, 1, 1_000_000, 2_000_000),
    ).toBeCloseTo(1 / 3600, 10);
    expect(
      calculateEnergyKilowattHoursBetween(1, NaN, 1_000_000, 2_000_000),
    ).toBe(0);
    expect(
      calculateEnergyKilowattHoursBetween(NaN, 1, 2_000_000, 3_000_000),
    ).toBe(0);
    expect(
      calculateEnergyKilowattHoursBetween(1, 1, 3_000_000, 4_000_000),
    ).toBeCloseTo(1 / 3600, 10);
    expect(
      calculateEnergyKilowattHoursBetween(1, 1, 4_000_000, 14_000_000),
    ).toBe(0);
    expect(calculateEnergyKilowattHoursBetween(1, 1, 14_000_000, 1)).toBe(0);
  });
});
