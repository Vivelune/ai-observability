import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor } from "./cursor";

describe("keyset cursor codec", () => {
  it("round-trips startTime and traceId", () => {
    const input = {
      startTime: "2026-12-27T10:00:00.000Z",
      traceId: "11111111-1111-4111-8111-111111111111",
    };
    const encoded = encodeCursor(input);
    expect(decodeCursor(encoded)).toEqual(input);
  });

  it("rejects malformed cursors", () => {
    expect(() => decodeCursor("not-valid-base64!!!")).toThrow();
    expect(() => decodeCursor(Buffer.from("{}").toString("base64url"))).toThrow();
  });
});
