import { describe, expect, it } from "vitest";
import { latestAttemptIdsByRecipient } from "./comment-session-receipts";
import type { SessionMessageAttempt } from "@/fetchers/agent-session/session-messages";

function attempt(
  messageId: string,
  recipientSessionId: string,
): SessionMessageAttempt {
  return {
    messageId,
    commentId: "comment-1",
    recipientSessionId,
    attemptId: "initial",
    clientActionKey: null,
    resendActionKey: null,
    state: "expired",
    createdAt: "2026-12-12T00:00:00.000Z",
    claimedAt: null,
    enqueuedAt: null,
    expiresAt: "2026-12-13T00:00:00.000Z",
    recipientTitle: "",
    recipientHost: "",
    recipientCwd: "",
  } as SessionMessageAttempt;
}

describe("latestAttemptIdsByRecipient", () => {
  it("keeps only the newest attempt per recipient (oldest-first input)", () => {
    const ids = latestAttemptIdsByRecipient([
      attempt("a1", "s1"),
      attempt("a2", "s1"),
      attempt("b1", "s2"),
      attempt("a3", "s1"),
    ]);
    expect(ids).toEqual(new Set(["a3", "b1"]));
  });

  it("returns empty for no attempts", () => {
    expect(latestAttemptIdsByRecipient([])).toEqual(new Set());
  });
});
