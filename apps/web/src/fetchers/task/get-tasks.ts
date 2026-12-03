import { client } from "@kaneo/libs";

async function getTasks(projectId: string) {
  // SPEC-2026-12-04 T5: the human board/list always asks for the agent
  // assignment projection; visibility stays a pure display preference
  // (SPEC-2026-12-04 T6) so toggling never requires a refetch.
  const response = await client.task.tasks[":projectId"].$get({
    param: { projectId },
    query: { includeAgentAssignments: "true" },
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(error);
  }

  const json = await response.json();

  return json.data;
}

export default getTasks;
