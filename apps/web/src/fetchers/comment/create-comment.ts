import { client } from "@kaneo/libs";
import type { InferRequestType } from "hono/client";

export type CreateCommentRequest = InferRequestType<
  (typeof client)["activity"]["comment"]["$post"]
>["json"];

async function createComment({
  taskId,
  comment,
  agentHidden,
  clientActionKey,
  mentionSessionIds,
}: CreateCommentRequest) {
  const response = await client.activity.comment.$post({
    json: {
      taskId,
      comment,
      agentHidden,
      clientActionKey,
      ...(mentionSessionIds?.length ? { mentionSessionIds } : {}),
    },
  });

  if (!response.ok) {
    const error = new Error(await response.text()) as Error & { status: number };
    error.status = response.status;
    throw error;
  }

  const data = await response.json();

  return data;
}

export default createComment;
