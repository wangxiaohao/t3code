import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { readBrowserClientSettings, writeBrowserClientSettings } from "~/clientPersistenceStorage";
import { __resetClientSettingsPersistenceForTests } from "~/hooks/useSettings";
import "~/index.css";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";

import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";
const now = Date.parse("2026-01-01T00:00:00.000Z");

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

function claude(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt,
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(
        screen.getByText(
          "T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex CLI subscription login to see limits here.",
        ),
      )
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

it("moves providers in DOM order, preserves focus and restores the order from storage", async () => {
  const storageKey = "t3code:client-settings:v1";
  const original = localStorage.getItem(storageKey);
  writeBrowserClientSettings(DEFAULT_CLIENT_SETTINGS);
  __resetClientSettingsPersistenceForTests();
  const renderPools = (drivers: readonly string[]) => (
    <UsageLimitsPooled
      presentations={
        new Map([
          [
            EnvironmentId.make("desk"),
            {
              entry: { target: { label: "Desk" } },
              serverConfig: {
                providers: drivers.map((driver): ServerProvider => ({
                  ...managedChatGpt(driver, driver),
                  driver: ProviderDriverKind.make(driver),
                  usageLimits: {
                    checkedAt,
                    windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 20 }],
                  },
                })),
              },
            },
          ],
        ])
      }
      now={Date.parse(checkedAt)}
    />
  );
  const orderIn = (container: HTMLElement) =>
    [...container.querySelectorAll("h2")].map((heading) => heading.textContent);
  try {
    await using screen = await render(renderPools(["codex", "claudeAgent", "cursor"]));
    expect(orderIn(screen.container)).toEqual(["Codex", "Claude", "Grok Build"]);
    const claudeUp = screen.getByRole("button", { name: "Move Claude up" });
    await expect.element(claudeUp).toHaveAttribute("aria-disabled", "false");
    (claudeUp.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(claudeUp).toHaveFocus();
    await expect.element(claudeUp).toHaveAttribute("aria-disabled", "true");
    expect(orderIn(screen.container)).toEqual(["Claude", "Codex", "Grok Build"]);

    await screen.rerender(renderPools(["claudeAgent", "cursor"]));
    const claudeDown = screen.getByRole("button", { name: "Move Claude down" });
    await claudeDown.click();
    await expect.element(claudeDown).toHaveFocus();
    expect(orderIn(screen.container)).toEqual(["Grok Build", "Claude"]);
    await vi.waitFor(() =>
      expect(readBrowserClientSettings()?.usageLimitsProviderOrder).toEqual([
        "cursor",
        "codex",
        "claudeAgent",
      ]),
    );

    await screen.unmount();
    __resetClientSettingsPersistenceForTests();
    await using reopened = await render(
      renderPools(["antigravity", "claudeAgent", "codex", "cursor"]),
    );
    await vi.waitFor(() =>
      expect(orderIn(reopened.container)).toEqual(["Grok Build", "Codex", "Claude", "Antigravity"]),
    );
  } finally {
    __resetClientSettingsPersistenceForTests();
    if (original === null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, original);
  }
});

it.each([
  ["default account resets first", "2026-01-03T00:00:00.000Z", "2026-01-07T00:00:00.000Z"],
  ["second account resets first", "2026-01-07T00:00:00.000Z", "2026-01-03T00:00:00.000Z"],
])("popover badges match the model picker when the %s", async (_, defaultReset, secondReset) => {
  const providers = [
    claude("claudeAgent", 88, defaultReset),
    claude("claudeAgent_2", 0, secondReset),
  ];
  const entries = deriveProviderInstanceEntries(providers);
  const [defaultBadge, secondBadge] = entries.map((entry) =>
    resolveProviderInstanceInitials(entry, entries),
  );
  expect(defaultBadge).not.toBe(secondBadge);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  const popoverBadge = async (segment: RegExp, left: string) => {
    await screen.getByRole("button", { name: segment }).first().hover();
    // The outgoing segment's panel stays mounted while the shared popover moves.
    const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
    await expect.poll(() => panel()?.textContent).toContain(left);
    return panel()?.querySelector("[aria-hidden]:not(svg)")?.textContent;
  };
  expect({
    default: await popoverBadge(/12% left/, "12%"),
    second: await popoverBadge(/100% left/, "100%"),
  }).toEqual({ default: defaultBadge, second: secondBadge });
});
