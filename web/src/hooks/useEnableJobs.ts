import { useMutation, useQuery, createConnectQueryKey } from "@connectrpc/connect-query";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import {
  listEnableJobs,
  retryEnableJob,
  listEnabledImages,
} from "../gen/engram/app/v1/image-ImageService_connectquery";
import type { EnableJob } from "../lib/types";
import type { EnableJob as ProtoEnableJob } from "../gen/engram/app/v1/image_pb";

// Image enable jobs report progress from the coordinator.

export const ENABLE_JOBS_KEY = createConnectQueryKey({
  schema: listEnableJobs,
  input: {},
  cardinality: "finite",
});

function protoEnableJobToLegacy(j: ProtoEnableJob): EnableJob {
  return {
    id: j.id,
    image_uri: j.imageUri,
    manifest_digest: j.manifestDigest ?? null,
    state: j.state as EnableJob["state"],
    chunks_total: j.chunksTotal ?? null,
    chunks_done: j.chunksDone,
    attempts: j.attempts,
    error: j.error ?? null,
    created_at: j.createdAt,
    updated_at: j.updatedAt,
    capture_phase: j.capturePhase ?? null,
    warm_stage: j.warmStage ?? null,
    warm_stage_started_at: j.warmStageStartedAt ?? null,
    output_tail: j.outputTail ?? null,
    prestage_hosts: j.prestageHosts,
    warm_stages: j.warmStages,
    materialize_stages: j.materializeStages,
    materialize_host_id: j.materializeHostId ?? null,
  };
}

export function isJobActive(job: { state: string }): boolean {
  return job.state !== "ready" && job.state !== "failed";
}

/** Recent enable jobs (newest first), polled at 2s while any job is
 * active and parked otherwise. Surviving a page reload is the point:
 * an in-flight enable shows up here without any client-held state. */
export function useEnableJobs() {
  const qc = useQueryClient();
  const query = useQuery(
    listEnableJobs,
    {},
    {
      select: (data) => data.jobs.map(protoEnableJobToLegacy),
      refetchOnWindowFocus: true,
      // Poll only while something is moving. 2s matches the
      // coordinator-side checkpoint cadence — faster would just
      // re-read the same counters.
      refetchInterval: (q) => (q.state.data?.jobs.some(isJobActive) ? 2000 : false),
    },
  );

  // When a job leaves the active set (reached ready/failed), the
  // enabled-images list almost certainly changed — refresh it so the
  // new row appears without a manual reload.
  const prevActive = useRef<Set<string>>(new Set());
  useEffect(() => {
    const jobs = query.data ?? [];
    const active = new Set(jobs.filter(isJobActive).map((j) => j.id));
    for (const id of prevActive.current) {
      if (!active.has(id)) {
        qc.invalidateQueries({
          queryKey: createConnectQueryKey({
            schema: listEnabledImages,
            input: {},
            cardinality: "finite",
          }),
        });
        break;
      }
    }
    prevActive.current = active;
  }, [query.data, qc]);

  return query;
}

/** Mutation: re-queue a `failed` enable job (admin). */
export function useRetryEnableJob() {
  const qc = useQueryClient();
  return useMutation(retryEnableJob, {
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ENABLE_JOBS_KEY });
    },
  });
}
