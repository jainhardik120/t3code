/* oxlint-disable t3code/no-untranslated-copy -- self-hosted feature, English only */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";

import { useThreadUsageCost } from "../../state/usage";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow } from "./ThreadDetailsUsage";

/** What the thread's provider session cost, priced from its transcript like the usage page. */
export function ThreadDetailsSessionCost(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const cost = useThreadUsageCost(props.environmentId, props.threadId);
  if (cost === null || cost.costSource === "unpriced") return null;
  const estimated = cost.costSource === "modelPriced";
  return (
    <ThreadDetailsSection
      headingId="thread-details-session-cost-heading"
      title="Session cost"
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label="Session cost"
          fill={null}
          tone={null}
          value={`${formatUsd(cost.costUsd)}${estimated ? "*" : ""}`}
          description={estimated ? ["Estimated at full API rates"] : []}
          tooltip={
            <>
              <span className="text-foreground">Session cost: {formatUsd(cost.costUsd)}</span>
              {estimated ? (
                <span className="text-muted-foreground">* Estimated at full API rates</span>
              ) : null}
            </>
          }
          opensUsage
        />
      </div>
    </ThreadDetailsSection>
  );
}
