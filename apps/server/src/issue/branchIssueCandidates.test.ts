import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { describe, expect, it } from "vite-plus/test";

import { extractBranchIssueCandidates } from "./branchIssueCandidates.ts";

const gitlab = {
  tracker: IssueTrackerKind.make("gitlab"),
  host: "gitlab.com",
  scope: "team/project",
  standalone: false,
};
const linear = {
  tracker: IssueTrackerKind.make("linear"),
  host: "linear.app",
  scope: "ENG",
  standalone: true,
};

describe("extractBranchIssueCandidates", () => {
  it.each([
    ["feature/990-conversation-form-selection", "990"],
    ["feature/1045-online-llm-latency", "1045"],
    ["1045-slug", "1045"],
    ["alice/1045-slug", "1045"],
    ["fix/42", "42"],
    ["fix/42_crash", "42"],
    ["issue/42", "42"],
    ["fix/#42", "42"],
    ["feature/GL-42", "42"],
    ["feature/12345678-long-id", "12345678"],
    ["feature/123456789-very-long-id", "123456789"],
    ["feature/123456789012345678901-full-id", "123456789012345678901"],
  ])("extracts the complete number from %s", (branch, key) => {
    expect(extractBranchIssueCandidates(branch, [gitlab])).toEqual({
      lookups: [{ binding: gitlab, key }],
      searchedKeys: ["#" + key],
    });
  });

  it.each([
    "main",
    "local/sidebar-branch",
    "release/2026-11-27",
    "hotfix/20261127-patch",
    "feature/3.8-flash",
    "release/2.1.0",
    "release/v2.1.0",
    "feature/gpt-5",
    "feature/phase-2",
    "fix/node-22",
    "feature/gl-4",
    "feature/a#42",
    "feature/#42x",
    "feature/0",
  ])("ignores %s without a reference", (branch) => {
    expect(extractBranchIssueCandidates(branch, [linear, gitlab])).toEqual({
      lookups: [],
      searchedKeys: [],
    });
  });

  it("matches standalone scope prefixes literally", () => {
    const binding = { ...linear, scope: "TEAM.X" };
    expect(extractBranchIssueCandidates("alice/teamYx-2/team.x-1", [binding])).toEqual({
      lookups: [{ binding, key: "TEAM.X-1" }],
      searchedKeys: ["TEAM.X-1"],
    });
  });

  it("keeps standalone, upstream and fork lookup order and deduplicates each identity", () => {
    const fork = { ...gitlab, scope: "alice/project" };
    const github = { ...gitlab, tracker: IssueTrackerKind.make("github"), host: "github.com" };
    expect(
      extractBranchIssueCandidates("alice/eng-123-desc/#42/GL-7/42-fix/105", [
        linear,
        gitlab,
        { ...gitlab, host: "GITLAB.COM" },
        fork,
        github,
      ]),
    ).toEqual({
      lookups: [
        { binding: linear, key: "ENG-123" },
        { binding: gitlab, key: "42" },
        { binding: gitlab, key: "7" },
        { binding: gitlab, key: "105" },
        { binding: fork, key: "42" },
        { binding: fork, key: "7" },
        { binding: fork, key: "105" },
        { binding: github, key: "42" },
        { binding: github, key: "105" },
      ],
      searchedKeys: ["ENG-123", "#42", "#7", "#105"],
    });
  });
});
