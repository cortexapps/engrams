export interface ProfileAccount {
  method?: string;
  surface?: string;
  powers?: string[];
  hosts?: string[];
  tools?: string[];
  writes?: string[];
  id: string;
  provider: string;
  name: string;
  personal: boolean;
  native: boolean;
  legacy: boolean;
  connected: boolean;
  blocker?: "disabled" | "feature" | "account" | "cli" | "unattended";
}

export function accountWarnings(accounts: ProfileAccount[], legacyProviders?: string[]) {
  const personal = accounts.filter((account) => account.personal);
  const connectorsMissing = personal.filter(
    (account) => account.legacy && legacyProviders && !legacyProviders.includes(account.provider),
  );
  return {
    userScopedProviders: new Set(personal.map((account) => account.provider)),
    connectorsMissing,
    blocked: accounts.filter(
      (a) =>
        a.blocker === "disabled" ||
        a.blocker === "feature" ||
        a.blocker === "unattended" ||
        a.blocker === "cli",
    ),
    missingMcp: accounts.filter(
      (a) => a.native && !a.connected && (!a.blocker || a.blocker === "account"),
    ),
  };
}
