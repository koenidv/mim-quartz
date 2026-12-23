import test from 'node:test';
import assert from 'node:assert';
import express from 'express';
import { agentIsWatching, registerAgentApi } from './agent-api';

const token = 'x'.repeat(40);

async function serve(pending: string[], configured: string | undefined = token) {
  const granted: string[] = [];
  const app = express();
  registerAgentApi(app, {
    token: configured ?? '',
    pool: {
      query: async (_sql, params) => ({
        rows: pending.filter((e) => !params?.length || e === params[0]).map((email) => ({ email })),
      }),
    },
    grantAccess: async (email) => void granted.push(email),
  });
  const server = app.listen(0);
  const url = `http://127.0.0.1:${(server.address() as any).port}/api/agent/access-requests`;
  const approve = (email: string, t = token) =>
    fetch(url + '/approve', {
      method: 'POST',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
  return { url, approve, granted, close: () => server.close() };
}

test('rejects missing or wrong token, and everything when unconfigured', async () => {
  const s = await serve(['a@tum.de']);
  assert.strictEqual((await fetch(s.url)).status, 401);
  assert.strictEqual((await s.approve('a@tum.de', 'y'.repeat(40))).status, 401);
  s.close();
  const off = await serve(['a@tum.de'], '');
  assert.strictEqual((await off.approve('a@tum.de')).status, 401);
  assert.deepStrictEqual([...s.granted, ...off.granted], []);
  off.close();
});

test('server stays quiet only while the agent is polling', async () => {
  const s = await serve([]);
  await fetch(s.url);
  assert.strictEqual(agentIsWatching(), false);
  await fetch(s.url, { headers: { authorization: `Bearer ${token}` } });
  assert.strictEqual(agentIsWatching(), true);
  assert.strictEqual(agentIsWatching(Date.now() + 46 * 60 * 1000), false);
  s.close();
});

test('approves only pending requests', async () => {
  const s = await serve(['a@tum.de']);
  assert.strictEqual((await s.approve('b@tum.de')).status, 409);
  assert.strictEqual((await s.approve('a@tum.de')).status, 200);
  assert.deepStrictEqual(s.granted, ['a@tum.de']);
  s.close();
});
