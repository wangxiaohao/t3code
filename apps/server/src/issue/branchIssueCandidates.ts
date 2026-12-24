import { threadIssueKeyOf, type IssueTrackerKind } from "@t3tools/contracts/issue";

export interface BranchIssueScope {
  readonly tracker: IssueTrackerKind;
  readonly host: string;
  readonly scope: string;
  readonly standalone: boolean;
}

export interface BranchIssueLookup<Binding extends BranchIssueScope> {
  readonly binding: Binding;
  readonly key: string;
}

const numericTrackers = new Set<string>([
  "gitlab",
  "github",
  "forgejo",
  "azure-devops",
  "tanstack-source",
]);

const separatedDate = /^\d{4}[-_.]\d{2}[-_.]\d{2}(?:$|[-_.])/;
const compactDate = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:$|[-_])/;

export function extractBranchIssueCandidates<Binding extends BranchIssueScope>(
  branch: string,
  scopes: ReadonlyArray<Binding>,
): {
  readonly lookups: ReadonlyArray<BranchIssueLookup<Binding>>;
  readonly searchedKeys: ReadonlyArray<string>;
} {
  const explicitNumbers = Array.from(
    branch.matchAll(/(?<![A-Za-z0-9])#([1-9]\d*)(?![A-Za-z0-9])/g),
    (match) => match[1]!,
  );
  const gitLabNumbers = Array.from(
    branch.matchAll(/(?:^|[/_.-])GL-([1-9]\d*)(?=$|[/_.-])/g),
    (match) => match[1]!,
  );
  const segmentNumbers = branch.split("/").flatMap((segment) => {
    if (separatedDate.test(segment) || compactDate.test(segment)) return [];
    const number = /^([1-9]\d*)(?:$|[-_])/.exec(segment)?.[1];
    return number === undefined ? [] : [number];
  });

  const lookups = new Map<string, BranchIssueLookup<Binding>>();
  const searchedKeys = new Set<string>();
  for (const binding of scopes) {
    let keys: ReadonlyArray<string>;
    if (binding.standalone) {
      const scope = binding.scope.toUpperCase();
      const pattern = new RegExp(
        "(?:^|[/_.-])" +
          scope.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&") +
          "-([1-9]\\d*)(?=$|[/_.-])",
        "gi",
      );
      keys = Array.from(branch.matchAll(pattern), (match) => scope + "-" + match[1]!);
    } else if (numericTrackers.has(binding.tracker)) {
      keys = [
        ...explicitNumbers,
        ...(binding.tracker === "gitlab" ? gitLabNumbers : []),
        ...segmentNumbers,
      ];
    } else {
      continue;
    }
    for (const key of keys) {
      const identity = threadIssueKeyOf({ ...binding, key });
      if (!lookups.has(identity)) lookups.set(identity, { binding, key });
      searchedKeys.add(binding.standalone ? key : "#" + key);
    }
  }
  return { lookups: [...lookups.values()], searchedKeys: [...searchedKeys] };
}
