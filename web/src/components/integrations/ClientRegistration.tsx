import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useOrgSecretNames, usePutOrgSecret } from "@/hooks/useOrgSecrets";

export const emptyClient = {
  registeredId: "",
  clientMethod: "",
  clientSecretRef: "",
  tokenEndpoint: "",
  signingKeyId: "",
  registration: false,
};

type Client = typeof emptyClient;

export function registrationConfig(client: Client) {
  const clientId = client.registeredId.trim();
  if (!clientId) return { allowRegistration: client.registration };
  const method = client.clientMethod;
  if (!method) return { clientId };
  return {
    clientId,
    authentication: {
      method,
      secretRef: client.clientSecretRef,
      tokenEndpoint: client.tokenEndpoint.trim(),
      ...(method === "private_key_jwt" ? { keyId: client.signingKeyId.trim() } : {}),
    },
  };
}

export function ClientSecretField({
  method,
  secretRef,
  onChange,
}: {
  method: string;
  secretRef: string;
  onChange: (ref: string) => void;
}) {
  const secrets = useOrgSecretNames();
  const [adding, setAdding] = useState(false);
  return (
    <>
      <p>
        Select the{" "}
        {method === "private_key_jwt" ? "RSA private key in PEM format" : "client secret"} from
        Settings → Secrets or create one here. Names must start with <code>mcp.</code>
      </p>
      <label>
        Organization secret{" "}
        <select value={secretRef} onChange={(e) => onChange(e.target.value)}>
          <option value="">Select a secret</option>
          {secrets.data
            ?.filter((n) => n.startsWith("mcp."))
            .map((n) => (
              <option key={n}>{n}</option>
            ))}
        </select>
      </label>
      <Button type="button" variant="outline" onClick={() => setAdding(!adding)}>
        {adding ? "Cancel new secret" : "Create organization secret"}
      </Button>
      {adding && (
        <NewSecret
          key={method}
          signing={method === "private_key_jwt"}
          saved={(name) => {
            onChange(name);
            setAdding(false);
          }}
        />
      )}
    </>
  );
}

export function ClientRegistration({
  value,
  onChange,
}: {
  value: Client;
  onChange: (next: Client) => void;
}) {
  const { registeredId, clientMethod, clientSecretRef, tokenEndpoint, signingKeyId, registration } =
    value;
  return (
    <>
      <label className="grid gap-1 text-sm">
        Registered client ID (optional)
        <Input
          value={registeredId}
          onChange={(e) => onChange({ ...value, registeredId: e.target.value })}
        />
      </label>
      {registeredId.trim() ? (
        <>
          <label className="grid gap-1 text-sm">
            Client authentication
            <select
              value={clientMethod}
              onChange={(e) =>
                onChange({
                  ...value,
                  clientMethod: e.target.value,
                  clientSecretRef: "",
                  signingKeyId: "",
                })
              }
            >
              <option value="">Public client</option>
              <option value="client_secret_basic">Client secret (Basic)</option>
              <option value="client_secret_post">Client secret (POST)</option>
              <option value="private_key_jwt">Signed assertion (RS256)</option>
            </select>
          </label>
          {clientMethod && (
            <>
              <label className="grid gap-1 text-sm">
                Approved token endpoint
                <Input
                  value={tokenEndpoint}
                  onChange={(e) => onChange({ ...value, tokenEndpoint: e.target.value })}
                  placeholder="https://auth.example.com/token"
                />
              </label>
              <ClientSecretField
                method={clientMethod}
                secretRef={clientSecretRef}
                onChange={(clientSecretRef) => onChange({ ...value, clientSecretRef })}
              />
              {clientMethod === "private_key_jwt" && (
                <label className="grid gap-1 text-sm">
                  Signing key ID (optional)
                  <Input
                    value={signingKeyId}
                    onChange={(e) => onChange({ ...value, signingKeyId: e.target.value })}
                  />
                </label>
              )}
            </>
          )}
        </>
      ) : (
        <label className="flex gap-2 text-sm">
          <input
            type="checkbox"
            checked={registration}
            onChange={(e) => onChange({ ...value, registration: e.target.checked })}
          />
          Allow public client registration at this issuer
        </label>
      )}
    </>
  );
}

function NewSecret({ signing, saved }: { signing: boolean; saved: (name: string) => void }) {
  const put = usePutOrgSecret();
  const [value, setValue] = useState("");
  const [name] = useState(() => "mcp." + crypto.randomUUID());
  return (
    <div className="grid gap-2">
      <p>
        Save as <code>{name}</code>. This secret stays in Settings → Secrets even if you cancel
        setup.
      </p>
      {signing ? (
        <textarea
          aria-label="RSA private key"
          className="border rounded"
          spellCheck={false}
          autoComplete="off"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      ) : (
        <Input
          type="password"
          autoComplete="new-password"
          aria-label="Client secret"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      )}
      <Button
        type="button"
        disabled={!value.trim() || put.isPending}
        onClick={() => put.mutate({ name, value }, { onSuccess: () => saved(name) })}
      >
        Save secret
      </Button>
      {put.isError && <p role="alert">Could not save the organization secret. Try again.</p>}
    </div>
  );
}
