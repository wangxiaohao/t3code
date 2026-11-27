import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  threadIssueKeyOf,
  type ScopedThreadRef,
  type ThreadIssueScanCandidate,
} from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import { useRef, useState } from "react";

import { m } from "~/i18n/messages";
import { issueEnvironment } from "~/state/issues";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { IssueGlyph, issueTrackerPresentation } from "../issue/issuePresentation";
import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function SidebarIssueScanButton({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const scanThread = useAtomCommand(issueEnvironment.scanThread, { reportFailure: false });
  const linkIssue = useAtomCommand(threadEnvironment.linkIssue, { reportFailure: false });
  const [scanning, setScanning] = useState(false);
  const [candidates, setCandidates] = useState<ReadonlyArray<ThreadIssueScanCandidate> | null>(
    null,
  );
  const [linkingKey, setLinkingKey] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const { environmentId, threadId } = threadRef;

  const scan = async () => {
    if (scanning || candidates !== null || linkingKey !== null) return;
    setScanning(true);
    const result = await scanThread({ environmentId, input: { threadId } });
    setScanning(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not scan for issues")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The issue tracker request failed.")),
        ),
      });
      return;
    }

    const outcome = result.value;
    switch (outcome.status) {
      case "linked":
        toastManager.add({
          type: "success",
          title: m(msg("Linked {key}", { key: outcome.issue.displayKey })),
          description: outcome.issue.title,
        });
        break;
      case "candidates":
        setCandidates(outcome.candidates);
        break;
      case "no-match":
        switch (outcome.reason) {
          case "no-branch":
            toastManager.add({ type: "info", title: m(msg("No branch on this thread")) });
            break;
          case "no-reference":
            toastManager.add({
              type: "info",
              title: m(msg("No issue reference in branch")),
              description: outcome.branch ?? undefined,
            });
            break;
          case "not-found":
            toastManager.add({
              type: "info",
              title: m(msg("No matching issue found")),
              description: outcome.searchedKeys.join(", "),
            });
            break;
        }
        break;
    }
  };

  const linkCandidate = async (candidate: ThreadIssueScanCandidate) => {
    if (linkingKey !== null) return;
    setLinkingKey(threadIssueKeyOf(candidate));
    const result = await linkIssue({
      environmentId,
      input: { threadId, ...candidate, source: "manual" },
    });
    setLinkingKey(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not link the issue")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The server refused it.")),
        ),
      });
      return;
    }
    setCandidates(null);
  };

  const label = scanning ? gt("Scanning branch for issue…") : gt("Scan branch for linked issue");
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <InlineButton
              ref={triggerRef}
              tone="muted"
              aria-label={label}
              aria-busy={scanning || undefined}
              data-testid={`sidebar-issue-scan-${threadId}`}
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={(event) => {
                event.stopPropagation();
                void scan();
              }}
            />
          }
        >
          {scanning ? (
            <Spinner size="xs" tone="muted" aria-hidden role={undefined} />
          ) : (
            <span className="contents text-muted-foreground/60 transition-colors hover:text-foreground">
              <IssueGlyph.issue aria-hidden className="size-3 shrink-0" />
            </span>
          )}
        </TooltipTrigger>
        <TooltipPopup>{label}</TooltipPopup>
      </Tooltip>
      {candidates !== null && candidates.length > 0 ? (
        <Popover
          open
          onOpenChange={(open) => {
            if (!open) setCandidates(null);
          }}
        >
          <PopoverPopup
            anchor={triggerRef}
            finalFocus={triggerRef}
            side="top"
            align="end"
            width="md"
            padding="compact"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            <PopoverTitle>{gt("Select an issue to link")}</PopoverTitle>
            <ul className="mt-1.5">
              {candidates.map((candidate) => {
                const { Icon } = issueTrackerPresentation(candidate.tracker);
                const key = threadIssueKeyOf(candidate);
                return (
                  <li key={key}>
                    <button
                      type="button"
                      aria-busy={linkingKey === key || undefined}
                      disabled={linkingKey !== null}
                      className="flex w-full items-start gap-2 rounded-sm px-1.5 py-1.5 text-left text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => void linkCandidate(candidate)}
                    >
                      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
                      <span className="min-w-0">
                        <span className="font-medium">{candidate.displayKey}</span>{" "}
                        <span className="wrap-anywhere">{candidate.title}</span>
                        <span className="block break-all text-muted-foreground text-xs">
                          {candidate.scope}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </PopoverPopup>
        </Popover>
      ) : null}
    </>
  );
}
