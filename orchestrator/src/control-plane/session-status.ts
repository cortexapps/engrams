/** An unknown session state leaves the persisted task status in effect. */
export function sessionStatusToTaskStatus(
  sessionStatus: string,
): "working" | "done" | "failed" | null {
  switch (sessionStatus) {
    case "pending":
    case "queued":
    case "created":
    case "active":
    // The next prompt can recover an unreachable session (ADR 0091).
    case "unreachable":
    case "parked":
    case "idle":
    case "evacuating":
    case "evicting":
      return "working";
    case "completed":
      return "done";
    case "failed":
    case "dead":
    case "host_lost":
      return "failed";
    default:
      return null;
  }
}
