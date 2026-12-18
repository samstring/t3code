import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const DEFAULT_DEVIN_API_SERVER_URL = "https://server.codeium.com";
const DEVIN_CLI_VERSION = "3000.17.20";

interface DevinCredentials {
  readonly apiKey: string;
  readonly apiServerUrl: string;
}

function readTomlString(contents: string, key: string): string | undefined {
  const match = contents.match(
    new RegExp(`^\\s*${key}\\s*=\\s*(["'])((?:\\\\.|(?!\\1).)*)\\1`, "m"),
  );
  return match?.[2]?.replace(/\\(["'\\])/g, "$1").trim() || undefined;
}

export function parseDevinCredentialsToml(contents: string): DevinCredentials | undefined {
  const apiKey = readTomlString(contents, "windsurf_api_key");
  if (!apiKey) return undefined;
  return {
    apiKey,
    apiServerUrl: (
      readTomlString(contents, "api_server_url") ?? DEFAULT_DEVIN_API_SERVER_URL
    ).replace(/\/$/, ""),
  };
}

function varint(value: number): Uint8Array {
  const bytes: number[] = [];
  let remaining = value >>> 0;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  bytes.push(remaining);
  return Uint8Array.from(bytes);
}

function concat(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function lengthDelimitedField(fieldNumber: number, value: Uint8Array): Uint8Array {
  return concat([varint((fieldNumber << 3) | 2), varint(value.length), value]);
}

function stringField(fieldNumber: number, value: string): Uint8Array {
  return lengthDelimitedField(fieldNumber, new TextEncoder().encode(value));
}

export function encodeDevinGetUserStatusRequest(input: {
  readonly apiKey: string;
  readonly platform: NodeJS.Platform;
}): Uint8Array {
  const platform =
    input.platform === "darwin" ? "darwin" : input.platform === "win32" ? "windows" : "linux";
  const metadata = concat([
    stringField(1, "windsurf"),
    stringField(2, DEVIN_CLI_VERSION),
    stringField(3, input.apiKey),
    stringField(4, "en"),
    stringField(5, platform),
    stringField(7, DEVIN_CLI_VERSION),
    stringField(12, "chisel"),
    stringField(28, "chisel"),
  ]);
  return lengthDelimitedField(1, metadata);
}

interface ProtoField {
  readonly number: number;
  readonly wireType: number;
  readonly value: number | Uint8Array;
}

function readVarint(bytes: Uint8Array, offset: number): readonly [number, number] | undefined {
  let value = 0;
  let shift = 0;
  let cursor = offset;
  while (cursor < bytes.length && shift <= 63) {
    const byte = bytes[cursor]!;
    cursor += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, cursor];
    shift += 7;
  }
  return undefined;
}

export function decodeProtoFields(bytes: Uint8Array): ReadonlyArray<ProtoField> {
  const fields: ProtoField[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset);
    if (!key) return fields;
    offset = key[1];
    const number = key[0] >> 3;
    const wireType = key[0] & 7;
    if (wireType === 0) {
      const value = readVarint(bytes, offset);
      if (!value) return fields;
      offset = value[1];
      fields.push({ number, wireType, value: value[0] });
    } else if (wireType === 1) {
      if (offset + 8 > bytes.length) return fields;
      fields.push({
        number,
        wireType,
        value: new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getFloat64(0, true),
      });
      offset += 8;
    } else if (wireType === 2) {
      const length = readVarint(bytes, offset);
      if (!length || offset + length[0] > bytes.length) return fields;
      offset = length[1];
      fields.push({ number, wireType, value: bytes.slice(offset, offset + length[0]) });
      offset += length[0];
    } else if (wireType === 5) {
      if (offset + 4 > bytes.length) return fields;
      fields.push({
        number,
        wireType,
        value: new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getFloat32(0, true),
      });
      offset += 4;
    } else {
      return fields;
    }
  }
  return fields;
}

function messageField(fields: ReadonlyArray<ProtoField>, number: number) {
  const field = fields.find((entry) => entry.number === number && entry.wireType === 2);
  return field?.value instanceof Uint8Array ? decodeProtoFields(field.value) : undefined;
}

function numericField(fields: ReadonlyArray<ProtoField>, number: number): number | undefined {
  const value = fields.find((entry) => entry.number === number && entry.wireType !== 2)?.value;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export interface DevinQuotaStatus {
  readonly dailyRemainingPercent: number;
  readonly weeklyRemainingPercent: number;
  readonly dailyResetAtUnix?: number;
  readonly weeklyResetAtUnix?: number;
}

export function decodeDevinGetUserStatusResponse(bytes: Uint8Array): DevinQuotaStatus | undefined {
  const userStatus = messageField(decodeProtoFields(bytes), 1);
  if (!userStatus) return undefined;
  // Live-verified against Devin CLI 3000.17.20: UserStatus.plan_status is field 13;
  // PlanStatus stores daily/weekly remaining percentages at fields 14/15 and reset times at 17/18.
  const planStatus = messageField(userStatus, 13);
  if (!planStatus) return undefined;
  // Proto3 omits zero-valued fields, so an exhausted window reports no percent field at all.
  const dailyRemaining = numericField(planStatus, 14);
  const weeklyRemaining = numericField(planStatus, 15);
  const dailyResetAtUnix = numericField(planStatus, 17);
  const weeklyResetAtUnix = numericField(planStatus, 18);
  if (
    dailyRemaining === undefined &&
    weeklyRemaining === undefined &&
    dailyResetAtUnix === undefined &&
    weeklyResetAtUnix === undefined
  ) {
    return undefined;
  }
  const dailyRemainingPercent = dailyRemaining ?? 0;
  const weeklyRemainingPercent = weeklyRemaining ?? 0;
  return {
    dailyRemainingPercent,
    weeklyRemainingPercent,
    ...(dailyResetAtUnix ? { dailyResetAtUnix } : {}),
    ...(weeklyResetAtUnix ? { weeklyResetAtUnix } : {}),
  };
}

export function devinQuotaStatusToWindows(status: DevinQuotaStatus): ServerProviderUsageWindow[] {
  const dailyReset = DateTime.make(
    status.dailyResetAtUnix ? status.dailyResetAtUnix * 1000 : Number.NaN,
  );
  const weeklyReset = DateTime.make(
    status.weeklyResetAtUnix ? status.weeklyResetAtUnix * 1000 : Number.NaN,
  );
  return [
    {
      id: "devin-daily",
      kind: "session",
      label: "Daily quota",
      usedPercent: clampPercent(100 - status.dailyRemainingPercent),
      ...(Option.isSome(dailyReset) ? { resetsAt: DateTime.formatIso(dailyReset.value) } : {}),
      windowDurationMins: 24 * 60,
    },
    {
      id: "devin-weekly",
      kind: "weekly",
      label: "Weekly quota",
      usedPercent: clampPercent(100 - status.weeklyRemainingPercent),
      ...(Option.isSome(weeklyReset) ? { resetsAt: DateTime.formatIso(weeklyReset.value) } : {}),
      windowDurationMins: 7 * 24 * 60,
    },
  ];
}

export const readDevinUsageLimits = Effect.fn("readDevinUsageLimits")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return yield* Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const dataHome = environment.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
    const credentialsPath = path.join(dataHome, "devin", "credentials.toml");
    const credentialsText = yield* fileSystem
      .readFileString(credentialsPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    const credentials = credentialsText ? parseDevinCredentialsToml(credentialsText) : undefined;
    if (!credentials) {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }

    const client = yield* HttpClient.HttpClient;
    const platform = yield* HostProcess.Platform;
    const response = yield* client.execute(
      HttpClientRequest.post(
        `${credentials.apiServerUrl}/exa.seat_management_pb.SeatManagementService/GetUserStatus`,
      ).pipe(
        HttpClientRequest.bearerToken(credentials.apiKey),
        HttpClientRequest.setHeaders({
          "connect-protocol-version": "1",
          "user-agent": "t3-code-devin-usage",
        }),
        HttpClientRequest.bodyUint8Array(
          encodeDevinGetUserStatusRequest({ apiKey: credentials.apiKey, platform }),
          "application/proto",
        ),
      ),
    );
    const okResponse = yield* HttpClientResponse.filterStatusOk(response);
    const body = yield* okResponse.arrayBuffer;
    const status = decodeDevinGetUserStatusResponse(new Uint8Array(body));
    if (!status) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Devin returned an unrecognized usage-status response.",
      });
    }
    return makeUsageLimits({ checkedAt, windows: devinQuotaStatusToWindows(status) });
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Devin could not read usage limits.",
      }),
    ),
  );
});
