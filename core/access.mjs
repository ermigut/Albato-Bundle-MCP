/**
 * Токены из .env: ALBATO_TOKEN — основной, и сколько угодно именованных ALBATO_TOKEN_<ИМЯ>
 * — по одному на аккаунт. Каждый токен видит только свой аккаунт, поэтому отдельного
 * запрета записи нет: чужих приложений токену просто не видно.
 *
 * Сами токены не попадают ни в ответы тулов, ни в журнал — только имя.
 */

export const DEFAULT_TOKEN = 'default';

// Имя после ALBATO_TOKEN_ пишут как угодно: ALBATO_TOKEN_PARTNER и ALBATO_TOKEN_partner — одно и то же.
const TOKEN_VAR = /^ALBATO_TOKEN_([A-Za-z0-9_]+)$/;

/** Токены из окружения: { default: {token, baseUrl}, second: {...} }. */
export const tokensFrom = (env = process.env) => {
    const tokens = {};
    const defaultBase = env.ALBATO_BASE_URL ?? 'https://api.albato.ru';

    if (env.ALBATO_TOKEN) tokens[DEFAULT_TOKEN] = { token: env.ALBATO_TOKEN, baseUrl: defaultBase };

    for (const [key, value] of Object.entries(env))
    {
        const match = TOKEN_VAR.exec(key);
        if (!match || !value) continue;

        const name = match[1].toLowerCase();
        tokens[name] = { token: value, baseUrl: env[`ALBATO_BASE_URL_${match[1]}`] ?? defaultBase };
    }

    return tokens;
};
