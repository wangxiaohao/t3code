import type { ServerProviderModel, ServerProviderUsageLimits } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const KnownBucketIds = ["gemini-5h", "gemini-weekly"] as const;
const GeminiBucket = Schema.Struct({
  id: Schema.Literals(KnownBucketIds),
  window: Schema.String,
  remaining_fraction: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  reset_time: Schema.DateTimeUtcFromString,
});
const OtherBucket = Schema.Struct({
  id: Schema.String.check(Schema.makeFilter((id) => !KnownBucketIds.some((known) => known === id))),
});

const QuotaResponse = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.Literal("SUCCESS"),
    num_turns: Schema.Literal(0),
    usage: Schema.Struct({ total_tokens: Schema.Literal(0) }),
    command: Schema.Struct({
      name: Schema.Literal("usage"),
      data: Schema.Struct({
        groups: Schema.Array(
          Schema.Struct({
            buckets: Schema.Array(Schema.Union([GeminiBucket, OtherBucket])),
          }),
        ),
      }),
    }),
  }),
);
const decodeQuotaResponse = Schema.decodeUnknownEffect(QuotaResponse);

export function scopeAntigravityUsageLimits(
  limits: ServerProviderUsageLimits,
  models: ReadonlyArray<ServerProviderModel>,
): ServerProviderUsageLimits {
  const modelIds = models.flatMap((model) =>
    !model.isCustom && model.slug.startsWith("gemini-")
      ? [model.slug, ...(model.aliases ?? [])]
      : [],
  );
  return { ...limits, windows: limits.windows.map((window) => ({ ...window, modelIds })) };
}

export const readAntigravityUsageLimits = Effect.fn("readAntigravityUsageLimits")(
  function* (input: {
    readonly executable: string;
    readonly version: string | null;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly models: ReadonlyArray<ServerProviderModel>;
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const unavailable = makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
    return yield* Effect.gen(function* () {
      const commandOptions = {
        cwd: input.cwd,
        env: { ...input.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
        extendEnv: false,
        stdin: "ignore",
      } as const;
      const version =
        input.version ??
        (yield* spawner
          .string(ChildProcess.make(input.executable, ["--version"], commandOptions))
          .pipe(Effect.timeout("5 seconds")));
      // Print-mode /usage was verified on 1.5.18. Do not send it as a prompt to older or unknown CLIs.
      if (!parseSemver(version) || compareSemverVersions(version, "1.5.18") < 0) {
        return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
      }
      const child = yield* spawner.spawn(
        ChildProcess.make(
          input.executable,
          [
            "--print",
            "/usage",
            "--output-format",
            "json",
            "--print-timeout",
            "15s",
            "--settings",
            '{"disableSlashCommands":false,"modelProvider":""}',
          ],
          commandOptions,
        ),
      );
      const [stdout, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }),
          child.exitCode,
          Stream.runDrain(child.stderr),
        ],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0 || stdout.truncated || stdout.invalidUtf8) return unavailable;
      const payload = yield* decodeQuotaResponse(stdout.text);
      const buckets = payload.command.data.groups
        .flatMap((group) => group.buckets)
        .filter((bucket) => "remaining_fraction" in bucket);
      const fiveHour = buckets.find(
        (bucket) => bucket.id === "gemini-5h" && bucket.window === "5h",
      );
      const weekly = buckets.find(
        (bucket) => bucket.id === "gemini-weekly" && bucket.window === "weekly",
      );
      if (fiveHour === undefined || weekly === undefined) return unavailable;
      return scopeAntigravityUsageLimits(
        makeUsageLimits({
          checkedAt,
          windows: [
            {
              id: fiveHour.id,
              kind: "session",
              label: "Gemini 5h",
              windowDurationMins: 5 * 60,
              usedPercent: (1 - fiveHour.remaining_fraction) * 100,
              resetsAt: DateTime.formatIso(fiveHour.reset_time),
            },
            {
              id: weekly.id,
              kind: "weekly",
              label: "Gemini weekly",
              windowDurationMins: 7 * 24 * 60,
              usedPercent: (1 - weekly.remaining_fraction) * 100,
              resetsAt: DateTime.formatIso(weekly.reset_time),
            },
          ],
        }),
        input.models,
      );
    }).pipe(
      Effect.scoped,
      Effect.timeout("25 seconds"),
      Effect.orElseSucceed(() => unavailable),
    );
  },
);
