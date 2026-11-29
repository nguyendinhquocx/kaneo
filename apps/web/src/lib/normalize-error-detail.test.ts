import { describe, expect, it } from "vitest";
import { normalizeErrorDetail } from "./normalize-error-detail";

describe("normalizeErrorDetail", () => {
  it("passes plain-text reasons through untouched", () => {
    expect(
      normalizeErrorDetail(
        "Cannot change a task relation inside an active agent binding tree",
      ),
    ).toBe("Cannot change a task relation inside an active agent binding tree");
  });

  it("returns undefined for empty input", () => {
    expect(normalizeErrorDetail(undefined)).toBeUndefined();
    expect(normalizeErrorDetail("")).toBeUndefined();
  });

  it("unwraps JSON message bodies (the 500 fallback shape)", () => {
    expect(normalizeErrorDetail('{"message":"Internal Server Error"}')).toBe(
      "Internal Server Error",
    );
  });

  it("falls back to a string error field when message is empty", () => {
    expect(normalizeErrorDetail('{"message":"","error":"boom"}')).toBe("boom");
  });

  it("keeps the raw body when JSON fields are unusable", () => {
    const raw = '{"message":"","error":{"nested":true}}';
    expect(normalizeErrorDetail(raw)).toBe(raw);
    expect(normalizeErrorDetail('{"message":42}')).toBe('{"message":42}');
  });

  it("tolerates leading whitespace before JSON", () => {
    expect(normalizeErrorDetail('  {"message":"ok"}')).toBe("ok");
  });

  it("keeps malformed JSON as raw text", () => {
    expect(normalizeErrorDetail("{not json")).toBe("{not json");
  });

  it("caps by code points and appends an ellipsis", () => {
    const long = "x".repeat(301);
    const capped = normalizeErrorDetail(long);
    expect(capped?.length).toBe(301); // 300 chars + ellipsis
    expect(capped?.endsWith("…")).toBe(true);
    // 300 emoji would split a surrogate pair with naive slicing.
    const emoji = "🎯".repeat(301);
    const emojiCapped = normalizeErrorDetail(emoji, 10);
    expect(emojiCapped?.startsWith("🎯".repeat(10))).toBe(true);
    expect(emojiCapped).not.toContain("�");
  });
});
