---
title: Upgrade engrams
description: Move a deployment from one release to the next, and what happens to running sessions while you do.
sidebar:
  order: 4
---

A release of engrams is a git tag, `v0.10.0` for example, and a set of container images with
the same version as their tag. The two charts in a checkout of that tag install those images
by default: an image tag you do not set falls back to the chart's `appVersion`. To upgrade,
check out the newer tag and run `helm upgrade` on both releases.

engrams is a 0.x project, so any release can change a wire format, a database schema, or a
Terraform module. The [release notes](https://github.com/cortexapps/engrams/releases) say
which. Read them before you start.

## Before you upgrade

- **Back up both databases.** The coordinator and the orchestrator apply their schema
  migrations during the upgrade, and the migrations only go forward. A backup is the one way
  back to the older release.
- **Keep your values files.** You need the two files you passed to `helm install`, and the
  Terraform variables you applied with.

## 1. Check out the release

```sh
git fetch --tags
git checkout v0.10.0
```

Use the tag of the release you are moving to.
`git tag --list 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$'` lists the
stable releases, newest first (excluding nightly `-rc.` prereleases).

## 2. Apply Terraform and render the values again

A release can add a secret, an identity, or a value that the charts expect. Apply the
quickstart with the variables you used the first time, then write the two overlays again.
On GCP:

```sh
cd deploy/terraform/gcp/quickstart
terraform init
terraform apply   # with your -var flags or your .tfvars file
terraform output -raw engram_values     > /tmp/engram.tfvalues.yaml
terraform output -raw host_fleet_values > /tmp/host-fleet.tfvalues.yaml
cd ../../../..
```

On AWS the directory is `deploy/terraform/aws/quickstart`. Read the plan before you approve
it: a release should not replace the cluster, the database, or the bucket, and a plan that
says it will is a reason to stop.

Then compare your two values files with the examples in the new checkout,
`deploy/helm/engram/values-<cloud>.yaml.example` and
`deploy/helm/engram-host-fleet/values-<cloud>.yaml.example`, and copy over any key that is
new. If your files set an image tag, remove it, or the upgrade keeps the old images.

## 3. Upgrade the control plane

```sh
helm upgrade engram deploy/helm/engram \
  -n engrams -f /tmp/engram-values.yaml -f /tmp/engram.tfvalues.yaml
```

Helm first runs a job that migrates the orchestrator's database, and stops the upgrade if
the job fails. The coordinator migrates its own database when its new pods start. Then the
three Deployments roll. Sessions run on the hosts, so a control-plane roll does not touch
them; the dashboard reconnects on its own.

`kubectl get pods -n engrams` should show the coordinator, web, and orchestrator pods
`Running` on the new image.

## 4. Upgrade the host fleet

Helm installs a custom resource definition once and never updates it, so apply the new one by
hand before the chart:

```sh
kubectl apply -f deploy/helm/engram-host-fleet/crds/

helm upgrade hf deploy/helm/engram-host-fleet \
  -n engrams-hosts -f /tmp/fleet-values.yaml -f /tmp/host-fleet.tfvalues.yaml
```

This command returns at once and no host pod restarts yet. The operator sees the new images
and replaces the host pods one node at a time: it cordons the node, deletes the pod, waits
until the new pod is ready, and moves to the next. The VMs on the node keep running while
the pod is replaced, and the new pod reattaches to them. Watch the roll with `kubectl get pods -n engrams-hosts -w`, or on the dashboard's
Settings › Fleet page.

Do steps 3 and 4 together. The coordinator and the host agents share a wire version and
refuse to talk across a mismatch, so after a release that changes it, new sessions queue
until the first host is on the new version.

## When a release changes how hosts run VMs

Most releases roll the host pods in place, and the new pod reattaches to the running VMs.
Some releases change how a host serves a VM's disk or memory, so the new host agent cannot
adopt the VMs the old one started. The charts handle that release for you, and both
`helm upgrade` commands stay the same:

1. Before the upgrade changes anything, a job compares the new host agent with every host.
   If a host runs VMs the new build cannot adopt, the job cordons it and evicts each session
   on it to a checkpoint. A session that never had a checkpoint gets one first; a paused
   session is resumed so it can be evicted. Both charts run this job, so either can go
   first.
2. If the job cannot evict a session within `upgradeDrain.timeoutSeconds` (an hour by
   default), it fails and the upgrade stops before any change. Pass a Helm timeout longer
   than `upgradeDrain.timeoutSeconds` (with the default, `helm upgrade --timeout 65m` or
   longer); Helm's 5-minute default stops the hook before the drain can finish. If the hook
   fails or times out, Helm changes nothing and the hosts stay cordoned. Check the hook job's
   log to see which sessions did not evict, then either run the upgrade again or stay on the
   current release and lift the cordon with `engrams host uncordon <host>`.
3. After the host fleet chart upgrades, a second job replaces the drained host pods so they
   start the new build; with the operator enabled, the operator does it. When the new build's
   files would leave the disk nearly full, node-prep clears the chunk cache first; it refills
   from the chunk store.
4. Each host comes back on the new build, and the coordinator lifts the job's cordon. A
   session resumes from its checkpoint the next time someone uses it.

Every running session sees one eviction and one resume, not a live move. An upgrade like
this also lifts any cordon you placed by hand on the hosts it drains.

## Run a build that is not a release

For a nightly test, download both `.tgz` charts, `images.tsv`, and `SHA256SUMS` from the same
[prerelease](https://github.com/cortexapps/engrams/releases). Set `version` to the RC number
without the leading `v` (for example `0.14.0-rc.23`) and verify all three files:

```sh
for file in "engram-$version.tgz" "engram-host-fleet-$version.tgz" images.tsv; do
  awk -v file="$file" '$2 == file' SHA256SUMS | sha256sum --check - || exit 1
done
```

Check out `v$version` for the matching Terraform files, values examples, and CRDs, then pass
the two `.tgz` packages in place of the chart directories to `helm upgrade`. Remove image tag
overrides from your values files: each `.tgz` package pins all six images by commit SHA and
manifest digest from `images.tsv`.

To test any other commit on `main`, set the image tags to the full commit SHA of that build:
`image.tag`, `web.image.tag`, and `orchestrator.image.tag` on the control-plane chart, and
`image.tag`, `operator.image.tag`, and `nodeAssets.image.tag` on the fleet chart. Use the
charts from the same commit.

**Do not** deploy the `main` tag. It moves, and the charts pull with `IfNotPresent`, so a
node that already has `main` keeps the build it has while a new node pulls a newer one.
