/**
 * HTTP-клиент API Albato — общий для MCP билдера и MCP связок.
 *
 * Что здесь есть и почему:
 *  - ответы API завёрнуты в {success, data, errors}; сторона errors нужна модели дословно;
 *  - списки отдаются страницами и молча обрезаются — callAll выкачивает всё;
 *  - запросов в полёте не больше MAX_IN_FLIGHT на клиента;
 *  - контекст запроса (воркспейс, спейс) — не забота ядра: наследник переопределяет
 *    contextFor(req) и возвращает заголовки. Ядро только ставит их и не держит место в
 *    очереди, пока контекст ищется (поиск сам ходит в API).
 *
 * Глаголы у API бывают нестандартные (TEST, COPY, RESTORE) — ничего здесь не предполагает
 * стандартный набор.
 */

/** Страниц по 50 — верхний предел, который принимает API. */
export const PER_PAGE = 50;

/** С expand страницы мельче: бэк собирает связи медленно, мелкие страницы идут разом. */
export const PER_PAGE_EXPANDED = 10;

/** Запросов в полёте на клиента. */
const MAX_IN_FLIGHT = 8;

export const readPagination = (headers) => {
    const num = (name) => {
        const value = Number(headers.get(name));
        return Number.isFinite(value) && value > 0 ? value : null;
    };

    return {
        page: num('x-pagination-current-page'),
        pageCount: num('x-pagination-page-count'),
        perPage: num('x-pagination-per-page'),
        total: num('x-pagination-total-count'),
    };
};

/** Плоский query: вложенные объекты — в нотацию PHP, filter[title][like]=… */
export const flattenQuery = (query, prefix = '', out = []) => {
    for (const [key, value] of Object.entries(query ?? {}))
    {
        if (value === undefined || value === null) continue;

        const name = prefix ? `${prefix}[${key}]` : key;
        if (Array.isArray(value))
        {
            value.forEach((item, i) => {
                if (item !== null && typeof item === 'object') flattenQuery(item, `${name}[${i}]`, out);
                else out.push([`${name}[]`, String(item)]);
            });
        }
        else if (typeof value === 'object') flattenQuery(value, name, out);
        else out.push([name, String(value)]);
    }

    return out;
};

export class AlbatoClient
{
    constructor({ baseUrl, token, fetchImpl = globalThis.fetch, timeoutMs = 30_000 })
    {
        if (!baseUrl) throw new Error('AlbatoClient: baseUrl обязателен');
        if (!token) throw new Error('AlbatoClient: token обязателен');

        this.baseUrl = baseUrl.replace(/\/+$/, '');
        this.token = token;
        this.fetchImpl = fetchImpl;
        this.timeoutMs = timeoutMs;
        this.inFlight = 0;
        this.waiting = [];
    }

    /**
     * Заголовки контекста запроса. Ядро контекста не знает — {} по умолчанию; наследник
     * выбирает воркспейс/спейс. req.headers, если заданы, главнее.
     */
    // eslint-disable-next-line class-methods-use-this, no-unused-vars
    async contextFor(req)
    {
        return {};
    }

    /** Очередь к API: не больше MAX_IN_FLIGHT запросов разом, остальные ждут. */
    async slot(run)
    {
        if (this.inFlight >= MAX_IN_FLIGHT) await new Promise((resolve) => this.waiting.push(resolve));
        else this.inFlight += 1;

        try { return await run(); }
        finally
        {
            const next = this.waiting.shift();
            if (next) next();
            else this.inFlight -= 1;
        }
    }

    /** Подставляет :params в шаблон пути. */
    static resolvePath(template, params = {})
    {
        return template.replace(/:(\w+)/g, (_, name) => {
            const value = params[name];
            if (value === undefined || value === null)
            {
                throw new Error(`не задан параметр пути :${name} для ${template}`);
            }
            return encodeURIComponent(String(value));
        });
    }

    /**
     * Список целиком: страницы с первой, остальные разом. maxPages — предохранитель;
     * упёрлись — в ответе truncated.
     */
    async callAll({ query, maxPages = 40, perPage, ...req })
    {
        const size = perPage ?? (query?.expand ? PER_PAGE_EXPANDED : PER_PAGE);
        const page = (n) => this.call({ ...req, query: { ...query, page: n, 'per-page': size } });

        const first = await page(1);
        if (!first.ok) return first;
        if (!Array.isArray(first.data)) return first;

        const pageCount = first.pagination?.pageCount ?? 1;
        const rest = await Promise.all(Array.from({ length: Math.max(0, Math.min(pageCount, maxPages) - 1) },
            (_, i) => page(i + 2)));

        const failed = rest.find((res) => !res.ok);
        if (failed) return failed;

        return {
            ok: true,
            status: 200,
            data: [first, ...rest].flatMap((res) => (Array.isArray(res.data) ? res.data : [])),
            pagination: { ...first.pagination, page: null },
            ...(pageCount > maxPages ? { truncated: { pageCount, maxPages } } : {}),
        };
    }

    /** Контекст выбирается до очереди: его поиск сам ходит в API и места в ней не держит. */
    async call(req)
    {
        const context = await this.contextFor(req);
        return this.slot(() => this.send({ ...req, headers: { ...context, ...req.headers } }));
    }

    async send({ verb, path, params, body, query, headers = {} })
    {
        const url = new URL(this.baseUrl + AlbatoClient.resolvePath(path, params));
        for (const [k, v] of flattenQuery(query)) url.searchParams.append(k, v);

        const method = verb.includes('/') ? 'PATCH' : verb;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);

        const clean = Object.fromEntries(Object.entries(headers)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => [k, String(v)]));

        try
        {
            const res = await this.fetchImpl(url.toString(), {
                method,
                headers: {
                    Authorization: `Bearer ${this.token}`,
                    Accept: 'application/json',
                    ...clean,
                    ...(body ? { 'Content-Type': 'application/json' } : {}),
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
                signal: controller.signal,
            });

            const text = await res.text();
            let parsed = null;
            try { parsed = text ? JSON.parse(text) : null; } catch { /* оставим сырым */ }

            if (!res.ok || parsed?.success === false)
            {
                return {
                    ok: false,
                    status: res.status,
                    errors: normalizeErrors(parsed?.errors ?? parsed?.message ?? text.slice(0, 2000)),
                    raw: parsed ?? text,
                };
            }

            return {
                ok: true,
                status: res.status,
                data: parsed && typeof parsed === 'object' && 'data' in parsed ? parsed.data : parsed,
                pagination: readPagination(res.headers),
            };
        }
        catch (err)
        {
            const reason = err.name === 'AbortError' ? `таймаут ${this.timeoutMs} мс` : err.message;
            return { ok: false, status: 0, errors: [`сетевая ошибка: ${reason}`] };
        }
        finally
        {
            clearTimeout(timer);
        }
    }
}

/** Ошибки API бывают строкой, массивом, объектом поле → [сообщения]. Приводим к массиву. */
export const normalizeErrors = (errors) => {
    if (errors === null || errors === undefined || errors === '') return ['пустой ответ с ошибкой'];
    // Ошибки валидации бэк отдаёт [{field, message}] (HTTP 400), исключения — строками.
    if (Array.isArray(errors))
    {
        return errors.map((e) => (typeof e === 'string' ? e
            : e && typeof e === 'object' && 'message' in e ? (e.field ? `${e.field}: ${e.message}` : String(e.message))
                : JSON.stringify(e)));
    }
    if (typeof errors === 'object')
    {
        return Object.entries(errors).map(([field, msg]) =>
            `${field}: ${Array.isArray(msg) ? msg.join('; ') : typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
    }

    return [String(errors)];
};
