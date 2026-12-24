// ApiError.code: only a refusal has a reason code; the stored row of a version conflict has its own `code` column.
import { describe, expect, it } from "vitest";
// @ts-expect-error plain browser module without types
import { ApiError } from "../public/js/api.js";

describe("ApiError.code", () => {
  it("is null for a stored row with a code", () => {
    for (const code of ["10.1", "WP3"]) expect(new ApiError(409, { current: { code, version: 2 } }).code).toBeNull();
  });

  it("is the reason of a refusal", () => {
    expect(new ApiError(409, { current: { code: "GATE_LOCKED", gates: [] } }).code).toBe("GATE_LOCKED");
  });

  it("is null without details", () => {
    expect(new ApiError(409, { current: null }).code).toBeNull();
    expect(new ApiError(500, null).code).toBeNull();
  });
});
