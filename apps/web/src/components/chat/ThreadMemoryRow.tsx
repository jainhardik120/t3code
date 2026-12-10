/* oxlint-disable t3code/no-untranslated-copy -- self-hosted feature, English only */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { BrainIcon } from "lucide-react";

import { useRightPanelStore } from "~/rightPanelStore";
import { serverEnvironment } from "~/state/server";
import { joinHostPath } from "../files/filePath";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

/** Claude Code keys auto memory by repo root, with every non-alphanumeric character as `-`. */
export function claudeMemoryFolder(homeDirectory: string, projectRoot: string): string {
  const slug = projectRoot.replace(/[^a-zA-Z0-9]/g, "-");
  return joinHostPath(homeDirectory, `.claude/projects/${slug}/memory`);
}

export function ThreadMemoryRow(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectRoot: string;
}) {
  const homeDirectory = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
  )?.homeDirectory;
  if (!homeDirectory) return null;
  return (
    <ThreadDetailsControl
      onClick={() =>
        useRightPanelStore
          .getState()
          .openFile(
            { environmentId: props.environmentId, threadId: props.threadId },
            claudeMemoryFolder(homeDirectory, props.projectRoot),
          )
      }
    >
      <BrainIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
      <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>Claude memory</span>
    </ThreadDetailsControl>
  );
}
