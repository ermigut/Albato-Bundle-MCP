/**
 * Сценарии и ресурсы — как их видит MCP-клиент.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createSessionLog } from '@albato/mcp-core/state';

import { createBundleServer } from '../src/app.mjs';
import { TOPICS } from '../src/describe.mjs';
import { ONE_SPACE, fakeApi } from './fixtures/fake-api.mjs';

const connect = async () => {
    const api = fakeApi({ workspaces: ONE_SPACE });
    const { server } = createBundleServer({
        tokens: { default: { token: 't', baseUrl: 'https://api.test' } },
        state: { audit: { write() {} }, session: createSessionLog() },
        makeClient: () => api.client,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(clientSide);
    return client;
};

test('prompts: четыре сценария с аргументами', async () => {
    const client = await connect();
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name), ['build-bundle', 'debug-bundle', 'bundle-health-report', 'billing-advice']);
    assert.deepEqual(prompts[0].arguments.filter((a) => a.required).map((a) => a.name), ['task']);
    await client.close();
});

test('build-bundle: задача внутри, ключевые правила на месте', async () => {
    const client = await connect();
    const res = await client.getPrompt({ name: 'build-bundle', arguments: { task: 'строка в Sheets → контакт в HubSpot' } });
    const text = res.messages[0].content.text;

    assert.match(text, /строка в Sheets → контакт в HubSpot/);
    assert.match(text, /apps\.choose/);                         // выбор приложения — человеку
    assert.match(text, /в чате их не проси/);                   // секреты — только по ссылке
    assert.match(text, /prevFields/);                           // маппинг по полям с примерами
    assert.match(text, /Прогон всей связки — только если человек попросит/);
    assert.match(text, /Сам confirmed: true не ставь/);
    await client.close();
});

test('debug-bundle и health-report: связка и период подставлены, обязательный аргумент проверяется', async () => {
    const client = await connect();

    const debug = await client.getPrompt({ name: 'debug-bundle', arguments: { bundleId: '517388', dateFrom: '2026-11-01' } });
    const d = debug.messages[0].content.text;
    assert.match(d, /связка 517388/);
    assert.match(d, /dateFrom: "2026-11-01"/);
    assert.match(d, /raw: true/);
    assert.match(d, /пустой ответ не значит, что запроса не было/);

    const report = await client.getPrompt({ name: 'bundle-health-report', arguments: { dateFrom: '2026-10-01', spaceId: '70' } });
    const r = report.messages[0].content.text;
    assert.match(r, /kind: "runs", groupBy: "day", dateFrom: "2026-10-01", spaceId: 70/);
    assert.match(r, /Отчёт только читает/);

    await assert.rejects(client.getPrompt({ name: 'debug-bundle', arguments: {} }), /bundleId/);
    await client.close();
});

test('ресурсы: каждая тема describe, step-data-format и error-handling', async () => {
    const client = await connect();
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    for (const topic of TOPICS) assert.ok(uris.includes(`albato://docs/${topic}`), topic);
    assert.ok(uris.includes('albato://docs/step-data-format'));
    assert.ok(uris.includes('albato://docs/error-handling'));

    const errors = await client.readResource({ uri: 'albato://docs/error-handling' });
    assert.match(errors.contents[0].text, /onErrorGoTo/);
    const format = JSON.parse((await client.readResource({ uri: 'albato://docs/step-data-format' })).contents[0].text);
    assert.deepEqual(Object.keys(format), ['build', 'mapping', 'tags']);
    await client.close();
});
