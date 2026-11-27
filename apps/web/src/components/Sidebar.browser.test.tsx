import appCss from "../index.css?inline";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  IssueOperationError,
  IssueTrackerKind,
  type LocalApi,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
  type ExecutionEnvironmentCapabilities,
  type ThreadIssueLink,
  type ThreadIssueScanResult,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { readBrowserClientSettings } from "../clientPersistenceStorage";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useServerConfigs, useQuietThreadShells } from "../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import * as atomCommands from "../state/use-atom-command";
import { issueEnvironment } from "../state/issues";
import { threadEnvironment } from "../state/threads";
import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { LabsSettingsPanel } from "./settings/LabsSettingsPanel";
import { SettingsScopeProvider } from "./settings/SettingsScopeContext";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import { Sidebar as SidebarFrame, SidebarProvider } from "./ui/sidebar";
import { toastManager } from "./ui/toast";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../state/use-atom-command", async (original) => {
  const actual = await original<typeof atomCommands>();
  return { useAtomCommand: vi.fn(actual.useAtomCommand) };
});
vi.mock("../localApi", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project folder new thread", () => {
  it("starts in the copy of the viewed thread, as the new-thread shortcut does", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/demo-repo.git",
      },
      displayName: "acme/demo-repo",
    };
    const primaryCopy = { ...project("demo-primary"), repositoryIdentity };
    const dev1Copy = {
      ...project("demo-dev1"),
      environmentId: dev1,
      repositoryIdentity,
    };
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    vi.mocked(useProjects).mockReturnValue([primaryCopy, dev1Copy]);
    const dev1Thread = makeThreadFixture({
      environmentId: dev1,
      id: ThreadId.make("dev1-thread"),
      projectId: dev1Copy.id,
      title: "dev1 work",
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([dev1Thread]);
    const threadRef = scopeThreadRef(dev1, dev1Thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const dev1ProjectRef = scopeProjectRef(dev1, dev1Copy.id);
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: dev1Thread,
      defaultProjectRef: dev1ProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "New thread in acme/demo-repo" }));

    expect(startThread).toHaveBeenCalledExactlyOnceWith(dev1ProjectRef);
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

it("shows the thread branch and machine in flat cards and folders according to independent Labs preferences", async () => {
  using stack = new DisposableStack();
  const previousSettings = getClientSettings();
  const storageKey = "t3code:client-settings:v1";
  const previousStorage = localStorage.getItem(storageKey);
  stack.defer(() => {
    __setClientSettingsForTests(previousSettings);
    if (previousStorage === null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, previousStorage);
  });
  localStorage.setItem(storageKey, "{}");
  __setClientSettingsForTests(readBrowserClientSettings()!);
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());

  const web = project("web");
  const remote = { ...project("remote"), environmentId: EnvironmentId.make("unlabeled") };
  const threads = [
    { ...threadShell(web.id, 0), branch: "fix/sidebar-branch" },
    { ...threadShell(web.id, 1), branch: null },
    { ...threadShell(remote.id, 2), environmentId: remote.environmentId, branch: "main" },
    { ...threadShell(web.id, 3), branch: "fix/pinned", pinnedAt: "2026-01-02T00:00:00.000Z" },
  ];
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([web.environmentId, remote.environmentId]);
  vi.mocked(useProjects).mockReturnValue([web, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: web.environmentId, label: "Example Mac" },
  ]);
  vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
    threadId === threads[1]!.id ? ["running-terminal"] : [],
  );
  stack.defer(() => {
    vi.mocked(useConnectedEnvironmentIds).mockRestore();
    vi.mocked(useProjects).mockRestore();
    vi.mocked(useQuietThreadShells).mockRestore();
    vi.mocked(useEnvironmentIdentities).mockRestore();
    vi.mocked(useThreadRunningTerminalIds).mockRestore();
  });
  await using screen = await render(
    <SidebarProvider>
      <SidebarFrame collapsible="none" className="shrink-0">
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarFrame>
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <LabsSettingsPanel />
      </SettingsScopeProvider>
    </SidebarProvider>,
    { router: "/settings/labs" },
  );

  const branchSwitch = screen.getByRole("switch", { name: "Show branch name" });
  const machineSwitch = screen.getByRole("switch", { name: "Show machine name" });
  const card = (index: number) =>
    screen.getByText(`Thread ${index}`, { exact: true }).first().element().closest("li")!;
  await expect.element(branchSwitch).toBeChecked();
  await expect.element(machineSwitch).not.toBeChecked();
  expect(card(0).textContent).toContain("fix/sidebar-branch");
  expect(card(0).textContent).not.toContain("Example Mac");
  expect(card(1).textContent).not.toMatch(/Example Mac|fix\/sidebar-branch/);
  const height = card(0).getBoundingClientRect().height;
  const badge = screen.getByTestId("sidebar-terminal-status-thread-1");
  await expect.element(badge).toBeVisible();
  const badgeLeft =
    badge.element().getBoundingClientRect().left - card(1).getBoundingClientRect().left;

  await userEvent.click(machineSwitch);
  await vi.waitFor(() => {
    expect(card(0).textContent).toMatch(/fix\/sidebar-branch.*Example Mac/);
    expect(card(1).textContent).toContain("Example Mac");
    expect(card(2).textContent).toContain("main");
    expect(card(2).textContent).not.toContain("Example Mac");
    expect(readBrowserClientSettings()).toMatchObject({
      sidebarShowBranchName: true,
      sidebarShowMachineName: true,
    });
  });

  await userEvent.click(branchSwitch);
  await vi.waitFor(() => {
    expect(card(0).textContent).toContain("Example Mac");
    expect(card(0).textContent).not.toContain("fix/sidebar-branch");
    expect(card(2).textContent).not.toMatch(/Example Mac|main/);
    expect(readBrowserClientSettings()).toMatchObject({
      sidebarShowBranchName: false,
      sidebarShowMachineName: true,
    });
  });

  await userEvent.click(machineSwitch);
  await vi.waitFor(() => {
    expect(card(0).textContent).not.toMatch(/Example Mac|fix\/sidebar-branch/);
    expect(card(0).getBoundingClientRect().height).toBe(height);
    expect(
      badge.element().getBoundingClientRect().left - card(1).getBoundingClientRect().left,
    ).toBe(badgeLeft);
    expect(readBrowserClientSettings()).toMatchObject({
      sidebarShowBranchName: false,
      sidebarShowMachineName: false,
    });
  });

  const groupSwitch = screen.getByRole("switch", { name: "Boring sidebar (group by project)" });
  const multilineSwitch = screen.getByRole("switch", { name: "Two-line folder rows" });
  const groupSetting = groupSwitch.element().closest('[data-slot="settings-row"]');
  expect(groupSetting).toContainElement(branchSwitch.element());
  expect(groupSetting).toContainElement(machineSwitch.element());
  await userEvent.click(groupSwitch);
  await userEvent.click(multilineSwitch);
  await userEvent.click(branchSwitch);
  const folder = screen.getByTestId("sidebar-row-folder").filter({ hasText: "Thread 0" });
  const title = folder.getByText("Thread 0", { exact: true });
  const branch = folder.getByText("fix/sidebar-branch");
  const machine = folder.getByText("Example Mac");
  const pinned = screen.getByTestId("sidebar-row-card").filter({ hasText: "Thread 3" });
  const bounds = (element: { element: () => Element }) => element.element().getBoundingClientRect();
  await expect.element(branch).toBeVisible();
  await expect.element(machine).not.toBeInTheDocument();
  await expect.element(pinned.getByText("fix/pinned")).toBeVisible();
  const folderHeight = bounds(folder).height;
  expect(bounds(branch).top).toBeGreaterThan(bounds(title).bottom);

  await userEvent.click(machineSwitch);
  await expect.element(machine).toBeVisible();
  expect(bounds(branch).left).toBeLessThan(bounds(machine).left);
  expect(bounds(branch).top).toBe(bounds(machine).top);
  await expect.element(pinned.getByText("Example Mac")).toBeVisible();

  await userEvent.click(branchSwitch);
  await expect.element(branch).not.toBeInTheDocument();
  await expect.element(machine).toBeVisible();
  await userEvent.click(machineSwitch);
  await expect.element(machine).not.toBeInTheDocument();
  expect(bounds(folder).height).toBe(folderHeight);
  await expect.element(badge).toBeVisible();

  await userEvent.click(multilineSwitch);
  expect(bounds(folder).height).toBeLessThan(folderHeight);
  const singleLineHeight = bounds(folder).height;
  await userEvent.click(branchSwitch);
  await expect.element(branch).toBeVisible();
  await userEvent.click(machineSwitch);
  await expect.element(machine).toBeVisible();
  expect(bounds(branch).left).toBeGreaterThan(bounds(title).left);
  expect(bounds(machine).left).toBeGreaterThan(bounds(branch).left);
  expect(bounds(branch).top).toBeLessThan(bounds(title).bottom);
  expect(bounds(machine).top).toBe(bounds(branch).top);
  expect(bounds(folder).height).toBe(singleLineHeight);
  await expect.element(badge).toBeVisible();

  await userEvent.click(groupSwitch);
  const flatCard = screen.getByTestId("sidebar-row-card").filter({ hasText: "Thread 0" });
  await expect.element(flatCard.getByText("fix/sidebar-branch")).toBeVisible();
  await expect.element(flatCard.getByText("Example Mac")).toBeVisible();
});

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});

describe("sidebar thread issue scan", () => {
  const capabilities = { issues: true, threadIssueScan: true };

  function setup(
    stack: DisposableStack,
    {
      variant = "card",
      canOperate = true,
      serverCapabilities = capabilities,
    }: {
      variant?: "card" | "folder" | "folder-multiline" | "slim";
      canOperate?: boolean;
      serverCapabilities?: Partial<ExecutionEnvironmentCapabilities>;
    } = {},
  ) {
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: variant.startsWith("folder"),
      boringSidebarMultilineRows: variant === "folder-multiline",
    });

    const web = project("web");
    const active = threadShell(web.id, 0);
    const target: EnvironmentThreadShell = {
      ...threadShell(web.id, 1),
      branch: "feature/1045-online-llm-latency",
      ...(variant === "slim"
        ? { settledOverride: "settled", settledAt: "2026-01-01T00:00:00.000Z" }
        : {}),
    };
    const routeThreadRef = scopeThreadRef(web.environmentId, active.id);
    const threadRef = scopeThreadRef(web.environmentId, target.id);
    const issue = {
      projectId: web.id,
      tracker: IssueTrackerKind.make("gitlab"),
      host: "gitlab.com",
      scope: "acme/web",
      key: "1045",
      displayKey: "#1045",
      title: "Online LLM latency",
      url: "https://gitlab.com/acme/web/-/issues/1045",
    };
    stack.defer(() => vi.mocked(atomCommands.useAtomCommand).mockReset());
    const original = vi.mocked(atomCommands.useAtomCommand).getMockImplementation()!;
    const scan = vi.fn();
    const link = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(atomCommands.useAtomCommand).mockImplementation((command, options) => {
      if (command.label === issueEnvironment.scanThread.label) return scan;
      if (command.label === threadEnvironment.linkIssue.label) return link;
      return original(command, options);
    });

    vi.mocked(useProjects).mockReturnValue([web]);
    vi.mocked(useQuietThreadShells).mockReturnValue([active, target]);
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(web.environmentId);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([web.environmentId]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          web.environmentId,
          {
            scratchWorkspaceRoot: null,
            environment: { capabilities: serverCapabilities },
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(readEnvironmentScope).mockReturnValue(canOperate);
    vi.mocked(useEnvironmentScope).mockReturnValue(canOperate);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(web.environmentId, web.id),
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    stack.defer(() => {
      vi.mocked(useProjects).mockRestore();
      vi.mocked(useQuietThreadShells).mockRestore();
      vi.mocked(usePrimaryEnvironmentId).mockRestore();
      vi.mocked(useConnectedEnvironmentIds).mockRestore();
      vi.mocked(useServerConfigs).mockRestore();
      vi.mocked(useThreadRouteTarget).mockRestore();
      vi.mocked(readEnvironmentScope).mockRestore();
      vi.mocked(useEnvironmentScope).mockRestore();
      vi.mocked(useHandleNewThread).mockRestore();
    });

    const sidebar = () => (
      <SharedTooltipProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </SharedTooltipProvider>
    );
    return { sidebar, active, target, threadRef, issue, scan, link };
  }

  it.each(["card", "folder", "folder-multiline", "slim"] as const)(
    "shows a native accessible scan button with a branch in %s",
    async (variant) => {
      using stack = new DisposableStack();
      const { sidebar, active, target } = setup(stack, { variant });
      await using screen = await render(sidebar());
      if (variant === "slim") {
        const shelf = screen.container.querySelector<HTMLElement>(
          '[data-sidebar-row="shelf:settled"]',
        )!;
        if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
      }
      const row = screen
        .getByTestId("sidebar-row-" + (variant === "folder-multiline" ? "folder" : variant))
        .filter({ hasText: target.title });
      const button = row.getByRole("button", { name: "Scan branch for linked issue" });
      await expect.element(button).toBeVisible();
      expect(button.element()).toBeInstanceOf(HTMLButtonElement);
      await expect.element(button).toHaveAttribute("type", "button");
      await expect.element(button).not.toHaveAttribute("disabled");
      await expect.element(button).not.toHaveAttribute("aria-disabled");
      await expect
        .element(screen.getByText(active.title, { exact: true }).first())
        .toBeInTheDocument();
      await expect
        .element(screen.getByTestId("sidebar-issue-scan-" + active.id))
        .not.toBeInTheDocument();
    },
  );

  it.each([
    { reason: "read-only", canOperate: false, serverCapabilities: capabilities },
    { reason: "old server", canOperate: true, serverCapabilities: { issues: true } },
    {
      reason: "issues unavailable",
      canOperate: true,
      serverCapabilities: { threadIssueScan: true },
    },
  ])("hides scanning on $reason but still offers linked issues", async (scenario) => {
    using stack = new DisposableStack();
    const { sidebar, active, target, issue } = setup(stack, scenario);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      { ...active, issues: [{ ...issue, source: "agent", linkedAt: "2026-11-01T00:00:00Z" }] },
      target,
    ]);
    await using screen = await render(sidebar());
    await expect
      .element(screen.getByText(target.title, { exact: true }).first())
      .toBeInTheDocument();
    await expect
      .element(screen.getByTestId("sidebar-issue-scan-" + target.id))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /Issue #1045/ })).toBeVisible();
  });

  it("visibly scans one thread on Enter, isolates row events and switches to the linked badge", async () => {
    using stack = new DisposableStack();
    const { sidebar, active, target, issue, threadRef, scan } = setup(stack, {
      variant: "folder-multiline",
    });
    const pending = Promise.withResolvers<AsyncResult.Success<ThreadIssueScanResult>>();
    scan.mockReturnValue(pending.promise);
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    stack.defer(() => vi.mocked(readLocalApi).mockRestore());
    await using screen = await render(sidebar(), { router: "/local/thread-0" });
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    using toast = vi.spyOn(toastManager, "add").mockReturnValue("issue-scan-toast");
    using open = vi.spyOn(useRightPanelStore.getState(), "open").mockImplementation(() => {});
    const button = screen.getByTestId("sidebar-issue-scan-" + target.id);
    (button.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(button).toHaveAttribute("aria-busy", "true");
    await expect.element(button).toHaveAccessibleName("Scanning branch for issue…");
    await expect.element(button).toHaveFocus();
    await userEvent.dblClick(button);
    await userEvent.click(button, { button: "right" });
    expect(show).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    expect(scan).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });

    const linked: ThreadIssueLink = {
      ...issue,
      source: "manual",
      linkedAt: "2026-11-01T00:00:00Z",
    };
    await act(() =>
      pending.resolve(
        AsyncResult.success({ status: "linked", issue: linked, alreadyLinked: false }),
      ),
    );
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success", title: "Linked #1045" }),
    );
    vi.mocked(useQuietThreadShells).mockReturnValue([active, { ...target, issues: [linked] }]);
    await screen.rerender(sidebar());
    await expect.element(button).not.toBeInTheDocument();
    const badge = screen.getByRole("button", { name: /Issue #1045/ });
    await expect.element(badge).toHaveTextContent("1045");
    await userEvent.click(badge);
    expect(open).toHaveBeenCalledExactlyOnceWith(threadRef, "pull-requests");
  });

  it("dismisses the shared scan tooltip when opening candidates and links only the choice clicked", async () => {
    using stack = new DisposableStack();
    const { sidebar, target, issue, threadRef, scan, link } = setup(stack);
    const forkIssue = {
      ...issue,
      scope: "alice/web",
      url: "https://gitlab.com/alice/web/-/issues/1045",
    };
    scan.mockResolvedValue(
      AsyncResult.success({
        status: "candidates",
        branch: target.branch,
        candidates: [issue, forkIssue],
      }),
    );
    await using screen = await render(
      <>
        {sidebar()}
        <button type="button">Outside</button>
      </>,
      { router: "/local/thread-0" },
    );
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    const button = screen.getByTestId("sidebar-issue-scan-" + target.id);
    const tooltip = page.getByText("Scan branch for linked issue", { exact: true });
    const popup = page.getByRole("dialog", { name: "Select an issue to link" });
    await userEvent.hover(button);
    await expect.element(tooltip).toBeVisible();
    await userEvent.click(button);
    await expect.element(popup).toBeVisible();
    await expect.element(tooltip).not.toBeInTheDocument();
    await expect.element(popup.getByRole("button", { name: /1045.*acme\/web/ })).toBeVisible();
    expect(link).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await expect.element(popup).not.toBeInTheDocument();
    expect(link).not.toHaveBeenCalled();

    await userEvent.click(button);
    await expect.element(popup).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Outside" }));
    await expect.element(popup).not.toBeInTheDocument();
    expect(link).not.toHaveBeenCalled();

    await userEvent.click(button);
    await userEvent.click(popup.getByRole("button", { name: /1045.*alice\/web/ }));
    expect(link).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: { ...forkIssue, threadId: threadRef.threadId, source: "manual" },
    });
    expect(navigate).not.toHaveBeenCalled();
    await expect.element(popup).not.toBeInTheDocument();
  });

  it("reports a miss or a tracker failure and leaves the button available to retry", async () => {
    using stack = new DisposableStack();
    const { sidebar, target, scan, link } = setup(stack);
    scan
      .mockResolvedValueOnce(
        AsyncResult.success({
          status: "no-match",
          reason: "no-reference",
          branch: "main",
          searchedKeys: [],
        }),
      )
      .mockResolvedValueOnce(
        AsyncResult.success({
          status: "no-match",
          reason: "not-found",
          branch: target.branch,
          searchedKeys: ["#1045"],
        }),
      )
      .mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(
            new IssueOperationError({
              operation: "resolveBranchIssues",
              reason: "rate-limited",
              detail: "Tracker rate limited.",
            }),
          ),
        ),
      );
    await using screen = await render(sidebar());
    using toast = vi.spyOn(toastManager, "add").mockReturnValue("issue-scan-toast");
    const button = screen.getByRole("button", { name: "Scan branch for linked issue" });
    await userEvent.click(button);
    await vi.waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "info",
          title: "No issue reference in branch",
          description: "main",
        }),
      ),
    );
    await userEvent.click(button);
    await vi.waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "info",
          title: "No matching issue found",
          description: "#1045",
        }),
      ),
    );
    await userEvent.click(button);
    await vi.waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "error",
          title: "Could not scan for issues",
          description: expect.stringContaining("Tracker rate limited."),
        }),
      ),
    );
    await expect.element(button).toBeEnabled();
    expect(link).not.toHaveBeenCalled();
  });
});
