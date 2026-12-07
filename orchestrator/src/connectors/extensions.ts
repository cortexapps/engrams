/**
 * Connector extensions: the code a built-in connector needs for what its JSON
 * cannot state. An extension belongs to one built-in provider; a custom
 * connector has none.
 */

import type { ConnectError } from "@connectrpc/connect";

import type { FederatedToken } from "../integrations/federated-exchange.ts";
import type { HttpsClient } from "../integrations/guarded-https.ts";
import { googleCloudExtension } from "./gcp-extension.ts";
import type { GuestService, IntegrationInjectJson, SessionTunnelJson } from "./registry.ts";

/** One granted operation on one connection, as an extension compiles it. */
export interface ExtensionGrant {
  operation: string;
  resourceConstraints: readonly string[];
  connection: {
    id: string;
    alias: string;
    provider: string;
    enabled: boolean;
    config: Readonly<Record<string, unknown>>;
  };
}

/** Where an extension writes the policy entries of its grants. */
export interface ExtensionPolicySink {
  inject(entry: IntegrationInjectJson, connectionId: string): void;
  readonly tunnels: SessionTunnelJson[];
}

export interface ExtensionOperation {
  action: string;
  label: string;
  access: "read" | "write";
  /** The exact host the operation calls, or null when its reach is the connection's own host list. */
  host: string | null;
  /** For an operation with no host, the kind of host that makes it usable. */
  endpointRule: "google-api" | "non-google-api" | null;
  /** The connection setting that must have a value for the operation to be usable. */
  requiresSetting: string | null;
}

/** The guest-side CLI a connection makes usable. */
export interface ExtensionCliSurface {
  readonly displayName: string;
  readonly bins: readonly string[];
  readonly doc: string;
}

export interface ExtensionSetupDoc {
  /** A script the operator runs in a shell. */
  script: string;
  /** The same configuration as Terraform. */
  terraform: string;
}

export interface ConnectorExtension {
  /**
   * The setting values of a stored connection config. A provider whose rows
   * are older than connector settings keeps its own stored shape.
   */
  settingsOf(config: Readonly<Record<string, unknown>>): Record<string, string>;
  /** The config to store for these setting values. Throws on an invalid value. */
  configOf(settings: Readonly<Record<string, string>>): Record<string, unknown>;

  /** The operations a profile can grant. They are not in the connector's `operations`. */
  readonly operations: readonly ExtensionOperation[];
  /** Operations that can produce a credential that outlives the session. Never grantable. */
  readonly forbiddenOperations: ReadonlySet<string>;
  /**
   * Check the shape of grants: the operation exists and its resource
   * constraints parse. It reads no connection state, so that a disabled
   * connection never blocks the save of a profile that grants it.
   */
  validateGrants(grants: readonly ExtensionGrant[]): void | never;
  /** Compile grants to policy entries. This is where connection state applies. */
  compilePolicy(sink: ExtensionPolicySink, grants: readonly ExtensionGrant[]): void | never;

  /** Host-only credential uses other than `api`, and the operations that authorize each. */
  readonly credentialPurposes: Readonly<Record<string, readonly string[]>>;
  /**
   * The client for the token endpoint and for `finishMint`, when the endpoints
   * are fixed by the provider and need no address check.
   */
  readonly tokenClient?: HttpsClient;
  /** Throws when the connection cannot give a credential for `purpose`. Sends nothing. */
  checkMint(input: { config: Readonly<Record<string, unknown>>; purpose: string }): void;
  /** Turn the exchanged token into the credential for `purpose`. */
  finishMint(input: {
    https: HttpsClient;
    config: Readonly<Record<string, unknown>>;
    token: FederatedToken;
    purpose: string;
  }): Promise<{ token: string; expiresAt: Date }>;

  readonly cli: ExtensionCliSurface;
  /** Compatibility services the host mounts for a session with a connection. */
  readonly guestServices: readonly GuestService[];
  /** Environment that tells a guest where to find the credential. Never a credential. */
  readonly guestEnv: Readonly<Record<string, string>>;
  /** Session bundles the guest needs. */
  readonly guestBundles: readonly string[];

  /** What the operator configures on the provider side. */
  setupDoc(
    connection: { id: string; config: Readonly<Record<string, unknown>> },
    context: { issuer: string; deploymentId: string },
  ): ExtensionSetupDoc;
  /** The identity a credential acts as, for the audit record. */
  auditIdentity(config: Readonly<Record<string, unknown>>): string | undefined;
}

const EXTENSIONS: ReadonlyMap<string, ConnectorExtension> = new Map([["gcp", googleCloudExtension]]);

/** The extension of a built-in provider, if it has one. */
export function connectorExtension(provider: string): ConnectorExtension | undefined {
  return EXTENSIONS.get(provider);
}

/** A thrown value from an extension. */
export type ExtensionError = ConnectError | Error;
