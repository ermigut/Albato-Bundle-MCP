#!/usr/bin/env node
/**
 * Проверка удалённого режима: `npm run check:http`.
 *
 * Поднимает src/http.mjs на свободном локальном порту, подключается настоящим MCP-клиентом по
 * Streamable HTTP с токеном из mcp/.env в Authorization: Bearer и проходит путь целиком:
 * initialize → список тулов и сценариев → list_workspaces → get_bundles. Только чтение.
 * Токен уходит только на localhost — в сам сервер, а он с ним — в API Albato.
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { loadEnvFile } from '@albato/mcp-core/env';

const here = dirname(fileURLToPath(import.meta.url));
loadEnvFile(resolve(here, '../.env'));

const ok = (msg) => console.log(`  ok   ${msg}`);
const bad = (msg) => { console.log(`  СБОЙ ${msg}`); process.exitCode = 1; };

const token = process.env.ALBATO_TOKEN;
if (!token) { bad('нет ALBATO_TOKEN в mcp/.env'); process.exit(1); }

const port = await new Promise((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => done(p)); });
});

console.log(`albato-bundles: проверка удалённого режима на http://127.0.0.1:${port}/mcp\n`);

const child = spawn(process.execPath, [resolve(here, '../src/http.mjs')], {
    env: { ...process.env, MCP_HTTP_HOST: '127.0.0.1', MCP_HTTP_PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
});
let notes = '';
child.stderr.on('data', (chunk) => { notes += chunk.toString(); });

const stop = () => new Promise((done) => { child.once('exit', done); child.kill(); });

try
{
    // Ждём, пока сервер скажет, что слушает.
    const deadline = Date.now() + 10_000;
    while (!/по HTTP/.test(notes) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    if (!/по HTTP/.test(notes)) throw new Error(`сервер не поднялся: ${notes.trim() || 'нет вывода'}`);
    ok(notes.trim().split('\n').find((l) => /по HTTP/.test(l)));

    const url = new URL(`http://127.0.0.1:${port}/mcp`);

    const anon = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (anon.status === 401) ok('без токена — 401');
    else bad(`без токена ответ ${anon.status}, ждали 401`);

    const client = new Client({ name: 'albato-bundles-check-http', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    await client.connect(transport);
    ok(`сессия ${transport.sessionId?.slice(0, 8)}…, сервер ${JSON.stringify(client.getServerVersion())}`);

    const { tools } = await client.listTools();
    const { prompts } = await client.listPrompts();
    ok(`тулов: ${tools.length}, параметра token нет: ${tools.every((t) => !('token' in (t.inputSchema.properties ?? {})))}; сценарии: ${prompts.map((p) => p.name).join(', ')}`);

    const text = async (name, args) => {
        const res = await client.callTool({ name, arguments: args });
        const body = (res.content ?? []).map((c) => c.text ?? '').join('\n');
        if (res.isError) throw new Error(`${name}: ${body.split('\n')[0]}`);
        return JSON.parse(body);
    };

    const ws = await text('list_workspaces', {});
    ok(`воркспейсов: ${ws.workspaces.length}, спейсов: ${ws.workspaces.reduce((n, w) => n + w.spaces.length, 0)}`);

    const bundles = await text('get_bundles', { perPage: 1 });
    ok(`связок: ${bundles.total}`);

    await transport.terminateSession();
    await client.close();
    ok('сессия закрыта');
}
catch (err)
{
    bad(err.message);
}
finally
{
    await stop();
}

console.log(process.exitCode ? '\nИтог: удалённый режим не работает, см. выше.' : '\nИтог: удалённый режим работает.');
