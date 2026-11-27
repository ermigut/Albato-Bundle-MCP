/**
 * Удалённый режим MCP связок по настоящему HTTP на свободном порту: токен в Bearer, сессии по
 * пользователям, elicitation посреди вызова тула, изоляция сессий. API Albato подменён.
 * Перенесено из MCP билдера под общее ядро (core/remote.mjs) и тулы связок.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { createRemoteApp, identifyByProfile } from '@albato/mcp-core/remote';
import { createSessionLog } from '@albato/mcp-core/state';

import { createBundleServer } from '../src/app.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const USERS = { 'token-a': { userId: '1' }, 'token-b': { userId: '2' } };

const respond = (data) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'x-pagination-page-count': '1' } });
const bare = (data) => new Response(JSON.stringify(data), { status: 200 });

/** Один аккаунт на всех: связка 10 запущена; записи копятся в writes. */
const account = () => {
    const bundle = { id: 10, title: 'Лиды', status: 1, steps: [] };
    const writes = [];
    let nextId = 500;
    const space = { id: 70, title: 'S', bundles: [bundle] };
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [space] }],
        triggerActions: { 23011: { name: 'Lead Ad', isAction: false, partnerId: 23 } },
        extra: ({ path, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (init.method !== 'GET') writes.push({ path, body });
            if (path === '/bundle/pause') { bundle.status = 0; return bare(body.ids.map((id) => ({ id, status: 0, deleted: false, error: null }))); }
            if (path === '/bundle' && init.method === 'POST')
            {
                const created = { id: nextId++, title: body.title, status: 0, steps: [], mainBranch: { id: 1, childBranches: [] } };
                space.bundles.push(created);
                return respond(created);
            }
            if (path === '/bundle/data' && init.method === 'POST') return respond({ id: 900 });
            if (path === '/bundle/events') return respond([{ id: 1, bundleId: 10, status: 3, event: 6, dateCreated: '2026-11-25 10:00:00', version: 2, steps: [] }]);
            return null;
        },
    });
    return { api, writes, bundle };
};

const start = async (t, options = {}) => {
    const lookups = [];
    const acc = account();
    const remote = createRemoteApp({
        baseUrl: 'https://api.example',
        identify: async (token) => { lookups.push(token); return USERS[token] ?? null; },
        openServer: ({ tokens }) => createBundleServer({
            tokens,
            state: { audit: { write: () => {} }, session: createSessionLog() },
            makeClient: () => acc.api.client,
        }),
        log: () => {},
        ...options,
    });

    const listener = await new Promise((done) => { const l = remote.app.listen(0, '127.0.0.1', () => done(l)); });
    const url = new URL(`http://127.0.0.1:${listener.address().port}/mcp`);

    t.after(async () => {
        await remote.closeAll();
        await new Promise((done) => listener.close(done));
    });

    return { ...remote, ...acc, url, lookups };
};

const connect = async (url, token, { capabilities = {}, fetchImpl } = {}) => {
    const client = new Client({ name: 'test', version: '0' }, { capabilities });
    const transport = new StreamableHTTPClientTransport(url, {
        requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : {},
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
    return { client, transport, ready: client.connect(transport) };
};

const open = async (url, token, opts) => {
    const c = await connect(url, token, opts);
    await c.ready;
    return c;
};

const call = async (client, name, args) => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
    return res.isError ? { error: res.content[0].text } : { data: JSON.parse(res.content[0].text) };
};

const initialize = {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
};

const post = (url, body, headers = {}) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
});

test('remote: без токена и с непринятым токеном — 401 с WWW-Authenticate', async (t) => {
    const { url } = await start(t);

    const none = await post(url, initialize);
    assert.equal(none.status, 401);
    assert.equal(none.headers.get('www-authenticate'), 'Bearer');

    const bad = await post(url, initialize, { Authorization: 'Bearer nobody' });
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get('www-authenticate'), /invalid_token/);
});

test('remote: свой токен — тулы связок без параметра token, сессия на пользователя, опознание раз', async (t) => {
    const { url, sessions, lookups } = await start(t);
    const { client, transport } = await open(url, 'token-a');

    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === 'get_bundles'));
    assert.ok(tools.every((tool) => !('token' in (tool.inputSchema.properties ?? {}))));

    const res = await call(client, 'get_bundles', {});
    assert.equal(res.data.bundles[0].title, 'Лиды');

    const { prompts } = await client.listPrompts();
    assert.equal(prompts.length, 3);

    assert.equal(sessions.size, 1);
    assert.equal(sessions.get(transport.sessionId).userId, '1');
    assert.deepEqual(lookups, ['token-a']);
});

test('remote: сессию продолжает только её пользователь; без сессии — только initialize', async (t) => {
    const { url } = await start(t);
    const { transport } = await open(url, 'token-a');

    const list = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
    const headers = { 'Mcp-Session-Id': transport.sessionId, 'Mcp-Protocol-Version': '2025-06-18' };

    assert.equal((await post(url, list, { ...headers, Authorization: 'Bearer token-b' })).status, 404);
    assert.equal((await post(url, list, { ...headers, Authorization: 'Bearer token-a' })).status, 200);
    assert.equal((await post(url, list, { Authorization: 'Bearer token-a' })).status, 400);
});

test('remote: у каждого подключения свой сервер; DELETE закрывает, уборка снимает забытые', async (t) => {
    let clock = 0;
    const { url, sessions, sweep } = await start(t, { now: () => clock, sessionTtl: 1000 });

    const a = await open(url, 'token-a');
    const b = await open(url, 'token-b');
    const servers = [a, b].map(({ transport }) => sessions.get(transport.sessionId).server);
    assert.equal(new Set(servers).size, 2);

    await a.transport.terminateSession();
    assert.equal(sessions.size, 1);

    assert.equal(await sweep(), 0);
    clock = 5000;
    assert.equal(await sweep(), 1);
    assert.equal(sessions.size, 0);
});

test('remote: опознание берёт userId из /user/profile, 401 — null', async () => {
    const identify = identifyByProfile({
        baseUrl: 'https://api.example',
        makeClient: ({ token }) => ({
            async call(req) {
                assert.equal(req.path, '/user/profile');
                return token === 'good' ? { ok: true, data: { userId: 42 } } : { ok: false, status: 401, errors: ['Invalid authorization token'] };
            },
        }),
    });

    assert.deepEqual(await identify('good'), { userId: '42' });
    assert.equal(await identify('bad'), null);
});

/* ───────────────────────────── elicitation ───────────────────────────── */

// Согласие на остановку спрашивается посреди вызова тула: запрос сервера должен дойти до клиента
// в ответе на этот вызов, а не в отдельном GET-потоке, который клиент мог не открыть.
const pauseOverHttp = async (t, answer, { standaloneStream = true } = {}) => {
    const s = await start(t);
    const asked = [];
    const fetchImpl = standaloneStream ? undefined : (input, init) => (init?.method === 'GET'
        ? Promise.resolve(new Response(null, { status: 405 }))
        : fetch(input, init));

    const c = await connect(s.url, 'token-a', { capabilities: { elicitation: {} }, fetchImpl });
    c.client.setRequestHandler(ElicitRequestSchema, async (req) => { asked.push(req.params.message); return answer; });
    await c.ready;

    // confirmed: true от модели не помогает — решает ответ человека в окне клиента.
    const res = await call(c.client, 'bundles_action', { action: 'pause', ids: [10], confirmed: true });
    return { ...s, asked, res };
};

test('remote: elicitation — согласие человека приходит по HTTP и останавливает связку', async (t) => {
    const { asked, res, writes, bundle } = await pauseOverHttp(t, { action: 'accept', content: { confirm: true } });
    assert.equal(asked.length, 1);
    assert.match(asked[0], /Остановить — 1 связ.*10 Лиды/s);
    assert.equal(res.data.done[0].after, 'остановлена');
    assert.equal(writes.filter((w) => w.path === '/bundle/pause').length, 1);
    assert.equal(bundle.status, 0);
});

test('remote: elicitation — отказ ничего не пишет, даже с confirmed от модели', async (t) => {
    const { asked, res, writes } = await pauseOverHttp(t, { action: 'decline' });
    assert.equal(asked.length, 1);
    assert.equal(res.data.cancelled, true);
    assert.equal(writes.filter((w) => w.path === '/bundle/pause').length, 0);
});

test('remote: elicitation доходит и до клиента без GET-потока', async (t) => {
    const { asked, res } = await pauseOverHttp(t, { action: 'accept', content: { confirm: true } }, { standaloneStream: false });
    assert.equal(asked.length, 1);
    assert.equal(res.data.done[0].after, 'остановлена');
});

/* ───────────────────────────── изоляция и режим ───────────────────────────── */

test('remote: «своя» связка — только для того, кто её создал в своей сессии', async (t) => {
    const { url, writes } = await start(t);
    const a = await open(url, 'token-a');
    const b = await open(url, 'token-b');

    const id = (await call(a.client, 'create_bundle', { title: 'Связка A' })).data.bundleId;

    // B: связка создана не в его сессии — изменение только с согласия, ничего не пишется.
    const foreign = await call(b.client, 'create_steps', { bundleId: id, steps: [{ type: 23011 }] });
    assert.equal(foreign.data.needsConfirmation, true);
    assert.match(foreign.data.howTo, /не ты в этой сессии/);
    assert.equal(writes.filter((w) => w.path === '/bundle/data').length, 0);

    // A: своя связка — шаг добавляется сразу.
    const own = await call(a.client, 'create_steps', { bundleId: id, steps: [{ type: 23011 }] });
    assert.equal(own.data?.needsConfirmation, undefined);
    assert.deepEqual(own.data.created.map((c) => c.id), [900]);
    assert.equal(writes.filter((w) => w.path === '/bundle/data').length, 1);
});

test('remote: экспорт журнала приходит строками — файлов на сервере у человека нет', async (t) => {
    const { url } = await start(t);
    const { client } = await open(url, 'token-a');
    const res = await call(client, 'logs_report', { kind: 'export', bundleId: 10, format: 'json', columns: ['id', 'version'] });
    assert.deepEqual(res.data.data, [{ id: 1, version: 2 }]);
    assert.equal(res.data.file, undefined);
});
