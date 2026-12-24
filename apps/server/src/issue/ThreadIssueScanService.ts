import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  threadIssueKeysEqual,
  type IssueError,
  type ThreadIssueScanResult,
} from "@t3tools/contracts/issue";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as IssueService from "./IssueService.ts";

export class ThreadIssueScanService extends Context.Service<
  ThreadIssueScanService,
  {
    readonly scanThread: (threadId: ThreadId) => Effect.Effect<ThreadIssueScanResult, IssueError>;
  }
>()("t3/issue/ThreadIssueScanService") {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const issues = yield* IssueService.IssueService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;

  const readThread = (threadId: ThreadId) =>
    orchestrator.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new IssueOperationError({
            operation: "scanThread",
            detail: "The thread could not be read.",
            cause,
          }),
      ),
    );

  const scanThread = Effect.fn("ThreadIssueScanService.scanThread")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<ThreadIssueScanResult, IssueError> {
    const thread = yield* readThread(threadId);
    if (thread === null || thread.deletedAt !== null) {
      return yield* new IssueOperationError({
        operation: "scanThread",
        reason: "not-found",
        detail: "Thread not found.",
      });
    }

    const branch = thread.branch?.trim();
    if (!branch) {
      return { status: "no-match", reason: "no-branch", branch: null, searchedKeys: [] };
    }

    const { candidates, searchedKeys } = yield* issues.resolveBranchIssues({
      projectId: thread.projectId,
      branch,
    });
    if (candidates.length === 0) {
      return {
        status: "no-match",
        reason: searchedKeys.length === 0 ? "no-reference" : "not-found",
        branch,
        searchedKeys,
      };
    }

    const existing = thread.issues ?? [];
    if (candidates.length > 1) {
      const remaining = candidates.filter(
        (candidate) => !existing.some((issue) => threadIssueKeysEqual(issue, candidate)),
      );
      if (remaining.length > 0) return { status: "candidates", branch, candidates: remaining };
      const issue = existing.find((link) =>
        candidates.some((candidate) => threadIssueKeysEqual(link, candidate)),
      )!;
      return { status: "linked", issue, alreadyLinked: true };
    }

    const { displayKey, title, url, ...ref } = candidates[0]!;
    const linked = existing.find((issue) => threadIssueKeysEqual(issue, ref));
    if (linked !== undefined) return { status: "linked", issue: linked, alreadyLinked: true };

    const { alreadyLinked } = yield* threadIssues
      .link({
        threadId,
        ref,
        displayKey,
        title,
        url,
        source: "manual",
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new IssueOperationError({
              operation: "scanThread",
              detail: "The issue could not be linked to the thread.",
              cause,
            }),
        ),
      );
    const updated = yield* readThread(threadId);
    const issue = updated?.issues?.find((link) => threadIssueKeysEqual(link, ref));
    if (issue === undefined) {
      return yield* new IssueOperationError({
        operation: "scanThread",
        detail: "The issue link could not be read after linking.",
      });
    }
    return { status: "linked", issue, alreadyLinked };
  });

  return ThreadIssueScanService.of({ scanThread });
});

export const layer = Layer.effect(ThreadIssueScanService, make);
