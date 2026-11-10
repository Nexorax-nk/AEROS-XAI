import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { POST as postGranite } from "@/app/api/granite/route";
import { GET as getTelemetry, POST as postTelemetry } from "@/app/api/telemetry/route";
import {
  buildStrategyRecordFromAgentOutput,
  clearMemoryStoreForTests,
  ensureTableExists,
  getHighUrgencyAlerts,
  getSessionTimeline,
  isDynamoEnabled,
  putStrategyRecommendation,
  putTelemetryBatch,
  TelemetryFrameRecord,
  upsertSessionMetadata,
} from "@/lib/db/dynamodb";
import { IBMGraniteStrategySupervisor } from "@/lib/mas/IBMGraniteStrategySupervisor";
import { defaultSimConfig, getInitialTelemetryState } from "@/lib/simulation";

function makeSampleFrames(count: number, startLap = 14): TelemetryFrameRecord[] {
  const baseTs = Date.now();
  return Array.from({ length: count }, (_, idx) => ({
    timestampMs: baseTs + idx * 1000,
    lap: startLap + Math.floor(idx / 15),
    sector: (idx % 3) + 1,
    speed: 280 + (idx % 40),
    rpm: 11200 + (idx % 1500),
    gear: 7,
    engineTemp: 103.5,
    trackGrip: 0.97,
    weather: "Dry",
    heartRate: 148 + (idx % 12),
    fatigue: 24 + idx * 0.2,
    stress: 38,
    rearTireWearAvg: 31.2 + idx * 0.1,
    maxBrakeTemp: 520 + (idx % 90),
  }));
}

describe("AWS DynamoDB Persistence & Next.js API Integration", () => {
  beforeEach(() => {
    clearMemoryStoreForTests();
  });

  it("persists session metadata, multi-chunk (>25) telemetry batches, and GSI1 strategy alerts", async () => {
    const useLiveDynamo = isDynamoEnabled();
    if (useLiveDynamo) {
      await ensureTableExists();
    }

    const sessionId = `test-session-${Date.now()}`;

    const metaRes = await upsertSessionMetadata({
      sessionId,
      driver: "VER #1",
      circuit: "Silverstone",
      pushMode: "Push",
      createdAt: new Date().toISOString(),
    });
    expect(metaRes.storageMode).toBe(useLiveDynamo ? "dynamodb" : "memory");

    // 30 frames tests multi-chunk BatchWriteCommand (25 + 5 items)
    const frames = makeSampleFrames(30);
    const batchRes = await putTelemetryBatch(sessionId, frames);
    expect(batchRes.persistedCount).toBe(30);

    const supervisor = new IBMGraniteStrategySupervisor();
    const wetOutput = await supervisor.inferStrategy(
      { ...getInitialTelemetryState(), weather: "Rain", trackGrip: 0.62 },
      { ...defaultSimConfig, weatherType: "Rain" }
    );
    const stratRecord = buildStrategyRecordFromAgentOutput(sessionId, wetOutput);
    await putStrategyRecommendation(stratRecord);

    // Verify chronological PK timeline query (1 META + 30 TELEM + 1 STRAT = 32 items)
    const timeline = await getSessionTimeline(sessionId, 50);
    expect(timeline.items.length).toBe(32);
    expect(timeline.items[0].SK).toBe("META");

    // Verify GSI1 urgency alert query
    const highAlerts = await getHighUrgencyAlerts("High", 10);
    expect(highAlerts.items.some((item) => item.sessionId === sessionId)).toBe(true);
  });

  it("handles POST & GET /api/telemetry end-to-end", async () => {
    if (isDynamoEnabled()) {
      await ensureTableExists();
    }

    const sessionId = `api-telem-${Date.now()}`;
    const postReq = new NextRequest("http://localhost:3000/api/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId,
        frames: makeSampleFrames(5),
        meta: {
          driver: "VER #1",
          circuit: "Silverstone",
          pushMode: "Balanced",
        },
      }),
    });

    const postRes = await postTelemetry(postReq);
    expect(postRes.status).toBe(200);
    const postJson = await postRes.json();
    expect(postJson.ok).toBe(true);
    expect(postJson.persistedCount).toBe(5);

    const getReq = new NextRequest(
      `http://localhost:3000/api/telemetry?sessionId=${encodeURIComponent(sessionId)}&limit=20`
    );
    const getRes = await getTelemetry(getReq);
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    expect(getJson.ok).toBe(true);
    expect(getJson.count).toBe(6); // 1 META + 5 TELEM
  });

  it("handles POST /api/granite strategy inference and persists log to storage", async () => {
    if (isDynamoEnabled()) {
      await ensureTableExists();
    }

    const sessionId = `api-granite-${Date.now()}`;
    const req = new NextRequest("http://localhost:3000/api/granite", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId,
        vehicleLoss: 0.42,
        driverLoss: 0.25,
        contextLoss: 0.05,
        vehicleConcern: "Rear Tire Degradation",
        driverConcern: "None (Alert)",
        pushMode: "Push",
        weather: "Dry",
        trackGrip: 0.96,
      }),
    });

    const res = await postGranite(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.action).toBe("Switch Engine Mode to Conserve-Rear / Lower Push Mode");
    expect(json.urgency).toBe("Medium");
    expect(json.sessionId).toBe(sessionId);

    const timeline = await getSessionTimeline(sessionId, 10);
    expect(timeline.items.some((item) => item.entityType === "STRATEGY_LOG")).toBe(true);
  });
});

