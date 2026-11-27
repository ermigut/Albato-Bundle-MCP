#!/usr/bin/env node
/**
 * MCP связок по Streamable HTTP: удалённый режим. Каждый пользователь приходит со своим
 * токеном Albato в Authorization: Bearer — токенов в .env этому режиму не нужно.
 *
 * Config via env:
 *   ALBATO_BASE_URL     стенд API (default https://api.albato.ru)
 *   MCP_HTTP_HOST       адрес (default 127.0.0.1)
 *   MCP_HTTP_PORT       порт (default 8787)
 *   MCP_ALLOWED_HOSTS   допустимые Host через запятую — обязательно, если слушать не localhost
 *   ALBATO_STATE_DIR    журнал записей (default mcp/.state)
 */

import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

import { loadEnvFile } from '@albato/mcp-core/env';
import { createAudit, createSessionLog, stateDir } from '@albato/mcp-core/state';
import { createRemoteApp, httpSettings } from '@albato/mcp-core/remote';

import { createBundleServer } from './app.mjs';

const here = dirname(fileURLToPath(import.meta.url));

loadEnvFile(resolve(here, '../.env'));

const baseUrl = process.env.ALBATO_BASE_URL ?? 'https://api.albato.ru';
const { host, port, allowedHosts, unsafe } = httpSettings();

if (unsafe)
{
    console.error(`MCP_HTTP_HOST=${host} без MCP_ALLOWED_HOSTS: сервер открыт для DNS rebinding. ` +
        'Перечисли в MCP_ALLOWED_HOSTS имена, по которым к нему ходят, через запятую.');
    process.exit(1);
}

const audit = createAudit(join(stateDir(resolve(here, '..')), 'audit.jsonl'));

const { app, sweep, closeAll } = createRemoteApp({
    baseUrl,
    host,
    allowedHosts,
    openServer: ({ tokens }) => createBundleServer({ tokens, state: { audit, session: createSessionLog() } }),
});

const timer = setInterval(() => { sweep().catch((err) => console.error(`уборка сессий: ${err.message}`)); }, 60_000);
timer.unref();

const listener = app.listen(port, host, () => {
    console.error(`albato-bundles MCP по HTTP: http://${host}:${port}/mcp, стенд ${baseUrl}`);
});

const stop = async () => {
    clearInterval(timer);
    await closeAll();
    listener.close(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
