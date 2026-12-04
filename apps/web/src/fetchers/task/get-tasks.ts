import { client } from "@kaneo/libs";

async function getTasks(projectId: string, includeAgentAssignments = false) {
  const options = {
    param: { projectId },
    ...(includeAgentAssignments
      ? { query: { includeAgentAssignments: "true" as const } }
      : {}),
  };
  const response = await client.task.tasks[":projectId"].$get(options);

  if (!response.ok) {
    const error = await response.text();
    throw new Error(error);
  }

  const json = await response.json();

  return json.data;
}

export default getTasks;
