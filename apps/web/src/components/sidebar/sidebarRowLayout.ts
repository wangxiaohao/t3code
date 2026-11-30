import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  serializeSidebarRowLayout,
  type SidebarRowLayout,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import type { ClientSettings, ClientSettingsPatch } from "@t3tools/contracts/settings";
import { useClientSettings } from "../../hooks/useSettings";

export * from "@t3tools/client-runtime/thread-row-layout";

const SHARED_TEXT_CLASS_NAME = "min-w-0 max-w-max basis-0 grow-[100]";

/**
 * Text items split a crowded line evenly and give back what they don't need, so a short branch
 * keeps its full width beside a long project name. Spacers get only what the text leaves over.
 */
export function sidebarRowItemFlexClassName(token: SidebarRowToken, titleStretches: boolean) {
  switch (token.id) {
    case "spacer":
      return "min-w-0 flex-1";
    case "title":
      // A crowded line still leaves the title a few characters.
      return titleStretches
        ? "min-w-12 basis-0 grow-[100]"
        : "min-w-12 max-w-max basis-0 grow-[100]";
    case "projectName":
      return SHARED_TEXT_CLASS_NAME;
    case "branch":
    case "environment":
      return token.form === "compact" ? "shrink-0" : SHARED_TEXT_CLASS_NAME;
    default:
      return "shrink-0";
  }
}

type SidebarRowPreferences = Pick<
  ClientSettings,
  "sidebarRowLayout" | "sidebarShowBranchName" | "sidebarShowMachineName"
>;
type SidebarRowLabel = "branch" | "environment";
export type WebSidebarRowLayout = SidebarRowLayout & { readonly keepLegacyMetadataLine?: true };

function setSidebarRowLabelVisible(
  layout: SidebarRowLayout,
  id: SidebarRowLabel,
  visible: boolean,
) {
  if (visible === !layout.hidden.some((token) => token.id === id)) return layout;
  if (!visible) return moveSidebarRowToken(layout, id, "hidden", layout.hidden.length);
  const index = id === "environment" && layout.bottom[0]?.id === "branch" ? 1 : 0;
  return moveSidebarRowToken(layout, id, "bottom", index);
}

export function resolveWebSidebarRowLayout(settings: SidebarRowPreferences): WebSidebarRowLayout {
  const stored = settings.sidebarRowLayout;
  if (["top", "middle", "bottom", "hidden"].some((line) => (stored[line]?.length ?? 0) > 0)) {
    return resolveSidebarRowLayout(stored);
  }
  const withBranch = setSidebarRowLabelVisible(
    DEFAULT_SIDEBAR_ROW_LAYOUT,
    "branch",
    settings.sidebarShowBranchName,
  );
  return {
    ...setSidebarRowLabelVisible(withBranch, "environment", settings.sidebarShowMachineName),
    keepLegacyMetadataLine: true,
  };
}

export function sidebarRowLabelPatch(
  settings: SidebarRowPreferences,
  id: SidebarRowLabel,
  visible: boolean,
): ClientSettingsPatch {
  const legacy =
    id === "branch" ? { sidebarShowBranchName: visible } : { sidebarShowMachineName: visible };
  const layout = resolveWebSidebarRowLayout(settings);
  if (layout.keepLegacyMetadataLine) return legacy;
  return {
    ...legacy,
    sidebarRowLayout: serializeSidebarRowLayout(setSidebarRowLabelVisible(layout, id, visible)),
  };
}

export function useWebSidebarRowLayout() {
  const sidebarRowLayout = useClientSettings((settings) => settings.sidebarRowLayout);
  const sidebarShowBranchName = useClientSettings((settings) => settings.sidebarShowBranchName);
  const sidebarShowMachineName = useClientSettings((settings) => settings.sidebarShowMachineName);
  return resolveWebSidebarRowLayout({
    sidebarRowLayout,
    sidebarShowBranchName,
    sidebarShowMachineName,
  });
}
