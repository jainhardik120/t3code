/* oxlint-disable t3code/no-untranslated-copy -- self-hosted feature, English only */
import { Link } from "@tanstack/react-router";
import type { UsageProviderKind } from "@t3tools/contracts";
import { formatCount, formatDayShort, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import type { ProjectTotals, SessionTotals } from "@t3tools/shared/usageMerge";
import { ExternalLinkIcon } from "lucide-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { PROVIDER_PRESENTATION } from "./usageProviders";

/**
 * Sessions are unbounded -- a busy month runs to hundreds -- so the table shows
 * the costliest slice and says how many it left out rather than rendering every
 * row or truncating silently.
 */
const SESSION_ROW_LIMIT = 50;

/**
 * Shortens a working directory for display: the last two segments carry the
 * useful identity, and the full path stays available on hover.
 */
function projectLabel(projectPath: string): string {
  if (projectPath.length === 0) return "Unknown project";
  const segments = projectPath.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return projectPath;
  return segments.slice(-2).join("/");
}

function ProjectName({ projectPath }: { readonly projectPath: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="block truncate" />}>
        {projectLabel(projectPath)}
      </TooltipTrigger>
      <TooltipPopup>{projectPath || "Unknown project"}</TooltipPopup>
    </Tooltip>
  );
}

/** Usage per working directory, with one column per harness that has usage. */
export function ProjectBreakdown({
  projects,
  providers,
}: {
  readonly projects: readonly ProjectTotals[];
  readonly providers: readonly UsageProviderKind[];
}) {
  return (
    <table className="w-full table-fixed text-sm">
      {/* Only the name column is sized; table-fixed splits the remainder evenly,
      so this holds for however many harnesses have usage. */}
      <colgroup>
        <col className="w-[34%]" />
      </colgroup>
      <thead>
        <tr className="border-b border-border text-left text-xs text-muted-foreground">
          <th className="py-2 font-normal">Project</th>
          {providers.map((provider) => (
            <th key={provider} className="py-2 text-right font-normal">
              {PROVIDER_PRESENTATION[provider].label}
            </th>
          ))}
          <th className="py-2 text-right font-normal">Total</th>
          <th className="py-2 text-right font-normal">Tokens</th>
          <th className="py-2 text-right font-normal">Sessions</th>
        </tr>
      </thead>
      <tbody>
        {projects.length === 0 ? (
          <tr>
            <td colSpan={providers.length + 4} className="py-6 text-center text-muted-foreground">
              No activity in this window.
            </td>
          </tr>
        ) : (
          projects.map((project) => (
            <tr key={project.projectPath} className="border-b border-border/50">
              <td className="py-2 pr-4 text-foreground">
                <ProjectName projectPath={project.projectPath} />
              </td>
              {providers.map((provider) => (
                <td key={provider} className="py-2 text-right text-muted-foreground tabular-nums">
                  {formatUsd(project.byProvider.get(provider)?.costUsd ?? 0)}
                </td>
              ))}
              <td className="py-2 text-right text-foreground tabular-nums">
                {formatUsd(project.costUsd)}
              </td>
              <td className="py-2 text-right text-muted-foreground tabular-nums">
                {formatTokens(project.totalTokens)}
              </td>
              <td className="py-2 text-right text-muted-foreground tabular-nums">
                {formatCount(project.sessions)}
              </td>
            </tr>
          ))
        )}
      </tbody>
    </table>
  );
}

/**
 * Usage per transcript session, costliest first.
 *
 * A session that T3 Code drove links to its thread and shows that thread's
 * title. Sessions started outside T3 Code have neither: an identical transcript
 * with nothing on this server to open, so they stay plain rows.
 */
export function SessionBreakdown({ sessions }: { readonly sessions: readonly SessionTotals[] }) {
  const shown = sessions.slice(0, SESSION_ROW_LIMIT);
  const hidden = sessions.length - shown.length;

  return (
    <div className="flex flex-col gap-2">
      {/* Fixed layout: titles are long and arbitrary, so the columns are sized
      up front and the text truncated into them. Under auto layout the title
      column collapses to its minimum and the numbers drift to the far edge. */}
      <table className="w-full table-fixed text-sm">
        <colgroup>
          <col className="w-[38%]" />
          <col className="w-[22%]" />
          <col className="w-[13%]" />
          <col className="w-[13%]" />
          <col className="w-[14%]" />
        </colgroup>
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="py-2 font-normal">Session</th>
            <th className="py-2 font-normal">Project</th>
            <th className="py-2 text-right font-normal">Cost</th>
            <th className="py-2 text-right font-normal">Tokens</th>
            <th className="py-2 text-right font-normal">Last active</th>
          </tr>
        </thead>
        <tbody>
          {shown.length === 0 ? (
            <tr>
              <td colSpan={5} className="py-6 text-center text-muted-foreground">
                No activity in this window.
              </td>
            </tr>
          ) : (
            shown.map((session) => (
              <tr key={session.sessionId} className="border-b border-border/50">
                <td className="py-2 pr-4 text-foreground">
                  <span className="flex min-w-0 items-center gap-2">
                    <ProviderMark provider={session.provider} className="size-3.5" />
                    <SessionLabel session={session} />
                  </span>
                </td>
                <td className="py-2 pr-4 text-muted-foreground">
                  <ProjectName projectPath={session.projectPath} />
                </td>
                <td className="py-2 text-right text-foreground tabular-nums">
                  {formatUsd(session.costUsd)}
                </td>
                <td className="py-2 text-right text-muted-foreground tabular-nums">
                  {formatTokens(session.totalTokens)}
                </td>
                <td className="py-2 text-right text-muted-foreground tabular-nums">
                  {formatDayShort(session.lastDay)}
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      {hidden > 0 && (
        <p className="text-xs text-muted-foreground">
          Showing the {formatCount(shown.length)} costliest of {formatCount(sessions.length)}{" "}
          sessions.
        </p>
      )}
    </div>
  );
}

/**
 * A session's name, linked to its thread when there is one.
 *
 * Opens in a new tab so reading the table is not interrupted by navigating away
 * from it.
 */
function SessionLabel({ session }: { readonly session: SessionTotals }) {
  const title = session.threadTitle ?? null;
  const tooltip = `${session.sessionId}\n${session.models.join(", ")}`;
  // Every flex ancestor needs min-w-0 or truncate never engages: the row grows
  // to fit the longest title instead of clipping it, which is what pushed the
  // link icon out of its cell and into the next column.
  const label =
    title === null ? (
      <span className="truncate font-mono text-xs">{session.sessionId.slice(0, 8)}</span>
    ) : (
      <span className="truncate">{title}</span>
    );

  if (session.threadId === null || session.environmentId === null) {
    return (
      <Tooltip>
        <TooltipTrigger render={<span className="flex min-w-0 items-center" />}>
          {label}
        </TooltipTrigger>
        <TooltipPopup className="whitespace-pre-line">{tooltip}</TooltipPopup>
      </Tooltip>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/$environmentId/$threadId"
            params={{ environmentId: session.environmentId, threadId: session.threadId }}
            target="_blank"
            rel="noreferrer"
            className="flex min-w-0 items-center gap-1.5 text-foreground hover:underline"
          />
        }
      >
        {label}
        <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
      </TooltipTrigger>
      <TooltipPopup className="whitespace-pre-line">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

function ProviderMark({
  provider,
  className,
}: {
  readonly provider: UsageProviderKind;
  readonly className: string;
}) {
  const presentation = PROVIDER_PRESENTATION[provider];
  return (
    <ProviderInstanceIcon
      driverKind={presentation.driverKind}
      displayName={presentation.label}
      iconClassName={className}
    />
  );
}
