import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { scopeFor } from '../access/context.js';
import type { Principal } from '../access/scope.js';

export const endpoint = z
  .string()
  .url()
  .refine((value) => {
    const u = new URL(value);
    return (
      u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash && (value === u.href || value === u.origin)
    );
  });
const policy = z.strictObject({
  issuer: endpoint,
  jwks: endpoint,
  resource: endpoint.refine((value) => new URL(value).pathname === '/mcp'),
  clientId: z.string().min(1),
  subject: z.string().min(1),
  userId: z.number().int().positive(),
  keyId: z.number().int().positive(),
  keyPrefix: z.string().regex(/^[a-z0-9]{8}$/),
});

export const scopes = ['mcp', 'read', 'write', 'mcpFiles', 'mcpNotes', 'mcpManage', 'metadata', 'upload', 'chat'] as const;
export type Mapping = Pick<z.infer<typeof policy>, 'userId' | 'keyId' | 'keyPrefix'>;

export function mappedAccess(
  ctx: AppContext, cfg: Mapping, scope: string,
  allowed: readonly ((typeof scopes)[number] | 'delete')[] = scopes,
) {
  const grants = new Set(scope.split(' '));
  const key = ctx.repos.apiKeys.get(cfg.keyId);
  if (
    !key ||
    key.user_id !== cfg.userId ||
    key.prefix !== cfg.keyPrefix ||
    key.revoked_at != null ||
    (key.expires_at != null && key.expires_at <= Date.now())
  )
    return null;
  const user = ctx.repos.users.byId(cfg.userId);
  if (!user || user.disabled_at) return null;
  const principal: Principal = {
    kind: 'user',
    userId: user.id,
    username: user.username,
    role: user.role,
    via: 'apiKey',
    apiKeyId: key.id,
  };
  const limited = { ...key, scopes: allowed.filter((s) => grants.has(s) && key.scopes.includes(s)) };
  if (!limited.scopes.includes('mcp') || !limited.scopes.includes('read')) return null;
  return { principal, key: limited, access: scopeFor(ctx, principal, limited) };
}

// One configured subject for the shared companion archive. Never infer identity from email or a username.
export function mcpOAuth(raw = process.env.PAPERLESS_AI_MCP_OAUTH) {
  if (!raw) return null;
  let cfg: z.infer<typeof policy>;
  try {
    cfg = policy.parse(JSON.parse(raw));
  } catch {
    throw new Error('Invalid PAPERLESS_AI_MCP_OAUTH configuration');
  }
  const keys = createRemoteJWKSet(new URL(cfg.jwks), { timeoutDuration: 3000 });
  const path = '/.well-known/oauth-protected-resource/mcp';
  return {
    path,
    metadata: {
      resource: cfg.resource,
      authorization_servers: [cfg.issuer],
      scopes_supported: scopes,
      bearer_methods_supported: ['header'],
    },
    challenge: `Bearer resource_metadata="${new URL(path, cfg.resource).href}", scope="mcp read"`,
    async resolve(ctx: AppContext, token: string) {
      if (ctx.archiveMode() !== 'paperless' || token.length > 16384 || token.split('.').length !== 3) return null;
      try {
        const { payload } = await jwtVerify(token, keys, {
          algorithms: ['RS256'],
          issuer: cfg.issuer,
          audience: cfg.resource,
          subject: cfg.subject,
          typ: 'at+jwt',
          requiredClaims: ['exp', 'iat', 'jti', 'client_id', 'scope'],
          maxTokenAge: 900,
        });
        if (
          payload.client_id !== cfg.clientId ||
          payload.aud !== cfg.resource ||
          typeof payload.scope !== 'string' ||
          typeof payload.jti !== 'string' ||
          !payload.jti ||
          payload.exp! - payload.iat! > 900
        )
          return null;
        return mappedAccess(ctx, cfg, payload.scope);
      } catch {
        // Never leak provider diagnostics, claims or keys into client errors or logs.
        return null;
      }
    },
  };
}
