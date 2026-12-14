# ADR 0128. Compose VM capabilities at build time

Status: Proposed

## Ownership

The coordinator schedules the same create and destroy operations in every
build. A new request produces a placement context, ranked hosts, a
transactional write set and a boot plan. A queued session reconstructs
only the boot plan. The plan supplies an image, guest configuration,
mounts and egress requirements. The coordinator resolves injections
while the host restores the image. It converts the guest configuration
to the existing bind frame after the database assigns a binding epoch.

The workload supplies an optional process, its arguments and its environment.
The agent runtime owns prompt delivery and the event writer. The shared
session RPC service checks authentication before it delegates to a capability
or returns the existing unsupported-operation status.

Queued boot loads the runtime spec and the session's harness column in
one query. The column pins the selection even when the spec changes.
Cold recovery restores mounts from the stored selection. A memory resume
keeps the mounts pinned in the snapshot. Neither path resends the first
prompt. Only a fresh boot can mark that prompt delivered after the host
accepts the initialization frame.

The host core owns persistent bindings and the optional harness hub.
A coordinator can use the hub without linking the host daemon. A plain
host still fences each binding and rejects agent commands.

Exec, file access and relays resolve the current binding through the same
availability check. Durable exec can opt out of wake. Ephemeral sessions
require a live VM for either setting.

An empty command binds a plain VM. The guest installs the proxy CA before it
reports readiness. Its exec journal can replay a command after a stream
disconnect for as long as that VM lives. All builds record exec commands,
output and completion in the session event log.

The host owns the session binding and its egress policy. A replacement host
process needs both to reattach a VM even if the VM has no agent. The
coordinator stores caller-supplied header values separately from guest
environment variables. External providers can supply more header values.

Base images have their own lifecycle. Capture and restoration still need
object storage. An ephemeral session uses local disk lineage IDs and does
not publish a session seed. Only a durable deployment can replace a
session's VM from a checkpoint.

In a durable build the restore purpose selects the memory chain. A new
session or warm image forks the shared manifest. A normal resume continues
the saved chain. A post-copy destination waits for the peer drain before
it seeds the chain.

## Lifecycle policies

The deployment selects a concrete session lifecycle and disk policy at
build time. The coordinator validates the lifecycle configuration before
it starts services. Session availability and host loss use the same policy
as retirement. Disk creation, release, reconciliation and maintenance
use one disk policy. Default tests exercise both implementations.

Each upgrade hook passes its drain policy to the shared planner. The hook
runs before normal coordinator startup and needs no session lifetime.

Queued boot and resume propagate policy read errors. A failed read can hide
a managed deny rule. A managed rule requires the guest IP. For ordinary
sessions without a guest IP, builds with integrations warn and omit secrets
and injections. Other builds reject a missing IP when headers need injection.

## Build and deployment

The default build enables all four features. Build the minimal artifacts
together or use the same feature selection for each target.

```sh
cargo build --release --no-default-features \
  -p engram-coordinator -p engram-host-agent -p engram-agentd \
  -p engram-egress-proxyd -p engram-host-operator
```

| Feature | Select on | Owns |
| --- | --- | --- |
| durability | coordinator, host-agent, host-operator | Session capture, wake, eviction, movement and upgrade drain behavior |
| harness | coordinator, host-agent, agentd | Agent selection, launch, prompts and events |
| integrations | coordinator, host-agent, egress-proxyd | External credentials, refresh and guest services |
| embedded-host | coordinator | In-process backend composition |

Use separate databases, host fleets and image bundles for different profiles.
Keep the guest and proxy binaries in sync with the host. The coordinator and
host use matching registration and heartbeat routes. The default routes
remain compatible with earlier releases. A reduced host cannot obtain a lease
from an older coordinator. Do not change the profile of an occupied fleet.

## Ephemeral sessions

Run the coordinator in coordinator mode. Set `ENGRAM_MAX_LIFETIME_SECS` to a
positive number of seconds. Use `dev_vm` for a session without a harness.
The caller owns idle expiry and may request deletion sooner. Every five
seconds the coordinator checks the original activation time and enqueues
a fenced destroy for expired or unreachable sessions. Scanner delay, queue
contention or an outage can delay teardown. The limit is a backstop.

Cordon a retiring host. Wait for its residents to finish and for the store
to grant retirement. A timeout blocks the drain. An operator can explicitly
delete remaining sessions. Set the upgrade timeout to cover the longest
remaining lifetime plus teardown time if the hook must finish in one run.
The admin drain plan contains no moves for ephemeral hosts. Check retirement
status for the remaining blockers. Compatible host restarts can reattach live VMs.

## Accounting and rollback

The database stamps `first_active_at` at first activation and `terminated_at`
on entry to a terminal state. Both fields are optional. Migration 0133 enables
activation tracking for new rows only. Existing rows retain their recorded
times, including unknown starts after resume. The end time records the
logical end of the session. Physical cleanup can finish later. A tombstone
keeps the cleanup target through a restart.

An external meter retains the session ID and allocated vCPU count. After
an outage, fetch the session again and recompute cumulative usage from
the two timestamps. Apply only the difference from the total already
recorded for that ID. A failed boot with no activation has zero usage.
Do not count queue time or infer an end time from a missing heartbeat.
This calculation applies to ephemeral sessions. Durable sessions can spend
part of that interval idle.

The schema and API changes are additive. Running older coordinators can
continue to write status transitions. At startup, SQLx rejects a database
with an unknown migration. A rollback build must include migrations 0132 and
0133. Keep applied migrations and their checksums intact.
