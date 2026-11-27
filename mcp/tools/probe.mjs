#!/usr/bin/env node
/**
 * Разведка формы ответов API: только GET, печатает ключи и первый элемент в сокращении.
 * node tools/probe.mjs <path> [json-query] [bundleId]
 * Данные не меняет.
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadEnvFile } from '@albato/mcp-core/env';
import { tokensFrom } from '@albato/mcp-core/access';

import { BundleClient } from '../src/client.mjs';

const here = dirname(fileURLToPath(import.meta.url));
loadEnvFile(resolve(here, '../.env'));

const tokens = tokensFrom();
const name = process.env.PROBE_TOKEN ?? 'default';
const client = new BundleClient(tokens[name]);

const [path = '/workspaces', rawQuery = '{}', bundleId] = process.argv.slice(2);

const short = (value, depth = 0) => {
    if (value === null || typeof value !== 'object') return typeof value === 'string' && value.length > 80 ? `${value.slice(0, 80)}…` : value;
    if (depth > 3) return Array.isArray(value) ? `[${value.length}]` : '{…}';
    if (Array.isArray(value)) return value.length ? [short(value[0], depth + 1), ...(value.length > 1 ? [`…+${value.length - 1}`] : [])] : [];
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, short(v, depth + 1)]));
};

if (path === 'tree')
{
    const tree = await client.tree();
    console.log(JSON.stringify(short(tree), null, 1));
}
else
{
    const res = await client.call({ verb: 'GET', path, query: JSON.parse(rawQuery), bundleId });
    console.log(JSON.stringify({ ok: res.ok, status: res.status, pagination: res.pagination, errors: res.errors, data: short(res.data) }, null, 1));
}
