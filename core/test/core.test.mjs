import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AlbatoClient, flattenQuery, normalizeErrors } from '../client.mjs';
import { redact } from '../state.mjs';
import { parseEnv } from '../env.mjs';
import { tokensFrom } from '../access.mjs';

const page = (data, pageCount = 1) => new Response(JSON.stringify({ success: true, data }),
    { status: 200, headers: { 'x-pagination-page-count': String(pageCount), 'x-pagination-total-count': '3' } });

test('flattenQuery: вложенные объекты — в нотацию PHP', () => {
    assert.deepEqual(flattenQuery({ filter: { title: { like: 'a' }, id: [1, 2] }, page: 1, skip: null }), [
        ['filter[title][like]', 'a'],
        ['filter[id][]', '1'],
        ['filter[id][]', '2'],
        ['page', '1'],
    ]);
});

test('callAll: выкачивает все страницы и не теряет заголовки контекста', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
        const u = new URL(url);
        seen.push({ page: u.searchParams.get('page'), header: init.headers.SpaceId });
        return page([{ id: Number(u.searchParams.get('page')) }], 3);
    };

    class Scoped extends AlbatoClient
    {
        async contextFor() { return { SpaceId: 7 }; }
    }

    const client = new Scoped({ baseUrl: 'https://api.test/', token: 't', fetchImpl });
    const res = await client.callAll({ verb: 'GET', path: '/bundle' });

    assert.equal(res.ok, true);
    assert.deepEqual(res.data.map((d) => d.id), [1, 2, 3]);
    assert.ok(seen.every((s) => s.header === '7'));
});

test('send: ошибка API — массив строк, success:false тоже ошибка', async () => {
    const client = new AlbatoClient({ baseUrl: 'https://api.test', token: 't',
        fetchImpl: async () => new Response(JSON.stringify({ success: false, errors: { title: ['обязательно'] } }), { status: 422 }) });

    const res = await client.call({ verb: 'POST', path: '/bundle', body: {} });
    assert.equal(res.ok, false);
    assert.deepEqual(res.errors, ['title: обязательно']);
    assert.deepEqual(normalizeErrors('x'), ['x']);
});

test('redact: секреты не попадают в журнал', () => {
    assert.deepEqual(redact({ token: 'abc', nested: { apiKey: 'k', title: 'ok' }, list: [{ password: 'p' }] }),
        { token: '***', nested: { apiKey: '***', title: 'ok' }, list: [{ password: '***' }] });
});

test('env и токены: PowerShell-синтаксис и именованные токены', () => {
    assert.deepEqual(parseEnv('$env:ALBATO_TOKEN="x"\n# c\nALBATO_TOKEN_TWO=y'), { ALBATO_TOKEN: 'x', ALBATO_TOKEN_TWO: 'y' });
    const tokens = tokensFrom({ ALBATO_TOKEN: 'x', ALBATO_TOKEN_TWO: 'y', ALBATO_BASE_URL_TWO: 'https://b' });
    assert.deepEqual(Object.keys(tokens), ['default', 'two']);
    assert.equal(tokens.two.baseUrl, 'https://b');
});

test('call: 429 и 5xx у GET повторяются с паузой, Retry-After учитывается; POST на 5xx не повторяется', async () => {
    const waits = [];
    const replies = [
        new Response('{}', { status: 429, headers: { 'retry-after': '2' } }),
        new Response('{}', { status: 503 }),
        page([{ id: 1 }]),
    ];
    let n = 0;
    const client = new AlbatoClient({ baseUrl: 'https://api.test', token: 't', retryBaseMs: 10,
        sleep: async (ms) => { waits.push(ms); }, fetchImpl: async () => replies[n++] });

    const res = await client.call({ verb: 'GET', path: '/bundle/events' });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 3);
    assert.equal(waits[0], 2000);
    assert.ok(waits[1] >= 20 && waits[1] < 30);

    let posts = 0;
    const writer = new AlbatoClient({ baseUrl: 'https://api.test', token: 't', sleep: async () => {},
        fetchImpl: async () => { posts += 1; return new Response('{}', { status: 502 }); } });
    const failed = await writer.call({ verb: 'POST', path: '/bundle', body: {} });
    assert.equal(failed.ok, false);
    assert.equal(posts, 1);

    let gets = 0;
    const down = new AlbatoClient({ baseUrl: 'https://api.test', token: 't', retries: 2, sleep: async () => {},
        fetchImpl: async () => { gets += 1; throw new Error('ECONNRESET'); } });
    const gone = await down.call({ verb: 'GET', path: '/bundle' });
    assert.equal(gone.status, 0);
    assert.equal(gone.attempts, 3);
    assert.equal(gets, 3);
});
