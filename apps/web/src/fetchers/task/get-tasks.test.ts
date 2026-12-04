import { beforeEach, describe, expect, it, vi } from "vitest";

const { getTasksMock } = vi.hoisted(() => ({ getTasksMock: vi.fn() }));

vi.mock("@kaneo/libs", () => ({
  client: {
    task: {
      tasks: {
        ":projectId": { $get: getTasksMock },
      },
    },
  },
}));

import getTasks from "./get-tasks";

describe("getTasks agent assignment projection flag", () => {
  beforeEach(() => {
    getTasksMock.mockReset();
    getTasksMock.mockResolvedValue({
      ok: true,
      json: async () => ({ data: { id: "project-1" } }),
    });
  });

  it("requests the batch projection only when the board display toggle is on", async () => {
    await getTasks("project-1", true);

    expect(getTasksMock).toHaveBeenCalledWith({
      param: { projectId: "project-1" },
      query: { includeAgentAssignments: "true" },
    });
  });

  it("omits the flag entirely when the display toggle is off", async () => {
    await getTasks("project-1", false);

    expect(getTasksMock).toHaveBeenCalledWith({
      param: { projectId: "project-1" },
    });
  });
});
