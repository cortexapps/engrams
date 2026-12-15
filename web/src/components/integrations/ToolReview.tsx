import { ConnectError } from "@connectrpc/connect";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface Tool {
  name: string;
  description: string;
  readOnlyHint: boolean;
  inputSchemaJson?: string;
}
export function discoveryError(error: unknown) {
  return error instanceof ConnectError && error.rawMessage
    ? error.rawMessage
    : "Cannot list tools. Check the server address and account permissions.";
}

function ToolDetails({ tool }: { tool: Tool }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {!open && <p className="line-clamp-3 text-muted-foreground">{tool.description}</p>}
      <details className="min-w-0" onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer">Inspect {tool.name}</summary>
        {open && (
          <>
            <p className="my-2 whitespace-pre-wrap text-muted-foreground">{tool.description}</p>
            {tool.inputSchemaJson ? (
              <Schema json={tool.inputSchemaJson} />
            ) : (
              <p>Input schema unavailable or larger than 64 KiB.</p>
            )}
          </>
        )}
      </details>
    </>
  );
}

function Schema({ json }: { json: string }) {
  const schema = JSON.parse(json);
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const keys =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? Object.keys(schema.properties)
      : [];
  return (
    <>
      {keys.length > 0 && (
        <ul className="my-2 grid gap-1">
          {keys.map((key) => (
            <li key={key}>
              <code>{key}</code> · {required.has(key) ? "required" : "optional"}
            </li>
          ))}
        </ul>
      )}
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere rounded bg-secondary p-2 text-xs">
        {JSON.stringify(schema, null, 2)}
      </pre>
    </>
  );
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
  const list = useId();
  const [access, setAccess] = useState("");
  const [bulk, setBulk] = useState("");
  const [query, setQuery] = useState("");
  const [{ rows, missing }, setReview] = useState(() => compareTools(tools, operations));
  const selected = rows.filter((t) => t.selected);
  const powers = new Set(operations.flatMap((op) => op.grants));
  const conflict = saved && selected.some((t) => powers.has(t.power.trim()));
  const visible = rows.filter(
    (t) =>
      (!access || (access === "read") === t.readOnlyHint) &&
      (t.name + " " + t.description).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const eligible = visible.filter((t) => !t.existing.length && !t.name.includes("*"));
  const all = eligible.length > 0 && eligible.every((t) => t.selected);
  const suggestions = new Set(
    [...powers, ...rows.map((t) => t.power.trim())].filter((p) => p && !(saved && powers.has(p))),
  );
  function patchRows(targets: typeof rows, change: Partial<(typeof rows)[number]>) {
    const names = new Set(targets.map((t) => t.name));
    setReview((prev) => ({
      ...prev,
      rows: prev.rows.map((row) => (names.has(row.name) ? { ...row, ...change } : row)),
    }));
  }
  return (
    <div className="grid min-w-0 gap-2 text-sm">
      <datalist id={list}>
        {[...suggestions].map((p) => (
          <option key={p} value={p} />
        ))}
      </datalist>
      <p role="status">
        {rows.length} tools found · {rows.filter((t) => !t.existing.length).length} new ·{" "}
        {missing.length} missing · {selected.length} selected ·{" "}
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
      <div className="flex flex-wrap items-center gap-2">
        <select
          className="rounded border bg-background p-2"
          aria-label="Filter by server access hint"
          value={access}
          onChange={(e) => setAccess(e.target.value)}
        >
          <option value="">All access</option>
          <option value="read">Read hint</option>
          <option value="write">Assume write</option>
        </select>
        <Button
          type="button"
          variant="outline"
          disabled={busy || !eligible.length}
          onClick={() => patchRows(eligible, { selected: !all })}
        >
          {all ? "Clear visible" : "Select visible"} ({eligible.length})
        </Button>
      </div>
      {selected.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="flex-1"
            list={list}
            aria-label="Power for selected tools"
            placeholder="issues:read"
            value={bulk}
            onChange={(e) => setBulk(e.target.value)}
          />
          <Button
            type="button"
            variant="outline"
            disabled={busy || !bulk.trim()}
            onClick={() => patchRows(selected, { power: bulk.trim() })}
          >
            Assign to all {selected.length} selected
          </Button>
          {selected.some((t) => !visible.includes(t)) && (
            <p className="basis-full">
              {selected.filter((t) => !visible.includes(t)).length} selected tools hidden by
              filters.
            </p>
          )}
        </div>
      )}
      <div className="max-h-80 overflow-y-auto divide-y">
        {!visible.length && <p>No matching tools.</p>}
        {visible.map((t) => {
          const patch = (change: Partial<typeof t>) => patchRows([t], change);
          return (
            <div className="grid grid-cols-1 gap-1 py-2 wrap-anywhere" key={t.name}>
              <label>
                <input
                  type="checkbox"
                  disabled={busy || !!t.existing.length || t.name.includes("*")}
                  checked={t.selected}
                  onChange={(e) => patch({ selected: e.target.checked })}
                />{" "}
                <code>{t.name}</code> · {t.readOnlyHint ? "Read hint" : "Assume write"}
              </label>
              <ToolDetails tool={t} />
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
                    list={list}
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
