import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ResourceNotFoundException,
} from "@aws-sdk/client-dynamodb";
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import type { AgentOutput, TelemetryState } from "@/lib/simulation";

export interface SessionMetadataRecord {
  sessionId: string;
  driver: string;
  circuit: string;
  pushMode: string;
  createdAt: string;
}

export interface TelemetryFrameRecord {
  timestampMs: number;
  lap: number;
  sector: number;
  speed: number;
  rpm: number;
  gear: number;
  engineTemp: number;
  trackGrip: number;
  weather: TelemetryState["weather"];
  heartRate: number;
  fatigue: number;
  stress: number;
  rearTireWearAvg: number;
  maxBrakeTemp: number;
}

export interface StrategyLogRecord {
  sessionId: string;
  timestampMs: number;
  action: string;
  reason: string;
  expectedGain: number;
  urgency: "Low" | "Medium" | "High";
  totalLoss: number;
  attribution: {
    driver: number;
    vehicle: number;
    track: number;
  };
  source: string;
  model: string;
}

export interface DynamoItem extends Record<string, unknown> {
  PK: string;
  SK: string;
  GSI1PK?: string;
  GSI1SK?: string;
  entityType: "SESSION_META" | "TELEMETRY_FRAME" | "STRATEGY_LOG";
  ttl?: number;
}

const DEFAULT_TABLE_NAME = "aeros-xai-telemetry";
const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60;

// In-memory ring buffer fallback when neither AWS credentials nor DYNAMODB_ENDPOINT are set
const memoryStore = new Map<string, DynamoItem>();
const MAX_MEMORY_ITEMS = 2000;

function writeToMemory(item: DynamoItem) {
  const compositeKey = `${item.PK}|${item.SK}`;
  if (memoryStore.size >= MAX_MEMORY_ITEMS && !memoryStore.has(compositeKey)) {
    const oldestKey = memoryStore.keys().next().value;
    if (oldestKey) memoryStore.delete(oldestKey);
  }
  memoryStore.set(compositeKey, item);
}

export function getTableName(): string {
  return process.env.DYNAMODB_TABLE_NAME || DEFAULT_TABLE_NAME;
}

export function isDynamoEnabled(): boolean {
  const hasEndpoint = Boolean(process.env.DYNAMODB_ENDPOINT);
  const hasAwsCreds = Boolean(
    process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
  );
  return hasEndpoint || hasAwsCreds;
}

let cachedClients: {
  raw: DynamoDBClient;
  doc: DynamoDBDocumentClient;
  cacheKey: string;
} | null = null;

export function getDynamoClients(): {
  raw: DynamoDBClient;
  doc: DynamoDBDocumentClient;
} {
  const region = process.env.AWS_REGION || "us-east-1";
  const endpoint = process.env.DYNAMODB_ENDPOINT || undefined;
  const cacheKey = `${region}|${endpoint || "aws-cloud"}`;

  if (cachedClients && cachedClients.cacheKey === cacheKey) {
    return { raw: cachedClients.raw, doc: cachedClients.doc };
  }

  const raw = new DynamoDBClient({
    region,
    ...(endpoint
      ? {
          endpoint,
          credentials: {
            accessKeyId: process.env.AWS_ACCESS_KEY_ID || "local",
            secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "local",
          },
        }
      : {}),
  });

  const doc = DynamoDBDocumentClient.from(raw, {
    marshallOptions: {
      removeUndefinedValues: true,
    },
  });

  cachedClients = { raw, doc, cacheKey };
  return { raw, doc };
}

/**
 * Ensures the single-table schema (`PK`, `SK`, and `GSI1`) exists.
 * Primarily used in CI/CD (`amazon/dynamodb-local`) and local development bootstrap.
 */
export async function ensureTableExists(): Promise<{
  tableName: string;
  created: boolean;
}> {
  const tableName = getTableName();
  if (!isDynamoEnabled()) {
    return { tableName, created: false };
  }

  const { raw } = getDynamoClients();
  try {
    await raw.send(new DescribeTableCommand({ TableName: tableName }));
    return { tableName, created: false };
  } catch (err: unknown) {
    if (!(err instanceof ResourceNotFoundException)) {
      throw err;
    }
  }

  await raw.send(
    new CreateTableCommand({
      TableName: tableName,
      BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: [
        { AttributeName: "PK", AttributeType: "S" },
        { AttributeName: "SK", AttributeType: "S" },
        { AttributeName: "GSI1PK", AttributeType: "S" },
        { AttributeName: "GSI1SK", AttributeType: "S" },
      ],
      KeySchema: [
        { AttributeName: "PK", KeyType: "HASH" },
        { AttributeName: "SK", KeyType: "RANGE" },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: "GSI1",
          KeySchema: [
            { AttributeName: "GSI1PK", KeyType: "HASH" },
            { AttributeName: "GSI1SK", KeyType: "RANGE" },
          ],
          Projection: { ProjectionType: "ALL" },
        },
      ],
    })
  );

  return { tableName, created: true };
}

export async function upsertSessionMetadata(
  meta: SessionMetadataRecord
): Promise<{ storageMode: "dynamodb" | "memory" }> {
  const item: DynamoItem = {
    PK: `SESSION#${meta.sessionId}`,
    SK: "META",
    GSI1PK: "TYPE#SESSION",
    GSI1SK: meta.createdAt,
    entityType: "SESSION_META",
    ...meta,
  };

  if (!isDynamoEnabled()) {
    writeToMemory(item);
    return { storageMode: "memory" };
  }

  const { doc } = getDynamoClients();
  await doc.send(
    new PutCommand({
      TableName: getTableName(),
      Item: item,
    })
  );

  return { storageMode: "dynamodb" };
}

/**
 * Batch-writes sampled telemetry frames using DynamoDB BatchWriteCommand (25-item chunks)
 * with a 30-day TTL attribute for automated storage lifecycle management.
 */
export async function putTelemetryBatch(
  sessionId: string,
  frames: TelemetryFrameRecord[]
): Promise<{ persistedCount: number; storageMode: "dynamodb" | "memory" }> {
  if (frames.length === 0) {
    return {
      persistedCount: 0,
      storageMode: isDynamoEnabled() ? "dynamodb" : "memory",
    };
  }

  const ttl = Math.floor(Date.now() / 1000) + THIRTY_DAYS_SEC;
  const items: DynamoItem[] = frames.map((frame, idx) => {
    const paddedLap = String(frame.lap).padStart(3, "0");
    const paddedTs = String(frame.timestampMs).padStart(15, "0");
    return {
      PK: `SESSION#${sessionId}`,
      SK: `TELEM#${paddedLap}#${paddedTs}#${idx}`,
      entityType: "TELEMETRY_FRAME",
      sessionId,
      ttl,
      ...frame,
    };
  });

  if (!isDynamoEnabled()) {
    for (const item of items) {
      writeToMemory(item);
    }
    return { persistedCount: items.length, storageMode: "memory" };
  }

  const { doc } = getDynamoClients();
  const tableName = getTableName();

  // DynamoDB BatchWriteCommand supports up to 25 items per request
  for (let i = 0; i < items.length; i += 25) {
    const chunk = items.slice(i, i + 25);
    await doc.send(
      new BatchWriteCommand({
        RequestItems: {
          [tableName]: chunk.map((Item) => ({
            PutRequest: { Item },
          })),
        },
      })
    );
  }

  return { persistedCount: items.length, storageMode: "dynamodb" };
}

/**
 * Persists a Multi-Agent System (MAS) performance attribution & strategy recommendation
 * indexed via GSI1 on `URGENCY#<level>` for cross-session alert retrieval.
 */
export async function putStrategyRecommendation(
  record: StrategyLogRecord
): Promise<{ storageMode: "dynamodb" | "memory" }> {
  const paddedTs = String(record.timestampMs).padStart(15, "0");
  const ttl = Math.floor(Date.now() / 1000) + THIRTY_DAYS_SEC;

  const item: DynamoItem = {
    PK: `SESSION#${record.sessionId}`,
    SK: `STRAT#${paddedTs}`,
    GSI1PK: `URGENCY#${record.urgency}`,
    GSI1SK: `${paddedTs}#${record.sessionId}`,
    entityType: "STRATEGY_LOG",
    ttl,
    ...record,
  };

  if (!isDynamoEnabled()) {
    writeToMemory(item);
    return { storageMode: "memory" };
  }

  const { doc } = getDynamoClients();
  await doc.send(
    new PutCommand({
      TableName: getTableName(),
      Item: item,
    })
  );

  return { storageMode: "dynamodb" };
}

export async function getSessionTimeline(
  sessionId: string,
  limit = 50
): Promise<{ items: DynamoItem[]; storageMode: "dynamodb" | "memory" }> {
  const pk = `SESSION#${sessionId}`;

  if (!isDynamoEnabled()) {
    const matched = Array.from(memoryStore.values())
      .filter((item) => item.PK === pk)
      .sort((a, b) => a.SK.localeCompare(b.SK))
      .slice(0, limit);
    return { items: matched, storageMode: "memory" };
  }

  const { doc } = getDynamoClients();
  const res = await doc.send(
    new QueryCommand({
      TableName: getTableName(),
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: {
        ":pk": pk,
      },
      ScanIndexForward: true,
      Limit: limit,
    })
  );

  return {
    items: (res.Items as DynamoItem[]) || [],
    storageMode: "dynamodb",
  };
}

export async function getHighUrgencyAlerts(
  urgency: "Low" | "Medium" | "High" = "High",
  limit = 25
): Promise<{ items: DynamoItem[]; storageMode: "dynamodb" | "memory" }> {
  const gsi1pk = `URGENCY#${urgency}`;

  if (!isDynamoEnabled()) {
    const matched = Array.from(memoryStore.values())
      .filter((item) => item.GSI1PK === gsi1pk)
      .sort((a, b) => (b.GSI1SK || "").localeCompare(a.GSI1SK || ""))
      .slice(0, limit);
    return { items: matched, storageMode: "memory" };
  }

  const { doc } = getDynamoClients();
  const res = await doc.send(
    new QueryCommand({
      TableName: getTableName(),
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :gsi1pk",
      ExpressionAttributeValues: {
        ":gsi1pk": gsi1pk,
      },
      ScanIndexForward: false,
      Limit: limit,
    })
  );

  return {
    items: (res.Items as DynamoItem[]) || [],
    storageMode: "dynamodb",
  };
}

export function buildStrategyRecordFromAgentOutput(
  sessionId: string,
  output: AgentOutput,
  source = "MAS Supervisor",
  model = "ibm/granite-13b-instruct-v2"
): StrategyLogRecord {
  return {
    sessionId,
    timestampMs: Date.now(),
    action: output.strategyRecommendation.action,
    reason: output.strategyRecommendation.reason,
    expectedGain: output.strategyRecommendation.expectedGain,
    urgency: output.strategyRecommendation.urgency,
    totalLoss: output.totalLoss,
    attribution: output.attribution,
    source,
    model,
  };
}

export function clearMemoryStoreForTests(): void {
  memoryStore.clear();
}
