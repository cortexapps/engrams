/**
 * OidcFederationSetupCard — the values an administrator enters in the
 * identity provider's federated credential so it trusts the identity token
 * this deployment signs for a federated connection: issuer, JWKS URI,
 * audience, and subject. Each value has a copy control.
 *
 * For the "profile" subject scope the subject depends on the profile, so the
 * card carries a profile picker. The caller owns the chosen profile, because
 * the same choice feeds the connection test.
 */

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { CheckIcon, CopyIcon, FingerprintIcon, Loader2Icon, TriangleAlertIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Text } from "@/components/ui/text";
import { useConnectionSetup } from "@/hooks/useIntegrations";
import { useProfiles } from "@/hooks/useProfiles";
import { asSubjectScope, type SubjectScope } from "@/lib/connectorModel";
import { errorMessage } from "@/lib/errors";

export function OidcFederationSetupCard({
  connectionId,
  subjectScope,
  profileId,
  onProfileIdChange,
}: {
  connectionId: string;
  /** The connector's declared scope; decides whether the profile picker shows. */
  subjectScope: SubjectScope;
  profileId: string;
  onProfileIdChange: (profileId: string) => void;
}) {
  const setup = useConnectionSetup(connectionId, subjectScope === "profile" ? profileId : "");
  const data = setup.data;
  const scope = data ? asSubjectScope(data.subjectScope) : subjectScope;

  return (
    <section className="rounded-lg border bg-card p-4">
      <div className="flex items-start gap-3">
        <FingerprintIcon className="mt-0.5 size-4 shrink-0 text-instrument-nominal" />
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <div>
            <h2 className="text-sm font-semibold">Identity provider setup</h2>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Enter these values in the federated credential of your identity provider.
            </p>
          </div>

          {subjectScope === "profile" && (
            <ProfilePicker profileId={profileId} onChange={onProfileIdChange} />
          )}

          {setup.isLoading && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2Icon className="size-3.5 animate-spin" /> Loading…
            </div>
          )}
          {setup.error && (
            <div className="flex items-start gap-2 rounded-md border border-destructive/45 bg-destructive/[0.06] p-2.5 text-xs">
              <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-destructive" />
              <span>{errorMessage(setup.error)}</span>
            </div>
          )}
          {data && (
            <dl className="flex flex-col gap-2.5">
              <SetupValue label="Issuer" value={data.issuer} />
              <SetupValue label="JWKS URI" value={data.jwksUri} />
              <SetupValue
                label="Audience"
                value={data.audience}
                missing="Set and save the settings that the audience uses to see it."
              />
              {data.subject ? (
                <SetupValue label="Subject" value={data.subject} />
              ) : (
                <SetupValue
                  label="Subject format"
                  value={data.subjectFormat}
                  note={
                    scope === "session"
                      ? "Each session has its own subject. Use a rule in the identity provider that accepts this format."
                      : "Each profile has its own subject. Select a profile to see its subject."
                  }
                />
              )}
            </dl>
          )}
        </div>
      </div>
    </section>
  );
}

/** A picker over the organization's profiles. The connection test and the
 * subject for the "profile" scope use the chosen one. */
export function ProfilePicker({
  profileId,
  onChange,
}: {
  profileId: string;
  onChange: (profileId: string) => void;
}) {
  const profiles = useProfiles();
  const list = profiles.data?.profiles ?? [];
  return (
    <label className="flex flex-col gap-1.5">
      <Text variant="label">Profile</Text>
      <Select value={profileId} onValueChange={onChange}>
        <SelectTrigger aria-label="Profile" className="w-full">
          <SelectValue placeholder="Select a profile" />
        </SelectTrigger>
        <SelectContent>
          {list.map((p) => (
            <SelectItem key={p.id} value={p.id}>
              {p.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <span className="text-xs text-muted-foreground">
        The token identifies this profile. The profile must grant this integration.
      </span>
    </label>
  );
}

function SetupValue({
  label,
  value,
  note,
  missing,
}: {
  label: string;
  value: string;
  note?: string;
  missing?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch (error) {
      toast.error(errorMessage(error));
      return;
    }
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1">
        {value ? (
          <div className="flex items-center gap-1.5">
            <code className="min-w-0 flex-1 select-all rounded-md border bg-secondary px-2.5 py-1.5 font-mono text-xs break-all">
              {value}
            </code>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Copy ${label.toLowerCase()}`}
              onClick={() => void copy()}
            >
              {copied ? (
                <CheckIcon className="size-3.5 text-instrument-nominal" />
              ) : (
                <CopyIcon className="size-3.5" />
              )}
            </Button>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">{missing ?? "Not available."}</p>
        )}
        {note && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{note}</p>}
      </dd>
    </div>
  );
}
