import { useAuthConfig } from "./useAuthConfig";

/** An optional deployment setting; callers omit the hint if the request fails. */
export function usePreviewBaseDomain(): string | undefined {
  return useAuthConfig().data?.previewBaseDomain;
}
