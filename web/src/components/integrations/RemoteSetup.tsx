import { useConnectors } from "@/hooks/useIntegrations";
import { useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function parseEndpoint(value: string) {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      value.includes("#") ||
      /[\\*\s]/.test(value) ||
      url.pathname.includes("//") ||
      !url.hostname.match(/^[a-z0-9][a-z0-9.-]*$/)
    )
      return;
    return { host: url.hostname, endpoint: url.pathname + url.search };
  } catch {
    return;
  }
}

interface Metadata {
  issuer: string;
  scopes: string[];
  grants: string[];
  registrationEndpoint: string;
  supportsClientMetadata: boolean;
}
export function RemoteSetup({
  endpoint,
  issuer,
  setIssuer,
  scopes,
  setScopes,
}: {
  endpoint: string;
  issuer: string;
  setIssuer: (value: string) => void;
  scopes: string[];
  setScopes: (values: string[]) => void;
}) {
  const [input, setInput] = useState("");
  const list = useId();
  const metadata = useMutation({
    mutationFn: async (): Promise<Metadata> => {
      const response = await fetch("/api/v1/mcp/metadata", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint, issuer: issuer.trim() }),
      });
      if (!response.ok) throw new Error("Metadata unavailable");
      return response.json();
    },
    onSuccess: (data) => setIssuer(data.issuer),
  });
  const data = metadata.data?.issuer === issuer ? metadata.data : undefined;
  function add(value: string) {
    setScopes([...new Set([...scopes, ...value.split(/\s+/).filter(Boolean)])]);
    setInput("");
  }
  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={!parseEndpoint(endpoint) || metadata.isPending}
        onClick={() => metadata.mutate()}
      >
        {metadata.isPending ? "Checking OAuth metadata…" : "Look up OAuth settings"}
      </Button>
      {metadata.isError && (
        <p role="alert">
          Could not verify OAuth metadata. Check the server URL and specify an issuer if the server
          offers several.
        </p>
      )}
      <label>
        OAuth issuer
        <Input
          value={issuer}
          disabled={metadata.isPending}
          placeholder="Look up settings or enter an HTTPS issuer"
          onChange={(e) => setIssuer(e.target.value)}
        />
      </label>
      {data && (
        <p role="status">
          Issuer verified.{" "}
          {data.grants.includes("client_credentials")
            ? "Server advertises machine access."
            : "Machine access was not advertised."}{" "}
          {data.supportsClientMetadata
            ? "Client metadata supported."
            : data.registrationEndpoint
              ? "Public registration available."
              : "Check if you need a registered client ID."}
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        {scopes.map((s) => (
          <button
            type="button"
            className="rounded-full bg-muted px-2 py-1"
            key={s}
            aria-label={"Remove scope " + s}
            onClick={() => setScopes(scopes.filter((v) => v !== s))}
          >
            {s} ×
          </button>
        ))}
      </div>
      <label>
        Requested scopes
        <Input
          value={input}
          list={list}
          placeholder="Type a scope and press Enter"
          onChange={(e) => setInput(e.target.value)}
          onBlur={() => add(input)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              add(input);
            }
          }}
        />
      </label>
      <datalist id={list}>
        {data?.scopes
          .filter((s) => !scopes.includes(s))
          .map((s) => (
            <option key={s} value={s} />
          ))}
      </datalist>
      <p>
        {data?.scopes.length
          ? "Suggestions come from the server."
          : "You can enter scopes manually."}{" "}
        Only request scopes the selected tools need. Profiles separately limit tool access.
      </p>
    </>
  );
}

export function EndpointMatch({ url, exclude }: { url: string; exclude?: string }) {
  const { data } = useConnectors();
  const match = data?.connectors.find((row) => {
    if (row.provider === exclude) return false;
    try {
      const { mcp, hosts } = JSON.parse(row.configJson);
      return (
        mcp?.transport === "http" &&
        new URL("https://" + (mcp.host ?? hosts[0]) + mcp.endpoint).href === new URL(url).href
      );
    } catch {
      return false;
    }
  });
  if (!match) return null;
  return (
    <p role="status" className="text-sm">
      This server already has an integration.{" "}
      <a
        className="underline"
        target="_blank"
        rel="noopener noreferrer"
        href={"/settings/integrations/" + encodeURIComponent(match.provider)}
      >
        Open {match.provider}
      </a>{" "}
      or continue to configure another account.
    </p>
  );
}
