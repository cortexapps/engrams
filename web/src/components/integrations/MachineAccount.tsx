import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ClientSecretField } from "./ClientRegistration";

interface Methods {
  hash: string;
  previous: string;
  prior?: Record<string, string>;
  destination: Record<string, string>;
  methods: string[];
  resource: string;
  tokenEndpoint: string;
}

export function MachineAccount({
  path,
  connected,
  approvalOnly = false,
  replace,
}: {
  approvalOnly?: boolean;
  replace?: () => boolean;
  path: string;
  connected: () => void;
}) {
  const [method, setMethod] = useState("");
  const [clientId, setClientId] = useState("");
  const [keyId, setKeyId] = useState("");
  const [secretRef, setSecretRef] = useState("");
  const check = useMutation({
    mutationFn: async (): Promise<Methods> => {
      const result = await fetch(path + "/methods");
      if (!result.ok) throw new Error("Cannot check issuer");
      return result.json();
    },
    onSuccess: (data) => setMethod(data.methods[0] ?? ""),
  });
  const approve = useMutation({
    mutationFn: async (preview: Methods) => {
      const result = await fetch(path + "/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hash: preview.hash, previous: preview.previous }),
      });
      if (!result.ok) throw new Error("Review the current destinations again.");
    },
    onSuccess: () => {
      check.reset();
      connected();
    },
  });
  const connect = useMutation({
    mutationFn: async () => {
      const result = await fetch(path + "/machine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          method,
          keyId,
          secretRef,
          resource: check.data?.resource,
          tokenEndpoint: check.data?.tokenEndpoint,
        }),
      });
      if (!result.ok) throw new Error("Cannot connect client");
    },
    onSuccess: () => {
      check.reset();
      connected();
    },
  });
  return (
    <div className="grid gap-2 text-sm">
      {!approvalOnly && (
        <p>
          <strong>Machine access</strong> uses a registered client for the organization. No member
          signs in. This requires client credentials support.
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        disabled={check.isPending || connect.isPending || approve.isPending}
        onClick={() => check.mutate()}
      >
        {check.isPending
          ? "Checking issuer…"
          : approvalOnly
            ? "Review OAuth destinations"
            : "Review OAuth destinations and client credentials support"}
      </Button>
      {check.data && (
        <dl>
          {Object.entries(check.data.destination).map(
            ([field, value]) =>
              (value || check.data?.prior?.[field]) && (
                <div className="break-all" key={field}>
                  <dt>{field.replace(/Endpoint$/, " endpoint")}</dt>
                  <dd>
                    {check.data?.prior && check.data.prior[field] !== value && (
                      <del className="block">{check.data.prior[field] || "Previously absent"}</del>
                    )}
                    {value || "Removed"}
                  </dd>
                </div>
              ),
          )}
        </dl>
      )}
      {approve.isError && <p role="alert">Check the destinations again before approving.</p>}
      {check.data &&
        (check.data.hash !== check.data.previous ? (
          <Button
            type="button"
            disabled={approve.isPending || check.isPending}
            onClick={() => check.data && approve.mutate(check.data)}
          >
            Approve for personal and organization accounts
          </Button>
        ) : approvalOnly ? (
          <p>Already approved. Refresh the account status.</p>
        ) : !check.data.methods.length ? (
          <p>This issuer does not advertise a supported client credentials grant.</p>
        ) : (
          <>
            <p className="break-all">
              Verify the token endpoint {check.data.tokenEndpoint} and resource{" "}
              {check.data.resource} before connecting. This replaces the organization account.
            </p>
            <label>
              Authentication{" "}
              <select
                value={method}
                onChange={(e) => {
                  setMethod(e.target.value);
                  setSecretRef("");
                }}
              >
                {check.data.methods.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
            <label>
              Client ID
              <Input value={clientId} onChange={(e) => setClientId(e.target.value)} />
            </label>
            {method === "private_key_jwt" && (
              <label>
                RSA key ID (optional)
                <Input value={keyId} onChange={(e) => setKeyId(e.target.value)} />
              </label>
            )}
            <ClientSecretField method={method} secretRef={secretRef} onChange={setSecretRef} />
            <Button
              type="button"
              disabled={!secretRef || !clientId.trim() || !method || connect.isPending}
              onClick={() => {
                if (!replace || replace()) connect.mutate();
              }}
            >
              Connect client credentials
            </Button>
          </>
        ))}
      {check.isError && (
        <p role="alert">Could not read server metadata. Verify the server and issuer URLs.</p>
      )}
      {connect.isError && (
        <p role="alert">
          Check the issuer, client credentials and requested scopes. The server must issue a bearer
          token with an expiry.
        </p>
      )}
    </div>
  );
}
