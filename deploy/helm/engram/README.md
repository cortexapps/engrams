# engram Helm chart

Deploys the engrams control plane — the coordinator, the orchestrator,
and the nginx web frontend (optional, default on) — to any K8s
cluster. The chart is cloud-agnostic — cloud-specific bindings
(Workload Identity, KMS, LB annotations) live in the
`values-*.yaml.example` overlays.

## What this chart deploys

**Coordinator (always):**

- A stateless `Deployment` (`<release>-coordinator`).
- A `ClusterIP` `Service` (`<release>-coordinator`) for in-cluster
  traffic — host agents register and heartbeat here over HTTP POST,
  and the orchestrator calls the coordinator's `appGrpc` port here.
- An optional `LoadBalancer` `Service` (`<release>-coordinator-internal`,
  `serviceInternal.enabled: false` in the cloud overlays) for
  out-of-cluster host agents that cannot reach the in-cluster
  `ClusterIP`.
- A `ServiceAccount` (`<release>-coordinator`) with annotations for
  cloud-native identity (Workload Identity on GKE, IRSA on EKS).
- A `ConfigMap` (`<release>-coordinator-config`) carrying non-secret
  env vars.
- A pre-upgrade drain `Job` (`upgradeDrain`, default on) that cordons
  hosts and checkpoints sessions when a release raises the host
  reattach generation.
- Optional `Ingress` (off by default — see invariant below),
  `HorizontalPodAutoscaler`, `PodDisruptionBudget`, `NetworkPolicy`.

**Orchestrator and web (gated by `web.enabled` / `orchestrator.enabled`, default true):**

- A `Deployment` (`<release>-orchestrator`) running the Bun/Hono
  orchestrator, which owns human sign-in (`orchestrator.auth`),
  automations, integrations, and the public API, and talks to the
  coordinator over `appGrpc`. A pre-upgrade `Job` runs its database
  migrations before pods roll.
- A `Deployment` of nginx (`<release>-web`) serving the React SPA
  bundled into the web image and reverse-proxying API, SSE, and
  WebSocket traffic to the orchestrator `ClusterIP`.
- A `ClusterIP` `Service` (`<release>-web`) — the target of the
  public Ingress.
- Optional `Ingress` (`web.ingress.enabled`) — the **only** public
  surface of the deployment. The orchestrator's sign-in door
  (`orchestrator.auth`, see [Sign-in](#sign-in)) stands between it
  and the app.
- A `ConfigMap` (`<release>-web-config`) carrying the nginx server
  block.

**Public-surface invariant.** The coord has no public IP. Browsers
reach the SPA via the public HTTPS LB → nginx → orchestrator →
coordinator. Host agents in the same cluster reach the coordinator at
its `ClusterIP` Service. Set `web.enabled=false` only if you run a
headless coordinator-only deploy; never enable the coord `ingress`
without an auth proxy in front.

## What this chart does NOT deploy

- **Postgres** — bring your own (Cloud SQL, RDS, in-cluster operator).
  Pass the connection URL via a Secret.
- **The blob backend** — GCS bucket / S3 bucket is provisioned outside
  the chart (Terraform). Pass the bucket name via values.
- **FC host fleet** — `engram-host-agent` runs as the
  `engram-host-fleet` chart's DaemonSet on KVM-capable cluster nodes
  (ADR 0044). See `deploy/helm/engram-host-fleet/` for the fleet, and
  `deploy/terraform/` for node-pool provisioning.
- **The KEK** — bring your own KMS key (GCP KMS, AWS KMS) or stash a
  base64 master key in the DATABASE_URL secret (dev only).
- **The managed cert** — provisioned in Terraform; the chart only
  references it by name via annotations.
- **The OAuth client** people sign in through — registered with your
  identity provider; the chart takes its issuer, client id, and a
  Secret holding the client secret.

## Prerequisites

1. `kubectl` + `helm` ≥ 3.10.
2. A K8s cluster:
   - GKE 1.28+ with Workload Identity, **or**
   - EKS 1.28+ with IRSA, **or**
   - any conformant cluster + a Secret-based KEK (dev).
3. A Postgres instance reachable from the pods. Schema migrations
   from `deploy/migrations/` applied.
4. A Secret named per `database.existingSecret` (default
   `engram-coordinator-secrets`) carrying:
   - `DATABASE_URL` — the Postgres connection string.
   - (env-var KEK only) `ENGRAM_KEK_MASTER_KEY` — base64-encoded
     32-byte key.
   - `ENGRAM_AUTH_TOKENS` — comma-separated bearer
     allow-list.
5. (GCP / AWS) The bound ServiceAccount has the right roles on the
   blob bucket + KEK key + secret resources.

## Quickstart — cluster smoke (kind)

```sh
kind create cluster
helm install pg bitnami/postgresql --set auth.postgresPassword=test
kubectl create secret generic engram-coordinator-secrets \
  --from-literal=DATABASE_URL='postgres://postgres:test@pg-postgresql.default:5432/postgres' \
  --from-literal=ENGRAM_KEK_MASTER_KEY="$(head -c 32 /dev/urandom | base64)" \
  --from-literal=ENGRAM_AUTH_TOKENS="$(openssl rand -hex 32)"

helm install engram ./deploy/helm/engram \
  --set blob.backend=local \
  --set blob.gcs.bucket="" \
  --set kek.provider=env-var \
  --set secrets.backend=env \
  --set auth.existingSecret=engram-coordinator-secrets \
  --set web.enabled=false \
  --set orchestrator.enabled=false

kubectl port-forward svc/engram-coordinator 8080:8080
curl localhost:8080/healthz
```

## Quickstart — GKE

```sh
# 1. Provision the supporting infrastructure with Terraform (GCS
#    bucket, KMS key, Cloud SQL, GSA + WI binding, reserved internal
#    IP for the coord LB, IAP BackendConfig, managed cert). See
#    `deploy/terraform/gcp/`.

# 2. Images: the chart defaults point at the published GHCR images
#    (`ghcr.io/cortexapps/engrams/<coordinator|web|orchestrator>`,
#    baked by .github/workflows/bake-images.yml), at the tag that
#    is the chart appVersion: the release this checkout is. Nothing
#    to build. To use your own registry instead, override
#    `image.repository` and `image.tag` (and the web/orchestrator
#    equivalents), e.g.:
#    docker buildx build -f docker/coordinator.Dockerfile --push \
#      -t us-docker.pkg.dev/$PROJECT/engram/coordinator:$TAG .

# 3. Stash secrets (use Secret Manager + External Secrets Operator
#    in prod):
kubectl create secret generic engram-coordinator-secrets \
  --from-literal=DATABASE_URL='postgres://...' \
  --from-literal=ENGRAM_AUTH_TOKENS='tok1,tok2'

# 4. Install:
cp deploy/helm/engram/values-gcp.yaml.example my-values.yaml
# edit my-values.yaml: REPLACE_PROJECT, REPLACE_BUCKET,
#   REPLACE_KMS_RESOURCE, REPLACE_RESERVED_INTERNAL_IP, REPLACE_DOMAIN
helm install engram ./deploy/helm/engram -f my-values.yaml
```

## Upgrades

The coord is stateless. `helm upgrade` triggers a rolling restart of
whichever component's pod template actually changed (Helm doesn't
roll Deployments whose hash is unchanged). Active sessions live on
FC hosts; on compatible releases their state is untouched by coord
recycles, and SSE clients reconnect via `Last-Event-ID`. When a
release raises the host reattach generation, the `upgradeDrain` hook
checkpoints running sessions first (pass `--timeout 65m` or longer
with the default 1-hour drain timeout).

Bump web (e.g. SPA tweaks) without rolling coord: `helm upgrade
--set web.image.tag=NEW`. Bump coord without rolling web:
`helm upgrade --set image.tag=NEW`.

The chart's `appVersion` is the engrams release, and an empty image
tag falls back to it. The procedure from one release to the next
(Terraform, both charts, the order) is in
[`docs/deploy.md`](../../../docs/deploy.md#releases-and-upgrades).
Upgrade this chart and `engram-host-fleet` together: the coordinator
and the host agents refuse to talk across a `WIRE_VERSION` mismatch.

## Values reference

See [`values.yaml`](./values.yaml) for the full schema. The most
common knobs:

### Coordinator

| Key | Default | Notes |
|---|---|---|
| `replicaCount` | 2 | Ignored when `hpa.enabled=true`; bump `hpa.minReplicas` instead. |
| `image.repository` | `ghcr.io/cortexapps/engrams/coordinator` | Set to your registry. |
| `image.tag` | `""` → `Chart.AppVersion` | Pin a specific version. |
| `mode` | `coordinator` | `all` is dev-only. |
| `blob.backend` | `gcs` | `gcs`, `s3`, or `local` (dev). |
| `blob.gcs.bucket` | `""` | Required for `gcs`. |
| `kek.provider` | `gcp-kms` | `env-var`, `aws-kms`, or `gcp-kms`. |
| `kek.gcpResource` | `""` | Required for `gcp-kms`. |
| `secrets.backend` | `gcp` | `gcp`, `aws`, or `env` (dev). |
| `secrets.gcpProjectId` | `""` | Required for `gcp`. |
| `database.existingSecret` | `engram-coordinator-secrets` | |
| `auth.existingSecret` | `""` | Required for internal HTTP access. Without tokens, requests fail authentication. |
| `appGrpc.tokensSecret` | `""` | Optional separate Secret for `ENGRAM_APP_GRPC_TOKENS`; defaults to `auth.existingSecret`. |
| `upgradeDrain.enabled` | `true` | Pre-upgrade hook that cordons and checkpoints hosts when reattach generation increases (`timeoutSeconds: 3600`). |
| `orchestrator.connectionBrokerSecret` | `{existingSecret: "", key: "CONNECTION_BROKER_BEARER"}` | Dedicated bearer for the connection credential broker (falls back to `CONTROL_PLANE_BEARER` when unset; a later release will require it). |
| `serviceAccount.annotations` | `{}` | Per-cloud identity binding. |
| `service.type` | `ClusterIP` | Keep as ClusterIP — in-cluster path only. Out-of-cluster reach is `serviceInternal`. |
| `serviceInternal.enabled` | `true` (`false` in cloud overlays) | Optional internal LB for out-of-cluster hosts. |
| `ingress.enabled` | `false` | Leave off — coord must not be public. |
| `hpa.enabled` | `true` | Stateless coord scales on CPU. |
| `pdb.minAvailable` | `1` | Lift to `2` in prod. |
| `networkPolicy.enabled` | `false` | Lock down egress in prod once CIDRs are known. |
| `resources` | 0.5 cpu / 512Mi req | Bump for high-throughput. |

### Web

| Key | Default | Notes |
|---|---|---|
| `web.enabled` | `true` | Set false for CLI-only deploys. |
| `web.image.repository` | `ghcr.io/cortexapps/engrams/web` | Set to your registry. |
| `web.image.tag` | `""` → `Chart.AppVersion` | Pin a specific version. |
| `web.replicaCount` | 2 | No HPA on the web — it's cheap. |
| `web.containerPort` | 8080 | nginx listens here; lets the pod run as non-root UID 101. |
| `web.service.type` | `ClusterIP` | Always ClusterIP — public reach is via Ingress only. |
| `web.service.port` | 80 | Ingress targets this. |
| `web.service.annotations` | `{}` | BackendConfig annotation lands here (backend timeout; IAP in `values-iap.yaml.example`). |
| `web.ingress.enabled` | `false` | Flip on once you have managed cert + DNS. |
| `web.ingress.annotations` | `{}` | GKE managed-cert + static-IP refs. |
| `web.resources` | 50m / 64Mi req | nginx is light. |

### Sign-in

Every setting for how a person signs in is in `orchestrator.auth`.
`mode` selects ONE door; only that door is open, and only its
settings are rendered. The chart fails the render when the active
mode is missing a setting.

| Key | Default | Notes |
|---|---|---|
| `orchestrator.auth.mode` | `oauth` | `oauth`, `iap`, or `password`. |
| `orchestrator.auth.oauth.issuer` | `""` | OIDC issuer URL (`https://accounts.google.com`, an Okta org, a Cognito user pool, …). Required for `oauth`. |
| `orchestrator.auth.oauth.clientId` | `""` | Required for `oauth`. Redirect URI: `<publicUrl>/api/auth/oauth2/callback/sso`. |
| `orchestrator.auth.oauth.clientSecret.existingSecret` | `""` | Secret holding the client secret. Required for `oauth`. |
| `orchestrator.auth.oauth.allowedDomains` | `[]` | Who may sign in. `oauth` needs this, `allowedEmails`, or `adminEmails`; `["*"]` admits every account the provider authenticates. |
| `orchestrator.auth.oauth.allowedEmails` | `[]` | Individual accounts, whatever their domain. |
| `orchestrator.auth.iap.audiences` | `[]` | Trusted IAP audiences. Required for `iap`. |
| `orchestrator.auth.password.signup` | `false` | Open registration. Addresses are not verified: evaluation or private networks only. |
| `orchestrator.auth.adminEmails` | `[]` | Promoted to admin on first sign-in, in every mode. |
