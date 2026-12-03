import { client } from "@kaneo/libs";

export type CreateOwnerSubtaskInput = {
  parentTaskId: string;
  title: string;
  agentHidden: boolean;
  expectedParentContentRevision: number;
  clientActionKey: string;
};

export class CreateOwnerSubtaskError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "CreateOwnerSubtaskError";
  }
}

async function createOwnerSubtask(input: CreateOwnerSubtaskInput) {
  const response = await client.task[":id"].subtasks.$post({
    param: { id: input.parentTaskId },
    json: {
      title: input.title,
      agentHidden: input.agentHidden,
      expectedParentContentRevision: input.expectedParentContentRevision,
      clientActionKey: input.clientActionKey,
    },
  });

  if (!response.ok) {
    throw new CreateOwnerSubtaskError(await response.text(), response.status);
  }

  return response.json();
}

export default createOwnerSubtask;
