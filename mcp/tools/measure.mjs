#!/usr/bin/env node
/**
 * Замер расхода: `npm run measure -- [bundleId] [--token=<имя>] [--json]`.
 *
 * Поднимает сервер настоящим MCP-клиентом и проходит типовые сценарии (только чтение):
 *  - обзор связок;
 *  - разбор связки: карта → шаги пачкой → поля предыдущих шагов (подготовка маппинга);
 *  - отчёт по журналу за месяц: свод запусков и ошибок;
 *  - разбор упавшей связки: события с ошибками → шаг запуска → сырой лог.
 * По каждому вызову — время и размер ответа (то, что уезжает в контекст модели);
 * ≈токены грубо: 1 токен ~ 3 символа JSON/русского. Гонять до и после изменений и сравнивать.
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = dirname(fileURLToPath(import.meta.url));
const server = resolve(here, '../src/server.mjs');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const [bundleArg] = args.filter((a) => !a.startsWith('--'));
const tokenName = args.find((a) => a.startsWith('--token='))?.slice('--token='.length).toLowerCase() || null;

const CHARS_PER_TOKEN = 3;
const tokensOf = (chars) => Math.round(chars / CHARS_PER_TOKEN);

const client = new Client({ name: 'albato-bundles-measure', version: '1.0.0' }, { capabilities: {} });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: process.env, stderr: 'pipe' }));

const rows = [];
let scenario = '';

const call = async (label, name, argsOf = {}) => {
    const started = Date.now();
    const res = await client.callTool({ name, arguments: tokenName ? { ...argsOf, token: tokenName } : argsOf });
    const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');

    rows.push({ scenario, label, ms: Date.now() - started, chars: text.length, tokens: tokensOf(text.length),
        ...(res.isError ? { error: text.split('\n')[0].slice(0, 80) } : {}) });

    try { return JSON.parse(text); } catch { return null; }
};

// Определения тулов — постоянный налог на каждом запросе.
const { tools } = await client.listTools();
const defs = JSON.stringify(tools);
scenario = 'налог';
rows.push({ scenario, label: `tools/list (${tools.length} тулов)`, ms: 0, chars: defs.length, tokens: tokensOf(defs.length) });

scenario = 'обзор';
await call('list_workspaces', 'list_workspaces');
const list = await call('get_bundles (20)', 'get_bundles', {});
await call('get_bundles pick title,status', 'get_bundles', { pick: ['title', 'status'] });

scenario = 'разбор связки';
const bundleId = Number(bundleArg ?? list?.bundles?.find((b) => b.apps?.length > 1)?.id ?? list?.bundles?.[0]?.id);
const tree = await call(`get_bundle_tree ${bundleId}`, 'get_bundle_tree', { bundleId });
const stepIds = (tree?.branches ?? []).flatMap((b) => b.steps.map((s) => s.id));
await call(`get_steps ×${stepIds.length}`, 'get_steps', { ids: stepIds, bundleId });
if (stepIds.length > 1) await call('get_steps prevFields (последний)', 'get_steps', { ids: [stepIds.at(-1)], bundleId, expand: ['prevFields'] });

scenario = 'отчёт за месяц';
const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
await call('logs_report runs (день)', 'logs_report', { kind: 'runs', groupBy: 'day', dateFrom: monthAgo });
await call('logs_report errors', 'logs_report', { kind: 'errors', dateFrom: monthAgo });

scenario = 'упавшая связка';
const failing = await call('get_logs status 2, withSteps', 'get_logs', { status: 2, withSteps: true, perPage: 10, dateFrom: monthAgo });
const event = failing?.events?.[0];
const eventStep = event?.steps?.find((s) => s.error) ?? event?.steps?.[0];
if (eventStep)
{
    await call('get_logs eventStepId', 'get_logs', { bundleId: event.bundleId, eventStepId: eventStep.id });
    await call('get_logs raw', 'get_logs', { bundleId: event.bundleId, eventStepId: eventStep.id, raw: true });
}

await client.close();

if (asJson)
{
    console.log(JSON.stringify(rows, null, 2));
}
else
{
    console.log('\nСценарий        | Вызов                                   |     мс |  симв. | ≈токены');
    console.log('----------------|-----------------------------------------|--------|--------|--------');
    for (const r of rows)
    {
        console.log(`${r.scenario.padEnd(15)} | ${r.label.padEnd(39).slice(0, 39)} | ${String(r.ms).padStart(6)} | ${String(r.chars).padStart(6)} | ${String(r.tokens).padStart(6)}${r.error ? `  ОШИБКА: ${r.error}` : ''}`);
    }
    const sums = new Map();
    for (const r of rows) sums.set(r.scenario, (sums.get(r.scenario) ?? 0) + r.tokens);
    console.log('\nИтого по сценариям (≈токены): ' + [...sums].map(([s, t]) => `${s} ${t}`).join(', '));
}
