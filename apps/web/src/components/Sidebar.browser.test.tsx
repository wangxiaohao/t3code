import appCss from "../index.css?inline";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import * as shelfHooks from "../state/olderSettledShelf";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ExecutionEnvironmentCapabilities,
  ScopedThreadRef,
} from "@t3tools/contracts/environment";
import type { LocalApi } from "@t3tools/contracts/ipc";
import {
  IssueOperationError,
  IssueTrackerKind,
  type ThreadIssueLink,
  type ThreadIssueScanResult,
} from "@t3tools/contracts/issue";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { resolveSidebarRowLayout, serializeSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { readBrowserClientSettings } from "../clientPersistenceStorage";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useProjects,
  useQuietThreadShells,
  useServerConfigEnvironmentIds,
  useServerConfigs,
} from "../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { projectFaviconUrlAtom } from "../state/assets";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import * as atomCommands from "../state/use-atom-command";
import { issueEnvironment } from "../state/issues";
import { threadEnvironment } from "../state/threads";
import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { parsePersistedState, PERSISTED_STATE_KEY, useUiStateStore } from "../uiStateStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { LabsSettingsPanel } from "./settings/LabsSettingsPanel";
import { SettingsScopeProvider } from "./settings/SettingsScopeContext";
import { SidebarRowLayoutRow } from "./settings/SidebarRowLayoutRow";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import { Sidebar as SidebarFrame, SidebarProvider } from "./ui/sidebar";
import { toastManager } from "./ui/toast";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/assets", { spy: true });
vi.mock("@t3tools/client-runtime/state/thread-sort", { spy: true });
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
vi.mock("../state/terminalSessions", { spy: true });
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

describe("sidebar project folder reorder", () => {
  const dragRowTo = async (source: HTMLElement, target: HTMLElement) => {
    const sourceRect = source.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const startX = sourceRect.left + sourceRect.width / 2;
    const startY = sourceRect.top + sourceRect.height / 2;
    const endX = targetRect.left + targetRect.width / 2;
    const endY = targetRect.top + targetRect.height / 2;
    await act(() => {
      source.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          button: 0,
          buttons: 1,
          pointerId: 1,
          clientX: startX,
          clientY: startY,
        }),
      );
      document.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          buttons: 1,
          pointerId: 1,
          clientX: startX,
          clientY: startY + (endY >= startY ? 10 : -10),
        }),
      );
    });
    await act(() => {
      document.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          buttons: 1,
          pointerId: 1,
          clientX: endX,
          clientY: endY,
        }),
      );
    });
    await act(() => {
      document.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          button: 0,
          buttons: 0,
          pointerId: 1,
          clientX: endX,
          clientY: endY,
        }),
      );
      // Real browsers dispatch click after pointerup on the same button; drag must suppress it.
      source.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
  };

  it("drags a grouped project folder without collapsing, switches to manual order, preserves hidden projects, and supports keyboard reorder", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    const previousUiState = useUiStateStore.getState();
    stack.defer(() => {
      __setClientSettingsForTests(previousSettings);
      useUiStateStore.setState(previousUiState, true);
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
      sidebarProjectSortOrder: "updated_at",
    });
    useUiStateStore.setState({
      ...previousUiState,
      projectOrder: [],
      projectExpandedById: {},
      sidebarProjectScopeKeys: [],
    });

    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");
    const alphaRepo = {
      canonicalKey: "github.com/acme/alpha",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/alpha.git",
      },
      displayName: "acme/alpha",
    };
    const alphaLocal = {
      ...project("alpha-local"),
      title: "Alpha",
      repositoryIdentity: alphaRepo,
    };
    const alphaRemote = {
      ...project("alpha-remote"),
      environmentId: dev1,
      title: "Alpha",
      repositoryIdentity: alphaRepo,
    };
    const hidden = {
      ...project("hidden"),
      title: "Hidden",
      updatedAt: "2026-01-03T00:00:00.000Z",
    };
    const beta = { ...project("beta"), title: "Beta" };
    const gamma = { ...project("gamma"), title: "Gamma" };

    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    // The mocked hooks bypass the rank atoms, so supply the updated-at order.
    vi.mocked(useProjects).mockReturnValue([alphaLocal, alphaRemote, beta, hidden, gamma]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: primary,
        id: ThreadId.make("t-alpha"),
        projectId: alphaLocal.id,
        title: "Alpha work",
        updatedAt: "2026-01-05T00:00:00.000Z",
      }),
      makeThreadFixture({
        environmentId: primary,
        id: ThreadId.make("t-beta"),
        projectId: beta.id,
        title: "Beta work",
        updatedAt: "2026-01-04T00:00:00.000Z",
      }),
      makeThreadFixture({
        environmentId: primary,
        id: ThreadId.make("t-gamma"),
        projectId: gamma.id,
        title: "Gamma work",
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
    ]);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const folderLabels = () =>
      Array.from(
        screen.container.querySelectorAll<HTMLElement>(
          '[data-testid="sidebar-project-folder"] > button[data-sidebar-row] > span.flex-1',
        ),
      ).map((span) => span.textContent?.trim() ?? "");

    await vi.waitFor(() => expect(folderLabels()).toEqual(["Alpha", "Beta", "Gamma"]));

    const alphaButton = screen
      .getByRole("button", { name: "Alpha", exact: true })
      .element() as HTMLElement;
    const gammaButton = screen
      .getByRole("button", { name: "Gamma", exact: true })
      .element() as HTMLElement;
    expect(alphaButton.getAttribute("aria-expanded")).toBe("true");

    await dragRowTo(alphaButton, gammaButton);

    await vi.waitFor(() => expect(folderLabels()).toEqual(["Beta", "Gamma", "Alpha"]));
    expect(
      screen
        .getByRole("button", { name: "Alpha", exact: true })
        .element()
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(getClientSettings().sidebarProjectSortOrder).toBe("manual");
    expect(useUiStateStore.getState().projectOrder).toEqual([
      "local:/projects/beta",
      "local:/projects/hidden",
      "local:/projects/gamma",
      "local:/projects/alpha-local",
      "dev1:/projects/alpha-remote",
    ]);

    // Keyboard Alt+ArrowUp reorders the focused folder back above Gamma.
    const movedAlphaButton = screen
      .getByRole("button", { name: "Alpha", exact: true })
      .element() as HTMLElement;
    movedAlphaButton.focus();
    await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
    await vi.waitFor(() => expect(folderLabels()).toEqual(["Beta", "Alpha", "Gamma"]));

    // Plain click still collapses the folder (showing its hidden thread count in the header).
    await userEvent.click(screen.getByRole("button", { name: "Alpha", exact: true }));
    expect(movedAlphaButton.getAttribute("aria-expanded")).toBe("false");

    window.dispatchEvent(new Event("beforeunload"));
    const saved = parsePersistedState(JSON.parse(localStorage.getItem(PERSISTED_STATE_KEY)!));
    expect(saved.projectOrder).toEqual(useUiStateStore.getState().projectOrder);
    await vi.waitFor(() =>
      expect(readBrowserClientSettings()?.sidebarProjectSortOrder).toBe("manual"),
    );
    await screen.unmount();
    useUiStateStore.setState(saved);
    __setClientSettingsForTests(readBrowserClientSettings()!);
    await using reloaded = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    expect(
      Array.from(
        reloaded.container.querySelectorAll<HTMLElement>(
          '[data-testid="sidebar-project-folder"] > button[data-sidebar-row] > span.flex-1',
        ),
      ).map((span) => span.textContent?.trim()),
    ).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(
      reloaded.container
        .querySelector('[data-sidebar-row="folder:github.com/acme/alpha"]')!
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("keeps pinned and unpinned project tiers separate when dragging", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    const previousUiState = useUiStateStore.getState();
    stack.defer(() => {
      __setClientSettingsForTests(previousSettings);
      useUiStateStore.setState(previousUiState, true);
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
      sidebarProjectSortOrder: "manual",
    });
    useUiStateStore.setState({
      ...previousUiState,
      projectOrder: [],
      projectExpandedById: {},
      sidebarProjectScopeKeys: [],
    });

    const primary = EnvironmentId.make("local");
    const pinA = { ...project("pin-a"), title: "Pin A", pinnedAt: "2026-01-01T00:00:00.000Z" };
    const pinB = { ...project("pin-b"), title: "Pin B", pinnedAt: "2026-01-01T00:00:00.000Z" };
    const openA = { ...project("open-a"), title: "Open A" };
    const openB = { ...project("open-b"), title: "Open B" };

    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary]);
    vi.mocked(useProjects).mockReturnValue([pinA, pinB, openA, openB]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: primary,
        id: ThreadId.make("t-open-a"),
        projectId: openA.id,
        title: "Open A work",
      }),
      makeThreadFixture({
        environmentId: primary,
        id: ThreadId.make("t-open-b"),
        projectId: openB.id,
        title: "Open B work",
      }),
    ]);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const folderLabels = () =>
      Array.from(
        screen.container.querySelectorAll<HTMLElement>(
          '[data-testid="sidebar-project-folder"] > button[data-sidebar-row] > span.flex-1',
        ),
      ).map((span) => span.textContent?.trim() ?? "");

    await vi.waitFor(() => expect(folderLabels()).toEqual(["Pin A", "Pin B", "Open A", "Open B"]));

    // Dragging an unpinned folder onto a pinned folder does not cross into the pinned tier.
    await dragRowTo(
      screen.getByRole("button", { name: "Open A", exact: true }).element() as HTMLElement,
      screen.getByRole("button", { name: "Pin A Pinned", exact: true }).element() as HTMLElement,
    );
    expect(folderLabels()).toEqual(["Pin A", "Pin B", "Open A", "Open B"]);

    // Dragging via the dedicated drag handle within the pinned tier reorders pinned folders.
    const pinAHandle = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-project-folder"][data-project-key="local:/projects/pin-a"] [data-testid="sidebar-project-folder-drag-handle"]',
    );
    expect(pinAHandle).not.toBeNull();
    await dragRowTo(
      pinAHandle!,
      screen.getByRole("button", { name: "Pin B Pinned", exact: true }).element() as HTMLElement,
    );
    await vi.waitFor(() => expect(folderLabels()).toEqual(["Pin B", "Pin A", "Open A", "Open B"]));
  });

  it("reorders threads within a folder, preserves its hidden tail, and restores the order on remount", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    const previousUiState = useUiStateStore.getState();
    const storageKey = "t3code:sidebar:project-thread-order";
    const previousOrder = localStorage.getItem(storageKey);
    localStorage.removeItem(storageKey);
    stack.defer(() => {
      __setClientSettingsForTests(previousSettings);
      useUiStateStore.setState(previousUiState, true);
      if (previousOrder === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, previousOrder);
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentScope).mockReset();
      vi.mocked(useEnvironmentScope).mockReset();
      vi.mocked(readLocalApi).mockReset();
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
      sidebarProjectSortOrder: "updated_at",
    });
    useUiStateStore.setState({ projectExpandedById: {}, sidebarProjectScopeKeys: [] });
    const alpha = project("alpha");
    const beta = project("beta");
    const primary = alpha.environmentId;
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary]);
    vi.mocked(useProjects).mockReturnValue([alpha, beta]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      ...Array.from({ length: 7 }, (_, index) => ({
        ...threadShell(alpha.id, index),
        createdAt: `2026-01-0${7 - index}T00:00:00.000Z`,
      })),
      threadShell(beta.id, 7),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([primary]));
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [primary, { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig],
      ]),
    );
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    const show = vi.fn().mockResolvedValue("move-up");
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);

    const renderSidebar = () =>
      render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );
    const orderIn = (container: HTMLElement, name: "alpha" | "beta") =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          `[data-testid="sidebar-row-folder"][data-sidebar-parent="folder:local:/projects/${name}"]`,
        ),
      ).map((row) => row.dataset.sidebarRow);
    const keys = (...indices: number[]) => indices.map((index) => `local:thread-${index}`);

    {
      await using screen = await renderSidebar();
      const row = (index: number) =>
        screen.getByTestId("sidebar-row-folder").filter({ hasText: `Thread ${index}` });
      await expect.element(row(0)).toBeVisible();
      expect(orderIn(screen.container, "alpha")).toEqual(keys(0, 1, 2, 3, 4, 5));
      await dragRowTo(row(0).element() as HTMLElement, row(2).element() as HTMLElement);
      expect(orderIn(screen.container, "alpha")).toEqual(keys(1, 2, 0, 3, 4, 5));
      expect(screen.router?.state.location.pathname).toBe("/");

      await dragRowTo(row(0).element() as HTMLElement, row(7).element() as HTMLElement);
      expect(orderIn(screen.container, "alpha")).toEqual(keys(1, 2, 0, 3, 4, 5));
      expect(orderIn(screen.container, "beta")).toEqual(keys(7));

      (row(0).element() as HTMLElement).focus();
      await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
      expect(orderIn(screen.container, "alpha")).toEqual(keys(1, 0, 2, 3, 4, 5));
      await expect.element(row(0)).toHaveFocus();

      await row(2).click({ button: "right" });
      await vi.waitFor(() =>
        expect(orderIn(screen.container, "alpha")).toEqual(keys(1, 2, 0, 3, 4, 5)),
      );
    }

    await using restored = await renderSidebar();
    await restored.getByRole("button", { name: "Show 1 more" }).click();
    expect(orderIn(restored.container, "alpha")).toEqual(keys(1, 2, 0, 3, 4, 5, 6));
  });
});

it("hides and restores an environment's threads and drafts from the project picker", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const ui = useUiStateStore.getState();
  const drafts = useComposerDraftStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  stack.defer(() => useComposerDraftStore.setState(drafts, true));
  useUiStateStore.setState({ sidebarProjectScopeKeys: [], sidebarExcludedEnvironmentIds: [] });
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(local.id, 0),
    { ...threadShell(remote.id, 1), environmentId: remote.environmentId },
  ]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  const draftId = DraftId.make("studio-draft");
  drafts.setProjectDraftThreadId(scopeProjectRef(remote.environmentId, remote.id), draftId, {
    threadId: ThreadId.make("studio-thread"),
  });
  drafts.setPrompt(draftId, "Unsent on Studio");

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  const draft = screen.getByTestId("sidebar-draft-row");
  const remoteThread = screen.getByText("Thread 1").first();
  await expect.element(draft).toBeInTheDocument();
  await expect.element(remoteThread).toBeInTheDocument();
  await screen.getByRole("combobox", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "All environments" }).click();
  await page.getByRole("checkbox", { name: "Studio" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  await expect.element(remoteThread).not.toBeInTheDocument();
  await expect.element(draft).not.toBeInTheDocument();
  await page.getByRole("checkbox", { name: "All environments" }).click();
  await expect.element(remoteThread).toBeInTheDocument();
  await expect.element(draft).toBeInTheDocument();
});

it("offers a way back when the environment filter hides every thread", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [],
    sidebarExcludedEnvironmentIds: [local.environmentId],
  });
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(local.id, 0)]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  await expect
    .element(screen.getByText("No threads in the selected environments"))
    .toBeInTheDocument();
  await screen.getByRole("button", { name: "Show all environments" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarExcludedEnvironmentIds).toEqual([]);
});

// regression: #33251 opening a thread outside the project filter reset it to All projects
it("keeps unrelated projects filtered out when a thread outside the filter opens", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const [filtered, opened, unrelated] = [project("web"), project("api"), project("docs")];
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [`local:${filtered.workspaceRoot}`],
    sidebarExcludedEnvironmentIds: [],
  });
  const openedThread = threadShell(opened.id, 1);
  vi.mocked(useProjects).mockReturnValue([filtered, opened, unrelated]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(filtered.id, 0),
    openedThread,
    threadShell(unrelated.id, 2),
  ]);
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  stack.defer(() => vi.mocked(useThreadRouteTarget).mockRestore());
  const routeReveal = { observedKey: null, pendingKey: null };
  const sidebar = () => (
    <SidebarProvider>
      <Sidebar routeReveal={routeReveal} />
    </SidebarProvider>
  );

  await using screen = await render(sidebar());
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  await expect.element(screen.getByText("Thread 1")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Thread 2")).not.toBeInTheDocument();

  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(openedThread.environmentId, openedThread.id),
  });
  await screen.rerender(sidebar());
  await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).not.toEqual([]);
  await expect.element(screen.getByText("Thread 2")).not.toBeInTheDocument();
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

describe("sidebar project labels for older records", () => {
  it.each(["repository", "repository_path", "separate"] as const)(
    "keeps names on pinned and unpinned threads when grouping by %s",
    async (mode) => {
      using stack = new DisposableStack();
      const previousSettings = getClientSettings();
      stack.defer(() => __setClientSettingsForTests(previousSettings));
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        sidebarProjectGroupingMode: mode,
      });
      const older = { ...project("older"), title: "Desktop", workspaceRoot: "/projects/Desktop" };
      const newer = {
        ...older,
        id: ProjectId.make("newer"),
        updatedAt: "2026-01-02T00:00:00.000Z",
      };
      const pinned = {
        ...threadShell(older.id, 0),
        pinnedAt: "2026-01-03T00:00:00.000Z",
      };
      const unpinned = threadShell(older.id, 1);
      const current = threadShell(newer.id, 2);
      const threadRef = scopeThreadRef(older.environmentId, unpinned.id);
      vi.mocked(useProjects).mockReturnValue([older, newer]);
      vi.mocked(useQuietThreadShells).mockReturnValue([pinned, unpinned, current]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: scopeProjectRef(newer.environmentId, newer.id),
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn(),
        routeDraftId: null,
        routeThreadRef: threadRef,
      });

      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );
      for (const thread of [pinned, unpinned, current]) {
        const row = screen.getByRole("button", { name: new RegExp(thread.title) });
        await expect.element(row.getByText("Desktop", { exact: true })).toBeInTheDocument();
      }
    },
  );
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
    expect(rowRenders() - beforeHold, "rows without a jump hint re-rendered").toBe(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });

  it("reuses the sorted Settled shelf while only an active thread changes", async () => {
    const activeProject = project("active");
    const active = threadShell(activeProject.id, 0);
    const settled = Array.from({ length: 40 }, (_, index) => ({
      ...threadShell(activeProject.id, index + 1),
      settledOverride: "settled" as const,
      settledAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([active, ...settled]);
    await using _restore = {
      [Symbol.asyncDispose]: async () => {
        vi.mocked(useNowMinute).mockReset();
        vi.mocked(useProjects).mockReset();
        vi.mocked(useQuietThreadShells).mockReset();
      },
    };
    const ui = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(ui());
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();

    const sortsBefore = vi.mocked(sortSettledThreads).mock.calls.length;
    const readsBefore = vi.mocked(useQuietThreadShells).mock.calls.length;
    for (let tick = 1; tick <= 5; tick += 1) {
      vi.mocked(useQuietThreadShells).mockReturnValue([
        { ...active, runningSubagentCount: tick },
        ...settled,
      ]);
      await screen.rerender(ui());
    }
    expect(vi.mocked(useQuietThreadShells).mock.calls.length - readsBefore).toBeGreaterThan(4);
    expect(
      vi.mocked(sortSettledThreads).mock.calls.length - sortsBefore,
      "redundant settled sorts while only an active thread changed",
    ).toBe(0);

    const resettled = { ...settled[0]!, settledAt: "2026-01-02T00:00:00.000Z" };
    vi.mocked(useQuietThreadShells).mockReturnValue([active, resettled, ...settled.slice(1)]);
    await screen.rerender(ui());
    const resorts = vi.mocked(sortSettledThreads).mock.results.slice(sortsBefore);
    expect(resorts).toHaveLength(1);
    expect(resorts[0]?.value[0]).toBe(resettled);
  });

  it("virtualizes a large projects menu, isolates thread rows, and defers offscreen and flyby favicons", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarProjectSortOrder: "manual" });

    const previousScopeKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScopeKeys));

    const projects = Array.from({ length: 120 }, (_, index) =>
      project(`project-${String(index).padStart(3, "0")}`),
    );
    const threads = Array.from({ length: 4 }, (_, index) => threadShell(projects[0]!.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: projects[0]!.environmentId,
      threadId: threads[0]!.id,
    };

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: projects[0]!.environmentId,
        projectId: projects[0]!.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    vi.mocked(projectFaviconUrlAtom).mockClear();
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex h-[640px] w-72 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 3").first()).toBeInTheDocument();

    const requestedMenuProjectCwds = () =>
      new Set(
        vi
          .mocked(projectFaviconUrlAtom)
          .mock.calls.map(([target]) => target.cwd)
          .filter((cwd) => cwd !== projects[0]!.workspaceRoot),
      );
    expect(requestedMenuProjectCwds().size).toBe(0);

    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;
    const beforeOpen = rowRenders();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects", exact: true }));
    const searchInput = page.getByPlaceholder("Search projects...");
    await expect.element(searchInput).toBeVisible();

    await vi.waitFor(() => {
      const items = document.querySelectorAll('[data-slot="combobox-item"]');
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThan(35);
      expect(requestedMenuProjectCwds().size).toBeGreaterThan(0);
    });
    expect(rowRenders() - beforeOpen, "opening Projects menu re-rendered thread rows").toBe(0);

    const mountedOnOpen = document.querySelectorAll('[data-slot="combobox-item"]');
    expect(mountedOnOpen[0]?.getAttribute("aria-setsize")).toBe("122");
    expect(requestedMenuProjectCwds().size).toBeLessThan(mountedOnOpen.length);

    // Highlight an early option via keyboard before manually scrolling far away;
    // aria-activedescendant must keep resolving to that same mounted option.
    const searchInputEl = searchInput.element() as HTMLInputElement;
    await userEvent.keyboard("{ArrowDown}");
    let activeIdBeforeScroll = "";
    await vi.waitFor(() => {
      const activeId = searchInputEl.getAttribute("aria-activedescendant");
      expect(activeId).toBeTruthy();
      const activeOption = document.getElementById(activeId!);
      expect(activeOption?.textContent).toContain("project-000");
      activeIdBeforeScroll = activeId!;
    });

    // Jumping past middle rows settles on the destination without fetching skipped rows.
    const listRoot = document.querySelector<HTMLElement>('[data-slot="combobox-list"]')!;
    const scrollEl = Array.from(listRoot.querySelectorAll<HTMLElement>("*")).find(
      (element) => element.scrollHeight > element.clientHeight,
    )!;
    await act(() => {
      scrollEl.scrollTop = 960;
      scrollEl.dispatchEvent(new Event("scroll"));
      scrollEl.scrollTop = 2560;
      scrollEl.dispatchEvent(new Event("scroll"));
    });

    await vi.waitFor(() => {
      const hasDeepLoaded = Array.from(requestedMenuProjectCwds()).some((cwd) => {
        const match = /^\/projects\/project-(\d+)$/.exec(cwd);
        return match !== null && Number(match[1]) >= 65;
      });
      expect(hasDeepLoaded).toBe(true);
    });
    expect(requestedMenuProjectCwds().has("/projects/project-030")).toBe(false);
    expect(searchInputEl.getAttribute("aria-activedescendant")).toBe(activeIdBeforeScroll);
    const activeOptionAfterScroll = document.getElementById(activeIdBeforeScroll);
    expect(activeOptionAfterScroll).not.toBeNull();
    expect(activeOptionAfterScroll?.textContent).toContain("project-000");
    // Only the active row stays pinned offscreen; neighboring top rows still unmount.
    expect(
      Array.from(document.querySelectorAll('[data-slot="combobox-item"]')).some((item) =>
        item.textContent?.includes("project-002"),
      ),
    ).toBe(false);

    // Search stays isolated from thread rows, commits via Enter, and deep reopen skips row 0..5.
    const beforeSearch = rowRenders();
    await userEvent.type(searchInput, "project-095");
    await expect.element(page.getByText("project-095")).toBeVisible();
    expect(rowRenders() - beforeSearch, "searching projects re-rendered thread rows").toBe(0);
    await userEvent.keyboard("{Enter}");
    await expect.element(searchInput).not.toBeInTheDocument();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
      "local:/projects/project-095",
    ]);

    vi.mocked(projectFaviconUrlAtom).mockClear();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects: project-095" }));
    const reopenedSearch = page.getByPlaceholder("Search projects...");
    await expect.element(page.getByText("project-095")).toBeVisible();
    await vi.waitFor(() => expect(requestedMenuProjectCwds().size).toBeGreaterThan(0));
    expect(requestedMenuProjectCwds().has("/projects/project-002")).toBe(false);

    await userEvent.type(reopenedSearch, "project-001");
    await expect.element(page.getByText("project-001")).toBeVisible();
    await userEvent.clear(reopenedSearch);
    await expect.element(page.getByText("project-095")).toBeVisible();

    await userEvent.keyboard("{ArrowDown}{Shift>}{Enter}{/Shift}");
    await vi.waitFor(() =>
      expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
        "local:/projects/project-095",
        "local:/projects/project-096",
      ]),
    );
    await expect.element(reopenedSearch).toBeVisible();
  });

  it("only re-renders affected thread rows when switching threads", async () => {
    // Keep visibility subscriptions fixed while counting route-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    const settledThread = threads[1]!;
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());
    stack.defer(() => ThreadUndo.invalidate("settle", keys[1]!));

    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      ref.threadId === settledThread.id && settle.mock.calls.length > 0
        ? { ...settledThread, settledOverride: "settled", settledAt: settledThread.createdAt }
        : (threads.find((thread) => thread.id === ref.threadId) ?? null),
    );
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/thread-0"] }),
      disableGlobalCatchBoundary: true,
    });
    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // The sidebar needs real route params for each navigation.
        router: false,
      },
    );
    const row = (index: number) =>
      page.elementLocator(screen.container.querySelector(`[data-sidebar-row="${keys[index]}"]`)!);
    const unaffectedRowRenders = () =>
      vi.mocked(useThreadRunningTerminalIds).mock.calls.filter(([ref]) => {
        return ref.threadId === threads[2]!.id || ref.threadId === threads[3]!.id;
      }).length;
    await expect.element(row(0)).toHaveAttribute("aria-current", "page");
    const beforeSwitch = unaffectedRowRenders();
    expect(beforeSwitch).toBeGreaterThan(0);

    await userEvent.click(screen.getByText("Thread 1", { exact: true }));
    await expect.element(row(1)).toHaveAttribute("aria-current", "page");
    expect(unaffectedRowRenders() - beforeSwitch, "unaffected row renders").toBe(0);

    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(screen.getByText("Thread 3", { exact: true }), { modifiers: [modifier] });
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
      new Set([keys[1], keys[3]]),
    );
    expect(router.state.location.pathname).toBe("/local/thread-1");

    await act(() => selection.clearSelection());
    await userEvent.click(row(1).getByRole("button", { name: "Settle thread", exact: true }));
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: settledThread.environmentId,
      input: { threadId: settledThread.id },
    });
    await expect.element(row(2)).toHaveAttribute("aria-current", "page");
  });

  it("only re-renders the search results whose highlight changes", async () => {
    // Keep visibility subscriptions fixed while counting highlight-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 6 }, (_, index) => threadShell(activeProject.id, index));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    using _timers = fakeTimers();
    const search = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "Threa");
    const results = screen
      .getByRole("listbox", { name: "Thread search results" })
      .getByRole("option");
    await expect.element(results).toHaveLength(6);
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    // The message search debounce renders the sidebar once; polling assertions advance fake
    // timers, so finish it before counting.
    vi.advanceTimersByTime(1_000);
    const untouched = new Set(threads.slice(4).map((thread) => thread.id));
    const rendersOfUntouched = () =>
      vi
        .mocked(useThreadRunningTerminalIds)
        .mock.calls.filter(([ref]) => ref.threadId !== null && untouched.has(ref.threadId)).length;

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(1)).toHaveAttribute("aria-selected", "true");
    // The first move renders the sidebar once, to lock the message order.
    vi.mocked(useQuietThreadShells).mockClear();
    await userEvent.hover(results.nth(2));
    await expect.element(results.nth(2)).toHaveAttribute("aria-selected", "true");
    expect(
      rendersOfUntouched(),
      "redundant search result renders while the highlight moved between other rows",
    ).toBe(0);

    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(3)).toHaveAttribute("aria-selected", "true");
    expect(useQuietThreadShells, "sidebar renders while the highlight moved").toHaveBeenCalledTimes(
      0,
    );

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.fill(search, "Thread");
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    expect(rendersOfUntouched(), "redundant search result renders while typing").toBe(0);
  });
});

describe("sidebar settle sweep", () => {
  // regression: #53960 dragging off the Settle button into the chat pane settled every row the cursor's y crossed
  it("settles nothing when the press is released outside the sidebar", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    stack.defer(() => {
      for (const key of keys) ThreadUndo.invalidate("settle", key);
    });
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/" },
    );
    const rowAt = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${keys[index]}"]`)!;
    await expect.element(page.elementLocator(rowAt(3))).toBeInTheDocument();
    const button = rowAt(0).querySelector<HTMLElement>('button[aria-label="Settle thread"]')!;
    const start = button.getBoundingClientRect();
    const outsideX = rowAt(0).getBoundingClientRect().right + 400;
    const pointer = (type: string, x: number, y: number, buttons: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        clientX: x,
        clientY: y,
      });

    await act(() => {
      button.dispatchEvent(pointer("pointerdown", start.x + 4, start.y + 4, 1));
      document.dispatchEvent(pointer("pointermove", outsideX, start.y + 4, 1));
      const below = rowAt(2).getBoundingClientRect();
      document.dispatchEvent(pointer("pointermove", outsideX, below.y + 10, 1));
      document.dispatchEvent(pointer("pointerup", outsideX, below.y + 10, 0));
    });

    expect(settle).not.toHaveBeenCalled();
  });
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

describe("sidebar settled pagination", () => {
  it("retries a failed page without revealing another one", async () => {
    // Threads below `loaded` are listed; a page past them fails while `failing` is set.
    let loaded = 0;
    let failing = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => {
      const [, setVersion] = useState(0);
      if (!failing) loaded = Math.max(loaded, input.visibleCount);
      return {
        ...originalShelf(input),
        isListed: (thread) => Number(thread.id.split("-")[1]) < loaded,
        failed: input.visibleCount > loaded,
        retry: () => {
          if (input.visibleCount <= loaded) return;
          failing = false;
          setVersion((version) => version + 1);
        },
      };
    });
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const retryButton = screen.getByRole("button", {
      name: "Could not load older threads. Retry",
      exact: true,
    });
    const moreButton = screen.getByRole("button", { name: /^Show \d+ more$/ });

    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);

    failing = true;
    await act(() => (moreButton.element() as HTMLButtonElement).click());
    await expect.element(retryButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);
    await act(() => (retryButton.element() as HTMLButtonElement).click());
    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(35);
  });

  // regression: #55393 one offline environment's failed page blocked revealing rows other environments already loaded
  it("reveals loaded rows while another environment's page has failed", async () => {
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      isListed: () => true,
      failed: true,
      retry: () => {},
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const more = () =>
      screen.container.querySelector<HTMLButtonElement>('[data-sidebar-row="settled:more"]')!;
    await expect.poll(() => more()).not.toBeNull();
    expect(settledRows()).toBe(10);

    await act(() => more().click());

    await expect.poll(settledRows).toBe(35);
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

  it("keeps the Labs switches, saved layout and preview in sync with Issue scan visibility", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const storageKey = "t3code:client-settings:v1";
    const previousStorage = localStorage.getItem(storageKey);
    stack.defer(() => {
      if (previousStorage === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, previousStorage);
    });
    const { sidebar, target, scan, link } = setup(stack);
    const initialLayout = serializeSidebarRowLayout(
      resolveSidebarRowLayout({
        top: ["title:truncate", "branch:compact", "issues", "time"],
        middle: ["projectName"],
        bottom: ["agents"],
        hidden: ["environment:wide"],
        keep: ["middle", "bottom"],
      }),
    );
    __setClientSettingsForTests({
      ...getClientSettings(),
      sidebarShowBranchName: false,
      sidebarShowMachineName: true,
      sidebarRowLayout: initialLayout,
    });
    await using screen = await render(
      <>
        {sidebar()}
        <SettingsScopeProvider search={{}} onChange={() => {}}>
          <LabsSettingsPanel />
          <SidebarRowLayoutRow />
        </SettingsScopeProvider>
      </>,
      { router: "/settings/labs" },
    );
    const branchSwitch = screen.getByRole("switch", { name: "Show branch name" });
    const machineSwitch = screen.getByRole("switch", { name: "Show machine name" });
    const scanButton = screen.getByTestId("sidebar-issue-scan-" + target.id);
    await expect.element(branchSwitch).toBeChecked();
    await expect.element(machineSwitch).not.toBeChecked();
    await expect.element(scanButton).toBeVisible();

    await userEvent.click(branchSwitch);
    await userEvent.click(machineSwitch);
    expect(getClientSettings().sidebarRowLayout).toEqual({
      ...initialLayout,
      top: initialLayout.top.filter((token) => token !== "branch:compact"),
      bottom: ["environment:wide", ...initialLayout.bottom],
      hidden: [
        ...initialLayout.hidden.filter((token) => token !== "environment:wide"),
        "branch:compact",
      ],
    });

    await userEvent.click(screen.getByRole("button", { name: "Customize", exact: true }));
    const editor = page.getByRole("dialog", { name: "Sidebar thread rows" });
    const branch = editor.getByRole("button", { name: "Move Branch and worktree" });
    await expect.element(branch).toHaveAttribute("data-layout-item-line", "hidden");
    await expect
      .element(editor.getByRole("button", { name: "Move Environment" }))
      .toHaveAttribute("data-layout-item-line", "bottom");
    expect(editor.element().querySelectorAll('[data-testid^="sidebar-issue-scan-"]')).toHaveLength(
      0,
    );
    using open = vi.spyOn(useRightPanelStore.getState(), "open").mockImplementation(() => {});
    // The preview's spinning status icon makes Playwright's actionability check time out; dispatch
    // the click directly so the guard is still exercised.
    await act(() => {
      editor
        .getByRole("button", { name: /linked issues|Issue #/ })
        .first()
        .element()
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(open).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    expect(link).not.toHaveBeenCalled();

    (branch.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(branch).toHaveAttribute("data-layout-item-line", "bottom");
    expect(getClientSettings().sidebarRowLayout.bottom).toContain("branch:compact");
    const issues = editor.getByRole("button", { name: "Move Linked issues" });
    (issues.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    await expect.element(issues).toHaveAttribute("data-layout-item-line", "hidden");
    await userEvent.click(editor.getByRole("button", { name: "Done", exact: true }));
    await expect.element(branchSwitch).toBeChecked();
    await expect.element(machineSwitch).toBeChecked();
    await expect.element(scanButton).not.toBeInTheDocument();
  });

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

describe("sidebar settled placement", () => {
  // regression: #57384 a settled thread showed in Active while its environment's config was missing
  it("keeps a settled thread in Settled while its environment's config has not loaded", async () => {
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("settled-thread"),
        title: "Settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set());
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]');
    await expect.poll(shelf).not.toBeNull();
    if (shelf()!.getAttribute("aria-expanded") === "false") await act(() => shelf()!.click());

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll(
            '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
          ).length,
      )
      .toBe(1);
  });

  // regression: #61399 Settled rows drew the project icon after the layout hid it
  it("hides the project icon on a settled row when the layout hides it", async () => {
    const previousSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { hidden: ["projectIcon"] },
    });
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("settled-thread"),
        title: "Settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await using _restore = {
      [Symbol.asyncDispose]: async () => __setClientSettingsForTests(previousSettings),
    };
    const shelf = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]');
    await expect.poll(shelf).not.toBeNull();
    if (shelf()!.getAttribute("aria-expanded") === "false") await act(() => shelf()!.click());
    const settledRow = () =>
      screen.container.querySelector<HTMLElement>(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      );
    await expect.poll(settledRow).not.toBeNull();

    expect(settledRow()!.querySelector('[data-slot="project-monogram"]')).toBeNull();
  });
});

async function useDesktopViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

/** Elements that poke out of the card, which would paint over the card next to it. */
function overflowingParts(card: HTMLElement) {
  const box = card.getBoundingClientRect();
  return [...card.querySelectorAll<HTMLElement>("*")].flatMap((node) => {
    const rect = node.getBoundingClientRect();
    const past = Math.max(
      rect.right - box.right,
      box.left - rect.left,
      rect.bottom - box.bottom,
      box.top - rect.top,
    );
    return rect.width > 0 && rect.height > 0 && past > 0.5
      ? [`${Math.round(past)}px ${node.outerHTML.slice(0, 60)}`]
      : [];
  });
}

describe("sidebar thread card layout", () => {
  const states = ["plain", "long", "linked", "working", "pinned"] as const;
  const RUNNING_TERMINALS = ["term-1"];
  // Heights per thread state, in the order above, including the li's py-0.5.
  it.each([
    { name: "default", layout: {}, heights: [82, 82, 82, 82, 82] },
    // Heights are measured back at the 16px default, so the card must scale with its contents.
    {
      name: "default, 20px interface font",
      layout: {},
      fontSize: 20,
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "everything on one line",
      layout: {
        top: [
          "projectIcon",
          "projectName",
          "title",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "spacer",
          "time",
        ],
        middle: [],
        bottom: [],
        hidden: ["environment"],
      },
      heights: [40, 40, 40, 40, 40],
    },
    {
      name: "fixed height",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "agents"],
        // An older layout that kept only one line still means a fixed height.
        keep: ["bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A kept line with nothing on it still folds.
      name: "fixed height, title on top, empty middle",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "terminals", "issues"],
        keep: ["middle", "bottom"],
      },
      heights: [58, 58, 58, 58, 58],
    },
    {
      name: "fixed height with only the title",
      layout: {
        top: [],
        middle: ["title"],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "branch",
          "agents",
          "environment",
          "terminals",
          "subagents",
          "pullRequest",
          "issues",
        ],
        keep: ["middle", "bottom"],
      },
      heights: [64, 64, 64, 64, 64],
    },
    {
      name: "fixed height with only agents under the title",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["spacer", "agents"],
        hidden: ["branch", "terminals", "pullRequest", "issues", "time"],
        keep: ["middle", "bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // The time keeps a sparse card's last line, so that line never folds.
      name: "time on the bottom line",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["branch", "spacer", "time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // Under Fit, only the long title takes a second line; the hint stays at one line.
      name: "title wrapping onto two lines",
      layout: { middle: ["title:wrap"] },
      heights: [82, 102, 82, 82, 82],
      reserved: [82, 82, 82, 82, 82],
    },
    {
      // Same height reserves the second line on every card.
      name: "title wrapping, same height",
      layout: { middle: ["title:wrap"], keep: ["middle", "bottom"] },
      heights: [102, 102, 102, 102, 102],
    },
    {
      // On the top line hover controls narrow the title, so it reserves both lines to not jump.
      name: "title wrapping on the top line",
      layout: {
        top: ["projectIcon", "title:wrap", "time"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName"],
      },
      heights: [78, 78, 78, 78, 78],
    },
    {
      // With the time hidden, a status still shows, at the end of the top line.
      name: "time hidden",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
        hidden: ["time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A time that ends the top line sits in the status slot, even after agents fold into it.
      name: "title on top, agents folding into its line",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "agents"],
        hidden: ["projectName", "terminals", "pullRequest", "issues", "environment"],
      },
      heights: [40, 58, 58, 58, 58],
    },
    {
      name: "compact forms",
      layout: {
        top: ["projectIcon", "projectName", "branch:compact", "spacer", "time"],
        middle: ["title", "environment:compact"],
        bottom: ["terminals", "pullRequest", "issues", "spacer", "agents"],
      },
      heights: [64, 64, 82, 64, 64],
    },
    {
      name: "empty middle, title on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: [],
        bottom: ["title", "branch", "pullRequest", "issues", "agents"],
      },
      heights: [62, 62, 62, 62, 62],
    },
    // Threads on two machines show the environment; the long thread lives on the second one.
    {
      name: "two environments, wide environment on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: ["environment:wide", "branch", "spacer", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment crowding the title's line",
      layout: {
        top: ["projectIcon", "title", "environment:wide", "spacer", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
      },
      heights: [40, 58, 58, 58, 58],
      environments: 2,
    },
  ])("$name: every card fits the height it reserves", async (row) => {
    const { layout, heights } = row;
    const environments = "environments" in row ? row.environments : 1;
    const scale = ("fontSize" in row ? row.fontSize : 16) / 16;
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const root = document.documentElement;
    const previousFontSize = root.style.fontSize;
    root.style.fontSize = `${16 * scale}px`;
    stack.defer(() => {
      root.style.fontSize = previousFontSize;
    });
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout:
        Object.keys(layout).length === 0
          ? serializeSidebarRowLayout(resolveSidebarRowLayout(layout))
          : layout,
    });
    const shortProject = project("web");
    const longName = "a-project-name-long-enough-to-crowd-any-line-it-is-placed-on";
    const remoteId = EnvironmentId.make("remote");
    const remoteLabel = "Studio Mac mini in the back office";
    const longProject = {
      ...project("long"),
      title: longName,
      ...(environments === 2 && { environmentId: remoteId }),
    };
    const environmentId = shortProject.environmentId;
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId, label: "This Mac" },
      ...(environments === 2 ? [{ environmentId: remoteId, label: remoteLabel }] : []),
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    const thread = (state: (typeof states)[number]) =>
      makeThreadFixture({
        environmentId: state === "long" ? longProject.environmentId : environmentId,
        id: ThreadId.make(`thread-${state}`),
        projectId: state === "long" ? longProject.id : shortProject.id,
        title:
          state === "long"
            ? "A thread title long enough that it can never fit on one sidebar line at all"
            : `Thread ${state}`,
        branch:
          state === "long"
            ? "feature/a-branch-name-long-enough-to-crowd-the-line-it-sits-on-too"
            : state === "plain"
              ? null
              : "fix/login",
        pinnedAt: state === "pinned" ? "2026-01-01T00:00:00.000Z" : null,
        ...(state === "working" && {
          runtime: {
            status: "running" as const,
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
        ...(state === "linked" && {
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 4242,
              url: "https://github.com/pingdotgg/t3code/pull/4242",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              snapshot: null,
              stack: null,
            },
          ],
          issues: [
            {
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
              scope: "example",
              key: "ABCDE-1234",
              projectId: shortProject.id,
              url: "https://linear.app/example/issue/ABCDE-1234",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              displayKey: "ABCDE-1234",
              title: "Login redirect loops",
            },
          ],
        }),
      });
    vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
      threadId === ThreadId.make("thread-linked") ? RUNNING_TERMINALS : [],
    );
    stack.defer(() => vi.mocked(useThreadRunningTerminalIds).mockRestore());
    // A server config is what lets rows show linked pull requests and issues.
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([environmentId, remoteId]));
    vi.mocked(useProjects).mockReturnValue([shortProject, longProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(states.map(thread));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: shortProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        {/* The app sidebar's width, so crowded lines have to fit it. */}
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const working = screen.getByRole("button", { name: "Working 1" });
    if (working.element().getAttribute("aria-expanded") !== "true") await userEvent.click(working);
    for (const state of states) {
      await expect.element(screen.getByText(thread(state).title).first()).toBeVisible();
    }
    if (!("hidden" in layout && layout.hidden.includes("pullRequest"))) {
      await expect.element(screen.getByRole("link", { name: /PR #4242/ })).toBeInTheDocument();
    }
    for (const [index, state] of states.entries()) {
      const item = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$="thread-${state}"]`,
      )!;
      const card = item.querySelector<HTMLElement>("[data-testid=sidebar-row-card] > div")!;
      const reserved =
        Number.parseFloat(getComputedStyle(item).containIntrinsicSize.replace("auto ", "")) / scale;
      expect(Math.round(item.getBoundingClientRect().height / scale), state).toBe(heights[index]);
      expect(reserved + 4, `${state} reserved`).toBe(
        ("reserved" in row ? row.reserved : heights)[index],
      );
      expect(overflowingParts(card), state).toEqual([]);
      const issueKey = card.querySelector<HTMLElement>(
        '[aria-label^="Issue ABCDE-1234"] span > span',
      );
      if (issueKey) {
        const button = issueKey.closest("button")!;
        const siblings = [...button.parentElement!.children].filter((child) => child !== button);
        // Past its old 64px cap (78px with the icon) the key takes only room the line's other
        // text leaves over.
        const grown = button.getBoundingClientRect().width / scale - 78;
        const clippedText = siblings.filter(
          (child) =>
            child.classList.contains("basis-0") &&
            [child, ...child.querySelectorAll("*")].some(
              (node) => node.scrollWidth > node.clientWidth,
            ),
        );
        if (clippedText.length > 0)
          expect(grown, `${state}: issue key took a label's room`).toBeLessThan(1.5);
        // And it is clipped only when it got at least the spacers' share of that room.
        if (issueKey.scrollWidth > issueKey.clientWidth) {
          const freeRoom = siblings
            .filter((child) => child.classList.contains("flex-1"))
            .reduce((sum, child) => sum + child.getBoundingClientRect().width / scale, 0);
          expect(freeRoom, `${state}: issue key clipped beside free room`).toBeLessThanOrEqual(
            Math.max(grown, 0) + 1,
          );
        }
      }
      if ("top" in layout && layout.top.at(-1) === "time") {
        const inlineTime = card.querySelector(":scope > div:first-child > .tabular-nums");
        expect(inlineTime, `${state}: time outside the status slot`).toBeNull();
      }
      if (state === "working") {
        // The status takes the time's place: on its line, or the top line when the time is hidden.
        const timeLine =
          (["middle", "bottom"] as const).find(
            (line) =>
              line in layout && (layout as Record<string, string[]>)[line]!.includes("time"),
          ) ?? "top";
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        let working: Node | null = null;
        while (working === null && walker.nextNode()) {
          if (walker.currentNode.textContent === "Working") working = walker.currentNode;
        }
        const lines = [...card.children];
        const statusLine = lines.findIndex((line) => line.contains(working));
        expect(statusLine, "working: line holding the status").toBe(
          timeLine === "top" ? 0 : timeLine === "bottom" ? lines.length - 1 : 1,
        );
      }
      // The environment shows wherever the layout places it, as on main, even with one machine.
      const resolved = resolveSidebarRowLayout(layout);
      const placesEnvironment = (["top", "middle", "bottom"] as const).some((line) =>
        resolved[line].some((token) => token.id === "environment"),
      );
      const environmentLabel = state === "long" && environments === 2 ? remoteLabel : "This Mac";
      const showsEnvironment =
        card.querySelector(`[aria-label="${environmentLabel}"]`) !== null ||
        card.textContent?.includes(environmentLabel) === true;
      expect(showsEnvironment, `${state}: environment shown`).toBe(placesEnvironment);
      const title = screen.getByText(thread(state).title, { exact: true }).first().element();
      expect(title.getBoundingClientRect().width, state).toBeGreaterThan(0);
      // Hover swaps the status label for the row's controls.
      await userEvent.hover(card);
      expect(overflowingParts(card), `${state} hovered`).toEqual([]);
    }
  });

  it("shows the running subagents badge on a Working thread with no pending background tasks", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const proj = project("t3code");
    const workingWithSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-subagents"),
      projectId: proj.id,
      title: "J: Three-Tier Telemetry Privacy Audit",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-active"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-active"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
      runningSubagentCount: 4,
    });
    const workingWithoutSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-solo"),
      projectId: proj.id,
      title: "Solo working thread",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-solo"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-solo"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
    });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      workingWithSubagents,
      workingWithoutSubagents,
    ]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const workingToggle = screen.getByRole("button", { name: /^Working\s*2$/ });
    if (workingToggle.element().getAttribute("aria-expanded") !== "true") {
      await userEvent.click(workingToggle);
    }

    await expect.element(screen.getByText(workingWithSubagents.title)).toBeVisible();
    await expect.element(screen.getByText(workingWithoutSubagents.title)).toBeVisible();

    const withBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-subagents"]',
    )!;
    const withoutBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-solo"]',
    )!;

    const badge = withBadgeRow.querySelector('[role="img"][aria-label="4 subagents running"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("4");
    expect(withoutBadgeRow.querySelector('[role="img"][aria-label*="subagent"]')).toBeNull();
  });
});

describe("sidebar thread group collapse", () => {
  // regression: #51884 toggling a group in Snoozed collapsed the same group in Active above it
  it("expands a group in Snoozed without collapsing it in Active", async () => {
    using stack = new DisposableStack();
    for (const key of ["t3code:sidebar:collapsed-groups", "t3code:sidebar:snoozed-expanded"]) {
      const previous = window.localStorage.getItem(key);
      stack.defer(() =>
        previous === null
          ? window.localStorage.removeItem(key)
          : window.localStorage.setItem(key, previous),
      );
    }
    window.localStorage.removeItem("t3code:sidebar:collapsed-groups");
    window.localStorage.setItem("t3code:sidebar:snoozed-expanded", "true");

    const proj = project("t3code");
    const group = { id: "shared-group", name: "Shared Group" };
    const thread = (id: string, snoozed: boolean) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(id),
        projectId: proj.id,
        title: id,
        group,
        ...(snoozed
          ? { snoozedAt: "2026-01-01T00:00:00.000Z", snoozedUntil: "2099-01-01T00:00:00.000Z" }
          : {}),
      });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      thread("active-1", false),
      thread("active-2", false),
      thread("snoozed-1", true),
      thread("snoozed-2", true),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([proj.environmentId]));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const heading = (section: string) =>
      screen.container.querySelector<HTMLButtonElement>(
        `button[data-sidebar-row="group:${section}:shared-group"]`,
      )!;
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(heading("snoozed"));
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "true");
    expect(heading("active").getAttribute("aria-expanded")).toBe("true");
  });
});

describe("sidebar thread group rows", () => {
  // regression: #62559 grouped rows drew the project icon after the layout hid it
  it("hides the project icon on a grouped row when the layout hides it", async () => {
    const previousSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { hidden: ["projectIcon"] },
    });
    await using _restore = {
      [Symbol.asyncDispose]: async () => __setClientSettingsForTests(previousSettings),
    };
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("grouped-thread"),
        title: "Grouped thread",
        group: { id: "icon-group", name: "Icon group" },
      }),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const groupedRow = () =>
      screen.container.querySelector<HTMLElement>('[data-testid="sidebar-row-outline"]');
    await expect.poll(groupedRow).not.toBeNull();

    expect(groupedRow()!.querySelector('[data-slot="project-monogram"]')).toBeNull();
  });
});

describe("sidebar thread hover card", () => {
  it("lays a right-to-left machine name out right to left", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const machineName = "حاسوب المكتب الرئيسي في الطابق الثاني";
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(activeProject.id, 0)]);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: activeProject.environmentId, label: machineName },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    await using screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </SharedTooltipProvider>,
    );

    await userEvent.hover(screen.getByText("Thread 0").first());

    const cardLine = () =>
      Array.from(document.querySelectorAll('[data-slot="tooltip-popup"] .truncate')).find(
        (element) => element.textContent === machineName,
      );
    await expect.poll(() => cardLine()?.getAttribute("dir")).toBe("rtl");
  });
});

describe("sidebar thread project name", () => {
  // regression: #57096 a thread in a repository's subfolder project showed the repository's name
  it("names a subfolder project, not its repository group, on the thread row", async () => {
    const repositoryIdentity = {
      canonicalKey: "github.com/example-org/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example-org/demo-repo.git",
      },
      provider: SourceControlProviderKind.make("github"),
      owner: "example-org",
      name: "demo-repo",
      displayName: "example-org/demo-repo",
      rootPath: "/projects/demo-repo",
    };
    const root = {
      ...project("demo-repo"),
      workspaceRoot: "/projects/demo-repo",
      repositoryIdentity,
    };
    const storefront = {
      ...project("storefront"),
      workspaceRoot: "/projects/demo-repo/apps/storefront",
      repositoryIdentity,
    };
    vi.mocked(useProjects).mockReturnValue([root, storefront]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(storefront.id, 0)]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Thread 0, storefront" }))
      .toBeInTheDocument();
  });
});
