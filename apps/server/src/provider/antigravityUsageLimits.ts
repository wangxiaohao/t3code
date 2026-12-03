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

const QuotaWindows = [
  { id: "gemini-5h", window: "5h", kind: "session", label: "Gemini 5h" },
  { id: "gemini-weekly", window: "weekly", kind: "weekly", label: "Gemini weekly" },
  { id: "3p-5h", window: "5h", kind: "session", label: "Claude/GPT 5h" },
  { id: "3p-weekly", window: "weekly", kind: "weekly", label: "Claude/GPT weekly" },
] as const;
const KnownBucketIds = QuotaWindows.map(({ id }) => id);
const ActiveBucket = Schema.Struct({
  id: Schema.Literals(KnownBucketIds),
  window: Schema.String,
  disabled: Schema.optionalKey(Schema.Literal(false)),
  remaining_fraction: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  reset_time: Schema.DateTimeUtcFromString,
});
const DisabledBucket = Schema.Struct({
  id: Schema.Literals(["3p-5h", "3p-weekly"]),
  disabled: Schema.Literal(true),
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
            buckets: Schema.Array(Schema.Union([ActiveBucket, DisabledBucket, OtherBucket])),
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
  const nativeModels = models.filter((model) => !model.isCustom);
  const geminiModelIds = nativeModels.flatMap((model) =>
    model.slug.startsWith("gemini-") ? [model.slug, ...(model.aliases ?? [])] : [],
  );
  const thirdPartyModelIds = nativeModels.flatMap((model) =>
    model.slug.startsWith("claude-") || model.slug.startsWith("gpt-")
      ? [model.slug, ...(model.aliases ?? [])]
      : [],
  );
  return {
    ...limits,
    windows: limits.windows.map((window) => ({
      ...window,
      modelIds: window.id.startsWith("3p-") ? thirdPartyModelIds : geminiModelIds,
    })),
  };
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
      const windows = QuotaWindows.flatMap(({ id, window, kind, label }) => {
        const bucket = buckets.find(
          (candidate) => candidate.id === id && candidate.window === window,
        );
        if (bucket === undefined) return [];
        return [
          {
            id,
            kind,
            label,
            windowDurationMins: window === "5h" ? 5 * 60 : 7 * 24 * 60,
            usedPercent: (1 - bucket.remaining_fraction) * 100,
            // The CLI uses the epoch when the window has not started.
            ...(DateTime.toEpochMillis(bucket.reset_time) === 0
              ? {}
              : { resetsAt: DateTime.formatIso(bucket.reset_time) }),
          },
        ];
      });
      if (
        !windows.some(({ id }) => id === "gemini-5h") ||
        !windows.some(({ id }) => id === "gemini-weekly")
      )
        return unavailable;
      return scopeAntigravityUsageLimits(makeUsageLimits({ checkedAt, windows }), input.models);
    }).pipe(
      Effect.scoped,
      Effect.timeout("25 seconds"),
      Effect.orElseSucceed(() => unavailable),
    );
  },
);
