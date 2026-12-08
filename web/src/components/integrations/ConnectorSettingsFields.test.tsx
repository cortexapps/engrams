import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import type { ParsedSetting } from "@/lib/connectorModel";
import { ConnectorSettingsFields, settingValue, settingsValid } from "./ConnectorSettingsFields";

const tenant: ParsedSetting = {
  name: "tenant_id",
  label: "Entra Tenant ID",
  kind: "string",
  options: [],
  required: true,
  pattern: "^[0-9a-fA-F-]{36}$",
};
const optionalNote: ParsedSetting = {
  name: "note",
  label: "Note",
  kind: "string",
  options: [],
  required: false,
};
const apiHosts: ParsedSetting = {
  name: "api_hosts",
  label: "API hosts",
  kind: "hosts",
  options: [],
  required: true,
};

/** The fields over local draft state, as the connect sheet holds them. */
function Harness({
  settings,
  onChange,
}: {
  settings: ParsedSetting[];
  onChange?: (name: string, value: string) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  return (
    <>
      <ConnectorSettingsFields
        settings={settings}
        valueOf={(s) => settingValue(s, drafts)}
        onChange={(name, v) => {
          onChange?.(name, v);
          setDrafts((d) => ({ ...d, [name]: v }));
        }}
      />
      <output data-testid="valid">
        {String(settingsValid(settings, (s) => settingValue(s, drafts)))}
      </output>
    </>
  );
}

describe("ConnectorSettingsFields — string", () => {
  it("marks a required setting and not an optional one", () => {
    render(<Harness settings={[tenant, optionalNote]} />);
    expect(screen.getAllByText("Required")).toHaveLength(1);
    expect(screen.getByTestId("valid").textContent).toBe("false");
  });

  it("shows a pattern error for a value that does not match, and none for one that does", () => {
    render(<Harness settings={[tenant]} />);
    const input = screen.getByRole("textbox", { name: "Entra Tenant ID" });
    fireEvent.change(input, { target: { value: "not-a-tenant" } });
    expect(screen.getByRole("alert").textContent).toMatch(/expected format/);
    expect(screen.getByTestId("valid").textContent).toBe("false");

    fireEvent.change(input, { target: { value: "00000000-0000-0000-0000-000000000000" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("valid").textContent).toBe("true");
  });

  it("an optional setting left empty is valid", () => {
    render(<Harness settings={[optionalNote]} />);
    expect(screen.getByTestId("valid").textContent).toBe("true");
  });
});

describe("ConnectorSettingsFields — hosts", () => {
  it("submits typed hostnames joined by commas and keeps the typed text", () => {
    const onChange = vi.fn();
    render(<Harness settings={[apiHosts]} onChange={onChange} />);
    const input = screen.getByRole("textbox", { name: "API hosts" });
    fireEvent.change(input, { target: { value: "A.example.com, b.example.com c.example.com " } });
    expect(onChange).toHaveBeenLastCalledWith(
      "api_hosts",
      "a.example.com,b.example.com,c.example.com",
    );
    expect((input as HTMLInputElement).value).toBe("A.example.com, b.example.com c.example.com ");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("valid").textContent).toBe("true");
  });

  it("rejects a host that is not an exact hostname", () => {
    render(<Harness settings={[apiHosts]} />);
    fireEvent.change(screen.getByRole("textbox", { name: "API hosts" }), {
      target: { value: "a.example.com, *.example.com" },
    });
    expect(screen.getByRole("alert").textContent).toMatch(/\*\.example\.com/);
    expect(screen.getByTestId("valid").textContent).toBe("false");
  });

  it("shows a stored value as a readable list", () => {
    render(
      <ConnectorSettingsFields
        settings={[apiHosts]}
        valueOf={() => "a.example.com,b.example.com"}
        onChange={() => {}}
      />,
    );
    expect((screen.getByRole("textbox", { name: "API hosts" }) as HTMLInputElement).value).toBe(
      "a.example.com, b.example.com",
    );
  });
});
