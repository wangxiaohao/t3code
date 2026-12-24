import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  IssueTrackerKind,
  type ThreadIssueLink,
  type ThreadIssueScanCandidate,
} from "@t3tools/contracts/issue";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as IssueService from "./IssueService.ts";
import * as ThreadIssueScanService from "./ThreadIssueScanService.ts";

const threadId = ThreadId.make("thread-issue-scan");
const shell = { ...liveThreadShell(threadId), branch: "fix/42-sidebar" };
const candidate: ThreadIssueScanCandidate = {
  tracker: IssueTrackerKind.make("gitlab"),
  host: "gitlab.com",
  scope: "acme/web",
  key: "42",
  projectId: shell.projectId,
  url: "https://gitlab.com/acme/web/-/issues/42",
  displayKey: "#42",
  title: "Sidebar",
};
const forkCandidate = {
  ...candidate,
  scope: "alice/web",
  url: "https://gitlab.com/alice/web/-/issues/42",
};
const linkedAt = "2026-11-01T00:00:00Z";
const existing: ThreadIssueLink = { ...candidate, source: "agent", linkedAt };
const hit = () => Effect.succeed({ candidates: [candidate], searchedKeys: ["#42"] });

function setup(
  thread: OrchestrationV2ThreadShell | null,
  resolve: IssueService.IssueService["Service"]["resolveBranchIssues"],
) {
  let current = thread;
  const dispatches: Array<Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0]> = [];
  const scans: Array<{ projectId: string; branch: string }> = [];
  const layer = ThreadIssueScanService.layer.pipe(
    Layer.provide(ThreadIssueService.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadShell: (id) => Effect.sync(() => (id === threadId ? current : null)),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatches.push(command);
              if (command.type !== "thread.issue.link" || current === null) {
                throw new Error("Unexpected issue command");
              }
              const {
                type: _type,
                commandId: _commandId,
                threadId: _threadId,
                ...fields
              } = command;
              current = {
                ...current,
                issues: [...(current.issues ?? []), { ...fields, linkedAt }],
              };
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(IssueService.IssueService)({
          resolveBranchIssues: (input) =>
            Effect.sync(() => scans.push(input)).pipe(Effect.andThen(() => resolve(input))),
        }),
        SqlitePersistence.layerMemory,
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(7)),
        ),
      ),
    ),
  );
  return {
    dispatches,
    scans,
    service: ThreadIssueScanService.ThreadIssueScanService.pipe(Effect.provide(layer)),
  };
}

describe("ThreadIssueScanService.scanThread", () => {
  it.effect("reports a missing branch without looking up a tracker", () =>
    Effect.gen(function* () {
      const { service, scans, dispatches } = setup({ ...shell, branch: null }, hit);
      expect(yield* (yield* service).scanThread(threadId)).toEqual({
        status: "no-match",
        reason: "no-branch",
        branch: null,
        searchedKeys: [],
      });
      expect(scans).toEqual([]);
      expect(dispatches).toEqual([]);
    }),
  );

  it.effect.each([
    { reason: "no-reference", branch: "main", searchedKeys: [] },
    { reason: "not-found", branch: shell.branch, searchedKeys: ["#42"] },
  ])("reports $reason without dispatching a link", ({ reason, branch, searchedKeys }) =>
    Effect.gen(function* () {
      const { service, scans, dispatches } = setup({ ...shell, branch }, () =>
        Effect.succeed({ candidates: [], searchedKeys }),
      );
      expect(yield* (yield* service).scanThread(threadId)).toEqual({
        status: "no-match",
        reason,
        branch,
        searchedKeys,
      });
      expect(scans).toEqual([{ projectId: shell.projectId, branch }]);
      expect(dispatches).toEqual([]);
    }),
  );

  it.effect(
    "dispatches a manual link through ThreadIssueService and reads the persisted metadata",
    () =>
      Effect.gen(function* () {
        const { service, scans, dispatches } = setup(shell, hit);
        const scan = yield* service;
        expect(yield* scan.scanThread(threadId)).toEqual({
          status: "linked",
          issue: { ...candidate, linkedAt, source: "manual" },
          alreadyLinked: false,
        });
        expect(yield* scan.scanThread(threadId)).toMatchObject({
          status: "linked",
          alreadyLinked: true,
        });
        expect(scans).toEqual([
          { projectId: shell.projectId, branch: shell.branch },
          { projectId: shell.projectId, branch: shell.branch },
        ]);
        expect(dispatches).toEqual([
          expect.objectContaining({
            ...candidate,
            type: "thread.issue.link",
            threadId,
            source: "manual",
          }),
        ]);
      }),
  );

  it.effect.each([
    {
      links: [],
      result: {
        status: "candidates",
        branch: shell.branch,
        candidates: [candidate, forkCandidate],
      },
    },
    {
      links: [existing],
      result: { status: "candidates", branch: shell.branch, candidates: [forkCandidate] },
    },
    {
      links: [existing, { ...forkCandidate, source: "agent" as const, linkedAt }],
      result: { status: "linked", alreadyLinked: true, issue: existing },
    },
  ])("leaves multiple verified matches to the user with $links", ({ links, result }) =>
    Effect.gen(function* () {
      const { service, dispatches } = setup({ ...shell, issues: links }, () =>
        Effect.succeed({ candidates: [candidate, forkCandidate], searchedKeys: ["#42"] }),
      );
      expect(yield* (yield* service).scanThread(threadId)).toEqual(result);
      expect(dispatches).toEqual([]);
    }),
  );

  it.effect("propagates a failed candidate lookup without dispatching a link", () =>
    Effect.gen(function* () {
      const error = new IssueOperationError({
        operation: "resolveBranchIssues",
        reason: "rate-limited",
        detail: "Tracker rate limited.",
      });
      const { service, dispatches } = setup(shell, () => Effect.fail(error));
      expect(yield* (yield* service).scanThread(threadId).pipe(Effect.flip)).toBe(error);
      expect(dispatches).toEqual([]);
    }),
  );

  it.effect("rejects a missing thread before reaching the tracker", () =>
    Effect.gen(function* () {
      const { service, scans, dispatches } = setup(null, hit);
      expect(yield* (yield* service).scanThread(threadId).pipe(Effect.flip)).toMatchObject({
        _tag: "IssueOperationError",
        reason: "not-found",
      });
      expect(scans).toEqual([]);
      expect(dispatches).toEqual([]);
    }),
  );
});
