import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { oauthStore } from './oauthStore.js';
import { endpoint, mappedAccess, scopes as standardScopes } from './oauth.js';

const settings = z.strictObject({
  persist: z.boolean().default(false),
  allowDelete: z.boolean().optional(),
  accessTokenSeconds: z.number().int().min(300).max(900).optional(),
  origin: endpoint.refine((v) => new URL(v).origin === v),
  redirectUri: endpoint,
  clientId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  userId: z.number().int().positive(),
  keyId: z.number().int().positive(),
  keyPrefix: z.string().regex(/^[a-z0-9]{8}$/),
});
function config() {
  try {
    if (process.env.PAPERLESS_AI_MCP_OAUTH) throw new Error();
    return settings.parse(JSON.parse(process.env.PAPERLESS_AI_MCP_EMBEDDED!));
  } catch {
    throw new Error('Invalid or conflicting MCP OAuth configuration');
  }
}

// One pre-registered public client, one local grant. No externally supplied registration or key URLs.
export async function embeddedOAuth(app: FastifyInstance, ctx: AppContext) {
  const cfg = config();
  const scopes = cfg.allowDelete ? [...standardScopes, 'delete'] as const : standardScopes;
  const { default: Provider, errors } = await import('oidc-provider');
  const resource = cfg.origin + '/mcp';
  const path = '/.well-known/oauth-protected-resource/mcp';
  const clientId = cfg.clientId;
  const accessTokenTTL = cfg.accessTokenSeconds ?? 300;
  // Browsers also apply form-action to redirects after the consent POST.
  // Never interpolate user input or arbitrary path delimiters into a CSP directive.
  const callbackUrl = new URL(cfg.redirectUri);
  if (!/^https:\/\/[a-zA-Z0-9.\-:[\]]+$/.test(callbackUrl.origin))
    throw new Error('Invalid callback origin');
  const callbackSource = callbackUrl.origin + callbackUrl.pathname.replace(/;/g, '%3B').replace(/,/g, '%2C');
  const access = (scope: string) => (ctx.archiveMode() === 'paperless' ? mappedAccess(ctx, cfg, scope, scopes) : null);
  const account = () => String(cfg.userId) + '.' + ctx.repos.users.byId(cfg.userId)?.token_version;
  const jwk = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
  // Preserve the existing storage namespace when the new optional grant is disabled.
  const store = oauthStore(ctx, JSON.stringify({
    ...cfg,
    allowDelete: cfg.allowDelete || undefined,
    accessTokenSeconds: accessTokenTTL === 300 ? undefined : accessTokenTTL,
  }), cfg.persist);
  app.addHook('onClose', async () => store.close());
  const provider = new Provider(cfg.origin, {
    adapter: store.adapter,
    clientAuthMethods: ['none'],
    clients: [
      {
        client_id: clientId,
        redirect_uris: [cfg.redirectUri],
        response_types: ['code'],
        grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_method: 'none',
      },
    ],
    responseTypes: ['code'],
    jwks: { keys: [{ ...jwk, kid: 'local', use: 'sig', alg: 'RS256' }] },
    cookies: {
      keys: [randomBytes(32).toString('base64url')],
      names: { session: '_pai_oauth', interaction: '_pai_interaction', resume: '_pai_resume' },
      short: { secure: true, httpOnly: true, sameSite: 'lax' },
      long: { secure: true, httpOnly: true, sameSite: 'lax' },
    },
    routes: { authorization: '/oauth/authorize', token: '/oauth/token', revocation: '/oauth/revoke', jwks: '/oauth/jwks' },
    pkce: { required: () => true },
    rotateRefreshToken: true,
    ttl: { Session: 3600, Grant: 86400, AccessToken: accessTokenTTL, AuthorizationCode: 60, Interaction: 300, RefreshToken: 86400 },
    interactions: { url: (_c, i) => '/oauth/interaction/' + i.uid },
    features: {
      devInteractions: { enabled: false },
      revocation: { enabled: true, allowedPolicy: (_, client, token) => client.clientId === token.clientId },
      resourceIndicators: {
        enabled: true,
        useGrantedResource: () => true,
        getResourceServerInfo: (_, uri) => {
          if (uri !== resource) throw new errors.InvalidTarget();
          return { scope: scopes.join(' '), audience: resource, accessTokenTTL, accessTokenFormat: 'opaque' };
        },
      },
    },
    findAccount: async (_, id) =>
      id === account() && access('mcp read') ? { accountId: id, claims: async () => ({ sub: id }) } : undefined,
    renderError: (c) => {
      c.type = 'text/plain';
      c.body = 'OAuth request failed';
    },
  });
  provider.proxy = true;
  const callback = provider.callback();
  const origin = new URL(cfg.origin);
  const secure = (req: FastifyRequest) =>
    req.protocol === 'https' && req.headers.host === origin.host && ctx.archiveMode() === 'paperless';
  const publicRoute = { config: { auth: 'public' as const }, schema: { hide: true } };
  app.get('/.well-known/oauth-authorization-server', publicRoute, async (req, reply) => {
    if (!secure(req)) return reply.code(404).send();
    return {
      issuer: cfg.origin,
      authorization_endpoint: cfg.origin + '/oauth/authorize',
      token_endpoint: cfg.origin + '/oauth/token',
      revocation_endpoint: cfg.origin + '/oauth/revoke',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: [...scopes, 'offline_access'],
      authorization_response_iss_parameter_supported: true,
    };
  });
  // Delegate only the protocol endpoints. Do not mount the provider's development UI.
  for (const url of ['/oauth/authorize', '/oauth/authorize/:uid', '/oauth/token', '/oauth/revoke', '/oauth/jwks']) {
    app.route({
      ...publicRoute,
      url,
      method: url === '/oauth/token' || url === '/oauth/revoke' ? 'POST' : 'GET',
      onRequest: async (req, reply) => {
        if (!secure(req)) return reply.code(404).send();
        const raw = req.raw;
        if (url === '/oauth/authorize') {
          const query = new URL(req.url, cfg.origin).searchParams;
          if (
            query.get('resource') !== resource ||
            query.get('redirect_uri') !== cfg.redirectUri ||
            query
              .get('scope')
              ?.split(' ')
              .some((s) => s !== 'offline_access' && !scopes.some((x) => x === s)) ||
            query.get('response_type') !== 'code' ||
            query.get('client_id') !== clientId ||
            query.get('code_challenge_method') !== 'S256'
          )
            return reply.code(400).send();
          // Some OAuth clients request offline access without sending an OIDC prompt.
          // Require visible consent before the provider may issue a refresh token.
          if (!query.has('prompt'))
            raw.url = req.url + '&prompt=consent';
          // A new connection always goes through the current Paperless-AI session and fresh consent.
          delete raw.headers.cookie;
        }
        raw.headers['x-forwarded-proto'] = 'https';
        raw.headers['x-forwarded-host'] = origin.host;
        delete raw.headers['x-forwarded-for'];
        reply.hijack();
        await callback(raw, reply.raw);
      },
      handler: async (_, reply) => reply.code(404).send(),
    });
  }
  await app.register(async (pages) => {
    pages.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 256 }, (_, body, done) =>
      done(null, body),
    );
    pages.route({
      ...publicRoute,
      url: '/oauth/interaction/:uid',
      method: ['GET', 'POST'],
      handler: async (req, reply) => {
        reply
          .header('Cache-Control', 'no-store')
          .header('Referrer-Policy', 'same-origin')
          .header('Content-Security-Policy', `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${callbackSource}`);
        if (!secure(req)) return reply.code(404).send();
        const uid = (req.params as { uid: string }).uid;
        if (!/^[a-zA-Z0-9_-]+$/.test(uid)) return reply.code(400).send();
        const post = req.method === 'POST';
        if (
          post &&
          (req.headers.origin !== cfg.origin ||
            typeof req.body !== 'string' ||
            !req.headers['content-type']?.startsWith('application/x-www-form-urlencoded'))
        )
          return reply.code(403).send();
        const user = req.principal;
        if (!user && !post) return reply.redirect('/login?next=' + encodeURIComponent('/oauth/interaction/' + uid));
        if (user?.kind !== 'user' || user.via !== 'session' || user.userId !== cfg.userId) return reply.code(403).send();
        try {
          const i = await provider.interactionDetails(req.raw, reply.raw);
          if (i.uid !== uid || i.params.client_id !== clientId || i.params.resource !== resource || i.result)
            return reply.code(403).send();
          const requested = String(i.params.scope ?? '')
            .split(' ')
            .filter((x) => x !== 'offline_access' && x !== 'openid');
          const mapped = access(requested.join(' '));
          if (!mapped || requested.some((s) => !mapped.access.scopes?.has(s as (typeof scopes)[number])))
            return reply.code(403).send();
          if (i.prompt.name === 'login' && !post) {
            const destination = await provider.interactionResult(
              req.raw,
              reply.raw,
              { login: { accountId: account() } },
              { mergeWithLastSubmission: false },
            );
            return reply.redirect(destination, 303);
          }
          if (i.prompt.name !== 'consent' || i.session?.accountId !== account()) return reply.code(403).send();
          if (!post) {
            const labels: Record<string, string> = {
              mcp: 'MCP verwenden',
              read: 'Dokumente und Metadaten lesen',
              mcpFiles: 'Dateien abrufen',
              mcpNotes: 'Auf Notizen zugreifen',
              mcpManage: 'Verwaltungsfunktionen verwenden',
              metadata: 'Metadaten verwalten',
              upload: 'Dokumente hochladen',
              write: 'Änderungen speichern',
              delete: 'Dokumente löschen sowie Notizen und Metadaten unwiderruflich entfernen',
              chat: 'Archivchat verwenden',
              offline_access: 'Zugriff ohne erneute Anmeldung verlängern',
            };
            const rights = String(i.params.scope)
              .split(' ')
              .map((s) => '<li>' + labels[s] + '</li>')
              .join('');
            const host = new URL(cfg.redirectUri).hostname;
            return reply
              .type('text/html')
              .send(
                `<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Paperless-AI · Zugriff</title><h1>Zugriff auf Paperless-AI erlauben?</h1><p>Anwendung <strong>${clientId}</strong> · Rückleitung an ${host}</p><p>Angeforderte Rechte</p><ul>${rights}</ul><form method="post"><button name="choice" value="deny">Ablehnen</button> <button name="choice" value="allow">Zulassen</button></form></html>`,
              );
          }
          if (req.body !== 'choice=allow' && req.body !== 'choice=deny') return reply.code(400).send();
          if (req.body === 'choice=deny')
            return reply.redirect(
              await provider.interactionResult(
                req.raw,
                reply.raw,
                { error: 'access_denied' },
                { mergeWithLastSubmission: false },
              ),
              303,
            );
          const grant = new provider.Grant({ accountId: account(), clientId });
          grant.addResourceScope(resource, requested);
          grant.addOIDCScope(
            String(i.params.scope)
              .split(' ')
              .filter((x) => x === 'openid' || x === 'offline_access'),
          );
          return reply.redirect(
            await provider.interactionResult(req.raw, reply.raw, { consent: { grantId: await grant.save() } }),
            303,
          );
        } catch {
          return reply.code(400).send({ error: 'Invalid or expired interaction' });
        }
      },
    });
  });
  return {
    path,
    metadata: { resource, authorization_servers: [cfg.origin], scopes_supported: [...scopes, 'offline_access'], bearer_methods_supported: ['header'] },
    challenge: `Bearer resource_metadata="${cfg.origin}${path}", scope="mcp read"`,
    async resolve(_ctx: AppContext, token: string) {
      if (token.length > 1024) return null;
      try {
        const t = await provider.AccessToken.find(token);
        if (
          !t ||
          t.clientId !== clientId ||
          t.accountId !== account() ||
          t.aud !== resource ||
          !t.scope ||
          !(await provider.Grant.find(t.grantId))
        )
          return null;
        return access(t.scope);
      } catch {
        return null;
      }
    },
  };
}
