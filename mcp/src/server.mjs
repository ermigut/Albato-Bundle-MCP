#!/usr/bin/env node
/**
 * stdio MCP-сервер над API связок Albato.
 *
 * Config via env (или mcp/.env):
 *   ALBATO_BASE_URL        default https://api.albato.ru (песочница — https://api-test.albato.ru)
 *   ALBATO_TOKEN           JWT / personal token
 *   ALBATO_TOKEN_<ИМЯ>     токены других аккаунтов; у тулов появляется параметр token
 *   ALBATO_BASE_URL_<ИМЯ>  стенд такого токена, если не общий
 *   ALBATO_STATE_DIR       журнал записей (default mcp/.state)
 *   ALBATO_EXPORT_DIR      куда писать экспорт журнала (default mcp/.state/exports)
 */

import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { loadEnvFile } from '@albato/mcp-core/env';
import { tokensFrom } from '@albato/mcp-core/access';
import { createAudit, createSessionLog, stateDir } from '@albato/mcp-core/state';

import { createBundleServer } from './app.mjs';

const here = dirname(fileURLToPath(import.meta.url));

loadEnvFile(resolve(here, '../.env'));

const tokens = tokensFrom();
if (!Object.keys(tokens).length)
{
    console.error(
        'ALBATO_TOKEN не задан. Положи его в mcp/.env строкой ALBATO_TOKEN=<токен> ' +
        'либо задай в env MCP-клиента. В код и в репозиторий — не класть.',
    );
    process.exit(1);
}

const dir = stateDir(resolve(here, '..'));
const state = { audit: createAudit(join(dir, 'audit.jsonl')), session: createSessionLog() };

// Экспорт журнала — файлом рядом с сервером (в удалённом режиме файлов нет — строки идут в ответе).
const exportDir = process.env.ALBATO_EXPORT_DIR ?? join(dir, 'exports');

const { server, definitions, names } = createBundleServer({ tokens, state, exportDir });

console.error(`albato-bundles MCP: ${definitions.length} тулов, токены: ${names.join(', ')}`);

await server.connect(new StdioServerTransport());
