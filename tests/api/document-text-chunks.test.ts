import { describe, expect, it, vi } from "vitest";

vi.mock("../../apps/api/src/database", () => ({
  default: {},
  schema: {},
}));

import { chunkTextByUtf8Bytes } from "../../apps/api/src/document/controllers/document-controllers";
import { excerptUtf8ByBytes } from "../../apps/api/src/mcp/tools";

describe("chunkTextByUtf8Bytes (SPEC-2026-12-06 T2)", () => {
  it("walks Vietnamese + emoji content with no skipped or duplicated bytes", () => {
    const content = `${"Tài liệu tiếng Việt có dấu và emoji 😀🎉. ".repeat(40)}kết thúc`;
    const maxBytes = 64;
    let offset = 0;
    let assembled = "";
    let guard = 0;
    while (guard < 10_000) {
      guard += 1;
      const page = chunkTextByUtf8Bytes(content, offset, maxBytes);
      assembled += page.chunk;
      expect(Buffer.byteLength(page.chunk, "utf8")).toBeLessThanOrEqual(
        maxBytes + 3,
      );
      offset = page.nextOffset;
      if (!page.truncated) break;
    }
    expect(assembled).toBe(content);
    expect(offset).toBe(Buffer.byteLength(content, "utf8"));
  });

  it("rejects offsets that are negative, beyond the end, or mid-code-point", () => {
    const content = "a😀b"; // bytes: 61 F0 9F 98 80 62
    expect(() => chunkTextByUtf8Bytes(content, -1, 10)).toThrow();
    expect(() => chunkTextByUtf8Bytes(content, 99, 10)).toThrow();
    expect(() => chunkTextByUtf8Bytes(content, 2, 10)).toThrow();
    expect(() => chunkTextByUtf8Bytes(content, 3, 10)).toThrow();
    // Boundary offsets are accepted.
    expect(chunkTextByUtf8Bytes(content, 1, 10).chunk).toBe("😀b");
    expect(chunkTextByUtf8Bytes(content, 5, 10).chunk).toBe("b");
  });

  it("reports totalBytes and the final-page flag exactly", () => {
    const page = chunkTextByUtf8Bytes("hello", 0, 1024);
    expect(page).toEqual({
      chunk: "hello",
      nextOffset: 5,
      truncated: false,
      totalBytes: 5,
    });
    const empty = chunkTextByUtf8Bytes("hello", 5, 1024);
    expect(empty.chunk).toBe("");
    expect(empty.truncated).toBe(false);
  });
});

describe("excerptUtf8ByBytes (SPEC-2026-12-06 T3)", () => {
  it("keeps short text intact and truncates long text within the byte cap", () => {
    expect(excerptUtf8ByBytes("ngắn", 512)).toEqual({
      text: "ngắn",
      truncated: false,
    });
    const long = "😀".repeat(200); // 800 bytes
    const excerpt = excerptUtf8ByBytes(long, 512);
    expect(excerpt.truncated).toBe(true);
    expect(Buffer.byteLength(excerpt.text, "utf8")).toBeLessThanOrEqual(512);
    expect(excerpt.text.endsWith("…")).toBe(true);
    expect(long.startsWith(excerpt.text.slice(0, -1))).toBe(true);
  });
});
