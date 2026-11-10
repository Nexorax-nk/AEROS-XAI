import { NextRequest, NextResponse } from "next/server";
import {
  getHighUrgencyAlerts,
  getSessionTimeline,
  putTelemetryBatch,
  TelemetryFrameRecord,
  upsertSessionMetadata,
} from "@/lib/db/dynamodb";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim().length > 0
        ? body.sessionId.trim()
        : "default-session";

    const frames: TelemetryFrameRecord[] = Array.isArray(body.frames)
      ? body.frames
      : [];

    if (body.meta && typeof body.meta === "object") {
      await upsertSessionMetadata({
        sessionId,
        driver: String(body.meta.driver || "VER #1"),
        circuit: String(body.meta.circuit || "Silverstone"),
        pushMode: String(body.meta.pushMode || "Balanced"),
        createdAt: String(body.meta.createdAt || new Date().toISOString()),
      });
    }

    const result = await putTelemetryBatch(sessionId, frames);

    return NextResponse.json({
      ok: true,
      sessionId,
      persistedCount: result.persistedCount,
      storageMode: result.storageMode,
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to persist telemetry";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const urgencyParam = searchParams.get("urgency");
    const sessionId = searchParams.get("sessionId") || "default-session";
    const limit = Math.min(200, Math.max(1, Number(searchParams.get("limit") || 50)));

    if (
      urgencyParam === "High" ||
      urgencyParam === "Medium" ||
      urgencyParam === "Low"
    ) {
      const alerts = await getHighUrgencyAlerts(urgencyParam, limit);
      return NextResponse.json({
        ok: true,
        urgency: urgencyParam,
        count: alerts.items.length,
        storageMode: alerts.storageMode,
        items: alerts.items,
      });
    }

    const timeline = await getSessionTimeline(sessionId, limit);
    return NextResponse.json({
      ok: true,
      sessionId,
      count: timeline.items.length,
      storageMode: timeline.storageMode,
      items: timeline.items,
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to query telemetry";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
