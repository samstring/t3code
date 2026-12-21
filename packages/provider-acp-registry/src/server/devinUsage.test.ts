import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import { AcpRegistrySettings } from "../settings.ts";
import { devinUsageReader } from "./devinUsage.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

function writeDevinDb(dbPath: string, seed: (db: NodeSqlite.DatabaseSync) => void) {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      last_activity_at INTEGER NOT NULL
    );
    CREATE TABLE message_nodes (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      node_id INTEGER NOT NULL,
      chat_message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(session_id, node_id)
    );
  `);
  seed(db);
  db.close();
}

function insertNode(
  db: NodeSqlite.DatabaseSync,
  input: {
    readonly sessionId: string;
    readonly nodeId: number;
    readonly createdAt: number;
    readonly role?: string;
    readonly requestId?: string | null;
    readonly messageId?: string | null;
    readonly model?: string | null;
    readonly metaCreatedAt?: string | null;
    readonly metrics?: Record<string, unknown> | null;
  },
) {
  db.prepare(
    "INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (?, ?, ?, ?)",
  ).run(
    input.sessionId,
    input.nodeId,
    JSON.stringify({
      role: input.role ?? "assistant",
      ...(input.messageId === undefined || input.messageId === null
        ? {}
        : { message_id: input.messageId }),
      content: "x",
      metadata: {
        request_id: input.requestId ?? null,
        generation_model: input.model ?? null,
        created_at: input.metaCreatedAt ?? null,
        metrics: input.metrics ?? null,
      },
    }),
    input.createdAt,
  );
}

describe("devinUsageReader", () => {
  it("only accepts Devin instances", () => {
    expect(devinUsageReader.kind).toBe("scan");
    if (devinUsageReader.kind !== "scan") return;
    expect(devinUsageReader.acceptsInstance?.(decodeSettings({ agentId: "devin" }))).toBe(true);
    expect(devinUsageReader.acceptsInstance?.(decodeSettings({ agentId: "codebuddy-code" }))).toBe(
      false,
    );
    expect(devinUsageReader.acceptsInstance?.(undefined)).toBe(false);
  });

  it.effect("reads Devin token metrics once per request", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-" });
      const dbPath = path.join(dataHome, "devin", "cli", "sessions.db");
      yield* fileSystem.makeDirectory(path.dirname(dbPath), { recursive: true });
      writeDevinDb(dbPath, (db) => {
        db.prepare("INSERT INTO sessions (id, model, last_activity_at) VALUES (?, ?, ?)").run(
          "session-a",
          "swe-2-1-high",
          1_797_900_000,
        );
        const firstCreated = "2026-12-20T10:00:00.123456Z";
        const firstMetrics = {
          input_tokens: 100,
          cache_read_tokens: 900,
          cache_creation_tokens: null,
          output_tokens: 50,
        };
        insertNode(db, {
          sessionId: "session-a",
          nodeId: 1,
          createdAt: 1_797_900_000,
          requestId: "request-1",
          model: "swe-2-1-high",
          metaCreatedAt: firstCreated,
          metrics: firstMetrics,
        });
        // The CLI stores repeated snapshots of the same model call; one record survives.
        insertNode(db, {
          sessionId: "session-a",
          nodeId: 2,
          createdAt: 1_797_900_001,
          requestId: "request-1",
          model: "swe-2-1-high",
          metaCreatedAt: firstCreated,
          metrics: firstMetrics,
        });
        insertNode(db, {
          sessionId: "session-a",
          nodeId: 3,
          createdAt: 1_797_903_600,
          requestId: "request-2",
          model: "summarizer",
          metaCreatedAt: "2026-12-20T11:00:00Z",
          metrics: {
            input_tokens: 3,
            cache_read_tokens: null,
            cache_creation_tokens: 21_158,
            output_tokens: 682,
          },
        });
        insertNode(db, {
          sessionId: "session-a",
          nodeId: 4,
          createdAt: 1_797_903_700,
          role: "tool",
        });
      });
      if (devinUsageReader.kind !== "scan") return;
      const instance = {
        instanceId: ProviderInstanceId.make("acpRegistry_devin"),
        configured: true,
        config: decodeSettings({ agentId: "devin" }),
        environment: { XDG_DATA_HOME: dataHome },
      };
      const scans = yield* devinUsageReader.scan({
        instances: [instance],
        settings: {} as never,
        windowStartMs: Date.parse("2026-12-20T09:00:00Z"),
        retentionCutoffMs: Date.parse("2026-12-01T00:00:00Z"),
        awaitRefresh: false,
      });
      expect(scans).toHaveLength(1);
      expect(scans[0]?.dir).toBe(path.join(dataHome, "devin", "cli"));
      expect(scans[0]?.files?.map((file) => file.path)).toEqual([dbPath]);
      const records = scans[0]?.files?.[0]?.records ?? [];
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({
        provider: "devin",
        timestampMs: Date.parse("2026-12-20T10:00:00.123Z"),
        model: "swe-2-1-high",
        sessionId: "session-a",
        dedupeKey: "devin:request-1",
        totals: {
          uncachedInputTokens: 100,
          cachedInputTokens: 900,
          cacheCreationTokens: 0,
          outputTokens: 50,
          reasoningTokens: 0,
        },
        reportedCostUsd: null,
      });
      expect(records[1]).toMatchObject({
        provider: "devin",
        timestampMs: Date.parse("2026-12-20T11:00:00Z"),
        model: "summarizer",
        sessionId: "session-a",
        dedupeKey: "devin:request-2",
        totals: {
          uncachedInputTokens: 3,
          cachedInputTokens: 0,
          cacheCreationTokens: 21_158,
          outputTokens: 682,
        },
      });

      const windowed = yield* devinUsageReader.scan({
        instances: [instance],
        settings: {} as never,
        windowStartMs: Date.parse("2026-12-20T10:30:00Z"),
        retentionCutoffMs: Date.parse("2026-12-01T00:00:00Z"),
        awaitRefresh: false,
      });
      expect(windowed[0]?.files?.[0]?.records.map((record) => record.dedupeKey)).toEqual([
        "devin:request-2",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("finds Devin's database through the instance HOME", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-home-" });
      const dbPath = path.join(home, ".local", "share", "devin", "cli", "sessions.db");
      yield* fileSystem.makeDirectory(path.dirname(dbPath), { recursive: true });
      writeDevinDb(dbPath, (db) => {
        db.prepare("INSERT INTO sessions (id, model, last_activity_at) VALUES (?, ?, ?)").run(
          "session-home",
          "swe-2-1-high",
          1_797_900_000,
        );
        insertNode(db, {
          sessionId: "session-home",
          nodeId: 1,
          createdAt: 1_797_900_000,
          requestId: "home-request",
          model: "swe-2-1-high",
          metaCreatedAt: "2026-12-20T10:00:00Z",
          metrics: { input_tokens: 1, output_tokens: 2 },
        });
      });
      if (devinUsageReader.kind !== "scan") return;
      const scans = yield* devinUsageReader.scan({
        instances: [
          {
            instanceId: ProviderInstanceId.make("acpRegistry_devin"),
            configured: true,
            config: decodeSettings({ agentId: "devin" }),
            environment: { HOME: home },
          },
        ],
        settings: {} as never,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: false,
      });
      expect(scans[0]?.files?.[0]?.records).toHaveLength(1);
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.HomeDirectory, "/nonexistent-home"),
    ),
  );

  it.effect("incrementally reads appended rows even when session activity is unchanged", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-" });
      const dbPath = path.join(dataHome, "devin", "cli", "sessions.db");
      yield* fileSystem.makeDirectory(path.dirname(dbPath), { recursive: true });
      writeDevinDb(dbPath, (db) => {
        db.prepare("INSERT INTO sessions (id, model, last_activity_at) VALUES (?, ?, ?)").run(
          "session-incremental",
          "swe-2-1-high",
          1_797_900_000,
        );
        insertNode(db, {
          sessionId: "session-incremental",
          nodeId: 1,
          createdAt: 1_797_900_000,
          requestId: "request-before",
          model: "swe-2-1-high",
          metaCreatedAt: "2026-12-20T10:00:00Z",
          metrics: { input_tokens: 10, output_tokens: 5 },
        });
      });
      if (devinUsageReader.kind !== "scan") return;
      const instance = {
        instanceId: ProviderInstanceId.make("acpRegistry_devin"),
        configured: true,
        config: decodeSettings({ agentId: "devin" }),
        environment: { XDG_DATA_HOME: dataHome },
      };
      const scanInput = {
        instances: [instance],
        settings: {} as never,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: false,
      };
      const initial = yield* devinUsageReader.scan(scanInput);
      expect(initial[0]?.files?.[0]?.records.map((record) => record.dedupeKey)).toEqual([
        "devin:request-before",
      ]);

      const db = new NodeSqlite.DatabaseSync(dbPath);
      insertNode(db, {
        sessionId: "session-incremental",
        nodeId: 2,
        createdAt: 1_797_900_001,
        requestId: "request-before",
        model: "swe-2-1-high",
        metaCreatedAt: "2026-12-20T10:00:00Z",
        metrics: { input_tokens: 10, output_tokens: 5 },
      });
      insertNode(db, {
        sessionId: "session-incremental",
        nodeId: 3,
        createdAt: 1_797_900_002,
        requestId: "request-after",
        model: "swe-2-1-high",
        metaCreatedAt: "2026-12-20T10:01:00Z",
        metrics: { input_tokens: 20, output_tokens: 7 },
      });
      db.close();

      // The sessions row intentionally does not move: row-id high water must invalidate the cache.
      const updated = yield* devinUsageReader.scan(scanInput);
      expect(updated[0]?.files?.[0]?.records.map((record) => record.dedupeKey)).toEqual([
        "devin:request-before",
        "devin:request-after",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("checks both XDG-style and roaming Windows database locations", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-win-home-" });
      const roaming = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-roaming-" });
      if (devinUsageReader.kind !== "scan") return;
      const scans = yield* devinUsageReader.scan({
        instances: [
          {
            instanceId: ProviderInstanceId.make("acpRegistry_devin"),
            configured: true,
            config: decodeSettings({ agentId: "devin" }),
            environment: { HOME: home, APPDATA: roaming },
          },
        ],
        settings: {} as never,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: false,
      });
      expect(scans.map((scan) => scan.dir).sort()).toEqual(
        [
          path.join(home, ".local", "share", "devin", "cli"),
          path.join(roaming, "devin", "cli"),
        ].sort(),
      );
      expect(scans.every((scan) => scan.files === null)).toBe(true);
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
  );

  it.effect("reports a missing database as an absent source", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-" });
      if (devinUsageReader.kind !== "scan") return;
      const scans = yield* devinUsageReader.scan({
        instances: [
          {
            instanceId: ProviderInstanceId.make("acpRegistry_devin"),
            configured: true,
            config: decodeSettings({ agentId: "devin" }),
            environment: { XDG_DATA_HOME: dataHome },
          },
        ],
        settings: {} as never,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: false,
      });
      expect(scans).toEqual([{ dir: path.join(dataHome, "devin", "cli"), files: null }]);
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.HomeDirectory, "/nonexistent-home"),
    ),
  );
});
