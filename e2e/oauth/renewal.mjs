// Standalone real-time expiry check using only the local test harness.
import { createHarness, TEST_USER } from '../../test/helpers/appHarness.ts';
import { connect } from './embedded.mjs';

const h = await createHarness({ archive: 'paperless' });
try {
  await h.login();
  const grant = h.ctx.repos.apiKeys.create(h.ctx.repos.users.byUsername(TEST_USER).id, {
    name: 'renewal-test',
    scopes: ['mcp', 'read'],
  });
  await connect(h, grant, '127.0.0.1', true);
} finally {
  await h.close();
}
