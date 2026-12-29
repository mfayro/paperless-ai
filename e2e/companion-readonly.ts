/** Synthetic stdio endpoint for testing MCP clients. No external archive or persistent credentials. */
import { createInterface } from 'node:readline';
// The stdio channel must contain only JSON-RPC, including during module initialization.
process.env.LOG_LEVEL = 'silent';
const { createHarness } = await import('../test/helpers/appHarness.js');
const { makePdf } = await import('../test/helpers/pdf.js');

const h = await createHarness({ archive: 'paperless', memoryDb: true });
try {
  await h.login();
  const user = h.ctx.repos.users.byUsername('admin')!;
  const grant = h.ctx.repos.apiKeys.create(user.id, {
    name: 'synthetic-reader',
    scopes: ['mcp', 'read', 'mcpFiles', 'mcpNotes'],
  });
  const queue = h.paperless.addTag('Eingang');
  const reviewed = h.paperless.addTag('Geprüft');
  const pages = Array.from({ length: 5 }, (_, i) => 'Testbeleg 317 Seite ' + (i + 1));
  const pdf = (version: string) => makePdf(pages.map((text) => [version + ' ' + text]));
  h.paperless.addDocument({
    id: 42,
    title: 'Testbeleg 317',
    tags: [queue.id],
    content: pages.join('\n'),
    file: { data: pdf('Original'), contentType: 'application/pdf' },
    archive: pdf('Archiv'),
  });
  h.paperless.addDocument({ id: 43, title: 'Kontrollbeleg', tags: [queue.id, reviewed.id], content: 'Schon bearbeitet' });
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const timer = setTimeout(
    () => {
      lines.close();
      process.stdin.pause();
    },
    30 * 60 * 1000,
  );
  timer.unref();
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const response = await h.inject({
        method: 'POST',
        url: '/mcp',
        headers: { authorization: 'Bearer ' + grant.key, 'content-type': 'application/json' },
        payload: line,
      });
      if (response.body) process.stdout.write(response.body + '\n');
    }
  } finally {
    clearTimeout(timer);
    h.ctx.repos.apiKeys.revoke(grant.id);
  }
} finally {
  await h.close();
}
