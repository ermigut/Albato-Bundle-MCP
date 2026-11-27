#!/usr/bin/env node
/**
 * Прогон всех тулов на живом аккаунте (только чтение): node tools/smoke.mjs
 * Печатает начало ответа каждого тула. PROBE_TOKEN=<имя> — другой токен из .env,
 * SMOKE_BUNDLE=<id> — связка для разбора, SMOKE_CHARS — сколько символов показывать.
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadEnvFile } from '@albato/mcp-core/env';
import { tokensFrom } from '@albato/mcp-core/access';

import { BundleClient } from '../src/client.mjs';
import { createTools } from '../src/tools.mjs';

const here = dirname(fileURLToPath(import.meta.url));
loadEnvFile(resolve(here, '../.env'));

const account = tokensFrom()[process.env.PROBE_TOKEN ?? 'default'];
const { handlers } = createTools({ client: new BundleClient(account) });

const show = async (name, args = {}) => {
    const t = Date.now();
    const res = await handlers[name](args);
    const text = JSON.stringify(res.ok ? res.data : res.errors);
    console.log(`\n## ${name} ${JSON.stringify(args)} — ${res.ok ? 'ok' : 'ОШИБКА'}, ${Date.now() - t} мс, ${text.length} симв.`);
    console.log(text.slice(0, Number(process.env.SMOKE_CHARS ?? 600)));
    return res.ok ? res.data : null;
};

await show('list_workspaces');
const list = await show('get_bundles', { perPage: 3 });
await show('get_bundles', { query: 'Automation', status: [1, 2], perPage: 2, pick: ['title', 'status'] });
const bundleId = Number(process.env.SMOKE_BUNDLE ?? list?.bundles?.[0]?.id);
await show('get_bundles', { ids: [bundleId, 1], groups: true });
const tree = await show('get_bundle_tree', { bundleId });
const stepIds = (tree?.branches ?? []).flatMap((b) => b.steps.map((s) => s.id));
await show('get_steps', { ids: [...stepIds, 999], bundleId });
const last = stepIds[stepIds.length - 1];
if (last) await show('get_steps', { ids: [last], bundleId, expand: ['samples', 'prevFields', 'wizard'] });
await show('search_catalog', { query: 'hubspot' });
await show('search_catalog', { query: 'rout' });
await show('search_catalog', { appIds: [10055], kind: 'action', pick: ['triggerActionId', 'name'] });
const creds = await show('credentials', { action: 'list', appId: 10055 });
if (creds?.credentials?.[0]) await show('credentials', { action: 'test', appId: 10055, credentialId: creds.credentials[0].id });
if (stepIds[0]) await show('credentials', { action: 'wizard', bundleStepId: stepIds[0], bundleId });
const logs = await show('get_logs', { bundleId, status: 2, withSteps: true, perPage: 10 });
const eventStep = logs?.events?.[0]?.steps?.find((s) => s.error) ?? logs?.events?.[0]?.steps?.[0];
if (eventStep)
{
    await show('get_logs', { bundleId, eventStepId: eventStep.id });
    await show('get_logs', { bundleId, eventStepId: eventStep.id, raw: true });
}
await show('logs_report', { kind: 'runs', groupBy: 'day' });
await show('logs_report', { kind: 'errors', dateFrom: '2026-11-13' });
await show('logs_report', { kind: 'transactions' });
await show('describe', { topic: 'tags' });
