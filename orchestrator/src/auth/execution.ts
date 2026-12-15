import { extractApiKey } from "./api-key-header.ts";

/** Execution intent is independent of the owner of a harness credential. */
export type ExecutionIdentity = { kind: "interactive"; memberId: string } | { kind: "unattended" };

export function requestIdentity(
  headers: Headers,
  memberId: string,
  serviceAccount: boolean,
): ExecutionIdentity {
  return serviceAccount || extractApiKey(headers)
    ? { kind: "unattended" }
    : { kind: "interactive", memberId };
}
