import { expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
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
    { slug: "gpt-oss-test", name: "GPT", isCustom: false, capabilities },
    { slug: "other-test", name: "Other", isCustom: false, capabilities },
    { slug: "claude-custom", name: "Custom Claude", isCustom: true, capabilities },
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

function processWithQuota(buckets: readonly unknown[], turns = 0, tokens = 0) {
  const output = JSON.stringify({
    status: "SUCCESS",
    num_turns: turns,
    usage: { total_tokens: tokens },
    command: { name: "usage", data: { groups: [{ buckets }] } },
  });
  return ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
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

it.effect("keeps Gemini quota when third-party buckets are missing or disabled", () =>
  Effect.gen(function* () {
    const result = yield* readAntigravityUsageLimits(input).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        processWithQuota([
          weekly,
          { id: "3p-weekly", disabled: true, remaining_amount: 0 },
          { ...weekly, id: "3p-weekly", disabled: true },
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

const thirdPartyFiveHour = {
  id: "3p-5h",
  window: "5h",
  remaining_fraction: 1,
  reset_time: "1970-01-01T00:00:00Z",
};
const thirdPartyWeekly = {
  id: "3p-weekly",
  window: "weekly",
  remaining_fraction: 0.6045552492141724,
  reset_time: "2026-12-04T09:25:56Z",
};

it.effect("reads Claude/GPT quota and omits the reset time before a window starts", () =>
  Effect.gen(function* () {
    const result = yield* readAntigravityUsageLimits(input).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        processWithQuota([weekly, fiveHour, thirdPartyWeekly, thirdPartyFiveHour]),
      ),
    );
    expect(result.windows).toHaveLength(4);
    const session = result.windows.find((window) => window.id === "3p-5h");
    expect(session).toMatchObject({
      kind: "session",
      label: "Claude/GPT 5h",
      usedPercent: 0,
      modelIds: ["claude-test", "gpt-oss-test"],
    });
    expect(session).not.toHaveProperty("resetsAt");
    const weeklyWindow = result.windows.find((window) => window.id === "3p-weekly");
    expect(weeklyWindow).toMatchObject({
      kind: "weekly",
      label: "Claude/GPT weekly",
      resetsAt: "2026-12-04T09:25:56.000Z",
      modelIds: ["claude-test", "gpt-oss-test"],
    });
    expect(weeklyWindow?.usedPercent).toBeCloseTo(39.54447507858276);
  }),
);

it.effect("only applies exhausted quota to native models and their aliases", () =>
  Effect.gen(function* () {
    const result = yield* readAntigravityUsageLimits({
      ...input,
      models: input.models.map(({ aliases: _, ...model }) =>
        model.slug === "claude-test"
          ? { ...model, aliases: [ANTIGRAVITY_DEFAULT_MODEL, "claude"] }
          : model,
      ),
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        processWithQuota([weekly, fiveHour, { ...thirdPartyWeekly, remaining_fraction: 0 }]),
      ),
    );
    const now = Date.parse("2026-12-02T07:01:00Z");
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: input.version,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: result.checkedAt,
      models: input.models,
      slashCommands: [],
      skills: [],
      usageLimits: result,
    };
    expect(exhaustedUsageWindow(provider, now, ANTIGRAVITY_DEFAULT_MODEL)?.id).toBe("3p-weekly");
    expect(exhaustedUsageWindow(provider, now, "claude")?.id).toBe("3p-weekly");
    expect(exhaustedUsageWindow(provider, now, "gpt-oss-test")?.id).toBe("3p-weekly");
    expect(exhaustedUsageWindow(provider, now, "gemini-test")?.id).toBe("gemini-5h");
    for (const model of ["gemini-custom", "claude-custom", "other-test"]) {
      expect(exhaustedUsageWindow(provider, now, model)).toBeUndefined();
    }
  }),
);

it.effect("rejects incomplete or malformed quota and responses that consumed turns or tokens", () =>
  Effect.gen(function* () {
    for (const spawner of [
      processWithQuota([fiveHour]),
      processWithQuota([fiveHour, weekly], 1),
      processWithQuota([fiveHour, weekly], 0, 1),
      processWithQuota([fiveHour, weekly, { ...thirdPartyWeekly, remaining_fraction: 2 }]),
    ]) {
      const result = yield* readAntigravityUsageLimits(input).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      expect(result).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
    }
  }),
);
