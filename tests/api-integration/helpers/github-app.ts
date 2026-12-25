import { desc, eq } from "drizzle-orm";
import { vi } from "vitest";
import db, { schema } from "../../../apps/api/src/database";
import * as githubApp from "../../../apps/api/src/plugins/github/utils/github-app";

type GithubReceiptMockOptions = {
  createPrFirstNumbers?: number[];
  unmergedPullNumbers?: number[];
  reportedNumberByPullNumber?: Record<number, number>;
  headShaByPullNumber?: Record<number, string>;
  repoFullNameByPullNumber?: Record<number, string>;
  mergeShaByPullNumber?: Record<number, string>;
  runIdByPullNumber?: Record<number, string>;
};

type GithubReceiptCall = {
  installationIds: number[];
  pullRequests: Array<{ owner: string; repo: string; pullNumber: number }>;
};

/** Test double at the existing GitHub App Octokit adapter boundary. */
export function mockGithubAppReceipts(
  options: GithubReceiptMockOptions = {},
): GithubReceiptCall {
  const lookupCount = new Map<number, number>();
  const calls: GithubReceiptCall = { installationIds: [], pullRequests: [] };
  vi.spyOn(githubApp, "getInstallationOctokit").mockImplementation(
    async (installationId) => {
      calls.installationIds.push(installationId);
      const mock = {
        rest: {
          pulls: {
            get: async ({
              owner,
              repo,
              pull_number: pullNumber,
            }: {
              owner: string;
              repo: string;
              pull_number: number;
            }) => {
              calls.pullRequests.push({ owner, repo, pullNumber });
              const count = (lookupCount.get(pullNumber) ?? 0) + 1;
              lookupCount.set(pullNumber, count);
              const createPrFirst =
                count === 1 &&
                options.createPrFirstNumbers?.includes(pullNumber) === true;
              const unmerged =
                options.unmergedPullNumbers?.includes(pullNumber) === true;
              const selectedRunId = options.runIdByPullNumber?.[pullNumber];
              const [run] = await db
                .select({ commitSha: schema.taskRunTable.commitSha })
                .from(schema.taskRunTable)
                .where(
                  selectedRunId
                    ? eq(schema.taskRunTable.id, selectedRunId)
                    : eq(schema.taskRunTable.state, "in_review"),
                )
                .orderBy(desc(schema.taskRunTable.createdAt))
                .limit(1);
              return {
                data: {
                  number:
                    options.reportedNumberByPullNumber?.[pullNumber] ??
                    pullNumber,
                  state: createPrFirst || unmerged ? "open" : "closed",
                  merged: !createPrFirst && !unmerged,
                  merge_commit_sha:
                    options.mergeShaByPullNumber?.[pullNumber] ??
                    "c".repeat(40),
                  head: {
                    sha:
                      options.headShaByPullNumber?.[pullNumber] ??
                      run?.commitSha ??
                      "b".repeat(40),
                  },
                  base: {
                    repo: {
                      full_name:
                        options.repoFullNameByPullNumber?.[pullNumber] ??
                        `${owner}/${repo}`,
                    },
                  },
                },
              };
            },
          },
        },
      };
      return mock as unknown as Awaited<
        ReturnType<typeof githubApp.getInstallationOctokit>
      >;
    },
  );
  return calls;
}
