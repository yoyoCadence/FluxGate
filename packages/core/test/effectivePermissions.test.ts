import { describe, expect, it } from 'vitest';
import {
  allows,
  allowsTool,
  resolveEffectivePermissions,
  type AuthContext
} from '../src/index.js';
import { setupWorld } from './helpers.js';

function withRestrictions(
  ctx: AuthContext,
  app: Partial<AuthContext['app']>,
  credential: Partial<AuthContext['credential']>
): AuthContext {
  const nextApp = { ...ctx.app, ...app };
  const nextCredential = { ...ctx.credential, ...credential };
  return {
    ...ctx,
    app: nextApp,
    credential: nextCredential,
    permissions: resolveEffectivePermissions(nextApp, nextCredential)
  };
}

describe('effective App ∩ Credential permissions', () => {
  it('treats empty allowlists as unrestricted while preserving an empty intersection as deny-all', () => {
    const { ctx } = setupWorld();

    const unrestricted = withRestrictions(ctx, { allowedProfiles: [] }, { allowedProfiles: [] });
    expect(unrestricted.permissions.allowedProfiles).toBeNull();
    expect(allows(unrestricted.permissions.allowedProfiles, 'any-profile')).toBe(true);

    const appRestricted = withRestrictions(ctx, { allowedProfiles: ['a', 'b'] }, { allowedProfiles: [] });
    expect([...appRestricted.permissions.allowedProfiles!]).toEqual(['a', 'b']);

    const credentialRestricted = withRestrictions(ctx, { allowedProfiles: [] }, { allowedProfiles: ['b'] });
    expect([...credentialRestricted.permissions.allowedProfiles!]).toEqual(['b']);

    const disjoint = withRestrictions(ctx, { allowedProfiles: ['a'] }, { allowedProfiles: ['b'] });
    expect(disjoint.permissions.allowedProfiles).not.toBeNull();
    expect([...disjoint.permissions.allowedProfiles!]).toEqual([]);
    expect(allows(disjoint.permissions.allowedProfiles, 'a')).toBe(false);
    expect(allows(disjoint.permissions.allowedProfiles, 'b')).toBe(false);
  });

  it('treats empty scopes and origins as no grant and intersects non-empty grants', () => {
    const { ctx } = setupWorld();
    const blank = withRestrictions(
      ctx,
      { scopes: ['read', 'write'], origins: ['https://good.example'] },
      { scopes: [], origins: [] }
    );
    expect([...blank.permissions.scopes]).toEqual([]);
    expect([...blank.permissions.origins]).toEqual([]);

    const narrowed = withRestrictions(
      ctx,
      { scopes: ['read', 'write'], origins: ['https://good.example', 'https://other.example'] },
      { scopes: ['write', 'admin'], origins: ['https://good.example', 'https://evil.example'] }
    );
    expect([...narrowed.permissions.scopes]).toEqual(['write']);
    expect([...narrowed.permissions.origins]).toEqual(['https://good.example']);
  });

  it('uses App allowedTools for gateway tools and registeredTools for client tools', () => {
    const { ctx } = setupWorld();
    const restricted = withRestrictions(
      ctx,
      { allowedTools: ['safe_tool'] },
      { allowedTools: [] }
    );
    expect(allowsTool(restricted.permissions, 'safe_tool', 'gateway')).toBe(true);
    expect(allowsTool(restricted.permissions, 'danger_tool', 'gateway')).toBe(false);
    expect(allowsTool(restricted.permissions, 'client_tool', 'client')).toBe(true);

    const credentialNarrowed = withRestrictions(
      ctx,
      { allowedTools: [], registeredTools: ctx.app.registeredTools },
      { allowedTools: ['danger_tool'] }
    );
    expect(allowsTool(credentialNarrowed.permissions, 'danger_tool', 'gateway')).toBe(true);
    expect(allowsTool(credentialNarrowed.permissions, 'safe_tool', 'gateway')).toBe(false);
    expect(allowsTool(credentialNarrowed.permissions, 'client_tool', 'client')).toBe(false);
  });
});
