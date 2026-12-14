/** Group read and write powers by resource unless each action has its own label. */

import { useState } from "react";
import { CheckIcon, EyeIcon, PencilIcon, SearchIcon } from "lucide-react";

import { EmptyState } from "@/components/empty-state";
import { Input } from "@/components/ui/input";
import { Text } from "@/components/ui/text";
import { cn } from "@/lib/utils";
import { resourceLabel, resourceOf } from "@/lib/connectorModel";
import type {
  ConnectorCapabilityView,
  ConnectorView,
} from "@/components/integrations/useConnectorViews";

interface ResourceGroup {
  resource: string;
  label: string;
  read?: ConnectorCapabilityView;
  write?: ConnectorCapabilityView;
  asset?: string;
}

export function PowerSelector({
  view,
  isOn,
  onToggle,
  actionLabel,
  noteFor,
}: {
  view: ConnectorView;
  /** Whether `provider:action` is currently granted. */
  isOn: (action: string) => boolean;
  /** A bulk change must reach the form in one update. */
  onToggle: (actions: string[], on: boolean) => void;
  /** Show one row per action when the provider has distinct action labels. */
  actionLabel?: (action: string) => string;
  /** Optional caution note beside a resource row (e.g. an orphaned grant). */
  noteFor?: (resource: string) => string | undefined;
}) {
  const [q, setQ] = useState("");

  const groups: ResourceGroup[] = [];
  const byResource = new Map<string, ResourceGroup>();
  for (const cap of view.capabilities) {
    const resource = actionLabel ? cap.action : resourceOf(cap.action);
    let g = byResource.get(resource);
    if (!g) {
      g = { resource, label: actionLabel?.(resource) ?? resourceLabel(resource) };
      byResource.set(resource, g);
      groups.push(g);
    }
    if (cap.access === "write") g.write = cap;
    else g.read = cap;
    if (cap.asset) g.asset = cap.asset;
  }

  const ql = q.trim().toLowerCase();
  const shown = ql
    ? groups.filter((g) => g.label.toLowerCase().includes(ql) || g.resource.includes(ql))
    : groups;
  const granted = view.capabilities.filter((c) => isOn(c.action)).length;
  const reads = view.capabilities.filter((c) => c.access === "read").map((c) => c.action);
  const actions = view.capabilities.map((c) => c.action);

  return (
    <div>
      <div className="flex items-center gap-2.5 px-3.5 py-2">
        <div className="relative flex-1">
          <SearchIcon className="absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="h-8 pl-8 text-sm"
            placeholder={`Filter ${groups.length} powers`}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <Text variant="label" tone="muted" className="text-2xs whitespace-nowrap">
          {granted} on
        </Text>
        <button
          type="button"
          className="text-xs font-semibold text-foreground underline underline-offset-4 decoration-border hover:decoration-current"
          onClick={() => onToggle(reads, true)}
        >
          All reads
        </button>
        {granted > 0 && (
          <button
            type="button"
            className="text-xs font-semibold text-foreground underline underline-offset-4 decoration-border hover:decoration-current"
            onClick={() => onToggle(actions, false)}
          >
            Clear
          </button>
        )}
      </div>
      <div className="max-h-72 overflow-y-auto border-t border-border/60">
        {shown.map((g) => {
          const readOn = g.read ? isOn(g.read.action) : false;
          const writeOn = g.write ? isOn(g.write.action) : false;
          const note = noteFor?.(g.resource);
          return (
            <div
              key={g.resource}
              className="flex items-center gap-2.5 border-t border-border/40 px-3.5 py-1.5 first:border-t-0"
            >
              <span
                className={cn(
                  "flex-1 text-sm",
                  readOn || writeOn ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {g.label}
              </span>
              {note && <span className="text-2xs text-instrument-caution">{note}</span>}
              {g.asset && (
                <span className="text-2xs text-muted-foreground">{g.asset.replace(/_/g, " ")}</span>
              )}
              <div className="flex gap-1.5">
                {g.read && (
                  <AccessPill
                    resource={g.label}
                    label="Read"
                    icon="read"
                    on={readOn}
                    onClick={() => onToggle([g.read!.action], !readOn)}
                  />
                )}
                {g.write && (
                  <AccessPill
                    resource={g.label}
                    label="Write"
                    icon="write"
                    on={writeOn}
                    onClick={() => onToggle([g.write!.action], !writeOn)}
                  />
                )}
              </div>
            </div>
          );
        })}
        {shown.length === 0 && (
          <EmptyState inline className="px-3.5 py-4">
            No powers match "{q}".
          </EmptyState>
        )}
      </div>
    </div>
  );
}

function AccessPill({
  resource,
  label,
  icon,
  on,
  onClick,
}: {
  resource: string;
  label: string;
  icon: "read" | "write";
  on: boolean;
  onClick: () => void;
}) {
  const write = icon === "write";
  const Icon = on ? CheckIcon : write ? PencilIcon : EyeIcon;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      aria-label={`${on ? "Granted" : "Grant"} ${label.toLowerCase()} · ${resource}`}
      className={cn(
        "inline-flex items-center gap-1 rounded-sm border px-2 py-0.5 text-2xs font-medium capitalize transition-colors",
        on
          ? write
            ? "border-instrument-caution/55 bg-instrument-caution/15 text-foreground"
            : "border-primary/55 bg-primary/15 text-foreground"
          : "border-border text-muted-foreground hover:text-foreground",
      )}
    >
      <Icon
        className={cn(
          "size-3",
          on && write && "text-instrument-caution",
          on && !write && "text-primary",
        )}
      />
      {label}
    </button>
  );
}
