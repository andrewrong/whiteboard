// Some sandboxes forbid opening any port. Tests that need one are skipped there,
// but never in CI, where a failed listen must fail the run.
import { once } from 'node:events';

export function skipReason(error) {
  if (error.code === 'EPERM' && !process.env.CI) return 'this sandbox forbids listening; CI runs this test';
  throw error;
}

// Serves an Express app on an ephemeral loopback port.
export async function serveApp(app) {
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch (error) {
    return { skip: skipReason(error), close() {} };
  }
  return {
    skip: false,
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => server.close(),
  };
}
