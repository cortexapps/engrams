import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface Tool {
  name: string;
  description: string;
  readOnlyHint: boolean;
}
export interface Operation {
  grants: string[];
  match?: Record<string, string>;
}
export function compareTools(tools: Tool[], operations: Operation[]) {
  const known = new Map<string, Operation[]>();
  for (const op of operations) {
    const name = op.match?.mcpTool;
    if (name && !name.includes("*")) known.set(name, [...(known.get(name) ?? []), op]);
  }
  const listed = new Set(tools.map((t) => t.name));
  return {
    missing: [...known.keys()].filter((n) => !listed.has(n)),
    rows: tools.map((tool) => {
      const matches = known.get(tool.name) ?? [];
      const read = tool.readOnlyHint === true;
      return {
        ...tool,
        read,
        selected: false,
        power: read ? "tools:read" : "tools:write",
        existing: matches.flatMap((m) => m.grants),
        changed: matches.some((m) => (m.match?.access === "read") !== read),
      };
    }),
  };
}

export function ToolReview({
  tools,
  operations,
  onAdd,
  busy,
  saved = false,
}: {
  tools: Tool[];
  operations: Operation[];
  onAdd: (ops: Operation[]) => void;
  busy: boolean;
  saved?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [{ rows, missing }, setReview] = useState(() => compareTools(tools, operations));
  const selected = rows.filter((t) => t.selected);
  const powers = new Set(operations.flatMap((op) => op.grants));
  const conflict = saved && selected.some((t) => powers.has(t.power.trim()));
  const visible = rows.filter((t) =>
    (t.name + " " + t.description).toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <div className="grid gap-2 text-sm">
      <p role="status">
        {rows.length} tools found · {selected.length} selected ·{" "}
        {rows.filter((t) => t.changed).length} access hints differ
      </p>
      {missing.length > 0 && (
        <p>
          Missing from this account’s list. Existing rules stay active for {missing.join(", ")}.
        </p>
      )}
      {operations.some((o) => o.match?.mcpTool?.includes("*")) && (
        <p>Existing wildcard rules may already cover new tools.</p>
      )}
      <Input
        aria-label="Search tools"
        placeholder="Search names and descriptions"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="max-h-80 overflow-y-auto divide-y">
        {!visible.length && <p>No matching tools.</p>}
        {visible.map((t) => {
          const patch = (change: Partial<typeof t>) =>
            setReview((prev) => ({
              ...prev,
              rows: prev.rows.map((row) => (row.name === t.name ? { ...row, ...change } : row)),
            }));
          return (
            <div className="grid gap-1 py-2 break-words" key={t.name}>
              <label>
                <input
                  type="checkbox"
                  disabled={busy || !!t.existing.length || t.name.includes("*")}
                  checked={t.selected}
                  onChange={(e) => patch({ selected: e.target.checked })}
                />{" "}
                <code>{t.name}</code> · {t.readOnlyHint ? "Read hint" : "Assume write"}
              </label>
              <p className="text-muted-foreground line-clamp-3" title={t.description}>
                {t.description}
              </p>
              {t.name.includes("*") && <p>Add patterns manually and review wildcard access.</p>}
              {!!t.existing.length && (
                <p>
                  Configured in {t.existing.join(", ")}
                  {t.changed
                    ? " · Access differs from the server hint. Review the saved rule."
                    : ""}
                </p>
              )}
              {t.selected && (
                <div className="flex items-center gap-2">
                  <Input
                    aria-label={t.name + " power"}
                    value={t.power}
                    onChange={(e) => patch({ power: e.target.value })}
                  />
                  <label className="shrink-0">
                    <input
                      type="checkbox"
                      checked={t.read}
                      onChange={(e) => patch({ read: e.target.checked })}
                    />{" "}
                    Read only
                  </label>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {!selected.length && (
        <p>Select the tools you want to add. Review their power names and access before saving.</p>
      )}
      {selected.some((t) => !t.power.trim()) && (
        <p role="alert">Give each selected tool a power.</p>
      )}
      {conflict && <p role="alert">Choose a new power to avoid extending existing grants.</p>}
      <Button
        type="button"
        disabled={busy || !selected.length || conflict || selected.some((t) => !t.power.trim())}
        onClick={() =>
          onAdd(
            selected.map((t) => ({
              grants: [t.power.trim()],
              match: { mcpTool: t.name, access: t.read ? "read" : "write" },
            })),
          )
        }
      >
        Add reviewed tools ({selected.length})
      </Button>
    </div>
  );
}
