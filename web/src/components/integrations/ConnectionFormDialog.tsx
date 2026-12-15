/**
 * The form of one named connection: its display name, its alias, and the
 * setting values its connector declares. The create, edit, and issuer-move
 * dialogs wrap it with their own request.
 */

import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";

import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Text } from "@/components/ui/text";
import { useCreateConnection, useUpdateConnection } from "@/hooks/useIntegrations";
import {
  connectionAlias,
  connectionConfigJson,
  connectionSettingValues,
  isConnectionAlias,
  type ParsedSetting,
} from "@/lib/connectorModel";
import { errorMessage } from "@/lib/errors";
import type { IntegrationConnection } from "@/gen/engram/app/v1/integration_pb";
import { ConnectorSettingsFields, settingValue, settingsValid } from "./ConnectorSettingsFields";

export interface ConnectionFormValues {
  displayName: string;
  alias: string;
  configJson: string;
}

export function ConnectionFormDialog({
  open,
  onOpenChange,
  title,
  description,
  settings,
  connection,
  notice,
  submitLabel,
  pending,
  error,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  settings: ParsedSetting[];
  /** The connection to edit. Absent for a new connection, whose alias the
   * administrator sets; an existing alias does not change. */
  connection?: IntegrationConnection;
  notice?: React.ReactNode;
  submitLabel: string;
  pending: boolean;
  error: unknown;
  onSubmit: (values: ConnectionFormValues) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {/* Mounted only while open, so each opening starts from the stored values. */}
        <ConnectionForm
          settings={settings}
          connection={connection}
          notice={notice}
          submitLabel={submitLabel}
          pending={pending}
          error={error}
          onCancel={() => onOpenChange(false)}
          onSubmit={onSubmit}
        />
      </DialogContent>
    </Dialog>
  );
}

function ConnectionForm({
  settings,
  connection,
  notice,
  submitLabel,
  pending,
  error,
  onCancel,
  onSubmit,
}: {
  settings: ParsedSetting[];
  connection?: IntegrationConnection;
  notice?: React.ReactNode;
  submitLabel: string;
  pending: boolean;
  error: unknown;
  onCancel: () => void;
  onSubmit: (values: ConnectionFormValues) => void;
}) {
  const stored = connection ? connectionSettingValues(connection.configJson) : {};
  const [displayName, setDisplayName] = useState(connection?.displayName ?? "");
  // A new connection's alias follows its name until the administrator edits it.
  const [typedAlias, setTypedAlias] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const alias = connection?.alias ?? typedAlias ?? connectionAlias(displayName);
  const valueOf = (setting: ParsedSetting) => settingValue(setting, drafts, stored);
  const valid =
    displayName.trim().length > 0 && isConnectionAlias(alias) && settingsValid(settings, valueOf);

  const submit = () =>
    onSubmit({
      displayName: displayName.trim(),
      alias,
      configJson: connectionConfigJson(
        Object.fromEntries(settings.map((setting) => [setting.name, valueOf(setting)])),
      ),
    });

  return (
    <>
      <div className="flex flex-col gap-4 py-1">
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5">
            <Text variant="label">Connection name</Text>
            <Input
              aria-label="Connection name"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder="Production read only"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <Text variant="label">Connection alias</Text>
            <Input
              aria-label="Connection alias"
              className="font-mono"
              value={alias}
              disabled={connection !== undefined}
              onChange={(event) => setTypedAlias(event.target.value)}
            />
            <span className="text-xs text-muted-foreground">
              {connection
                ? "The alias of a connection does not change."
                : "2 to 63 lowercase letters, digits, and hyphens. You cannot change it later."}
            </span>
          </label>
        </div>
        <ConnectorSettingsFields
          settings={settings}
          valueOf={valueOf}
          onChange={(name, value) => setDrafts((current) => ({ ...current, [name]: value }))}
        />
        {notice}
      </div>

      {error != null && (
        <EmptyState tone="error" inline>
          {errorMessage(error)}
        </EmptyState>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button disabled={pending || !valid} onClick={submit}>
          {submitLabel}
        </Button>
      </DialogFooter>
    </>
  );
}

/** Create a connection of a named connector, then open its setup page. */
export function CreateConnectionDialog({
  inline = false,
  provider,
  connectorName,
  settings,
  open,
  onOpenChange,
}: {
  inline?: boolean;
  provider: string;
  connectorName: string;
  settings: ParsedSetting[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const create = useCreateConnection();
  const close = (next: boolean) => {
    if (!next) create.reset();
    onOpenChange(next);
  };

  return (
    <ConnectionFormDialog
      open={open}
      onOpenChange={close}
      title={`Connect ${connectorName}`}
      description="Give the connection a name and its settings."
      settings={settings}
      submitLabel="Create and continue"
      pending={create.isPending}
      error={create.error}
      onSubmit={(values) =>
        create.mutate(
          { provider, ...values },
          {
            onSuccess: (response) => {
              close(false);
              if (inline || !response.connection) return;
              void navigate({
                to: "/settings/integrations/$provider/$connectionId/setup",
                params: { provider, connectionId: response.connection.id },
              });
            },
          },
        )
      }
    />
  );
}

/** Edit the name and the settings of a connection. */
export function EditConnectionDialog({
  connection,
  settings,
  open,
  onOpenChange,
  onSaved,
}: {
  connection: IntegrationConnection;
  settings: ParsedSetting[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: () => void;
}) {
  const update = useUpdateConnection();
  const close = (next: boolean) => {
    if (!next) update.reset();
    onOpenChange(next);
  };

  return (
    <ConnectionFormDialog
      open={open}
      onOpenChange={close}
      title={`Edit ${connection.displayName}`}
      description="Change the name or the settings of this connection."
      settings={settings}
      connection={connection}
      notice={
        <p className="rounded-md border border-instrument-caution/30 bg-instrument-caution/[0.07] p-3 text-xs text-muted-foreground">
          Saving disables this connection and clears its test result. Test and enable it again
          before new sessions can use it. Sessions that are already running keep their settings.
        </p>
      }
      submitLabel="Save"
      pending={update.isPending}
      error={update.error}
      onSubmit={(values) =>
        update.mutate(
          { id: connection.id, ...values },
          {
            onSuccess: () => {
              close(false);
              onSaved?.();
            },
          },
        )
      }
    />
  );
}
