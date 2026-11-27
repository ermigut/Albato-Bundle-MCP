/**
 * Состояние сервера, которое переживает один вызов, — общее для MCP билдера и связок.
 *
 * - Журнал записей (аудит) — JSON Lines рядом с сервером: кто, что и когда менял.
 *   Токенов в нём нет — только имя токена из .env.
 * - Лог сессии — в памяти процесса: что этот сервер записал сейчас. По нему MCP связок
 *   понимает, какие связки «свои» (созданы агентом в этой сессии).
 * - Полка с временем жизни — для короткоживущего: прогоны, планы, ожидания.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Сколько живёт короткоживущее. */
export const TTL_MS = 30 * 60 * 1000;

/** Ключи, значения которых в журнал не попадают никогда. */
const SECRET_KEY = /token|secret|password|passwd|authorization|api[_-]?key|access[_-]?key|private/i;

/** Копия без секретов: журнал читают люди, токены в нём не нужны. */
export const redact = (value, depth = 0) => {
    if (depth > 8 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));

    return Object.fromEntries(Object.entries(value).map(([k, v]) =>
        [k, SECRET_KEY.test(k) && v !== null && typeof v !== 'object' ? '***' : redact(v, depth + 1)]));
};

export const createAudit = (path) => ({
    write: (entry) => {
        if (!path) return;
        mkdirSync(dirname(path), { recursive: true });
        appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...redact(entry) })}\n`);
    },
});

/** Записи этой сессии: {kind, id, ...}. Порядковый номер, а не время. */
export const createSessionLog = () => {
    const writes = [];
    let seq = 0;

    return {
        record: (entry) => { seq += 1; writes.push({ at: Date.now(), ...entry, seq }); },
        mark: () => seq,
        /** id сущностей вида kind, тронутых в сессии. */
        touched: (kind) => new Set(writes.filter((w) => w.kind === kind && w.id !== undefined)
            .map((w) => String(w.id))),
        size: () => writes.length,
    };
};

/** Хранилище с временем жизни. */
export const createShelf = (prefix, { ttl = TTL_MS, now = () => Date.now() } = {}) => {
    const items = new Map();
    let counter = 0;

    const sweep = () => {
        for (const [id, item] of items) if (item.expiresAt < now()) items.delete(id);
    };

    return {
        put: (value) => {
            sweep();
            counter += 1;
            const id = `${prefix}_${now().toString(36)}${counter.toString(36)}`;
            items.set(id, { ...value, id, expiresAt: now() + ttl });
            return items.get(id);
        },
        get: (id) => {
            sweep();
            return items.get(id) ?? null;
        },
        values: () => {
            sweep();
            return [...items.values()];
        },
    };
};

export const stateDir = (base, env = process.env) => env.ALBATO_STATE_DIR ?? join(base, '.state');
