import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { OidcFederationSetupCard } from "./OidcFederationSetupCard";

interface Setup {
  issuer: string;
  jwksUri: string;
  audience: string;
  subjectScope: string;
  subject: string;
  subjectFormat: string;
}

const setupCall = vi.hoisted(() => vi.fn());
const setupResult = vi.hoisted(() => ({ current: undefined as Setup | undefined }));
vi.mock("@/hooks/useIntegrations", () => ({
  useConnectionSetup: (id: string, profileId: string) => {
    setupCall(id, profileId);
    return { data: setupResult.current, isLoading: false, error: null };
  },
}));
vi.mock("@/hooks/useProfiles", () => ({
  useProfiles: () => ({
    data: {
      profiles: [
        { id: "p-1", name: "Support" },
        { id: "p-2", name: "Reporting" },
      ],
    },
  }),
}));

const ISSUER = "https://engrams.example.com/api/v1/oidc";
const base = {
  issuer: ISSUER,
  jwksUri: `${ISSUER}/jwks`,
  audience: "api://AzureADTokenExchange",
};

const writeText = vi.fn().mockResolvedValue(undefined);
beforeEach(() => {
  writeText.mockClear();
  setupCall.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

function renderCard(subjectScope: "connection" | "profile" | "session", profileId = "") {
  return render(
    <OidcFederationSetupCard
      connectionId="c-1"
      subjectScope={subjectScope}
      profileId={profileId}
      onProfileIdChange={() => {}}
    />,
  );
}

describe("OidcFederationSetupCard", () => {
  it("connection scope: shows the exact subject and copies each value", async () => {
    setupResult.current = {
      ...base,
      subjectScope: "connection",
      subject: "connection:c-1",
      subjectFormat: "connection:<connection id>",
    };
    renderCard("connection");
    expect(setupCall).toHaveBeenLastCalledWith("c-1", "");
    expect(screen.getByText(ISSUER)).toBeTruthy();
    expect(screen.getByText(`${ISSUER}/jwks`)).toBeTruthy();
    expect(screen.getByText("api://AzureADTokenExchange")).toBeTruthy();
    expect(screen.getByText("connection:c-1")).toBeTruthy();
    expect(screen.queryByText("Subject format")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Profile" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Copy subject" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("connection:c-1"));
    fireEvent.click(screen.getByRole("button", { name: "Copy issuer" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(ISSUER));
  });

  it("profile scope without a profile: shows the subject format and a profile picker", () => {
    setupResult.current = {
      ...base,
      subjectScope: "profile",
      subject: "",
      subjectFormat: "profile:<profile id>:connection:c-1",
    };
    renderCard("profile");
    expect(screen.getByRole("combobox", { name: "Profile" })).toBeTruthy();
    expect(screen.getByText("Subject format")).toBeTruthy();
    expect(screen.getByText("profile:<profile id>:connection:c-1")).toBeTruthy();
    expect(screen.getByText(/Select a profile to see its subject/)).toBeTruthy();
  });

  it("profile scope with a profile: asks for that profile's subject", () => {
    setupResult.current = {
      ...base,
      subjectScope: "profile",
      subject: "profile:p-1:connection:c-1",
      subjectFormat: "profile:<profile id>:connection:c-1",
    };
    renderCard("profile", "p-1");
    expect(setupCall).toHaveBeenLastCalledWith("c-1", "p-1");
    expect(screen.getByText("profile:p-1:connection:c-1")).toBeTruthy();
    expect(screen.queryByText("Subject format")).toBeNull();
  });

  it("session scope: shows the subject format with a note, and no picker", () => {
    setupResult.current = {
      ...base,
      subjectScope: "session",
      subject: "",
      subjectFormat: "<session id>",
    };
    renderCard("session");
    expect(screen.queryByRole("combobox", { name: "Profile" })).toBeNull();
    expect(screen.getByText("<session id>")).toBeTruthy();
    expect(screen.getByText(/Each session has its own subject/)).toBeTruthy();
  });

  it("an empty audience says which step comes first, with no copy control", () => {
    setupResult.current = {
      ...base,
      audience: "",
      subjectScope: "connection",
      subject: "connection:c-1",
      subjectFormat: "",
    };
    renderCard("connection");
    expect(screen.getByText(/Set and save the settings/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy audience" })).toBeNull();
  });
});
