import { describe, expect, it } from "vitest";
import {
  defaultSimConfig,
  getInitialTelemetryState,
  getTrackSegment,
  runAgents,
  simulateStep,
} from "@/lib/simulation";

describe("Telemetry Physics & Physiological Simulation Engine", () => {
  it("initializes valid baseline Silverstone telemetry state", () => {
    const initial = getInitialTelemetryState();
    expect(initial.speed).toBeGreaterThan(200);
    expect(initial.rpm).toBeGreaterThan(8000);
    expect(initial.weather).toBe("Dry");
    expect(initial.trackGrip).toBeCloseTo(0.98, 2);
    expect(initial.tireWear.rr).toBeGreaterThan(initial.tireWear.fl);
  });

  it("maps lap distance progress accurately to straight and corner track segments", () => {
    const straight = getTrackSegment(5);
    expect(straight.name).toBe("Hamilton Straight");
    expect(straight.type).toBe("straight");
    expect(straight.severity).toBe(0);

    const corner = getTrackSegment(78);
    expect(corner.name).toBe("Maggotts & Becketts");
    expect(corner.type).toBe("corner");
    expect(corner.severity).toBe(10);
  });

  it("accelerates on straights and builds lateral G-force & brake heat in corners", () => {
    const base = getInitialTelemetryState();

    // Straight segment (distanceProgress = 2%)
    const onStraight = simulateStep(
      { ...base, distanceProgress: 2, speed: 240, brakeTemp: { fl: 600, fr: 600, rl: 550, rr: 550 } },
      defaultSimConfig,
      0.5
    );
    expect(onStraight.speed).toBeGreaterThan(240);
    expect(onStraight.brakeTemp.fl).toBeLessThan(600);

    // High-severity corner segment (Maggotts & Becketts at 76%)
    const inCorner = simulateStep(
      { ...base, distanceProgress: 76, speed: 310, brakeTemp: { fl: 400, fr: 400, rl: 380, rr: 380 } },
      defaultSimConfig,
      0.5
    );
    expect(inCorner.speed).toBeLessThan(310);
    expect(inCorner.gForceLateral).toBeGreaterThan(3.0);
    expect(inCorner.brakeTemp.fl).toBeGreaterThan(400);
  });

  it("scales tire degradation faster in Push/Qualy modes than in Conserve mode", () => {
    const start = getInitialTelemetryState();
    const conserveStep = simulateStep(start, { ...defaultSimConfig, pushMode: "Conserve" }, 1.0);
    const qualyStep = simulateStep(start, { ...defaultSimConfig, pushMode: "Qualy" }, 1.0);

    expect(qualyStep.tireWear.rr).toBeGreaterThan(conserveStep.tireWear.rr);
    expect(qualyStep.engineTemp).toBeGreaterThan(conserveStep.engineTemp);
  });

  it("degrades track grip and track temperature under Rain conditions", () => {
    const start = getInitialTelemetryState();
    const rainStep = simulateStep(start, { ...defaultSimConfig, weatherType: "Rain" }, 2.0);

    expect(rainStep.weather).toBe("Rain");
    expect(rainStep.trackGrip).toBeLessThan(start.trackGrip);
    expect(rainStep.trackTemp).toBeLessThan(start.trackTemp);
  });

  it("rolls over lap counter and updates lastLapTime when distanceProgress reaches 100%", () => {
    const endOfLap = {
      ...getInitialTelemetryState(),
      lap: 14,
      distanceProgress: 99.9,
      currentLapTime: 86.4,
    };
    const nextLap = simulateStep(endOfLap, defaultSimConfig, 0.5);

    expect(nextLap.lap).toBe(15);
    expect(nextLap.distanceProgress).toBe(0);
    expect(nextLap.lastLapTime).toBeCloseTo(86.4, 1);
  });

  it("computes coherent Multi-Agent System attribution percentages summing to ~100%", () => {
    const state = getInitialTelemetryState();
    const output = runAgents(state, defaultSimConfig);

    const sumPct =
      output.attribution.vehicle + output.attribution.driver + output.attribution.track;
    expect(sumPct).toBeGreaterThanOrEqual(99);
    expect(sumPct).toBeLessThanOrEqual(101);
    expect(output.totalLoss).toBeGreaterThan(0);
    expect(output.strategyRecommendation.action.length).toBeGreaterThan(0);
  });
});

