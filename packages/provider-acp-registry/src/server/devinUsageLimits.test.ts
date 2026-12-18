import { describe, expect, it } from "vite-plus/test";

import {
  decodeDevinGetUserStatusResponse,
  decodeProtoFields,
  devinQuotaStatusToWindows,
  encodeDevinGetUserStatusRequest,
  parseDevinCredentialsToml,
} from "./devinUsageLimits.ts";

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

function field(number: number, wireType: number, value: Uint8Array | number): Uint8Array {
  if (wireType === 2 && value instanceof Uint8Array) {
    return concat([varint((number << 3) | 2), varint(value.length), value]);
  }
  if (wireType === 0 && typeof value === "number") {
    return concat([varint(number << 3), varint(value)]);
  }
  if (wireType === 1 && typeof value === "number") {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setFloat64(0, value, true);
    return concat([varint((number << 3) | 1), bytes]);
  }
  throw new Error("unsupported test field");
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function rawVarintField(number: number, bytes: ReadonlyArray<number>): Uint8Array {
  return concat([varint(number << 3), Uint8Array.from(bytes)]);
}

describe("devinUsageLimits", () => {
  it("parses the CLI credentials file", () => {
    expect(
      parseDevinCredentialsToml(`
api_server_url = "https://server.example.com/"
windsurf_api_key = 'devin-session-token$secret'
`),
    ).toEqual({
      apiKey: "devin-session-token$secret",
      apiServerUrl: "https://server.example.com",
    });
  });

  it("encodes the Connect protobuf request shape used by the Devin CLI", () => {
    const request = encodeDevinGetUserStatusRequest({ apiKey: "token", platform: "darwin" });
    const outer = decodeProtoFields(request);
    const metadata = outer[0]?.value instanceof Uint8Array ? decodeProtoFields(outer[0].value) : [];
    expect(outer[0]?.number).toBe(1);
    expect(metadata.slice(0, 5).map((entry) => entry.number)).toEqual([1, 2, 3, 4, 5]);
    expect(metadata.find((entry) => entry.number === 3)?.value).toEqual(text("token"));
  });

  it("decodes daily and weekly quota fields and converts remaining to used", () => {
    const planStatus = concat([
      field(14, 0, 90),
      field(15, 0, 21),
      field(17, 0, 1_797_595_200),
      field(18, 0, 1_797_681_600),
    ]);
    const userStatus = field(13, 2, planStatus);
    const response = field(1, 2, userStatus);

    const decoded = decodeDevinGetUserStatusResponse(response);
    expect(decoded).toEqual({
      dailyRemainingPercent: 90,
      weeklyRemainingPercent: 21,
      dailyResetAtUnix: 1_797_595_200,
      weeklyResetAtUnix: 1_797_681_600,
    });
    expect(decoded ? devinQuotaStatusToWindows(decoded) : []).toEqual([
      {
        id: "devin-daily",
        kind: "session",
        label: "Daily quota",
        usedPercent: 10,
        resetsAt: "2026-12-18T12:00:00.000Z",
        windowDurationMins: 1440,
      },
      {
        id: "devin-weekly",
        kind: "weekly",
        label: "Weekly quota",
        usedPercent: 79,
        resetsAt: "2026-12-19T12:00:00.000Z",
        windowDurationMins: 10080,
      },
    ]);
  });

  it("treats omitted zero-valued quota fields as fully used", () => {
    const planStatus = concat([
      field(14, 0, 47),
      field(17, 0, 1_797_667_200),
      field(18, 0, 1_797_753_600),
    ]);
    const response = field(1, 2, field(13, 2, planStatus));

    expect(decodeDevinGetUserStatusResponse(response)).toEqual({
      dailyRemainingPercent: 47,
      weeklyRemainingPercent: 0,
      dailyResetAtUnix: 1_797_667_200,
      weeklyResetAtUnix: 1_797_753_600,
    });
  });

  it("rejects a plan status without any quota fields", () => {
    const response = field(1, 2, field(13, 2, field(1, 0, 16)));
    expect(decodeDevinGetUserStatusResponse(response)).toBeUndefined();
  });

  it("skips oversized varint fields before reading quota resets", () => {
    const planStatus = concat([
      field(14, 0, 47),
      rawVarintField(16, [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]),
      field(17, 0, 1_797_667_200),
      field(18, 0, 1_797_753_600),
    ]);
    const response = field(1, 2, field(13, 2, planStatus));

    expect(decodeDevinGetUserStatusResponse(response)).toEqual({
      dailyRemainingPercent: 47,
      weeklyRemainingPercent: 0,
      dailyResetAtUnix: 1_797_667_200,
      weeklyResetAtUnix: 1_797_753_600,
    });
  });
});
