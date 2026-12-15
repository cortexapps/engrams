import { useId, memo, useCallback, type Dispatch, type SetStateAction } from "react";
import { CornerDownRightIcon, PlusIcon, XIcon } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { accessOf, humanizeAction, powerAccess } from "@/lib/connectorModel";
import { AccessTag } from "./chips";
import type { Operation } from "./ToolReview";
let nextOpId = 1;
export interface OpRow {
  id: number;
  grant: string;
  kind: "rest" | "graphql" | "tool";
  tool: string;
  read: boolean;
  method: string;
  path: string;
  operation: string;
  field: string;
}
export const newOp = (): OpRow => ({
  id: nextOpId++,
  grant: "",
  kind: "rest",
  tool: "",
  read: false,
  method: "GET",
  path: "",
  operation: "mutation",
  field: "",
});

const OperationRow = memo(function OperationRow({
  powerList,
  op: o,
  enabled,
  provider,
  onPatch,
  onRemove,
}: {
  powerList: string;
  op: OpRow;
  enabled: boolean;
  provider: string;
  onPatch: (id: number, patch: Partial<OpRow>) => void;
  onRemove: (id: number) => void;
}) {
  const g = o.grant.trim();
  const access =
    o.kind === "tool"
      ? o.read
        ? "read"
        : "write"
      : powerAccess(
          g,
          o.kind === "graphql" ? (o.operation === "query" ? "read" : "write") : accessOf(o.method),
        );
  return (
    <div className="flex flex-col gap-1.5">
      <div className="grid grid-cols-[1fr_2rem] sm:grid-cols-[1fr_7rem_1.6fr_2rem] items-center gap-2">
        <Input
          className="font-mono text-xs"
          list={powerList}
          placeholder="issues:read"
          aria-label="Power name"
          spellCheck={false}
          value={o.grant}
          onChange={(e) => onPatch(o.id, { grant: e.target.value.replace(/\s/g, "") })}
        />
        <Select value={o.kind} onValueChange={(v) => onPatch(o.id, { kind: v as OpRow["kind"] })}>
          <SelectTrigger className="text-xs" aria-label="operation kind">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {enabled && <SelectItem value="tool">MCP tool</SelectItem>}
            <SelectItem value="rest">REST</SelectItem>
            <SelectItem value="graphql">GraphQL</SelectItem>
          </SelectContent>
        </Select>
        {o.kind === "graphql" ? (
          <div className="grid grid-cols-[7rem_1fr] gap-2">
            <Select value={o.operation} onValueChange={(v) => onPatch(o.id, { operation: v })}>
              <SelectTrigger className="font-mono text-xs" aria-label="graphql operation">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="query">query</SelectItem>
                <SelectItem value="mutation">mutation</SelectItem>
                <SelectItem value="subscription">subscription</SelectItem>
              </SelectContent>
            </Select>
            <Input
              className="font-mono text-xs"
              placeholder="mergePullRequest"
              aria-label="graphql field"
              spellCheck={false}
              value={o.field}
              onChange={(e) => onPatch(o.id, { field: e.target.value.replace(/\s/g, "") })}
            />
          </div>
        ) : o.kind === "tool" ? (
          <div className="flex gap-1">
            <Input
              aria-label="Tool name"
              value={o.tool}
              placeholder="list_issues"
              onChange={(e) => onPatch(o.id, { tool: e.target.value })}
            />
            <select
              aria-label="Tool access"
              value={o.read ? "read" : "write"}
              onChange={(e) => onPatch(o.id, { read: e.target.value === "read" })}
            >
              <option value="write">Write</option>
              <option value="read">Read</option>
            </select>
          </div>
        ) : (
          <div className="grid grid-cols-[4.5rem_1fr] gap-2">
            <Input
              className="font-mono text-xs"
              placeholder="GET"
              aria-label="method"
              value={o.method}
              onChange={(e) => onPatch(o.id, { method: e.target.value.toUpperCase() })}
            />
            <Input
              className="font-mono text-xs"
              placeholder="/api/0/issues/*"
              aria-label="path"
              spellCheck={false}
              value={o.path}
              onChange={(e) => onPatch(o.id, { path: e.target.value })}
            />
          </div>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="remove operation"
          onClick={() => onRemove(o.id)}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
      {g && (
        <div className="flex flex-wrap items-center gap-2 pl-1 text-muted-foreground">
          <CornerDownRightIcon className="size-3 opacity-60" />
          <code className="rounded-sm border bg-secondary px-2 py-px font-mono text-xs">
            {provider}:{g}
          </code>
          <span className="text-xs">"{humanizeAction(g)}"</span>
          <AccessTag access={access} />
          {o.kind === "graphql" ? (
            o.field && (
              <span className="text-xs">
                · gate{" "}
                <code className="font-mono">
                  {o.operation} {o.field}
                </code>
              </span>
            )
          ) : o.kind === "tool" ? (
            <code>{o.tool}</code>
          ) : (
            o.path && (
              <span className="text-xs">
                · gate{" "}
                <code className="font-mono">
                  {(o.method || "GET").toUpperCase()} {o.path}
                </code>
              </span>
            )
          )}
        </div>
      )}
    </div>
  );
});

export function fromOperation({ grants, match }: Operation): OpRow {
  const row = newOp();
  return {
    ...row,
    grant: grants[0] ?? "",
    kind: match?.mcpTool ? "tool" : match?.field ? "graphql" : "rest",
    tool: match?.mcpTool ?? "",
    read: match?.access === "read",
    field: match?.field ?? "",
    operation: match?.operation ?? "",
    method: match?.method ?? "",
    path: match?.path ?? "",
  };
}
export function serialize(ops: OpRow[]): Operation[] {
  return ops
    .filter((o) => o.grant.trim())
    .map((o) => {
      const match: Record<string, string> = {};
      if (o.kind === "tool") {
        match.mcpTool = o.tool;
        match.access = o.read ? "read" : "write";
      } else if (o.kind === "graphql") {
        match.field = o.field.trim();
        if (o.operation) match.operation = o.operation;
      } else {
        if (o.method) match.method = o.method.trim();
        if (o.path) match.path = o.path.trim();
      }
      return { grants: [o.grant.trim()], ...(Object.keys(match).length ? { match } : {}) };
    });
}

export function OperationsEditor({
  ops,
  setOps,
  provider,
  transport,
}: {
  ops: OpRow[];
  setOps: Dispatch<SetStateAction<OpRow[]>>;
  provider: string;
  transport: string;
}) {
  const list = useId();
  const patchOp = useCallback(
    (id: number, patch: Partial<OpRow>) => {
      setOps((r) => r.map((x) => (x.id === id ? { ...x, ...patch } : x)));
    },
    [setOps],
  );
  const removeOp = useCallback(
    (id: number) => {
      setOps((r) => r.filter((x) => x.id !== id));
    },
    [setOps],
  );
  return (
    <>
      <datalist id={list}>
        {[...new Set(ops.map((o) => o.grant).filter(Boolean))].map((g) => (
          <option key={g} value={g} />
        ))}
      </datalist>
      {ops.map((o) => (
        <OperationRow
          powerList={list}
          key={o.id}
          op={o}
          enabled={!!transport}
          provider={provider}
          onPatch={patchOp}
          onRemove={removeOp}
        />
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        onClick={() => {
          setOps((r) => [...r, { ...newOp(), kind: transport ? "tool" : "rest" }]);
        }}
      >
        <PlusIcon className="size-3.5" />
        {transport ? "Add MCP tool" : "Add operation"}
      </Button>
    </>
  );
}
export function PowerPreview({ ops }: { ops: OpRow[] }) {
  const groups = new Map<string, OpRow[]>();
  for (const row of ops) {
    const power = row.grant.trim();
    if (!power) continue;
    const group = groups.get(power);
    if (group) group.push(row);
    else groups.set(power, [row]);
  }
  return (
    <>
      <strong>Access by power</strong>
      {[...groups].map(([power, rows]) => (
        <div key={power}>
          <strong>{power}</strong>
          {rows.map((o) => (
            <div key={o.id}>
              {o.kind === "tool"
                ? "MCP · " + o.tool + (o.read ? " · Read" : " · Write")
                : o.kind === "graphql"
                  ? o.operation + " " + o.field
                  : o.method + " " + o.path}
            </div>
          ))}
        </div>
      ))}
    </>
  );
}
