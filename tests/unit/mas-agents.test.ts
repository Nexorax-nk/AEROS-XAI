import { describe, expect, it } from "vitest";
import {
  CognitiveDriverAgent,
  PerformanceAttributionAgent,
  RaceContextAgent,
  VehicleDiagnosticsAgent,
} from "@/lib/mas/agents";
import { IBMGraniteStrategySupervisor } from "@/lib/mas/IBMGraniteStrategySupervisor";
import { defaultSimConfig, getInitialTelemetryState } from "@/lib/simulation";

describe("Multi-Agent System (MAS) & IBM Granite Strategy Supervisor", () => {
  it("flags Rear Tire Degradation in VehicleDiagnosticsAgent when rear wear > 45%", async () => {
    const agent = new VehicleDiagnosticsAgent();
    const state = {
      ...getInitialTelemetryState(),
      tireWear: { fl: 20, fr: 22, rl: 52, rr: 54 },
    };

    const result = await agent.analyze(state, defaultSimConfig);
    expect(result.primaryConcern).toBe("Rear Tire Degradation");
    expect(result.index).toBeLessThan(85);
    expect(result.timeLossSec).toBeGreaterThan(0.25);
  });

  it("flags High Cognitive Fatigue in CognitiveDriverAgent when fatigue > 60", async () => {
    const agent = new CognitiveDriverAgent();
    const state = {
      ...getInitialTelemetryState(),
      fatigue: 68,
      stress: 72,
      heartRate: 174,
    };

    const result = await agent.analyze(state, defaultSimConfig);
    expect(result.primaryConcern).toBe("High Cognitive Fatigue");
    expect(result.index).toBeLessThan(70);
    expect(result.timeLossSec).toBeGreaterThan(0.5);
  });

  it("calculates environmental time loss in RaceContextAgent when track grip drops", async () => {
    const agent = new RaceContextAgent();
    const wetState = {
      ...getInitialTelemetryState(),
      weather: "Rain" as const,
      trackGrip: 0.65,
      trackTemp: 22,
    };

    const result = await agent.analyze(wetState, defaultSimConfig);
    expect(result.index).toBe(65);
    expect(result.timeLossSec).toBeGreaterThan(1.5);
  });

  it("synthesizes normalized root-cause attribution in PerformanceAttributionAgent", async () => {
    const agent = new PerformanceAttributionAgent();
    const result = await agent.analyze(0.3, 0.5, 0.2);

    expect(result.totalLoss).toBe(1.0);
    expect(result.attribution).toEqual({
      vehicle: 30,
      driver: 50,
      track: 20,
    });
  });

  it("prioritizes Intermediate tyre pit call on wet low-grip track in IBMGraniteStrategySupervisor", async () => {
    const supervisor = new IBMGraniteStrategySupervisor();
    const wetState = {
      ...getInitialTelemetryState(),
      weather: "Rain" as const,
      trackGrip: 0.62,
    };

    const output = await supervisor.inferStrategy(wetState, {
      ...defaultSimConfig,
      weatherType: "Rain",
    });

    expect(output.strategyRecommendation.action).toBe("Box for Intermediate Tyres");
    expect(output.strategyRecommendation.urgency).toBe("High");
    expect(output.strategyRecommendation.expectedGain).toBe(3.2);
  });

  it("recommends Lift & Coast and projects brake glazing risk when front brakes exceed 780°C", async () => {
    const supervisor = new IBMGraniteStrategySupervisor();
    const hotBrakesState = {
      ...getInitialTelemetryState(),
      tireWear: { fl: 15, fr: 15, rl: 20, rr: 20 },
      fatigue: 25,
      heartRate: 145,
      brakeTemp: { fl: 825, fr: 815, rl: 640, rr: 645 },
    };

    const output = await supervisor.inferStrategy(hotBrakesState, defaultSimConfig);

    expect(output.strategyRecommendation.action).toBe("Increase Lift & Coast");
    expect(output.strategyRecommendation.urgency).toBe("Medium");
    expect(
      output.futureRisks.some((r) => r.riskType.includes("Brake Disc Glazing"))
    ).toBe(true);
  });

  it("recommends Hard tyre pit stop when rear wear > 50% in Conserve mode", async () => {
    const supervisor = new IBMGraniteStrategySupervisor();
    const wornState = {
      ...getInitialTelemetryState(),
      tireWear: { fl: 28, fr: 30, rl: 58, rr: 61 },
    };

    const output = await supervisor.inferStrategy(wornState, {
      ...defaultSimConfig,
      pushMode: "Conserve",
    });

    expect(output.strategyRecommendation.action).toBe("Box for Hard Tyres");
    expect(output.strategyRecommendation.urgency).toBe("High");
    expect(
      output.futureRisks.some((r) => r.riskType.includes("Rear Tire Blistering"))
    ).toBe(true);
  });
});

