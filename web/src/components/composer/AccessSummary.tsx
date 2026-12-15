import { Button } from "@/components/ui/button";
import { useQuery } from "@tanstack/react-query";
import type { ProfileAccount } from "./accounts";

export function useAccessPreview(
  id: string | undefined,
  grants: readonly unknown[] | undefined,
  automation = false,
) {
  return useQuery({
    queryKey: ["profile-accounts", id, grants, automation],
    enabled: !!id && !!grants?.length,
    queryFn: async ({ signal }): Promise<ProfileAccount[]> => {
      if (!id) return [];
      const response = await fetch(
        "/api/v1/mcp/preflight/" +
          encodeURIComponent(id) +
          (automation ? "?execution=automation" : ""),
        { signal },
      );
      if (!response.ok) throw new Error("Cannot check integration accounts");
      return response.json();
    },
    retry: false,
    refetchOnWindowFocus: "always",
  });
}

export function AccessSummary({
  accounts,
  automation = false,
  expanded = false,
}: {
  accounts: ProfileAccount[];
  automation?: boolean;
  expanded?: boolean;
}) {
  if (!accounts.length) return null;
  return (
    <details open={automation || expanded} className="text-xs">
      <summary className="cursor-pointer">
        {automation ? "Automation identity" : "Integration access"} · {accounts.length}
      </summary>
      {accounts.map((a) => (
        <div key={a.id} className="my-2 break-words">
          <strong>
            {a.name} · {a.surface?.toUpperCase()}
          </strong>{" "}
          · {identity(a, automation)}
          {a.blocker === "disabled" && " · Connection disabled"}
          {a.blocker === "feature" && " · MCP disabled"}
          {a.blocker === "cli" && " · CLI account required"}
          {a.native &&
            !a.connected &&
            (!a.blocker || a.blocker === "account") &&
            " · Account required"}
          <p>{a.powers?.join(", ")}</p>
          {!!a.tools?.length && (
            <p>
              MCP tools ·{" "}
              {a.tools.map((t) => (a.writes?.includes(t) ? t + " (write)" : t)).join(", ")}
            </p>
          )}
        </div>
      ))}
    </details>
  );
}
export function AutomationAccess({ id, grants }: { id: string; grants: readonly unknown[] }) {
  const check = useAccessPreview(id, grants, true);
  if (check.isError)
    return (
      <p role="alert">Could not check automation accounts. Verify the profile before running.</p>
    );
  if (check.isLoading) return <p>Checking automation accounts…</p>;
  return <AccessSummary automation accounts={check.data ?? []} />;
}

function identity(a: ProfileAccount, automation: boolean) {
  if (!a.native && !a.legacy) return "No credentials";
  if (a.native && a.personal && automation)
    return "Personal MCP unavailable for automations. Select an organization account.";
  if (a.personal && !automation) return "Personal";
  if (a.method === "client_credentials") return "Organization machine";
  return a.method ? "Organization by consent" : "Organization";
}

export function useDraftAccess(grants: readonly unknown[]) {
  return useQuery({
    queryKey: ["draft-access", grants],
    enabled: grants.length > 0,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }): Promise<ProfileAccount[]> => {
      const response = await fetch("/api/v1/mcp/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(grants),
        signal,
      });
      if (!response.ok) throw new Error("Cannot preview access");
      return response.json();
    },
  });
}

export function DraftAccess({ preview }: { preview: ReturnType<typeof useDraftAccess> }) {
  return (
    <div className="grid gap-2">
      <Button
        type="button"
        className="justify-self-start"
        variant="outline"
        disabled={preview.isFetching}
        onClick={() => void preview.refetch()}
      >
        {preview.isFetching ? "Checking access…" : "Refresh access"}
      </Button>
      {preview.isError ? (
        <p role="alert">Cannot preview access. Check the selected powers and connections.</p>
      ) : (
        preview.data && <AccessSummary expanded accounts={preview.data} />
      )}
    </div>
  );
}
