/**
 * Удалённый режим: MCP по Streamable HTTP, сервер от имени того, чей токен пришёл.
 * Общий для MCP билдера и связок — что за сервер, решает openServer.
 *
 * Токен Albato приходит в Authorization: Bearer. Пользователя по нему узнаём через
 * /user/profile: тот же вызов отвечает 401 на протухший или чужой токен. Ответ кэшируется
 * ненадолго.
 *
 * MCP-сессия — своя на каждое подключение: свой сервер (elicitation уходит через него) и
 * своё состояние. Чужую сессию не видно — 404, как несуществующую.
 */

import { createHash, randomUUID } from 'node:crypto';

import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { hostHeaderValidation, localhostHostValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { AlbatoClient } from './client.mjs';
import { TTL_MS } from './state.mjs';

const IDENTITY_TTL_MS = 5 * 60 * 1000;
const BODY_LIMIT = '4mb';
const LOCALHOST = ['127.0.0.1', 'localhost', '::1'];

const fingerprint = (token) => createHash('sha256').update(token).digest('hex');

/** Опознание по токену через API: {userId} или null, если токен не принят. */
export const identifyByProfile = ({ baseUrl, makeClient = (account) => new AlbatoClient(account) }) =>
    async (token) => {
        const res = await makeClient({ baseUrl, token }).call({ verb: 'GET', path: '/user/profile' });
        const userId = res.ok ? res.data?.userId : undefined;

        return userId === undefined || userId === null ? null : { userId: String(userId) };
    };

const rpcError = (res, status, message, headers = {}) => {
    res.status(status).set(headers).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
};

/**
 * openServer({tokens, identity}) → { server } — MCP-сервер на одну сессию.
 * identify(token) → {userId} | null — опознание; в тестах подменяется.
 */
export const createRemoteApp = ({
    baseUrl,
    openServer,
    identify = identifyByProfile({ baseUrl }),
    host = '127.0.0.1',
    allowedHosts,
    sessionTtl = TTL_MS,
    now = () => Date.now(),
    log = console.error,
}) => {
    const app = express();
    app.use(express.json({ limit: BODY_LIMIT }));

    if (allowedHosts?.length) app.use(hostHeaderValidation(allowedHosts));
    else if (LOCALHOST.includes(host)) app.use(localhostHostValidation());

    const sessions = new Map();
    const identities = new Map();

    const whoIs = async (token) => {
        const key = fingerprint(token);
        const cached = identities.get(key);
        if (cached && cached.until > now()) return cached.identity;

        const identity = await identify(token);
        if (identity) identities.set(key, { identity, until: now() + IDENTITY_TTL_MS });
        else identities.delete(key);

        return identity;
    };

    const open = async (token, identity) => {
        const tokens = { [`user-${identity.userId}`]: { token, baseUrl } };
        const { server } = openServer({ tokens, identity });

        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id) => {
                sessions.set(id, { transport, server, userId: identity.userId, lastSeen: now() });
                log(`сессия ${id.slice(0, 8)} открыта: пользователь ${identity.userId}`);
            },
        });

        transport.onclose = () => {
            if (transport.sessionId && sessions.delete(transport.sessionId))
            {
                log(`сессия ${transport.sessionId.slice(0, 8)} закрыта`);
            }
        };

        await server.connect(transport);
        return transport;
    };

    app.all('/mcp', async (req, res) => {
        const [scheme, token] = String(req.headers.authorization ?? '').split(' ');

        if (scheme?.toLowerCase() !== 'bearer' || !token)
        {
            rpcError(res, 401, 'нужен токен Albato в заголовке Authorization: Bearer <токен>',
                { 'WWW-Authenticate': 'Bearer' });
            return;
        }

        let identity;
        try
        {
            identity = await whoIs(token);
        }
        catch (err)
        {
            rpcError(res, 502, `не удалось проверить токен в API Albato: ${err.message}`);
            return;
        }

        if (!identity)
        {
            rpcError(res, 401, 'токен не принят API Albato: протух или с другого стенда',
                { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
            return;
        }

        const sessionId = req.headers['mcp-session-id'];

        try
        {
            if (sessionId)
            {
                const session = sessions.get(sessionId);
                if (!session || session.userId !== identity.userId)
                {
                    rpcError(res, 404, 'сессия не найдена: начни новую');
                    return;
                }

                session.lastSeen = now();
                await session.transport.handleRequest(req, res, req.body);
                return;
            }

            if (req.method !== 'POST' || !isInitializeRequest(req.body))
            {
                rpcError(res, 400, 'нет заголовка Mcp-Session-Id: сначала initialize');
                return;
            }

            const transport = await open(token, identity);
            await transport.handleRequest(req, res, req.body);
        }
        catch (err)
        {
            log(`ошибка обработки запроса MCP: ${err.message}`);
            if (!res.headersSent) rpcError(res, 500, 'внутренняя ошибка сервера');
        }
    });

    app.get('/health', (req, res) => {
        res.json({ ok: true, sessions: sessions.size });
    });

    const sweep = async () => {
        const stale = [...sessions.values()].filter((s) => now() - s.lastSeen > sessionTtl);
        await Promise.all(stale.map((s) => s.transport.close()));
        return stale.length;
    };

    const closeAll = () => Promise.all([...sessions.values()].map((s) => s.transport.close()));

    return { app, sessions, sweep, closeAll };
};

/** Проверка хоста при запуске: внешний адрес без списка хостов открыт для DNS rebinding. */
export const httpSettings = (env = process.env) => {
    const host = env.MCP_HTTP_HOST ?? '127.0.0.1';
    const port = Number(env.MCP_HTTP_PORT ?? 8787);
    const allowedHosts = env.MCP_ALLOWED_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean);
    const unsafe = !LOCALHOST.includes(host) && !allowedHosts?.length;

    return { host, port, allowedHosts, unsafe };
};
