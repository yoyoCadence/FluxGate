import {
  FluxGateError,
  type AppManifest,
  type CredentialSpec
} from '@fluxgate/protocol';

/** `null` represents an unrestricted allowlist; an empty Set denies all. */
export type EffectiveAllowlist = ReadonlySet<string> | null;

export interface EffectiveRateLimit {
  key: string;
  requests: number;
  perSeconds: number;
  source: 'app' | 'credential';
}

/**
 * The only runtime representation of App ∩ Credential permissions.
 *
 * Manifest/Credential allowlists use [] as "no additional restriction".
 * Grant sets (origins/scopes) use [] as "no grant" and are intersected.
 */
export interface EffectivePermissions {
  allowedTasks: EffectiveAllowlist;
  allowedProfiles: EffectiveAllowlist;
  allowedGatewayTools: EffectiveAllowlist;
  allowedClientTools: ReadonlySet<string>;
  origins: ReadonlySet<string>;
  scopes: ReadonlySet<string>;
  environment: CredentialSpec['environment'];
  maxConcurrentRuns: number;
  rateLimits: readonly EffectiveRateLimit[];
}

export function resolveEffectivePermissions(
  app: AppManifest,
  credential: CredentialSpec
): EffectivePermissions {
  const registeredClientTools = unique(app.registeredTools.map((tool) => tool.name));
  return {
    allowedTasks: intersectAllowlists(app.allowedTasks, credential.allowedTasks),
    allowedProfiles: intersectAllowlists(app.allowedProfiles, credential.allowedProfiles),
    allowedGatewayTools: intersectAllowlists(app.allowedTools, credential.allowedTools),
    allowedClientTools: credential.allowedTools.length === 0
      ? registeredClientTools
      : intersection([...registeredClientTools], credential.allowedTools),
    origins: intersection(app.origins, credential.origins),
    scopes: intersection(app.scopes, credential.scopes),
    environment: credential.environment,
    maxConcurrentRuns: Math.min(
      app.quotas.maxConcurrentRuns,
      credential.maxConcurrentRuns ?? Number.POSITIVE_INFINITY
    ),
    rateLimits: [
      {
        key: `app:${app.appId}`,
        requests: app.quotas.maxRequestsPerMinute,
        perSeconds: 60,
        source: 'app'
      },
      ...(credential.rateLimit
        ? [{
            key: `credential:${credential.credentialId}`,
            requests: credential.rateLimit.requests,
            perSeconds: credential.rateLimit.perSeconds,
            source: 'credential' as const
          }]
        : [])
    ]
  };
}

export function allows(allowlist: EffectiveAllowlist, value: string): boolean {
  return allowlist === null || allowlist.has(value);
}

export function allowsTool(
  permissions: EffectivePermissions,
  name: string,
  source: 'gateway' | 'client'
): boolean {
  return source === 'gateway'
    ? allows(permissions.allowedGatewayTools, name)
    : permissions.allowedClientTools.has(name);
}

export function hasRequiredScopes(
  permissions: EffectivePermissions,
  requiredScopes: readonly string[]
): boolean {
  return requiredScopes.every((scope) => permissions.scopes.has(scope));
}

/** Rejects issuance that claims permissions outside the owning Manifest. */
export function assertCredentialNarrowing(app: AppManifest, credential: CredentialSpec): void {
  if (credential.appId !== app.appId) {
    throw invalid('appId', `must match '${app.appId}'`);
  }
  if (!app.environments.includes(credential.environment)) {
    throw new FluxGateError(
      'auth.environment_denied',
      `credential environment '${credential.environment}' is not enabled by app '${app.appId}'`
    );
  }

  assertAllowlistSubset('allowedTasks', app.allowedTasks, credential.allowedTasks);
  assertAllowlistSubset('allowedProfiles', app.allowedProfiles, credential.allowedProfiles);

  if (app.allowedTools.length > 0 && credential.allowedTools.length > 0) {
    const appToolSurface = new Set([
      ...app.allowedTools,
      ...app.registeredTools.map((tool) => tool.name)
    ]);
    const outside = credential.allowedTools.filter((name) => !appToolSurface.has(name));
    if (outside.length > 0) throw invalid('allowedTools', `contains values outside the App tool surface: ${outside.join(', ')}`);
  }

  assertGrantSubset('origins', app.origins, credential.origins);
  assertGrantSubset('scopes', app.scopes, credential.scopes);

  if (
    credential.maxConcurrentRuns !== undefined &&
    credential.maxConcurrentRuns > app.quotas.maxConcurrentRuns
  ) {
    throw invalid(
      'maxConcurrentRuns',
      `cannot exceed App limit ${app.quotas.maxConcurrentRuns}`
    );
  }
}

function intersectAllowlists(app: readonly string[], credential: readonly string[]): EffectiveAllowlist {
  if (app.length === 0 && credential.length === 0) return null;
  if (app.length === 0) return unique(credential);
  if (credential.length === 0) return unique(app);
  return intersection(app, credential);
}

function intersection(left: readonly string[], right: readonly string[]): ReadonlySet<string> {
  const rightSet = new Set(right);
  return new Set([...unique(left)].filter((value) => rightSet.has(value)));
}

function unique(values: readonly string[]): Set<string> {
  return new Set(values);
}

function assertAllowlistSubset(field: string, app: readonly string[], credential: readonly string[]): void {
  if (app.length === 0 || credential.length === 0) return;
  const appSet = new Set(app);
  const outside = credential.filter((value) => !appSet.has(value));
  if (outside.length > 0) throw invalid(field, `contains values outside the App allowlist: ${outside.join(', ')}`);
}

function assertGrantSubset(field: string, app: readonly string[], credential: readonly string[]): void {
  const appSet = new Set(app);
  const outside = credential.filter((value) => !appSet.has(value));
  if (outside.length > 0) throw invalid(field, `contains grants not held by the App: ${outside.join(', ')}`);
}

function invalid(field: string, message: string): FluxGateError {
  return new FluxGateError('request.invalid', `credential.${field} ${message}`);
}
