/**
 * Сборка MCP-сервера без транспорта — общая для MCP билдера и связок.
 *
 * Сервер знает про токены (несколько аккаунтов из .env или один из Bearer), про
 * elicitation (согласие человека мимо модели) и про то, как превратить ответ тула в
 * сообщение MCP. Что за тулы — решает вызывающий: makeToolset(tokenName, ctx) отдаёт
 * {definitions, handlers} на один аккаунт.
 *
 * Ответ обработчика: {ok: true, data} или {ok: false, errors: [...]}.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
    CallToolRequestSchema,
    GetPromptRequestSchema,
    ListPromptsRequestSchema,
    ListResourcesRequestSchema,
    ListToolsRequestSchema,
    ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { DEFAULT_TOKEN } from './access.mjs';

/** Сколько ждать ответа человека в окне хоста: по умолчанию SDK ждёт минуту. */
const ELICIT_TIMEOUT_MS = 10 * 60 * 1000;

/** Вызов тула, внутри которого работает обработчик: elicitation должна знать свой запрос. */
const currentCall = new AsyncLocalStorage();

/**
 * tokens — { имя: {token, baseUrl} };
 * makeClient({token, baseUrl}) — HTTP-клиент аккаунта;
 * makeToolset(name, {client, tokenName, elicit}) — {definitions, handlers};
 * resources — [{uri, name, description, mimeType, read: () => text}];
 * prompts — {list: () => [...], get: (name, args) => {...}} или null.
 */
export const createMcpServer = ({
    info,
    instructions = '',
    tokens,
    makeClient,
    makeToolset,
    resources = [],
    prompts = null,
}) => {
    const names = Object.keys(tokens);
    if (!names.length) throw new Error('createMcpServer: нужен хотя бы один токен');

    const primary = names.includes(DEFAULT_TOKEN) ? DEFAULT_TOKEN : names[0];

    // Имена токенов — один раз в инструкциях, а не enum в каждой схеме.
    const fullInstructions = names.length > 1
        ? `${instructions}\n\nТокены (параметр token любого тула): ${names.join(', ')}; по умолчанию ${primary}.`
        : instructions;

    const capabilities = { tools: {}, ...(resources.length ? { resources: {} } : {}), ...(prompts ? { prompts: {} } : {}) };
    const server = new Server(info, { capabilities, instructions: fullInstructions });

    /**
     * Согласие человека. null — хост не умеет elicitation, тул тогда идёт по confirmed.
     * Привязано к вызову тула (relatedRequestId), иначе по HTTP запрос может потеряться.
     */
    const elicit = async ({ message, title = 'Подтвердить' }) => {
        if (!server.getClientCapabilities()?.elicitation) return null;

        const answer = await server.elicitInput({
            message,
            requestedSchema: {
                type: 'object',
                properties: { confirm: { type: 'boolean', title } },
                required: ['confirm'],
            },
        }, { relatedRequestId: currentCall.getStore()?.requestId, timeout: ELICIT_TIMEOUT_MS });

        return answer.action === 'accept' && answer.content?.confirm ? 'accept' : 'decline';
    };

    const toolsets = new Map();
    const toolsetFor = (name) => {
        if (!toolsets.has(name))
        {
            const { token, baseUrl } = tokens[name];
            toolsets.set(name, makeToolset(name, { client: makeClient({ baseUrl, token }), tokenName: name, baseUrl, elicit }));
        }
        return toolsets.get(name);
    };

    // Параметр token — только когда токенов больше одного.
    const definitions = toolsetFor(primary).definitions.map((tool) => (names.length > 1
        ? {
            ...tool,
            inputSchema: {
                ...tool.inputSchema,
                properties: {
                    ...tool.inputSchema.properties,
                    token: { type: 'string', description: `Токен из .env (аккаунт), по умолчанию ${primary}` },
                },
            },
        }
        : tool));

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: definitions }));

    server.setRequestHandler(CallToolRequestSchema, async (req, extra) => currentCall.run(extra, async () => {
        const { token: wanted, ...args } = req.params.arguments ?? {};
        const name = wanted === undefined ? primary : String(wanted).toLowerCase();

        if (!tokens[name])
        {
            return { isError: true, content: [{ type: 'text', text: `нет токена «${name}». Есть: ${names.join(', ')}` }] };
        }

        const handler = toolsetFor(name).handlers[req.params.name];
        if (!handler)
        {
            return { isError: true, content: [{ type: 'text', text: `неизвестный тул: ${req.params.name}` }] };
        }

        let result;
        try
        {
            result = await handler(args);
        }
        catch (err)
        {
            result = { ok: false, errors: [`исключение в туле: ${err.message}`] };
        }

        return toToolResult(result);
    }));

    if (prompts)
    {
        server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: prompts.list() }));
        server.setRequestHandler(GetPromptRequestSchema, async (req) => prompts.get(req.params.name, req.params.arguments ?? {}));
    }

    if (resources.length)
    {
        server.setRequestHandler(ListResourcesRequestSchema, async () => ({
            resources: resources.map(({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType })),
        }));

        server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
            const resource = resources.find((r) => r.uri === req.params.uri);
            if (!resource) throw new Error(`нет ресурса ${req.params.uri}`);

            return { contents: [{ uri: resource.uri, mimeType: resource.mimeType, text: await resource.read() }] };
        });
    }

    return { server, definitions, names, primary, toolsetFor };
};

/** Ответ обработчика → результат тула MCP. Без отступов: ответ читает модель. */
export const toToolResult = (result) => {
    if (!result?.ok)
    {
        const errors = (result?.errors ?? ['неизвестная ошибка'])
            .map((e) => (typeof e === 'string' ? e : JSON.stringify(e)))
            .join('\n');

        return { isError: true, content: [{ type: 'text', text: errors }] };
    }

    return { content: [{ type: 'text', text: JSON.stringify(result.data) }] };
};
