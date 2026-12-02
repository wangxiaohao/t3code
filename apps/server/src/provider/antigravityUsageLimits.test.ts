import { expect, it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readAntigravityUsageLimits } from "./antigravityUsageLimits.ts";

const capabilities = createModelCapabilities({ optionDescriptors: [] });
const input = {
  executable: "agy",
  version: "1.5.21",
  cwd: "/tmp",
  env: {},
  models: [
    {
      slug: "gemini-test",
      name: "Gemini",
      isCustom: false,
      aliases: [ANTIGRAVITY_DEFAULT_MODEL],
      capabilities,
    },
    { slug: "claude-test", name: "Claude", isCustom: false, capabilities },
    { slug: "gemini-custom", name: "Custom model", isCustom: true, capabilities },
  ],
};
const fiveHour = {
  id: "gemini-5h",
  window: "5h",
  remaining_fraction: 0,
  reset_time: "2026-12-02T07:04:09Z",
};
const weekly = {
  id: "gemini-weekly",
  window: "weekly",
  remaining_fraction: 1,
  reset_time: "2026-12-08T06:04:06Z",
};

function processWithQuota(buckets: readonly unknown[], turns = 0) {
  const output = JSON.stringify({
    status: "SUCCESS",
    num_turns: turns,
    usage: { total_tokens: 0 },
    command: { name: "usage", data: { groups: [{ buckets }] } },
  });
  return ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(output)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );
}

it.effect(
  "reads only Gemini quota and scopes exhaustion to the provider's Gemini models and aliases",
  () =>
    Effect.gen(function* () {
      const result = yield* readAntigravityUsageLimits(input).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          processWithQuota([
            weekly,
            { id: "3p-weekly", disabled: true, remaining_amount: 0 },
            fiveHour,
          ]),
        ),
      );
      expect(result.windows).toMatchObject([
        {
          id: "gemini-5h",
          kind: "session",
          usedPercent: 100,
          resetsAt: "2026-12-02T07:04:09.000Z",
          modelIds: ["gemini-test", ANTIGRAVITY_DEFAULT_MODEL],
        },
        {
          id: "gemini-weekly",
          kind: "weekly",
          usedPercent: 0,
          resetsAt: "2026-12-08T06:04:06.000Z",
          modelIds: ["gemini-test", ANTIGRAVITY_DEFAULT_MODEL],
        },
      ]);
    }),
);

it.effect("fails the probe when a Gemini window is absent or a model turn was recorded", () =>
  Effect.gen(function* () {
    for (const spawner of [processWithQuota([fiveHour]), processWithQuota([fiveHour, weekly], 1)]) {
      const result = yield* readAntigravityUsageLimits(input).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      expect(result).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
    }
  }),
);
