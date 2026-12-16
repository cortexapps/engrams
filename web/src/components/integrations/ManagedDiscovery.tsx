import { McpReadiness, useMcpAccount } from "./McpAccount";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { discoveryError, ToolReview, type Tool, type Operation } from "./ToolReview";
import { useDiscoverMcpTools, useUpsertConnector } from "@/hooks/useIntegrations";

export function ManagedDiscovery({
  provider,
  configJson,
  connectionId,
  defaultId,
  missingCredential,
}: {
  provider: string;
  configJson: string;
  defaultId?: string;
  missingCredential?: boolean;
  connectionId?: string;
}) {
  const [personal, setPersonal] = useState(false);
  const discovery = useDiscoverMcpTools();
  const save = useUpsertConnector();
  const [tools, setTools] = useState<Tool[]>();
  const config = JSON.parse(configJson);
  const id = connectionId ?? defaultId;
  const { account } = useMcpAccount(config.mcp.authorization ? (id ?? "") : "", personal);
  const ready = !config.mcp.authorization
    ? !missingCredential
    : !!(account.data?.connected && account.data.approved && !account.data.revoking);
  function discover() {
    setTools(undefined);
    save.reset();
    discovery.mutate(
      { provider, connectionId, personal, configJson: "", draftValues: {} },
      {
        onSuccess: ({ tools }) => {
          setTools(tools);
        },
      },
    );
  }
  function publish(additions: Operation[]) {
    save.mutate(
      {
        expectedConfigJson: configJson,
        configJson: JSON.stringify({ ...config, operations: [...config.operations, ...additions] }),
      },
      { onSuccess: () => setTools(undefined) },
    );
  }
  return (
    <section className="grid gap-3 rounded-lg border p-4">
      <h3 className="font-semibold">Tool discovery</h3>
      <p className="text-sm">
        Initialize the server and list tools. No tool will run. Review changes before saving.
      </p>
      {config.mcp.authorization && id && <McpReadiness id={id} personal={personal} />}
      {config.mcp.authorization && (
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
      )}
      {missingCredential ? (
        <p>Add a credential below before discovery.</p>
      ) : (
        !ready && <p>Connect the selected account before discovery.</p>
      )}
      <Button
        variant="outline"
        onClick={discover}
        disabled={!ready || discovery.isPending || save.isPending}
      >
        {discovery.isPending ? "Checking account and listing tools…" : "Discover tools"}
      </Button>
      {discovery.isError && <p role="alert">{discoveryError(discovery.error)}</p>}
      {ready && tools?.length === 0 && (
        <p role="status">The server returned no tools for this account.</p>
      )}
      {ready && tools && tools.length > 0 && (
        <ToolReview
          saved
          tools={tools}
          operations={config.operations}
          onAdd={publish}
          busy={save.isPending}
        />
      )}
      {save.isError && (
        <p role="alert">
          Reload the integration and check the selected powers before trying again.
        </p>
      )}
    </section>
  );
}
