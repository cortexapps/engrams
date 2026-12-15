import { MachineAccount } from "./MachineAccount";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useIntegrationCatalog } from "@/hooks/useIntegrations";

interface Account {
  approved: boolean;
  connected: boolean;
  revoking: boolean;
  hasBinding: boolean;
  method?: string;
  redirectUri?: string;
  issuer: string;
  scopes: string[];
}

export function McpAccount({
  id,
  name,
  personal = false,
}: {
  id: string;
  name: string;
  personal?: boolean;
}) {
  const { account, path } = useMcpAccount(id, personal);
  const action = useMutation({
    mutationFn: async (kind: "connect" | "disconnect") => {
      const response = await fetch(path + "/" + kind, { method: "POST" });
      if (!response.ok) throw new Error("Cannot update this account");
      if (kind === "connect") {
        const { authorizeUrl } = await response.json();
        if (typeof authorizeUrl !== "string" || new URL(authorizeUrl).protocol !== "https:")
          throw new Error("Invalid consent URL");
        window.location.assign(authorizeUrl);
      } else {
        await account.refetch();
        return "disconnected";
      }
    },
  });
  return (
    <section className="flex flex-col gap-3 rounded-lg border bg-card p-4">
      <h3 className="font-semibold">
        {name} MCP · {personal ? "Personal" : "Organization"}
      </h3>
      <p className="text-sm text-muted-foreground">
        {personal
          ? "Sessions you start can use this account. Automations require an organization account."
          : "Authorized sessions and automations act as the account you select. Use a dedicated service account when possible."}
      </p>
      {account.data && (
        <>
          <div className="break-all text-sm">
            {account.data.issuer} {account.data.scopes.join(", ")}
          </div>
          {account.data.redirectUri && (
            <p className="break-all text-sm">
              Register this redirect URL with the issuer <code>{account.data.redirectUri}</code>
            </p>
          )}
          {!account.data.approved && (
            <p>
              {personal
                ? "An administrator must approve the OAuth destinations first."
                : "Review the OAuth destinations below before connecting accounts."}
            </p>
          )}
          <div className="flex items-center gap-2">
            {account.data.connected && (
              <span className="text-sm">
                Connected{" "}
                {account.data.method === "client_credentials"
                  ? "with client credentials"
                  : "by consent"}
              </span>
            )}
            <Button
              type="button"
              disabled={!account.data.approved || action.isPending || account.data.revoking}
              onClick={() => action.mutate("connect")}
            >
              {account.data.connected ? "Reconnect" : "Connect"} {name} MCP
            </Button>
            {account.data.hasBinding && (
              <Button
                type="button"
                variant="outline"
                disabled={action.isPending}
                onClick={() => action.mutate("disconnect")}
              >
                {account.data.revoking ? "Retry disconnect" : "Disconnect"}
              </Button>
            )}
          </div>
        </>
      )}
      {!personal && account.data && (
        <MachineAccount path={path} connected={() => void account.refetch()} />
      )}
      {action.data === "disconnected" && !account.data?.connected && (
        <p role="status">
          Disconnected. Existing sessions can retain access for up to five minutes.
        </p>
      )}
      {account.isPending && <p>Checking account…</p>}
      {(action.isError || account.isError) && (
        <p role="alert">Could not access this account. Check the connection and try again.</p>
      )}
    </section>
  );
}

export function PersonalMcpAccounts() {
  const catalog = useIntegrationCatalog();
  return (
    <>
      {catalog.data?.providers
        .filter((p) => p.mcpOauth)
        .flatMap((p) => {
          const name = p.display?.name || p.provider;
          const accounts = p.defaultConnectionId
            ? [[p.defaultConnectionId, name] as const]
            : Object.entries(p.mcpAccounts);
          return accounts.map(([id, label]) => (
            <McpAccount key={id} personal id={id} name={label} />
          ));
        })}
    </>
  );
}

function useMcpAccount(id: string, personal: boolean) {
  const path = `/api/v1/mcp/accounts/${encodeURIComponent(id)}/${personal ? "user" : "org"}`;
  const account = useQuery({
    queryKey: ["mcp-account", path],
    queryFn: async ({ signal }): Promise<Account> => {
      const response = await fetch(path, { signal });
      if (!response.ok) throw new Error("Account unavailable");
      return response.json();
    },
    retry: false,
  });
  return { path, account };
}

export function McpReadiness({ id, personal }: { id: string; personal: boolean }) {
  const { account } = useMcpAccount(id, personal);
  const status = account.isPending
    ? "Checking…"
    : account.isError
      ? "Unavailable"
      : account.data?.connected
        ? "Connected"
        : "Not connected";
  return (
    <p className="text-xs">
      {personal ? "Your personal MCP account" : "Organization MCP account"} · {status}
    </p>
  );
}
