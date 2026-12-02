import { apiFetch } from "@/lib/api-fetch";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createConnectQueryKey } from "@connectrpc/connect-query";
import { API_BASE } from "../lib/base";
import { getSession } from "../gen/engram/app/v1/session-SessionService_connectquery";

/** Pause or resume the VM without changing its session lifecycle state. */
export function usePauseResumeSession(sessionId: string) {
  const qc = useQueryClient();
  const sessionKey = createConnectQueryKey({
    schema: getSession,
    input: { sessionId },
    cardinality: "finite",
  });
  const invalidate = () => qc.invalidateQueries({ queryKey: sessionKey });

  const pause = useMutation({
    mutationFn: async () => {
      const res = await apiFetch(
        `${API_BASE}/admin/sessions/${encodeURIComponent(sessionId)}/pause`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
      );
      if (!res.ok) throw new Error(`pause → ${res.status}`);
    },
    onSettled: invalidate,
  });
  const resume = useMutation({
    mutationFn: async () => {
      const res = await apiFetch(
        `${API_BASE}/admin/sessions/${encodeURIComponent(sessionId)}/resume`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
      );
      if (!res.ok) throw new Error(`resume → ${res.status}`);
    },
    onSettled: invalidate,
  });

  return { pause, resume };
}
