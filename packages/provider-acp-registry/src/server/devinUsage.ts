import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type ProviderUsageScan,
  type ProviderUsageScanInput,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { AcpRegistrySettings } from "../settings.ts";

const CACHE_FILE_NAME = "usage-devin-cache-v2.json";
const CACHE_VERSION = 2 as const;
const DEVIN_AGENT_ID = "devin";
const PROVIDER = "devin" as const;

interface CachedDevinSession {
  /** `last_activity_at` plus the message high-water mark; activity alone misses same-second inserts. */
  readonly stamp: string;
  readonly lastRowId: number;
  readonly records: readonly UsageRecord[];
}

// `${dbPath}` -> session id -> aggregated records for the session.
const sessionCacheByDb = new Map<string, Map<string, CachedDevinSession>>();
const loadedStateDirs = new Set<string>();
// Cold scans read a multi-gigabyte database; concurrent scans share no connection.
const scanLock = Semaphore.makeUnsafe(1);
const freshScanByDb = new Map<
  string,
  { readonly scannedAtMs: number; readonly retentionCutoffMs: number }
>();

function parseDevinTimestamp(metaCreatedAt: unknown, nodeCreatedAt: unknown): number | null {
  if (typeof metaCreatedAt === "string" && metaCreatedAt.trim().length > 0) {
    const parsed = Date.parse(metaCreatedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof nodeCreatedAt === "number" && Number.isFinite(nodeCreatedAt) && nodeCreatedAt > 0) {
    return Math.trunc(nodeCreatedAt * 1_000);
  }
  return null;
}

interface DevinSessionUsageRow {
  readonly row_id: unknown;
  readonly node_id: unknown;
  readonly message_id: unknown;
  readonly request_id: unknown;
  readonly meta_created_at: unknown;
  readonly generation_model: unknown;
  readonly input_tokens: unknown;
  readonly cache_read_tokens: unknown;
  readonly cache_creation_tokens: unknown;
  readonly output_tokens: unknown;
  readonly node_created_at: unknown;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function recordDedupeKey(input: {
  readonly sessionId: string;
  readonly requestId: string | null;
  readonly messageId: string | null;
}): string | null {
  if (input.requestId !== null) return `devin:${input.requestId}`;
  if (input.messageId !== null) return `devin-message:${input.sessionId}:${input.messageId}`;
  return null;
}

const readDevinSessionRecords = Effect.fn("devinUsageReader.readSession")(function* (
  sessionId: string,
  sessionModel: string,
  afterRowId: number,
  seenDedupeKeys: Set<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  // Devin CLI appends immutable message nodes and repeats a model call across rebuilt chains.
  // Reading only the row-id tail keeps refreshes incremental; request/message ids drop copies.
  const rows = yield* sql
    .unsafe<DevinSessionUsageRow>(
      `SELECT
        row_id,
        node_id,
        json_extract(chat_message, '$.message_id') AS message_id,
        json_extract(chat_message, '$.metadata.request_id') AS request_id,
        json_extract(chat_message, '$.metadata.created_at') AS meta_created_at,
        json_extract(chat_message, '$.metadata.generation_model') AS generation_model,
        json_extract(chat_message, '$.metadata.metrics.input_tokens') AS input_tokens,
        json_extract(chat_message, '$.metadata.metrics.cache_read_tokens') AS cache_read_tokens,
        json_extract(chat_message, '$.metadata.metrics.cache_creation_tokens') AS cache_creation_tokens,
        json_extract(chat_message, '$.metadata.metrics.output_tokens') AS output_tokens,
        created_at AS node_created_at
      FROM message_nodes
      WHERE session_id = ?
        AND row_id > ?
        AND json_extract(chat_message, '$.metadata.metrics') IS NOT NULL
      ORDER BY row_id`,
      [sessionId, afterRowId],
    )
    .pipe(Effect.withTracerEnabled(false));
  const records: UsageRecord[] = [];
  for (const row of rows) {
    const requestId = nonEmptyString(row.request_id);
    const messageId = nonEmptyString(row.message_id);
    const dedupeKey = recordDedupeKey({ sessionId, requestId, messageId });
    if (dedupeKey !== null && seenDedupeKeys.has(dedupeKey)) continue;
    const timestampMs = parseDevinTimestamp(row.meta_created_at, row.node_created_at);
    if (timestampMs === null) continue;
    // Devin's input_tokens excludes cache reads and writes; all three add up to context_input_tokens.
    const totals = {
      uncachedInputTokens: tokenCount(row.input_tokens),
      cachedInputTokens: tokenCount(row.cache_read_tokens),
      cacheCreationTokens: tokenCount(row.cache_creation_tokens),
      outputTokens: tokenCount(row.output_tokens),
      reasoningTokens: 0,
    };
    if (totalTokens(totals) === 0) continue;
    if (dedupeKey !== null) seenDedupeKeys.add(dedupeKey);
    const generatedModel = nonEmptyString(row.generation_model) ?? "";
    records.push({
      provider: PROVIDER,
      timestampMs,
      model: generatedModel || sessionModel.trim() || PROVIDER,
      sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey,
    });
  }
  return records;
});

const scanDevinDatabase = Effect.fn("devinUsageReader.scanDatabase")(function* (
  dbPath: string,
  retentionCutoffMs: number,
): Effect.fn.Return<
  {
    readonly sessions: ReadonlyMap<string, CachedDevinSession>;
    readonly changed: boolean;
    readonly failed: boolean;
  },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const cutoffSeconds = Math.max(0, Math.floor(retentionCutoffMs / 1_000));
  const priorSessions = sessionCacheByDb.get(dbPath);
  const sessions = new Map<string, CachedDevinSession>();
  let changed = false;
  let failed = false;
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Fail promptly on live-writer locks instead of stalling the server.
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    const sessionRows = yield* sql
      .unsafe<{
        readonly id: unknown;
        readonly last_activity_at: unknown;
        readonly model: unknown;
        readonly max_row_id: unknown;
      }>(
        `SELECT
          sessions.id,
          sessions.last_activity_at,
          sessions.model,
          (SELECT MAX(nodes.row_id) FROM message_nodes nodes WHERE nodes.session_id = sessions.id) AS max_row_id
         FROM sessions
         WHERE sessions.last_activity_at >= ?
         ORDER BY sessions.last_activity_at, sessions.id`,
        [cutoffSeconds],
      )
      .pipe(Effect.withTracerEnabled(false));
    for (const row of sessionRows) {
      const sessionId = typeof row.id === "string" ? row.id : "";
      if (sessionId.length === 0) continue;
      const lastActivityAt = isFiniteNumber(row.last_activity_at) ? row.last_activity_at : 0;
      const maxRowId = isFiniteNumber(row.max_row_id) ? Math.trunc(row.max_row_id) : 0;
      const stamp = `${lastActivityAt}:${maxRowId}`;
      const prior = priorSessions?.get(sessionId);
      if (prior !== undefined && prior.stamp === stamp) {
        sessions.set(sessionId, prior);
        continue;
      }
      const model = typeof row.model === "string" ? row.model : "";
      if (prior !== undefined && maxRowId >= prior.lastRowId) {
        const seenDedupeKeys = new Set(
          prior.records.flatMap((record) => (record.dedupeKey === null ? [] : [record.dedupeKey])),
        );
        const records = yield* readDevinSessionRecords(
          sessionId,
          model,
          prior.lastRowId,
          seenDedupeKeys,
        );
        sessions.set(sessionId, {
          stamp,
          lastRowId: maxRowId,
          records: records.length === 0 ? prior.records : [...prior.records, ...records],
        });
      } else {
        const records = yield* readDevinSessionRecords(sessionId, model, 0, new Set());
        sessions.set(sessionId, { stamp, lastRowId: maxRowId, records });
      }
      changed = true;
      yield* Effect.yieldNow;
    }
  }).pipe(
    Effect.provide(
      // One connection on a worker thread keeps the multi-second cold read off the event loop.
      NodeSqliteClient.layer({ filename: dbPath, readonly: true, writerWorker: true }).pipe(
        Layer.catch(() => NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
      ),
    ),
    Effect.catchTags({
      SqlError: () => {
        failed = true;
        return Effect.void;
      },
    }),
  );
  if (failed) {
    return {
      sessions: priorSessions ?? new Map<string, CachedDevinSession>(),
      changed: false,
      failed: true,
    };
  }
  if (!changed && priorSessions !== undefined && priorSessions.size !== sessions.size) {
    changed = true;
  }
  sessionCacheByDb.set(dbPath, sessions);
  return { sessions, changed, failed: false };
});

type SerializedDevinRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  dedupeKeyIndex: number | null,
];

interface SerializedDevinSession {
  readonly s: string;
  readonly l: number;
  readonly r: readonly SerializedDevinRecord[];
}

function encodeDevinCache(): string {
  const strings: string[] = [];
  const indexes = new Map<string, number>();
  const intern = (value: string) => {
    let index = indexes.get(value);
    if (index === undefined) {
      index = strings.length;
      strings.push(value);
      indexes.set(value, index);
    }
    return index;
  };
  const databases: Record<string, Record<string, SerializedDevinSession>> = {};
  for (const [dbPath, sessions] of sessionCacheByDb) {
    const encoded: Record<string, SerializedDevinSession> = {};
    for (const [sessionId, entry] of sessions) {
      encoded[sessionId] = {
        s: entry.stamp,
        l: entry.lastRowId,
        r: entry.records.map((record) => [
          record.timestampMs,
          intern(record.model),
          record.totals.uncachedInputTokens,
          record.totals.cachedInputTokens,
          record.totals.cacheCreationTokens,
          record.totals.outputTokens,
          record.dedupeKey === null ? null : intern(record.dedupeKey),
        ]),
      };
    }
    databases[dbPath] = encoded;
  }
  return JSON.stringify({ version: CACHE_VERSION, strings, databases });
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function decodeDevinCache(document: unknown): Map<string, Map<string, CachedDevinSession>> {
  const databases = new Map<string, Map<string, CachedDevinSession>>();
  if (typeof document !== "object" || document === null) return databases;
  const root = document as {
    readonly version?: unknown;
    readonly strings?: unknown;
    readonly databases?: unknown;
  };
  const strings = root.strings;
  if (
    root.version !== CACHE_VERSION ||
    !Array.isArray(strings) ||
    !strings.every((value): value is string => typeof value === "string") ||
    typeof root.databases !== "object" ||
    root.databases === null
  ) {
    return databases;
  }
  const stringAt = (index: unknown): string | undefined =>
    typeof index === "number" ? strings[index] : undefined;
  for (const [dbPath, rawSessions] of Object.entries(root.databases as Record<string, unknown>)) {
    if (typeof rawSessions !== "object" || rawSessions === null) continue;
    const sessions = new Map<string, CachedDevinSession>();
    let valid = true;
    for (const [sessionId, rawEntry] of Object.entries(rawSessions as Record<string, unknown>)) {
      if (typeof rawEntry !== "object" || rawEntry === null) {
        valid = false;
        break;
      }
      const entry = rawEntry as Partial<SerializedDevinSession>;
      if (
        typeof entry.s !== "string" ||
        !isFiniteNumber(entry.l) ||
        entry.l < 0 ||
        !Array.isArray(entry.r)
      ) {
        valid = false;
        break;
      }
      const records: UsageRecord[] = [];
      for (const row of entry.r) {
        if (!Array.isArray(row) || row.length !== 7) {
          valid = false;
          break;
        }
        const [
          timestampMs,
          modelIndex,
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          outputTokens,
          dedupeKeyIndex,
        ] = row as readonly unknown[];
        const model = stringAt(modelIndex);
        const dedupeKey = dedupeKeyIndex === null ? null : stringAt(dedupeKeyIndex);
        if (
          !isFiniteNumber(timestampMs) ||
          model === undefined ||
          !isFiniteNumber(uncachedInputTokens) ||
          !isFiniteNumber(cachedInputTokens) ||
          !isFiniteNumber(cacheCreationTokens) ||
          !isFiniteNumber(outputTokens) ||
          dedupeKey === undefined
        ) {
          valid = false;
          break;
        }
        records.push({
          provider: PROVIDER,
          timestampMs,
          model,
          sessionId,
          totals: {
            uncachedInputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            outputTokens,
            reasoningTokens: 0,
          },
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey,
        });
      }
      if (!valid) break;
      sessions.set(sessionId, { stamp: entry.s, lastRowId: Math.trunc(entry.l), records });
    }
    if (valid) databases.set(dbPath, sessions);
  }
  return databases;
}

const decodeCacheFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>),
);

const loadDiskCacheForStateDir = Effect.fn("devinUsageReader.loadDiskCache")(function* (
  stateDir: string,
) {
  if (loadedStateDirs.has(stateDir)) return;
  loadedStateDirs.add(stateDir);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const document = yield* fileSystem.readFileString(path.join(stateDir, CACHE_FILE_NAME)).pipe(
    Effect.flatMap((raw) => decodeCacheFile(raw)),
    Effect.catchCause(() => Effect.succeed(null)),
  );
  for (const [dbPath, sessions] of decodeDevinCache(document)) {
    if (!sessionCacheByDb.has(dbPath)) sessionCacheByDb.set(dbPath, sessions);
  }
});

function windowRecords(
  sessions: ReadonlyMap<string, CachedDevinSession>,
  windowStartMs: number,
): readonly UsageRecord[] {
  const records: UsageRecord[] = [];
  const seenDedupeKeys = new Set<string>();
  for (const entry of sessions.values()) {
    for (const record of entry.records) {
      if (record.timestampMs < windowStartMs) continue;
      if (record.dedupeKey !== null) {
        if (seenDedupeKeys.has(record.dedupeKey)) continue;
        seenDedupeKeys.add(record.dedupeKey);
      }
      records.push(record);
    }
  }
  return records;
}

export type DevinUsageReaderEnv = FileSystem.FileSystem | Path.Path;

const scanDevinUsage = Effect.fn("devinUsageReader.scan")(function* (
  input: ProviderUsageScanInput<AcpRegistrySettings>,
) {
  const { instances, windowStartMs, retentionCutoffMs, fromMemory, maxStaleMs, stateDir } = input;
  if (stateDir !== undefined) yield* loadDiskCacheForStateDir(stateDir);
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const dbPaths = new Set<string>();
  for (const instance of instances) {
    if (instance.config?.agentId !== DEVIN_AGENT_ID) continue;
    const xdgDataHome = instance.environment.XDG_DATA_HOME?.trim();
    if (xdgDataHome && path.isAbsolute(xdgDataHome)) {
      dbPaths.add(path.resolve(xdgDataHome, "devin", "cli", "sessions.db"));
      continue;
    }
    // Provider instances may run with a substituted HOME; XDG paths underneath follow that HOME.
    const environmentHome =
      instance.environment.HOME?.trim() || instance.environment.USERPROFILE?.trim();
    const effectiveHome =
      environmentHome && path.isAbsolute(environmentHome) ? environmentHome : homeDirectory;
    dbPaths.add(path.resolve(effectiveHome, ".local", "share", "devin", "cli", "sessions.db"));
    if (platform === "win32") {
      // Some Windows ports use the roaming application-data convention instead of the XDG shape.
      const roaming = instance.environment.APPDATA?.trim();
      const roamingRoot =
        roaming && path.isAbsolute(roaming)
          ? roaming
          : path.join(effectiveHome, "AppData", "Roaming");
      dbPaths.add(path.resolve(roamingRoot, "devin", "cli", "sessions.db"));
    }
  }
  if (dbPaths.size === 0) return [];

  const scans: ProviderUsageScan[] = [];
  let snapshotChanged = false;
  for (const dbPath of [...dbPaths].sort()) {
    const dir = path.dirname(dbPath);
    const exists = yield* fileSystem
      .exists(dbPath)
      .pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!exists) {
      if (sessionCacheByDb.delete(dbPath)) snapshotChanged = true;
      scans.push({ dir, files: null });
      continue;
    }
    const cached = sessionCacheByDb.get(dbPath);
    const nowMs = yield* Clock.currentTimeMillis;
    const freshScan = freshScanByDb.get(dbPath);
    if (
      cached !== undefined &&
      maxStaleMs !== undefined &&
      maxStaleMs > 0 &&
      freshScan !== undefined &&
      retentionCutoffMs >= freshScan.retentionCutoffMs &&
      nowMs - freshScan.scannedAtMs <= maxStaleMs
    ) {
      scans.push({
        dir,
        files: [{ path: dbPath, records: windowRecords(cached, windowStartMs) }],
        status: "ok",
      });
      continue;
    }
    if (fromMemory === true) {
      if (cached !== undefined) {
        scans.push({
          dir,
          files: [{ path: dbPath, records: windowRecords(cached, windowStartMs) }],
          status: "ok",
          refreshing: true,
        });
        continue;
      }
    }
    const result = yield* scanDevinDatabase(dbPath, retentionCutoffMs);
    if (result.changed) snapshotChanged = true;
    if (!result.failed) {
      const scannedAtMs = yield* Clock.currentTimeMillis;
      freshScanByDb.set(dbPath, { scannedAtMs, retentionCutoffMs });
    } else {
      freshScanByDb.delete(dbPath);
    }
    const records = windowRecords(result.sessions, windowStartMs);
    scans.push({
      dir,
      files: result.failed && result.sessions.size === 0 ? [] : [{ path: dbPath, records }],
      status: result.failed ? "partial" : "ok",
      ...(result.failed ? { message: "Some Devin history could not be read." } : {}),
    });
  }
  if (snapshotChanged && stateDir !== undefined) {
    yield* writeFileStringAtomically({
      filePath: path.join(stateDir, CACHE_FILE_NAME),
      contents: encodeDevinCache(),
    }).pipe(Effect.ignoreCause);
  }
  return scans;
});

export const devinUsageReader: ProviderUsageReader<AcpRegistrySettings, DevinUsageReaderEnv> = {
  kind: "scan",
  provider: PROVIDER,
  acceptsInstance: (config) => config?.agentId === DEVIN_AGENT_ID,
  scan: (input) => scanLock.withPermit(scanDevinUsage(input)),
};
