/**
 * ConnectorSettingsFields — the editor for a connector's `settings` facet:
 * administrator-set, non-secret parameters such as the API host, a tenant id,
 * or a list of hosts. Shared by the Connect sheet and the integration detail
 * page so both write the same shape.
 *
 *  - `host`: one radio per preset option, plus a free-text row when the
 *    connector allows a custom value.
 *  - `hosts`: free text; hostnames separated by commas or spaces, written back
 *    joined by commas.
 *  - `string`: free text, checked against the setting's `pattern`.
 */

import { useState } from "react";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Text } from "@/components/ui/text";
import { settingProblem, splitHosts, type ParsedSetting } from "@/lib/connectorModel";

const CUSTOM = "__custom__";

/** The value a setting holds in the editor: the draft, else the stored value,
 * else the connector's default, else empty. */
export function settingValue(
  setting: ParsedSetting,
  drafts: Record<string, string>,
  stored?: Record<string, string>,
): string {
  return drafts[setting.name] ?? stored?.[setting.name] ?? setting.default ?? "";
}

/** True when every setting holds a value the server can accept. */
export function settingsValid(
  settings: readonly ParsedSetting[],
  valueOf: (setting: ParsedSetting) => string,
): boolean {
  return settings.every((s) => settingProblem(s, valueOf(s)) === null);
}

export function ConnectorSettingsFields({
  settings,
  valueOf,
  onChange,
}: {
  settings: ParsedSetting[];
  valueOf: (setting: ParsedSetting) => string;
  onChange: (name: string, value: string) => void;
}) {
  return (
    <>
      {settings.map((setting) => (
        <fieldset key={setting.name} className="flex flex-col gap-2">
          <legend className="mb-1.5 flex items-baseline gap-2">
            <Text variant="label">{setting.label}</Text>
            {setting.required && setting.kind !== "host" && (
              <span className="text-2xs text-instrument-caution-ink">Required</span>
            )}
          </legend>
          {setting.kind === "host" ? (
            <HostSetting setting={setting} current={valueOf(setting)} onChange={onChange} />
          ) : setting.kind === "hosts" ? (
            <HostsSetting setting={setting} current={valueOf(setting)} onChange={onChange} />
          ) : (
            <StringSetting setting={setting} current={valueOf(setting)} onChange={onChange} />
          )}
        </fieldset>
      ))}
    </>
  );
}

interface SettingProps {
  setting: ParsedSetting;
  current: string;
  onChange: (name: string, value: string) => void;
}

function HostSetting({ setting, current, onChange }: SettingProps) {
  // Whether the administrator chose the free-text row. Defaults on when the
  // current value is not one of the presets (a stored self-hosted host).
  const [customMode, setCustomMode] = useState<boolean | undefined>(undefined);
  const isPreset = setting.options.some((option) => option.value === current);
  const isCustom = setting.custom !== undefined && (customMode ?? (current !== "" && !isPreset));
  const radioValue = isCustom ? CUSTOM : isPreset ? current : "";
  return (
    <>
      {setting.options.length > 0 && (
        <RadioGroup
          value={radioValue}
          aria-label={setting.label}
          className="gap-1.5"
          onValueChange={(next) => {
            if (next === CUSTOM) {
              setCustomMode(true);
              if (isPreset) onChange(setting.name, "");
            } else {
              setCustomMode(false);
              onChange(setting.name, next);
            }
          }}
        >
          {setting.options.map((option) => (
            <Label
              key={option.value}
              htmlFor={`setting-${setting.name}-${option.value}`}
              className="cursor-pointer rounded-md border bg-card px-3 py-2 font-normal has-[[data-state=checked]]:border-primary"
            >
              <RadioGroupItem value={option.value} id={`setting-${setting.name}-${option.value}`} />
              <span className="text-sm">{option.label}</span>
            </Label>
          ))}
          {setting.custom && (
            <Label
              htmlFor={`setting-${setting.name}-custom`}
              className="cursor-pointer rounded-md border bg-card px-3 py-2 font-normal has-[[data-state=checked]]:border-primary"
            >
              <RadioGroupItem value={CUSTOM} id={`setting-${setting.name}-custom`} />
              <span className="text-sm">{setting.custom.label}</span>
            </Label>
          )}
        </RadioGroup>
      )}
      {setting.custom && (isCustom || setting.options.length === 0) && (
        <Input
          className="font-mono"
          autoComplete="off"
          spellCheck={false}
          aria-label={`${setting.label}: ${setting.custom.label}`}
          placeholder="host.example.com"
          value={isPreset ? "" : current}
          onChange={(e) => onChange(setting.name, e.target.value.trim())}
        />
      )}
      {isCustom && setting.custom?.hint ? (
        <Hint>{setting.custom.hint}</Hint>
      ) : setting.hint ? (
        <Hint>{setting.hint}</Hint>
      ) : null}
    </>
  );
}

function HostsSetting({ setting, current, onChange }: SettingProps) {
  // The text as typed, so a separator the administrator is typing stays on
  // screen; the value sent up is always the normalized, comma-joined list.
  const [text, setText] = useState<string | undefined>(undefined);
  const shown = text ?? splitHosts(current).join(", ");
  return (
    <>
      <Input
        className="font-mono"
        autoComplete="off"
        spellCheck={false}
        aria-label={setting.label}
        aria-required={setting.required}
        placeholder="api.example.com, auth.example.com"
        value={shown}
        onChange={(e) => {
          setText(e.target.value);
          onChange(setting.name, splitHosts(e.target.value).join(","));
        }}
      />
      <Problem setting={setting} value={current} />
      <Hint>{setting.hint ?? "Exact hostnames, separated by commas or spaces."}</Hint>
    </>
  );
}

function StringSetting({ setting, current, onChange }: SettingProps) {
  return (
    <>
      <Input
        className="font-mono"
        autoComplete="off"
        spellCheck={false}
        aria-label={setting.label}
        aria-required={setting.required}
        value={current}
        onChange={(e) => onChange(setting.name, e.target.value.trim())}
      />
      <Problem setting={setting} value={current} />
      {setting.hint && <Hint>{setting.hint}</Hint>}
    </>
  );
}

/** A format problem with a typed value. An empty required value only blocks
 * the save; it shows no error before the administrator types. */
function Problem({ setting, value }: { setting: ParsedSetting; value: string }) {
  const problem = value.trim() === "" ? null : settingProblem(setting, value);
  return problem ? (
    <p role="alert" className="text-xs text-destructive">
      {problem}
    </p>
  ) : null;
}

function Hint({ children }: { children: string }) {
  return <p className="text-xs leading-relaxed text-muted-foreground">{children}</p>;
}
