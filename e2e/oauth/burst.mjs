// Offline client model with loopback HTTPS and the synthetic archive.
import { createHarness, TEST_USER } from '../../test/helpers/appHarness.ts';
import { connect } from './embedded.mjs';

const h = await createHarness({ archive: 'paperless' });
try {
  await h.login();
  h.paperless.addDocument({ id: 42, content: 'Synthetic fixture' });
  const grant = h.ctx.repos.apiKeys.create(h.ctx.repos.users.byUsername(TEST_USER).id, {
    name: 'burst-test',
    scopes: ['mcp', 'read', 'mcpFiles'],
    rateLimit: 120,
  });
  await connect(h, grant, '127.0.0.1', 'burst');
} finally {
  await h.close();
}
