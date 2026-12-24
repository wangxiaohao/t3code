import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const ANTIGRAVITY = ProviderInstanceId.make("antigravity");
const insertText = (text: string) => cdp().send("Input.insertText", { text });

function installPlanEnvironment(threads: ReadonlyArray<FakeThread>) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  return installFakeEnvironment(threads, {
    acceptCommands: true,
    settings: { providerInstances: { [ANTIGRAVITY]: { driver: "antigravity", enabled: true } } },
    providers: [
      { ...CODEX_PROVIDER, showInteractionModeToggle: true },
      {
        ...CODEX_PROVIDER,
        instanceId: ANTIGRAVITY,
        driver: "antigravity",
        models: [{ slug: "gemini", name: "Gemini", isCustom: false, capabilities: null }],
        showInteractionModeToggle: false,
        slashCommands: [{ name: "plan", description: "Use Antigravity's plan mode" }],
      },
    ],
  });
}

it("switches Codex to Plan from the slash menu and back to default", async () => {
  const thread = threadWithHistory("codex-plan", 1);
  const other = threadWithHistory("codex-plan-other", 1);
  using _environment = installPlanEnvironment([thread, other]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await insertText("/pl");
  await page.getByText("/plan", { exact: true }).click();
  const plan = page.getByRole("button", { name: "Exit Plan mode" });
  await expect.element(plan).toBeVisible();
  expect(dispatchedCommands().filter(({ type }) => type === "message.dispatch")).toEqual([]);

  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
  await expect.element(plan).not.toBeInTheDocument();
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${thread.id}` });
  await expect.element(plan).toBeVisible();

  await editor.click();
  await insertText("Use /plan to plan the implementation");
  await userEvent.keyboard("{Enter}");
  const relevantCommands = () =>
    dispatchedCommands().filter(({ type }) =>
      ["thread.interaction-mode.set", "thread.runtime-mode.set", "message.dispatch"].includes(type),
    );
  const planCommands = [
    expect.objectContaining({ type: "thread.interaction-mode.set", interactionMode: "plan" }),
    expect.objectContaining({
      type: "message.dispatch",
      text: "Use /plan to plan the implementation",
    }),
  ];
  await vi.waitFor(() => expect(relevantCommands()).toEqual(planCommands));
  await expect.element(editor).toHaveTextContent("");
  await editor.click();
  await insertText("/default ");
  await userEvent.keyboard("{Enter}");
  await expect.element(plan).not.toBeInTheDocument();
  await editor.click();
  await insertText("/plan is part of this prompt");
  await page.getByRole("button", { name: "Submit message" }).click();
  await vi.waitFor(() =>
    expect(relevantCommands()).toEqual([
      ...planCommands,
      expect.objectContaining({ type: "thread.interaction-mode.set", interactionMode: "default" }),
      expect.objectContaining({
        type: "message.dispatch",
        text: "/plan is part of this prompt",
      }),
    ]),
  );
});

it("launches a new Codex thread in the interaction mode chosen in its draft", async () => {
  using _environment = installPlanEnvironment([]);
  const draftId = DraftId.make("draft-codex-plan");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("new-codex-plan"),
      envMode: "local",
    });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const launches: OrchestrationV2ThreadLaunchInput[] = [];
  using _launch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    (input: OrchestrationV2ThreadLaunchInput) => {
      launches.push(input);
      return Effect.fail(
        new OrchestrationV2ThreadLaunchError({
          commandId: input.commandId,
          projectId: input.projectId,
          message: "Launch refused",
        }),
      );
    },
  );
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await insertText("/plan ");
  await page.getByRole("button", { name: "Submit message" }).click();
  await expect.element(page.getByRole("button", { name: "Exit Plan mode" })).toBeVisible();
  await editor.click();
  await insertText("Plan a first turn");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(launches).toEqual([
      expect.objectContaining({
        interactionMode: "plan",
        runtimeMode: "full-access",
        initialMessage: expect.objectContaining({ text: "Plan a first turn" }),
      }),
    ]),
  );
  await expect.element(editor).toHaveTextContent("Plan a first turn");
});

it("keeps Antigravity's native /plan command when the provider has no interaction toggle", async () => {
  const thread = threadWithHistory("native-antigravity-plan", 1, {
    instanceId: ANTIGRAVITY,
    model: "gemini",
  });
  using _environment = installPlanEnvironment([thread]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await insertText("/pl");
  await page.getByText("/plan", { exact: true }).click();
  await expect.element(editor).toHaveTextContent("/plan");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", text: "/plan" }),
    ),
  );
  expect(
    dispatchedCommands().find(({ type }) => type === "thread.interaction-mode.set"),
  ).toBeUndefined();
});
