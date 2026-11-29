// Normalize a raw server error body into a human-toastable detail line.
// Hono HTTPException bodies are plain text, but the generic 500 fallback is
// JSON ({"message": "..."}). Prefer a non-empty `message`, fall back to a
// string-valued `error`, keep the raw body otherwise, and cap by code points
// so surrogate pairs never split mid-emoji.
export function normalizeErrorDetail(
  raw: string | undefined,
  cap = 300,
): string | undefined {
  if (!raw) return undefined;
  let detail = raw;
  if (detail.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(detail) as {
        message?: unknown;
        error?: unknown;
      };
      const message =
        typeof parsed.message === "string" ? parsed.message.trim() : "";
      const errorText =
        typeof parsed.error === "string" ? parsed.error.trim() : "";
      if (message) detail = message;
      else if (errorText) detail = errorText;
      // Neither field usable: keep the raw body (capped below).
    } catch {
      // Plain text or malformed JSON — keep raw.
    }
  }
  if (!detail) return undefined;
  const chars = Array.from(detail);
  return chars.length > cap ? `${chars.slice(0, cap).join("")}…` : detail;
}
