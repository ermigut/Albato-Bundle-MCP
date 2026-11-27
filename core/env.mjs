/**
 * Чтение mcp/.env.
 *
 * Файл заводят руками, и на Windows его пишут в синтаксисе PowerShell —
 * `$env:ALBATO_TOKEN="..."`, — а на посиксе в обычном `KEY=value`. Понимаем оба:
 * человек не должен угадывать, какой из них правильный.
 *
 * Уже заданное в окружении не трогаем: конфиг MCP-клиента и `export` в консоли
 * главнее файла, иначе невозможно временно переключить стенд.
 */

import { readFileSync } from 'node:fs';

const LINE = /^\s*(?:export\s+)?(?:\$env:)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;

/** Разбирает текст .env в объект. Комментарии и мусорные строки молча пропускаются. */
export const parseEnv = (text) => {
    const out = {};

    for (const line of text.split(/\r?\n/))
    {
        if (!line.trim() || line.trim().startsWith('#')) continue;

        const match = LINE.exec(line);
        if (!match) continue;

        const [, name, raw] = match;
        const quoted = /^(["'])(.*)\1$/s.exec(raw);
        out[name] = quoted ? quoted[2] : raw;
    }

    return out;
};

/**
 * Подмешивает .env в process.env. Возвращает имена применённых переменных —
 * по ним видно, откуда сервер взял токен, когда что-то не сходится.
 */
export const loadEnvFile = (path, env = process.env) => {
    let text;
    try
    {
        text = readFileSync(path, 'utf8');
    }
    catch
    {
        return [];
    }

    const applied = [];
    for (const [name, value] of Object.entries(parseEnv(text)))
    {
        if (env[name] !== undefined && env[name] !== '') continue;

        env[name] = value;
        applied.push(name);
    }

    return applied;
};
