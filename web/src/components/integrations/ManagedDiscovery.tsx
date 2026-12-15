import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useDiscoverMcpTools, useUpsertConnector } from "@/hooks/useIntegrations";

interface Candidate {
  name: string;
  description: string;
  power: string;
  read: boolean;
  selected: boolean;
}

export function ManagedDiscovery({
  provider,
  configJson,
  connectionId,
}: {
  provider: string;
  configJson: string;
  connectionId?: string;
}) {
  const [personal, setPersonal] = useState(false);
  const discovery = useDiscoverMcpTools();
  const save = useUpsertConnector();
  const [tools, setTools] = useState<Candidate[]>();
  const config = JSON.parse(configJson);
  const operations: { match?: { mcpTool?: string }; grants: string[] }[] = config.operations;
  const existing = new Set(operations.map((op) => op.match?.mcpTool));
  const powers = new Set(operations.flatMap((op) => op.grants));
  const chosen = tools?.filter((t) => t.selected) ?? [];
  function discover() {
    setTools(undefined);
    save.reset();
    discovery.mutate(
      { provider, connectionId, personal, configJson: "", draftValues: {} },
      {
        onSuccess: ({ tools }) => {
          setTools(
            tools
              .filter((t) => !existing.has(t.name) && !t.name.includes("*"))
              .map((t) => ({
                name: t.name,
                description: t.description,
                read: t.readOnlyHint === true,
                power: t.readOnlyHint ? "tools:read" : "tools:write",
                selected: false,
              })),
          );
        },
      },
    );
  }
  function update(name: string, patch: Partial<Candidate>) {
    setTools((current) => current?.map((t) => (t.name === name ? { ...t, ...patch } : t)));
  }
  function publish() {
    const additions = chosen.map((t) => ({
      grants: [t.power.trim()],
      match: { mcpTool: t.name, access: t.read ? "read" : "write" },
    }));
    save.mutate(
      {
        expectedConfigJson: configJson,
        configJson: JSON.stringify({ ...config, operations: [...operations, ...additions] }),
      },
      { onSuccess: () => setTools(undefined) },
    );
  }
  return (
    <section className="grid gap-3 rounded-lg border p-4">
      <label>
        <input
          type="checkbox"
          checked={personal}
          disabled={discovery.isPending || save.isPending}
          onChange={(e) => {
            setPersonal(e.target.checked);
            setTools(undefined);
          }}
        />{" "}
        Discover with my personal account
      </label>
      <Button variant="outline" onClick={discover} disabled={discovery.isPending || save.isPending}>
        Discover tools
      </Button>
      {discovery.isError && <p role="alert">Check the selected account and try again.</p>}
      {tools?.length === 0 && <p>No new tools found.</p>}
      {tools?.map((t) => (
        <div key={t.name} className="grid gap-1">
          <label>
            <input
              type="checkbox"
              checked={t.selected}
              onChange={(e) => update(t.name, { selected: e.target.checked })}
            />{" "}
            {t.name}
          </label>
          <p className="text-sm text-muted-foreground">{t.description}</p>
          <Input
            aria-label={t.name + " power"}
            value={t.power}
            onChange={(e) => update(t.name, { power: e.target.value })}
          />
          <label>
            <input
              type="checkbox"
              checked={t.read}
              onChange={(e) => update(t.name, { read: e.target.checked })}
            />{" "}
            Read only
          </label>
        </div>
      ))}
      {chosen.some((t) => powers.has(t.power.trim())) && (
        <p role="alert">Choose a new power to avoid extending existing grants.</p>
      )}
      {!!tools?.length && (
        <Button
          onClick={publish}
          disabled={
            save.isPending ||
            !chosen.length ||
            chosen.some((t) => !t.power.trim() || powers.has(t.power.trim()))
          }
        >
          Add reviewed tools
        </Button>
      )}
      {save.isError && <p role="alert">Check tool names and powers and try again.</p>}
    </section>
  );
}
