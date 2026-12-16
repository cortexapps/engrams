import { useEffect } from "react";
import { mcpAccountHref } from "./mcpAccountHref";
import { MachineAccount } from "./MachineAccount";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useIntegrationCatalog } from "@/hooks/useIntegrations";

interface Account {
  machineOnly?: boolean;
  canApprove: boolean;
  approved: boolean;
  connected: boolean;
  revoking: boolean;
  hasBinding: boolean;
  method?: string;
  redirectUri?: string;
  issuer: string;
  scopes: string[];
}

export function accountReadiness(account: Account) {
  if (account.revoking) return { status: "Disconnect in progress", action: "Manage accounts" };
  if (!account.approved) return { status: "Approval required", action: "Review destinations" };
  if (account.connected)
    return {
      status:
        account.method === "client_credentials" ? "Connected as a machine" : "Connected by consent",
      action: "Manage accounts",
    };
  if (account.hasBinding) return { status: "Reconnect required", action: "Reconnect account" };
  return {
    status: account.machineOnly ? "Machine access only" : "Ready to connect",
    action: "Set up accounts",
  };
}

export function McpAccount({
  id,
  name,
  personal = false,
  profiles,
}: {
  id: string;
  name: string;
  personal?: boolean;
  profiles?: string[];
}) {
  const { account, path } = useMcpAccount(id, personal);
  useEffect(() => {
    const anchor = "account-" + id;
    if (window.location.hash === "#" + encodeURIComponent(anchor))
      document.getElementById(anchor)?.scrollIntoView({ block: "start" });
  }, [id]);
  const impact = personal
    ? "This affects your sessions only."
    : "This affects new sessions and automations that use this organization account." +
      (profiles?.length
        ? " Profiles using this integration include " + profiles.join(", ") + "."
        : "");
  function confirmChange(kind: string) {
    return (
      !account.data?.hasBinding ||
      window.confirm(
        kind +
          " " +
          name +
          " MCP? " +
          impact +
          " Existing sessions may retain access for up to five minutes.",
      )
    );
  }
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
    <section
      id={"account-" + id}
      className="scroll-mt-20 flex flex-col gap-3 rounded-lg border bg-card p-4"
    >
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
          <p role="status">{accountReadiness(account.data).status}</p>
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
              {personal && !account.data.canApprove
                ? "An administrator must approve the OAuth destinations first."
                : "Review the OAuth destinations below before connecting accounts."}
            </p>
          )}
          {personal && account.data.canApprove && !account.data.approved && (
            <MachineAccount
              approvalOnly
              path={path.replace(/user$/, "org")}
              connected={() => void account.refetch()}
            />
          )}
          {!personal && !account.data.machineOnly && (
            <p className="text-sm">
              For delegated access, sign in with the account that should run automations. To use
              your own account privately, open{" "}
              <a className="underline" href={mcpAccountHref(id, true)}>
                Personal credentials
              </a>
              .
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {account.data.machineOnly ? (
              <p>
                This server has no sign-in endpoint. An administrator can set up client credentials
                in Integrations.
              </p>
            ) : (
              <Button
                type="button"
                disabled={!account.data.approved || action.isPending || account.data.revoking}
                onClick={() => {
                  if (confirmChange("Replace")) action.mutate("connect");
                }}
              >
                {account.data.connected ? "Reconnect" : "Connect"} {name} MCP
                {!personal && " by consent"}
              </Button>
            )}
            {account.data.hasBinding && (
              <Button
                type="button"
                variant="outline"
                disabled={action.isPending}
                onClick={() => {
                  if (confirmChange("Disconnect")) action.mutate("disconnect");
                }}
              >
                {account.data.revoking ? "Retry disconnect" : "Disconnect"}
              </Button>
            )}
          </div>
        </>
      )}
      {!personal && account.data && (
        <MachineAccount
          replace={() => confirmChange("Replace")}
          path={path}
          connected={() => void account.refetch()}
        />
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

export function useMcpAccount(id: string, personal: boolean) {
  const path = `/api/v1/mcp/accounts/${encodeURIComponent(id)}/${personal ? "user" : "org"}`;
  const account = useQuery({
    queryKey: ["mcp-account", path],
    enabled: !!id,
    queryFn: async ({ signal }): Promise<Account> => {
      const response = await fetch(path, { signal });
      if (!response.ok) throw new Error("Account unavailable");
      return response.json();
    },
    refetchOnWindowFocus: "always",
    retry: false,
  });
  return { path, account };
}

export function McpReadiness({
  id,
  personal,
  provider,
}: {
  id: string;
  personal: boolean;
  provider?: string;
}) {
  const { account } = useMcpAccount(id, personal);
  const status = account.isPending
    ? "Checking…"
    : account.data
      ? accountReadiness(account.data).status
      : "Unavailable";
  return (
    <p className="text-xs">
      {personal ? "Your personal MCP account" : "Organization MCP account"} · {status}{" "}
      {account.data && !account.data.connected && (
        <a
          className="underline"
          target={personal || provider ? "_blank" : undefined}
          rel="noopener noreferrer"
          href={mcpAccountHref(id, personal, provider)}
        >
          Set up account
        </a>
      )}
    </p>
  );
}
