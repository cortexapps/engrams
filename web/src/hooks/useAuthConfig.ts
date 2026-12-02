import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/api-fetch";
import type { AuthConfig } from "@/lib/sign-in";

export function useAuthConfig() {
  return useQuery({
    queryKey: ["auth-config"],
    queryFn: () => apiRequest<AuthConfig>("/auth-config"),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
