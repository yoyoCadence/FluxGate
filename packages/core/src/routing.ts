import {
  FluxGateError,
  capabilitySatisfied,
  type CapabilityKey,
  type ConnectionProfile,
  type ProviderAdapter,
  type TaskContract
} from '@fluxgate/protocol';

export interface RouteCandidate {
  profile: ConnectionProfile;
  adapter: ProviderAdapter;
}

export interface RoutingInput {
  task: TaskContract;
  requestedProfileId?: string;
  env: 'dev' | 'test' | 'prod';
  needsTools: boolean;
  needsStreaming: boolean;
  /** null = unrestricted */
  allowedProfileIds: string[] | null;
  profiles: ConnectionProfile[];
  adapters: Map<string, ProviderAdapter>;
  isAvailable: (profile: ConnectionProfile) => Promise<boolean>;
}

/**
 * Routing Policy (spec 六). Resolves an ordered candidate list. The engine
 * uses candidates[0]; on retryable provider failure it may advance to the
 * next candidate only when the task allows fallback — and every switch emits
 * a provider.switched event. Never a silent model/provider swap.
 */
export async function resolveRoute(input: RoutingInput): Promise<RouteCandidate[]> {
  const { task } = input;
  const routing = task.routing;

  const required = new Set<CapabilityKey>(routing.requiredCapabilities);
  if (task.outputMode === 'json' || task.outputMode === 'composite') required.add('structuredOutput');
  if (input.needsTools) required.add('tools');
  if (input.needsStreaming) required.add('streaming');
  required.add('text');

  const eligible = (profileId: string): RouteCandidate | { reason: string } => {
    const profile = input.profiles.find((p) => p.profileId === profileId);
    if (!profile) return { reason: `profile '${profileId}' not found` };
    if (!profile.enabled) return { reason: `profile '${profileId}' disabled` };
    if (!profile.environments.includes(input.env)) return { reason: `profile '${profileId}' not enabled in ${input.env}` };
    if (input.allowedProfileIds && !input.allowedProfileIds.includes(profileId)) {
      return { reason: `profile '${profileId}' not allowed for this app/credential` };
    }
    const adapter = input.adapters.get(profile.providerId);
    if (!adapter) return { reason: `no adapter for provider '${profile.providerId}'` };
    if (!capabilitySatisfied(adapter.capabilities(profile), [...required])) {
      return { reason: `profile '${profileId}' missing capabilities: ${[...required].join(', ')}` };
    }
    return { profile, adapter };
  };

  let orderedIds: string[];
  switch (routing.mode) {
    case 'explicit': {
      if (routing.profiles.length === 0) throw new FluxGateError('routing.no_candidate', 'explicit routing requires profiles[0]');
      orderedIds = [routing.profiles[0]!];
      break;
    }
    case 'user_selected': {
      if (!input.requestedProfileId) {
        throw new FluxGateError('request.invalid', `task '${task.taskId}' requires profileId in the run request`);
      }
      if (routing.profiles.length > 0 && !routing.profiles.includes(input.requestedProfileId)) {
        throw new FluxGateError('auth.scope_denied', `profile '${input.requestedProfileId}' is not offered by task '${task.taskId}'`);
      }
      orderedIds = [input.requestedProfileId];
      break;
    }
    case 'preferred':
    case 'capability': {
      orderedIds = routing.profiles.length > 0 ? [...routing.profiles] : input.profiles.map((p) => p.profileId);
      // An explicit request narrows preferred routing to that profile.
      if (input.requestedProfileId) {
        if (!orderedIds.includes(input.requestedProfileId)) {
          throw new FluxGateError('auth.scope_denied', `profile '${input.requestedProfileId}' is not offered by task '${task.taskId}'`);
        }
        orderedIds = [input.requestedProfileId];
      }
      break;
    }
  }

  const rejections: string[] = [];
  const candidates: RouteCandidate[] = [];
  for (const id of orderedIds) {
    const res = eligible(id);
    if ('reason' in res) {
      rejections.push(res.reason);
      continue;
    }
    if (routing.availabilityAware) {
      const ok = await input.isAvailable(res.profile).catch(() => false);
      if (!ok) {
        rejections.push(`profile '${id}' unavailable`);
        continue;
      }
    }
    candidates.push(res);
  }

  if (candidates.length === 0) {
    throw new FluxGateError('routing.no_candidate', `no eligible provider for task '${task.taskId}'`, {
      details: { rejections, required: [...required] }
    });
  }

  // Fallback beyond the first candidate is only offered when allowed.
  return routing.mode === 'explicit' || routing.mode === 'user_selected' || !routing.allowFallback
    ? [candidates[0]!]
    : candidates;
}
