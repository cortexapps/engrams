/**
 * ConnectorJsonImport — add a connector from its JSON definition. This is the
 * path for any connector the form cannot build, such as a federated one. The
 * text is parsed here only to catch a syntax error early; the orchestrator
 * validates the connector and its message is shown as it is.
 */

import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { EmptyState } from "@/components/empty-state";
import { Textarea } from "@/components/ui/textarea";
import { useUpsertConnector } from "@/hooks/useIntegrations";
import { errorMessage } from "@/lib/errors";

type Parsed = { ok: true; provider: string; json: string } | { ok: false; error: string };

/** Parse the typed text into the JSON to send, or the reason it cannot be sent. */
export function parseConnectorJson(text: string): Parsed {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `The JSON is not valid: ${errorMessage(e)}` };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "The JSON must be one connector object." };
  }
  const provider = (value as Record<string, unknown>).provider;
  if (typeof provider !== "string" || provider === "") {
    return { ok: false, error: 'The connector must have a "provider" string.' };
  }
  return { ok: true, provider, json: JSON.stringify(value) };
}

export function ConnectorJsonImport({
  onClose,
  initialJson,
}: {
  initialJson?: string;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const upsert = useUpsertConnector();
  const [text, setText] = useState(() =>
    initialJson ? JSON.stringify(JSON.parse(initialJson), null, 2) : "",
  );
  const [error, setError] = useState<string | null>(null);

  const [approved, setApproved] = useState(false);
  const parsed = parseConnectorJson(text);
  const operations = parsed.ok ? JSON.parse(parsed.json).operations : undefined;
  const wildcard =
    Array.isArray(operations) &&
    operations.some(
      (op) => typeof op?.match?.mcpTool === "string" && op.match.mcpTool.includes("*"),
    );
  const submit = async () => {
    if (wildcard && !approved) return;
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    if (initialJson && parsed.provider !== JSON.parse(initialJson).provider) {
      setError("Keep the original provider ID.");
      return;
    }
    setError(null);
    try {
      await upsert.mutateAsync({ expectedConfigJson: initialJson, configJson: parsed.json });
    } catch (e) {
      setError(errorMessage(e));
      return;
    }
    toast.success(`${parsed.provider} added`);
    onClose();
    void navigate({
      to: "/settings/integrations/$provider",
      params: { provider: parsed.provider },
    });
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs leading-relaxed text-muted-foreground">
        Paste the connector definition. Use this for a connector the form cannot build, such as a
        federated connector. A connector with the same provider is replaced.
      </p>
      <Textarea
        aria-label="Connector JSON"
        aria-invalid={error !== null}
        className="min-h-64 font-mono text-xs"
        spellCheck={false}
        placeholder='{ "provider": "…", "credential": { … }, "hosts": [ … ], "operations": [ … ] }'
        value={text}
        onChange={(e) => {
          setApproved(false);
          setText(e.target.value);
          setError(null);
        }}
      />
      {wildcard && (
        <label>
          <input
            type="checkbox"
            checked={approved}
            onChange={(e) => setApproved(e.target.checked)}
          />{" "}
          Allow wildcard MCP tools, including future matches
        </label>
      )}
      {error && (
        <EmptyState tone="error" inline>
          <span className="font-mono text-xs whitespace-pre-wrap">{error}</span>
        </EmptyState>
      )}
      <DialogFooter className="mt-2">
        <Button type="button" variant="ghost" onClick={onClose} disabled={upsert.isPending}>
          Cancel
        </Button>
        <Button
          type="button"
          onClick={() => void submit()}
          disabled={text.trim() === "" || upsert.isPending || (wildcard && !approved)}
        >
          {upsert.isPending ? "Importing…" : initialJson ? "Save changes" : "Import connector"}
        </Button>
      </DialogFooter>
    </div>
  );
}
