export function mcpAccountHref(id: string, personal: boolean, provider?: string) {
  const anchor = "#account-" + encodeURIComponent(id);
  if (personal) return "/settings/credentials" + anchor;
  return provider ? "/settings/integrations/" + encodeURIComponent(provider) + anchor : anchor;
}
