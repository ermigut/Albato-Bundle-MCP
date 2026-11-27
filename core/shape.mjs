/**
 * Маленькие ответы — общие помощники для MCP билдера и связок.
 *
 * - pick: проекция по путям ("steps.app", "fields.name") — модель берёт только нужное;
 * - trim: длинные строки и большие массивы режутся с пометкой, сколько было, — чтобы
 *   модель знала, что видит не всё, и не делала вывод по обрезку;
 * - mask: секреты в сырых логах (заголовки, тела, query) не уходят в контекст.
 */

/** Проекция по путям: {id} оставляется всегда, массивы проецируются поэлементно. */
export const selectPaths = (item, paths) => {
    const tree = {};

    for (const path of paths)
    {
        let node = tree;
        const parts = String(path).split('.').filter(Boolean);

        parts.forEach((part, i) => {
            if (i === parts.length - 1) node[part] = true;
            else if (node[part] === true) return;
            else node = node[part] ??= {};
        });
    }

    const cut = (value, node) => {
        if (Array.isArray(value)) return value.map((entry) => cut(entry, node));
        if (!value || typeof value !== 'object') return value;

        const out = 'id' in value ? { id: value.id } : {};
        for (const [key, sub] of Object.entries(node))
        {
            if (key in value) out[key] = sub === true ? value[key] : cut(value[key], sub);
        }
        return out;
    };

    return cut(item, tree);
};

/** pick, если задан, иначе как есть. */
export const applyPick = (item, pick) => (Array.isArray(pick) && pick.length ? selectPaths(item, pick) : item);

/**
 * Обрезка: строки длиннее maxString — начало и пометка «обрезано, N симв.»; массивы длиннее
 * maxItems — первые элементы и {"…": "ещё N"}. Глубже maxDepth — пометка вместо содержимого.
 */
export const trim = (value, { maxString = 300, maxItems = 20, maxDepth = 8 } = {}, depth = 0) => {
    if (typeof value === 'string')
    {
        return value.length > maxString ? `${value.slice(0, maxString)}… [обрезано, ${value.length} симв.]` : value;
    }
    if (value === null || typeof value !== 'object') return value;
    if (depth >= maxDepth) return Array.isArray(value) ? `[массив: ${value.length}]` : '{…}';

    const opts = { maxString, maxItems, maxDepth };
    if (Array.isArray(value))
    {
        const head = value.slice(0, maxItems).map((v) => trim(v, opts, depth + 1));
        return value.length > maxItems ? [...head, { '…': `ещё ${value.length - maxItems}` }] : head;
    }

    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trim(v, opts, depth + 1)]));
};

const SECRET_NAME = /(authorization|token|secret|password|passwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|signature|cookie|session|bearer|x-api-key)/i;
const MASK = '***';

/** "Authorization: Bearer abc" → "Authorization: ***". */
export const maskHeaderLine = (line) => {
    const match = /^([^:]+):\s*(.*)$/.exec(String(line));
    if (!match) return line;
    return SECRET_NAME.test(match[1]) ? `${match[1]}: ${MASK}` : line;
};

/** Секреты в query строки URL. */
export const maskUrl = (url) => String(url ?? '').replace(/([?&])([^=&#]+)=([^&#]*)/g,
    (all, sep, name) => (SECRET_NAME.test(decodeURIComponent(name)) ? `${sep}${name}=${MASK}` : all));

/** Секреты в теле: JSON — по ключам, форма — по именам, иначе — по шаблону key=value. */
export const maskBody = (body) => {
    if (body === null || body === undefined || body === '') return body;

    const walk = (value) => {
        if (Array.isArray(value)) return value.map(walk);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.entries(value).map(([k, v]) =>
            [k, SECRET_NAME.test(k) && (typeof v !== 'object' || v === null) ? MASK : walk(v)]));
    };

    if (typeof body === 'object') return walk(body);

    const text = String(body);
    try
    {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') return JSON.stringify(walk(parsed));
    }
    catch { /* не JSON */ }

    return text
        .replace(/([?&]|^)([^=&\s]+)=([^&\s]*)/g, (all, sep, name) => (SECRET_NAME.test(name) ? `${sep}${name}=${MASK}` : all))
        .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${MASK}`);
};
