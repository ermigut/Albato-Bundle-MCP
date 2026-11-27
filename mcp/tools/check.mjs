#!/usr/bin/env node
/**
 * Проверка живости: `npm run check`.
 *
 * Поднимает сервер настоящим MCP-клиентом через stdio и проходит путь целиком:
 * рукопожатие, список тулов, токен и стенд, дерево воркспейсов и спейсов, число связок.
 * Только чтение. Запускать можно сколько угодно.
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = dirname(fileURLToPath(import.meta.url));
const server = resolve(here, '../src/server.mjs');

const ok = (msg) => console.log(`  ok   ${msg}`);
const bad = (msg, hint) => {
    console.log(`  СБОЙ ${msg}`);
    if (hint) console.log(`       ${hint}`);
};

const hintFor = (text) => (/401|403|token|Unauthorized/i.test(text)
    ? 'похоже на токен: протух или не от того стенда. Обнови ALBATO_TOKEN в mcp/.env'
    : /сетевая ошибка|таймаут/i.test(text)
        ? `стенд недоступен с этой машины. Проверь ALBATO_BASE_URL (сейчас ${process.env.ALBATO_BASE_URL ?? 'по умолчанию'})`
        : null);

const client = new Client({ name: 'albato-bundles-check', version: '1.0.0' }, { capabilities: {} });
const transport = new StdioClientTransport({ command: process.execPath, args: [server], env: process.env, stderr: 'pipe' });

let notes = '';
console.log('albato-bundles: проверка связки клиент — сервер — API\n');

try
{
    await client.connect(transport);
    transport.stderr?.on('data', (chunk) => { notes += chunk.toString(); });
}
catch (err)
{
    bad('сервер не поднялся', err.message);
    console.log('\nВывод сервера:\n' + (notes.trim() || '(пусто)'));
    process.exit(1);
}

ok(`сервер отвечает: ${JSON.stringify(client.getServerVersion())}`);

const { tools } = await client.listTools();
ok(`тулов доступно: ${tools.length}`);

const { resources } = await client.listResources();
ok(`ресурсов: ${resources.length} (albato://docs/…)`);

const { prompts } = await client.listPrompts();
ok(`сценарии: ${prompts.map((p) => p.name).join(', ')}`);

const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
    return { error: Boolean(res.isError), text, data: res.isError ? null : JSON.parse(text) };
};

let failed = false;

const ws = await call('list_workspaces');
if (ws.error)
{
    failed = true;
    bad('list_workspaces не прошёл: ' + ws.text.split('\n')[0], hintFor(ws.text));
}
else
{
    const spaces = ws.data.workspaces.flatMap((w) => w.spaces.map((s) => ({ ...s, workspace: w.title })));
    ok(`воркспейсов: ${ws.data.workspaces.length}, спейсов: ${spaces.length}`);
    for (const w of ws.data.workspaces)
    {
        console.log(`       ${w.id} «${w.title}»: спейсы ${w.spaces.map((s) => `${s.id} «${s.title}»`).join(', ') || 'нет'}` +
            `${w.rawLogs ? ', сырые логи включены' : ''}`);
    }

    const bundles = await call('get_bundles', { perPage: 1 });
    if (bundles.error)
    {
        failed = true;
        bad('get_bundles не прошёл: ' + bundles.text.split('\n')[0], hintFor(bundles.text));
    }
    else
    {
        ok(`связок в аккаунте: ${bundles.data.total ?? bundles.data.bundles.length}`);
        const first = bundles.data.bundles[0];
        if (first) console.log(`       например: ${first.id} — ${first.title} (${first.status})`);
    }
}

await client.close();

if (notes.trim()) console.log('\nСервер сообщил:\n  ' + notes.trim().split('\n').join('\n  '));

console.log(failed ? '\nИтог: связка не работает, см. выше.' : '\nИтог: всё на месте. Сервер можно подключать к MCP-клиенту.');
process.exit(failed ? 1 : 0);
