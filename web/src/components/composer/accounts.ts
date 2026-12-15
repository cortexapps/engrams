export interface ProfileAccount {
  id: string;
  provider: string;
  name: string;
  personal: boolean;
  native: boolean;
  legacy: boolean;
  connected: boolean;
}

export function accountWarnings(accounts: ProfileAccount[], legacyProviders?: string[]) {
  const personal = accounts.filter((account) => account.personal);
  const connectorsMissing = personal.filter(
    (account) => account.legacy && legacyProviders && !legacyProviders.includes(account.provider),
  );
  return {
    userScopedProviders: new Set(personal.map((account) => account.provider)),
    connectorsMissing,
    required: accounts.find(
      (account) => account.native && (!account.connected || connectorsMissing.includes(account)),
    ),
  };
}
