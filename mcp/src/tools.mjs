/**
 * Тулы MCP связок: мало тулов, пачки, маленькие ответы.
 *
 * Описания всех тулов уезжают в контекст на каждом запросе, поэтому однотипное — один тул
 * с параметром: 9 тулов на всё чтение. Справка (статусы, теги, лимиты) — тулом describe,
 * а не абзацами в каждом описании.
 *
 * Принципы ответов:
 *  - компактно по умолчанию, pick — только нужные поля, expand — глубже;
 *  - длинные строки и массивы режутся с пометкой (core/shape trim);
 *  - пачки на чтение — параллельно, ошибка одного элемента не валит остальные;
 *  - контекст (воркспейс/спейс) — client.scopeFor: по связке находится сам.
 *
 * Модуль чистый: без MCP SDK и состояния процесса, тестируется оффлайн.
 */

import { applyPick, maskBody, maskHeaderLine, maskUrl, trim } from '@albato/mcp-core/shape';

import { createAppChoices, createCatalog } from './catalog.mjs';
import { HISTORY_DAYS, clampPeriod } from './period.mjs';
import {
    bundleBrief, eventBrief, historicBrief, omit, periodLabel, sampleBrief, shorten, stepDetail, stepTree,
    summarizeRuns, validationOf, wizardBody, wizardBrief, wizardQuery,
} from './projections.mjs';
import { describeTopic, TOPICS } from './describe.mjs';
import { createActionTools } from './actions.mjs';
import { createBuildTools } from './build.mjs';
import { createMappingTools } from './mapping.mjs';
import { CONNECTION_ACTIONS, createConnectionHandlers } from './connections.mjs';
import { createTestingTools } from './testing.mjs';
import { EXPORT_COLUMNS, createHistoryTools } from './history.mjs';
import { LOOKUP_MAX_VALUES, LOOKUP_MODES, createLookup } from './lookup.mjs';
import { createOptionTools } from './options.mjs';
import { createBillingTools } from './billing.mjs';
import { LINKED_TOOLS, withBundleLinks } from './links.mjs';

const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });
const numList = (description) => ({ type: 'array', items: { type: 'number' }, description });
const strList = (description) => ({ type: 'array', items: { type: 'string' }, description });

const SPACE = { spaceId: num('ID спейса — только если спейсов несколько и связки в запросе нет (list_workspaces)') };
const PICK = { pick: strList('Только эти поля ответа, пути через точку: ["id","title","apps"]') };

/** Пачка чтений get_steps — сколько за вызов. */
export const MAX_STEPS = 50;
/** Приложений за вызов в search_catalog с appIds. */
const MAX_APPS = 10;
const PER_PAGE_MAX = 50;
/** Журнал: бэк клампит per-page к 10..1000. */
const EVENTS_PER_PAGE_MIN = 10;
const EVENTS_PER_PAGE_MAX = 100;
/** Отчёт по ошибкам: сколько событий максимум листает сервер. */
const REPORT_PAGE = 500;
const REPORT_MAX_PAGES = 6;

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });

/** Ошибка API → понятный текст: права, спейс, воркспейс. */
export const explain = (res, { what = 'запрос', scope = null } = {}) => {
    const text = (res.errors ?? []).join('; ');
    const where = scope?.spaceId ? ` в спейсе ${scope.spaceId}` : '';

    if (res.status === 403) return fail(`нет прав${where}: ${what} не разрешён этому пользователю (${text})`);
    if (/Invalid Space ID/i.test(text)) return fail(`спейс не выбран или недоступен${where}: передай spaceId (список — list_workspaces). Ответ API: ${text}`);
    if (/Invalid Workspace/i.test(text)) return fail(`воркспейс не выбран или недоступен: ${text}`);
    if (res.status === 401) return fail(`токен не принят API (401): протух или с другого стенда. ${text}`);

    // Временный сбой: клиент уже повторил запрос — пусть модель не ищет причину в данных.
    const transient = res.status === 429 || res.status === 0 || res.status >= 500;
    const tries = res.attempts > 1 ? `, попыток: ${res.attempts}` : '';
    if (transient) return fail(`${what}: временный сбой API (HTTP ${res.status}${tries}) — повтори позже или реже. ${text}`);
    return fail(`${what}: HTTP ${res.status} — ${text}`);
};

const pageInfo = (res, page, perPage) => ({
    page: res.pagination?.page ?? page,
    // Некоторые списки (/bundle/events) per-page клампят — размер берём из ответа.
    perPage: res.pagination?.perPage ?? perPage,
    pageCount: res.pagination?.pageCount ?? null,
    total: res.pagination?.total ?? (Array.isArray(res.data) ? res.data.length : null),
});

const ids = (value) => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
    .map(Number).filter(Number.isFinite);

const clampInt = (value, min, max, fallback) => Math.min(Math.max(min, Number(value) || fallback), max);

const has = (list, name) => Array.isArray(list) && list.includes(name);

export const createTools = ({ client, state = null, tokenName = 'default', elicit = null, baseUrl = client?.baseUrl ?? 'https://api.albato.ru', sleep, exportDir = null }) => {
    const catalog = createCatalog(client);
    const appChoices = createAppChoices(state);

    const scopeOr = async (args) => {
        const scope = await client.scopeFor(args);
        return scope.ok ? { scope } : { error: fail(...scope.errors) };
    };

    const appTitle = (partnerId) => catalog.partner(partnerId)?.title ?? null;
    const stepTitle = (step) => catalog.triggerAction(step.triggerActionId)?.name ?? null;
    const names = { appTitle, stepTitle };

    // Списки и кастом-поля шага: варианты — get_steps options, создание и обновление — step_options.
    const options = createOptionTools({ client, state, tokenName, elicit, scopeOr, explain });

    // Перезапуск упавших запусков и экспорт журнала.
    const history = createHistoryTools({ client, state, tokenName, elicit, scopeOr, explain, exportDir });
    const lookup = createLookup({ client, scopeOr, explain, exportDir });

    // Раздел «Финансы»: тариф, тарифы, счета, оплаты, подбор тарифа — только чтение.
    const billing = createBillingTools({ client, explain, appTitle, baseUrl, warm: (partnerIds) => catalog.warm({ partnerIds }) });

    // Ссылки на подключение и визард на запись — внутри credentials.
    const connections = createConnectionHandlers({
        client, state, tokenName, baseUrl, scopeOr, explain, wizardBrief,
        own: (bundleId) => Boolean(state?.session?.touched?.('bundle')?.has(String(bundleId))),
    });

    /** Шаги связки целиком, с полями и валидацией — одним списком /bundle/data. */
    const bundleSteps = (bundleId, scope) => client.callAll({
        verb: 'GET',
        path: '/bundle/data',
        query: { filter: { bundleId }, expand: 'triggerAction.validation' },
        scope,
    });

    /* ───────────────────────── определения ───────────────────────── */

    const definitions = [
        {
            name: 'list_workspaces',
            description:
                'Воркспейсы и спейсы аккаунта — где живут связки; rawLogs — включены ли сырые логи шагов. ' +
                'Спейсов несколько — тулам без bundleId нужен spaceId отсюда.',
            inputSchema: { type: 'object', properties: { refresh: bool('Перечитать, а не взять из кэша') } },
        },
        {
            name: 'get_bundles',
            description:
                'Связки: список с фильтрами и пагинацией или пачка по ids. Компактно: id, название, статус, ' +
                'приложения шагов, дата изменения. Удалённые не показываются. Без spaceId при нескольких ' +
                'спейсах — со всех, с пометкой spaceId. Коды статусов — describe {topic: "statuses"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    ...SPACE,
                    ids: numList('Только эти связки'),
                    query: str('Часть названия'),
                    status: numList('Коды статусов, любой из'),
                    groupId: num('ID группы'),
                    groups: bool('Добавить список групп (папок) спейса'),
                    sort: str('Сортировка: "-dateUpdated" (по умолчанию), "title", "-id"…'),
                    page: num('Страница, с 1'),
                    perPage: num('До 50, по умолчанию 20'),
                    ...PICK,
                },
            },
        },
        {
            name: 'get_bundle_tree',
            description:
                'Карта связки одним вызовом: ветки (с условиями) и шаги по порядку — приложение, ' +
                'триггер/экшен/инструмент, подключение, активность, обработка ошибок; у шага — незаполненные ' +
                'обязательные поля, ошибки валидации, не пройденный визард; checks — что мешает запуску. ' +
                'Поля и значения шагов — get_steps.',
            inputSchema: {
                type: 'object',
                properties: {
                    bundleId: num('ID связки'),
                    checks: bool('Проверка готовности к запуску и визарды шагов (по умолчанию да)'),
                    ...PICK,
                },
                required: ['bundleId'],
            },
        },
        {
            name: 'get_steps',
            description:
                `Пачка шагов (до ${MAX_STEPS}), параллельно; не прочитался один — у него error. По умолчанию — ` +
                'заполненные и обязательные поля со значениями (теги {%<шаг>:<поле>%} — ссылки на поля ' +
                'предыдущих шагов), ответы визарда, ошибки валидации. expand: "allFields" — все поля, ' +
                '"samples" — сэмплы шага, "prevFields" — поля предыдущих шагов с готовыми тегами и примерами ' +
                'значений, "wizard" — визард подключения целиком (шаги, допустимые значения), "options" — варианты ' +
                'полей-списков, что можно создать («+») и наборы кастом-полей; создание — step_options.',
            inputSchema: {
                type: 'object',
                properties: {
                    ids: numList('ID шагов (id из get_bundle_tree)'),
                    bundleId: num('ID связки шагов — нужен, если спейсов несколько'),
                    expand: { type: 'array', items: { type: 'string', enum: ['allFields', 'samples', 'prevFields', 'wizard', 'options'] } },
                    ...PICK,
                },
                required: ['ids'],
            },
        },
        {
            name: 'search_catalog',
            description:
                'Каталог: query/alias — приложения (appId, название, есть ли подключение и вебхук) и ' +
                `подходящие инструменты (фильтр, ветвление Branching, форматтеры…); appIds (до ${MAX_APPS}) — триггеры и ` +
                'экшены этих приложений; instruments: true — все инструменты. triggerActionId или id ' +
                'инструмента — это type шага. Нашлось несколько похожих приложений — спроси человека, какое взять.',
            inputSchema: {
                type: 'object',
                properties: {
                    query: str('Часть названия приложения или инструмента'),
                    alias: str('Псевдоним приложения (shortName), точно'),
                    appIds: numList('Триггеры и экшены этих приложений'),
                    kind: { type: 'string', enum: ['trigger', 'action', 'all'], description: 'Для appIds: что показать (all)' },
                    instruments: bool('Все инструменты'),
                    includeDeprecated: bool('Показать и устаревшие'),
                    page: num('Страница приложений, с 1'),
                    perPage: num('До 50, по умолчанию 20'),
                    ...PICK,
                },
            },
        },
        {
            name: 'credentials',
            description:
                'Подключения. list — подключения (appId сужает); test — живо ли (appId + credentialId); ' +
                'link — ссылка, по которой человек сам подключит приложение (ключи или OAuth, секреты не идут ' +
                'через чат): appId + title, для протухшего — credentialId; link_status / link_cancel — linkId. ' +
                'Визард шага (bundleStepId) или ещё не добавленного триггера/экшена (triggerActionId + credentialId): ' +
                'wizard — шаги и значения, wizard_items — элементы шага index (search), wizard_save — answers ' +
                '{index: значение или подпись}; несколько шагов связки — steps: [{bundleStepId, answers}] одним вызовом ' +
                '(answers верхнего уровня — общие), wizard_refresh, wizard_create_item (item или items — пачка: таблица, листы, ' +
                'воронка — создаются тем же подключением, что у шага; бери это, а не сторонние коннекторы). Подробно — describe {topic: "connections"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'test', 'link', 'link_status', 'link_cancel', 'wizard', 'wizard_items', 'wizard_save', 'wizard_refresh', 'wizard_create_item'] },
                    ...SPACE,
                    appId: num('ID приложения (partnerId)'),
                    credentialId: num('ID подключения'),
                    query: str('list: часть названия подключения'),
                    title: str('link: название нового подключения'),
                    linkId: num('link_status, link_cancel: ID ссылки'),
                    bundleStepId: num('wizard: ID шага связки'),
                    bundleId: num('wizard: ID связки шага'),
                    triggerActionId: num('wizard: ID триггера/экшена, если шага ещё нет'),
                    index: num('wizard_items, wizard_refresh, wizard_create_item: номер шага визарда'),
                    search: str('wizard_items: поиск по элементам'),
                    answers: { type: 'object', description: '{index: значение} — ответы визарда' },
                    item: { type: 'object', description: 'wizard_create_item: поля нового элемента' },
                    items: { type: 'array', items: { type: 'object' }, description: 'wizard_create_item: несколько элементов на шаге index (листы)' },
                    steps: { type: 'array', items: { type: 'object' }, description: 'wizard_save: [{bundleStepId, answers}] — пачка шагов связки (bundleId)' },
                    dryRun: bool('link, wizard_save, wizard_create_item: проверить без записи'),
                    confirmed: bool('wizard_save в чужой связке: человек согласился'),
                },
                required: ['action'],
            },
        },
        {
            name: 'get_logs',
            description:
                'Журнал связок. Без eventStepId — события от новых к старым (запуски с данными/ошибкой, старт, ' +
                'стоп, блокировки); status: 0 всё непустое, 1 с данными, 2 с ошибками, 3 данные или ошибки, ' +
                '4 системные, 5 успешные; withSteps — шаги каждого запуска. eventStepId — шаг запуска с его ' +
                'данными; raw: true — сырой лог шага (что ушло в API приложения и что вернулось, секреты ' +
                'скрыты) — только если в воркспейсе включены сырые логи (list_workspaces → rawLogs). ' +
                `Журнал хранится не дольше ${HISTORY_DAYS} дней: ранний dateFrom обрезается с пояснением.`,
            inputSchema: {
                type: 'object',
                properties: {
                    ...SPACE,
                    bundleId: num('Только эта связка'),
                    groupId: num('Только связки группы'),
                    status: num('Фильтр 0–5'),
                    searchText: str('Поиск по данным, от 3 символов'),
                    dateFrom: str('YYYY-MM-DD, по умолчанию 7 дней назад'),
                    dateTo: str('YYYY-MM-DD, по умолчанию сегодня'),
                    withSteps: bool('Шаги каждого запуска'),
                    eventStepId: num('ID шага запуска (steps[].id из событий)'),
                    version: num('Версия журнала события (1|2), если известна'),
                    raw: bool('С eventStepId: сырой лог запросов'),
                    page: num('Страница, с 1'),
                    perPage: num(`${EVENTS_PER_PAGE_MIN}–${EVENTS_PER_PAGE_MAX}, по умолчанию 20`),
                    ...PICK,
                },
            },
        },
        {
            name: 'logs_report',
            description:
                'Сводки без простыни записей. kind: "runs" — операции, транзакции, ошибки по периодам и топ ' +
                'связок (detail — построчно связка × период); "errors" — ошибки журнала за период, сгруппированные ' +
                'по тексту и по связкам (сервер сам листает журнал); "transactions" — транзакции за текущий ' +
                'расчётный период и 24 часа; "export" — события за период в CSV/JSON (columns, format) для таблиц и графиков; ' +
                '"lookup" — есть ли в журнале значения из списка (ID заказов, телефоны; ' + `до ${LOOKUP_MAX_VALUES}` + ') и дошли ли ' +
                'их запуски до шага stepId успешно: сервер сам выбирает поиск по значению или проход по журналу, повторяет сбои и пишет файлы. Список большой — ' +
                'ответ с jobId: вызывай снова с jobId, пока не done. Для этого не пиши скрипты и не перебирай get_logs.',
            inputSchema: {
                type: 'object',
                properties: {
                    kind: { type: 'string', enum: ['runs', 'errors', 'transactions', 'export', 'lookup'] },
                    ...SPACE,
                    bundleId: num('Только эта связка'),
                    groupId: num('errors: только связки группы'),
                    dateFrom: str('YYYY-MM-DD'),
                    dateTo: str('YYYY-MM-DD'),
                    groupBy: { type: 'string', enum: ['hour', 'day', 'week', 'month'], description: 'runs: шаг агрегации' },
                    detail: bool('runs: построчно'),
                    status: num('export: фильтр журнала 0–5 (2 — с ошибками)'),
                    columns: { type: 'array', items: { type: 'string', enum: EXPORT_COLUMNS }, description: 'export: колонки' },
                    format: { type: 'string', enum: ['csv', 'json'], description: 'export: формат (csv)' },
                    stepId: num('lookup: шаг связки (get_bundle_tree), успех которого проверять'),
                    dataStepId: num('lookup scan: шаг, в данных которого искать значения (по умолчанию первый — триггер)'),
                    targets: {
                        type: 'array',
                        items: { type: 'object', properties: { bundleId: { type: 'number' }, stepId: { type: 'number' }, dataStepId: { type: 'number' } }, required: ['bundleId'] },
                        description: 'lookup: несколько связок разом, у каждой свой шаг',
                    },
                    mode: { type: 'string', enum: LOOKUP_MODES, description: 'lookup: auto (по оценке времени), search — поиск API на значение, scan — проход по журналу' },
                    values: { type: 'array', items: { type: 'string' }, description: 'lookup: значения для поиска, от 3 символов' },
                    valuesFile: str('lookup, локально: файл со значениями, по одному в строке (# — комментарий)'),
                    jobId: str('lookup: продолжить задачу'),
                },
                required: ['kind'],
            },
        },
        {
            name: 'describe',
            description: `Справка по формату и кодам — вместо длинных описаний в каждом туле. topic: ${TOPICS.join(', ')}.`,
            inputSchema: {
                type: 'object',
                properties: { topic: { type: 'string', enum: TOPICS } },
                required: ['topic'],
            },
        },
    ];

    /* ───────────────────────── обработчики ───────────────────────── */

    const handlers = {
        async list_workspaces({ refresh = false } = {})
        {
            const tree = await client.tree({ refresh });
            if (!tree.ok) return explain(tree, { what: 'чтение воркспейсов' });

            const many = (await client.spaces()).length > 1;
            return ok({
                workspaces: tree.workspaces.map((w) => ({
                    id: w.id,
                    title: w.title,
                    ...(tree.workspaces.length > 1 && w.id === tree.native ? { native: true } : {}),
                    rawLogs: w.hasAccessToRawBundleEventLogs === true,
                    spaces: w.spaces.map((s) => ({ id: s.id, title: s.title })),
                    ...(w.spacesError ? { spacesError: w.spacesError } : {}),
                })),
                note: many ? 'Спейсов несколько: тулам без bundleId передавай spaceId.' : 'Спейс один — сервер выбирает его сам.',
            });
        },

        async get_bundles({ spaceId, ids: only, query, status, groupId, groups = false, sort = '-dateUpdated', page = 1, perPage = 20, pick } = {})
        {
            const size = clampInt(perPage, 1, PER_PAGE_MAX, 20);
            const wanted = ids(only);
            // GET /bundle отдаёт и удалённые — без этого фильтра они в списке.
            const filter = {
                dateDeleted: { NULL: '' },
                ...(ids(status).length ? { status: { in: ids(status) } } : {}),
                ...(groupId !== undefined ? { groupId } : {}),
                ...(wanted.length ? { id: { in: wanted } } : {}),
            };
            const req = {
                verb: 'GET',
                path: '/bundle',
                query: {
                    expand: 'steps', sort, filter, ...(query ? { query } : {}),
                    page: wanted.length ? 1 : page,
                    'per-page': wanted.length ? PER_PAGE_MAX : size,
                },
            };

            const all = await client.spaces();
            const single = spaceId !== undefined || all.length <= 1;

            let parts;
            if (single)
            {
                const { scope, error } = await scopeOr({ spaceId });
                if (error) return error;
                parts = [{ scope, res: await client.call({ ...req, scope }) }];
            }
            else
            {
                parts = await Promise.all(all.map(async (s) => ({ scope: { ...s, multi: true }, res: await client.call({ ...req, scope: s }) })));
            }

            const failed = parts.filter((p) => !p.res.ok);
            if (failed.length === parts.length) return explain(failed[0].res, { what: 'список связок', scope: failed[0].scope });

            const rows = parts.flatMap((p) => (p.res.ok ? p.res.data.map((b) => ({ b, scope: p.scope })) : []));
            for (const { b, scope } of rows) client.rememberBundle(b.id, scope);

            await catalog.warm({ partnerIds: rows.flatMap(({ b }) => (b.steps ?? []).map((s) => s.partnerId)) });

            const bundles = rows.map(({ b, scope }) => applyPick(bundleBrief(b, { appTitle, scope }), pick));
            const missing = wanted.filter((id) => !rows.some(({ b }) => Number(b.id) === id));

            let groupList = null;
            if (groups && single)
            {
                const g = await client.callAll({ verb: 'GET', path: '/bundle/group', scope: parts[0].scope });
                groupList = g.ok ? g.data.map((x) => ({ id: x.id, name: x.name ?? x.title })) : { error: explain(g).errors[0] };
            }

            const total = parts.reduce((sum, p) => sum + (p.res.ok ? p.res.pagination?.total ?? p.res.data.length : 0), 0);

            return ok({
                ...(wanted.length ? {} : { total, page, perPage: size, ...(single ? { pageCount: parts[0].res.pagination?.pageCount ?? null } : {}) }),
                bundles,
                ...(missing.length ? { notFound: missing } : {}),
                ...(groupList ? { groups: groupList } : {}),
                ...(groups && !single ? { groupsNote: 'группы — свои у каждого спейса: передай spaceId' } : {}),
                ...(failed.length ? { unavailable: failed.map((p) => ({ spaceId: p.scope.spaceId, error: explain(p.res).errors[0] })) } : {}),
                ...(!single && !wanted.length ? { note: `собрано из ${all.length} спейсов; page/perPage — в каждом` } : {}),
            });
        },

        async get_bundle_tree({ bundleId, checks = true, pick })
        {
            const { scope, error } = await scopeOr({ bundleId });
            if (error) return error;

            const [list, steps, check] = await Promise.all([
                client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: bundleId }, expand: 'mainBranch.childBranches' }, scope }),
                bundleSteps(bundleId, scope),
                checks ? client.call({ verb: 'POST', path: '/bundle/check', body: { ids: [bundleId] }, scope }) : null,
            ]);

            if (!list.ok) return explain(list, { what: 'чтение связки', scope });
            const bundle = (list.data ?? []).find((b) => String(b.id) === String(bundleId));
            if (!bundle) return fail(`связка ${bundleId} не найдена в спейсе ${scope.spaceId}`);
            if (!steps.ok) return explain(steps, { what: 'чтение шагов', scope });

            await catalog.warm({
                partnerIds: steps.data.map((s) => s.partnerId),
                triggerActionIds: steps.data.map((s) => s.triggerActionId),
            });

            // Визарды — только у шагов, чьему триггеру/экшену он положен; запросы разом.
            const wizards = new Map();
            if (checks)
            {
                const withWizard = steps.data.filter((s) => catalog.triggerAction(s.triggerActionId)?.wizard);
                await Promise.all(withWizard.map(async (s) => {
                    const res = await client.call({ verb: 'GET', path: '/bundle/credentials-wizard', query: { bundleStepId: s.id }, scope });
                    if (!res.ok) { wizards.set(s.id, { error: res.errors?.[0] ?? `HTTP ${res.status}` }); return; }
                    const bad = wizardBrief(res.data).steps.filter((w) => w.valid === false || (w.required && (w.value === undefined || w.value === null || w.value === '')));
                    if (bad.length) wizards.set(s.id, { notPassed: bad.map((w) => `${w.index} «${w.title}»`) });
                }));
            }

            const extras = new Map(steps.data.map((s) => {
                const detail = stepDetail(s, names);
                return [s.id, {
                    ...(detail.missingRequired ? { missingRequired: detail.missingRequired } : {}),
                    ...(detail.validation ? { validation: detail.validation } : {}),
                    ...(wizards.has(s.id) ? { wizard: wizards.get(s.id) } : {}),
                }];
            }));

            const branches = stepTree(steps.data, { ...names, catalog, mainBranch: bundle.mainBranch })
                .map((branch) => ({ ...branch, steps: branch.steps.map((s) => ({ ...s, ...extras.get(s.id) })) }));

            const checkResult = check?.ok && Array.isArray(check.data)
                ? check.data.find((c) => String(c.id) === String(bundleId)) ?? null
                : null;

            const tree = {
                ...bundleBrief(bundle, { appTitle, withSteps: false }),
                dateCreated: bundle.dateCreated,
                ...(bundle.nextRunDate ? { nextRunDate: bundle.nextRunDate } : {}),
                ...(bundle.historicRun ? { historicRun: historicBrief(bundle.historicRun) } : {}),
                spaceId: scope.spaceId,
                stepsTotal: steps.data.length,
                branches,
                ...(checks ? { checks: checksBrief(checkResult, check) } : {}),
            };

            return ok(applyPick(tree, pick));
        },

        async get_steps({ ids: wanted, bundleId, expand = [], pick })
        {
            const list = [...new Set(ids(wanted))];
            if (!list.length) return fail('ids: нужен хотя бы один ID шага');
            if (list.length > MAX_STEPS) return fail(`за вызов — до ${MAX_STEPS} шагов, пришло ${list.length}`);

            const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : {});
            if (error) return fail(`${error.errors[0]} — или передай bundleId шагов`);

            const res = await client.callAll({
                verb: 'GET',
                path: '/bundle/data',
                query: {
                    filter: { id: { in: list } },
                    // customFieldGroups и rowSections — группы статических кастом-полей (и пустые) и поля-массивы объектов.
                    expand: ['triggerAction.validation', 'triggerAction.customFieldGroups', 'triggerAction.rowSections',
                        ...(has(expand, 'samples') ? ['samples'] : []),
                        ...(has(expand, 'options') ? ['triggerAction.customVariablesSets'] : [])].join(','),
                },
                scope,
            });
            if (!res.ok) return explain(res, { what: 'чтение шагов', scope });

            const found = new Map((res.data ?? []).map((d) => [Number(d.id), d]));
            await catalog.warm({
                partnerIds: [...found.values()].map((s) => s.partnerId),
                triggerActionIds: [...found.values()].map((s) => s.triggerActionId),
            });

            const items = await Promise.all(list.map(async (id) => {
                const step = found.get(id);
                if (!step) return { id, error: `шаг ${id} не найден${bundleId ? '' : ' (если он в другом спейсе — передай bundleId)'}` };

                try
                {
                    const out = stepDetail(step, { ...names, allFields: has(expand, 'allFields') });
                    if (has(expand, 'samples'))
                    {
                        const samples = Array.isArray(step.samples) ? step.samples : [];
                        out.samples = samples.slice(0, 3).map(sampleBrief);
                        if (samples.length > 3) out.samplesMore = samples.length - 3;
                    }
                    if (has(expand, 'prevFields')) out.prevFields = await prevFields(step, scope);
                    if (has(expand, 'wizard')) out.wizardSteps = await wizardOf({ bundleStepId: id }, scope);
                    if (has(expand, 'options')) out.options = await options.optionsOf(step, scope);
                    return applyPick(out, pick);
                }
                catch (err)
                {
                    return { id, error: err.message };
                }
            }));

            return ok({ steps: items });
        },

        async search_catalog({ query, alias, appIds, kind = 'all', instruments = false, includeDeprecated = false, page = 1, perPage = 20, pick } = {})
        {
            const apps = ids(appIds);
            if (!query && !alias && !apps.length && !instruments)
            {
                return fail('нужен query или alias (поиск), appIds (триггеры и экшены) или instruments: true');
            }
            if (apps.length > MAX_APPS) return fail(`appIds: до ${MAX_APPS} за вызов`);

            const out = {};

            if (query || alias)
            {
                const size = clampInt(perPage, 1, PER_PAGE_MAX, 20);
                const res = await client.call({
                    verb: 'GET',
                    path: '/partners/info',
                    query: {
                        filter: { ...(query ? { title: { like: query } } : {}), ...(alias ? { shortName: alias } : {}) },
                        fields: 'partnerId,title,shortName,hasCredential,hasGlobalWebhook,deprecated,isPremium,description',
                        page,
                        'per-page': size,
                    },
                });
                if (!res.ok) return explain(res, { what: 'поиск приложений' });

                out.apps = {
                    ...pageInfo(res, page, size),
                    items: res.data.filter((p) => includeDeprecated || !p.deprecated).map((p) => applyPick({
                        appId: p.partnerId,
                        title: p.title,
                        alias: p.shortName,
                        ...(p.hasCredential === false ? { noCredential: true } : {}),
                        ...(p.hasGlobalWebhook ? { globalWebhook: true } : {}),
                        ...(p.isPremium ? { premium: true } : {}),
                        ...(p.deprecated ? { deprecated: true } : {}),
                        ...(p.description ? { description: shorten(p.description, 120) } : {}),
                    }, pick)),
                };

                // Несколько похожих приложений — выбор за человеком: модель не должна молча брать
                // первое или «самое подходящее» по своей проверке. Запоминаем варианты — create_steps
                // не примет шаг такого приложения без chosenApps.
                const found = out.apps.items;
                if (found.length > 1)
                {
                    appChoices.offer(res.data.filter((p) => includeDeprecated || !p.deprecated).map((p) => ({
                        appId: p.partnerId,
                        title: p.title,
                        ...(p.description ? { description: shorten(p.description, 120) } : {}),
                    })));
                    out.apps.choose = `Подходящих приложений ${found.length}${out.apps.total > found.length ? ` (всего ${out.apps.total})` : ''}. ` +
                        'Покажи человеку варианты с описанием и спроси, какое взять, — до create_steps. Сам не выбирай: ' +
                        'ни первое, ни «лучшее» по подключениям или описанию. Без вопроса — только если человек назвал ' +
                        'одно так, что другие не подходят (полное название вроде «Telegram bot (Альбато)»); просто ' +
                        '«телеграм» — не такое. «Любой аккаунт / кред» — разрешение про подключение, не про приложение. ' +
                        'create_steps примет шаги этих приложений только с chosenApps: [appId] — после ответа человека.';
                }
            }

            if (query || instruments)
            {
                const tools = await catalog.instruments();
                const toolsError = catalog.instrumentsError();
                if (toolsError && instruments) return fail(`не удалось загрузить инструменты (/instruments): ${toolsError}`);
                if (toolsError) out.instrumentsError = `инструменты не загрузились (/instruments): ${toolsError}`;
                const needle = String(query ?? '').toLowerCase();
                const matched = [...tools.values()]
                    .filter((i) => instruments || String(i.label).toLowerCase().includes(needle))
                    .map((i) => ({ id: i.id, label: i.label }));
                if (matched.length || instruments) out.instruments = matched;
            }

            if (apps.length)
            {
                const results = await Promise.all(apps.map(async (appId) => {
                    const res = await client.callAll({
                        verb: 'GET',
                        path: '/partners/trigger-actions/info',
                        query: { filter: { partnerId: appId, ...(kind === 'all' ? {} : { isAction: kind === 'action' ? 1 : 0 }) } },
                    });
                    if (!res.ok) return { appId, error: explain(res).errors[0] };

                    const items = res.data.filter((t) => includeDeprecated || !t.deprecated);
                    const brief = (t) => applyPick({
                        triggerActionId: t.triggerActionId,
                        name: t.name,
                        ...(t.deprecated ? { deprecated: true } : {}),
                        ...(t.hasCredentialWizard ? { wizard: true } : {}),
                        ...(t.hasWebhookCatcher ? { webhook: true } : {}),
                        ...(t.canBeTested ? {} : { cannotTest: true }),
                        ...(t.isAction && Number(t.isDupActionApplicable) ? { duplicateSearch: true } : {}),
                        ...(t.isPremium ? { premium: true } : {}),
                        ...(t.description ? { description: shorten(t.description, 120) } : {}),
                    }, pick);

                    return {
                        appId,
                        ...(kind !== 'action' ? { triggers: items.filter((t) => !t.isAction).map(brief) } : {}),
                        ...(kind !== 'trigger' ? { actions: items.filter((t) => t.isAction).map(brief) } : {}),
                        ...(includeDeprecated || res.data.length === items.length ? {} : { hiddenDeprecated: res.data.length - items.length }),
                        ...(kind !== 'trigger' && items.some((t) => t.isAction)
                            ? { duplicatesNote: 'duplicateSearch: true — экшен сам ищет дубли (onDuplicate в update_steps). Без пометки «найти или создать» собирается шагами: поиск → ветвление Branching → обновление / создание (describe {topic: "mapping"}).' }
                            : {}),
                    };
                }));
                out.capabilities = results;
            }

            return ok(out);
        },

        async credentials(args = {})
        {
            const { action, spaceId, appId, credentialId, query, bundleStepId, bundleId, triggerActionId, index, search, answers } = args;
            if (CONNECTION_ACTIONS.includes(action)) return connections(args);

            if (action === 'list')
            {
                const { scope, error } = await scopeOr({ spaceId, required: false });
                if (error) return error;

                const res = await client.callAll({
                    verb: 'GET',
                    path: '/credentials/list',
                    query: appId !== undefined ? { filter: { partnerId: appId } } : {},
                    scope,
                });
                if (!res.ok) return explain(res, { what: 'список подключений', scope });

                let rows = res.data;
                if (appId !== undefined) rows = rows.filter((c) => Number(c.partnerId) === Number(appId));
                if (query) rows = rows.filter((c) => String(c.title ?? '').toLowerCase().includes(String(query).toLowerCase()));

                await catalog.warm({ partnerIds: rows.map((c) => c.partnerId) });

                return ok({
                    total: rows.length,
                    credentials: rows.map((c) => ({
                        id: c.id, appId: c.partnerId, app: appTitle(c.partnerId), title: c.title,
                        updated: c.updateDateTime ?? c.dateUpdated ?? null,
                    })),
                });
            }

            if (action === 'test')
            {
                if (appId === undefined || credentialId === undefined) return fail('test: нужны appId и credentialId');
                const { scope, error } = await scopeOr({ spaceId, required: false });
                if (error) return error;

                const res = await client.call({
                    verb: 'GET', path: '/credentials/:partnerId/:id/test', params: { partnerId: appId, id: credentialId }, scope,
                });
                if (!res.ok)
                {
                    if (res.status === 403 || res.status === 401) return explain(res, { what: 'проверка подключения', scope });
                    // Отказ приложения — это ответ теста, а не ошибка тула.
                    return ok({ credentialId, alive: false, errors: res.errors });
                }
                const alive = res.data !== false && Number(res.data?.result ?? 1) !== 0;
                return ok({ credentialId, alive, ...(res.data?.message ? { message: res.data.message } : {}) });
            }

            if (action === 'wizard' || action === 'wizard_items')
            {
                if (bundleStepId === undefined && triggerActionId === undefined)
                {
                    return fail(`${action}: нужен bundleStepId (шаг в связке) или triggerActionId + credentialId (ещё не добавленный)`);
                }
                const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : { spaceId });
                if (error) return error;

                if (action === 'wizard')
                {
                    const res = await client.call({
                        verb: 'GET', path: '/bundle/credentials-wizard', query: wizardQuery({ bundleStepId, triggerActionId, credentialId }), scope,
                    });
                    if (!res.ok) return explain(res, { what: 'визард подключения', scope });
                    return ok(wizardBrief(res.data));
                }

                if (index === undefined) return fail('wizard_items: нужен index шага визарда');
                const res = await client.call({
                    verb: 'POST',
                    path: '/bundle/credentials-wizard/items/:index',
                    params: { index },
                    query: { ...wizardQuery({ bundleStepId, triggerActionId, credentialId }), ...(search ? { query: search } : {}) },
                    body: wizardBody(answers),
                    scope,
                });
                if (!res.ok) return explain(res, { what: 'элементы шага визарда', scope });

                const items = Array.isArray(res.data) ? res.data : res.data?.items ?? [];
                return ok({
                    index,
                    // Элементы шага бэк отдаёт как {key, label}.
                    items: trim(items.map((i) => (i && typeof i === 'object' ? { value: i.key ?? i.value ?? i.id, title: i.label ?? i.title ?? i.name } : i)), { maxItems: 100 }),
                    ...(res.data?.hasMore || res.data?.nextPage ? { hasMore: true } : {}),
                });
            }

            return fail('action: list, test, wizard или wizard_items');
        },

        async get_logs({ spaceId, bundleId, groupId, status, searchText, dateFrom, dateTo, withSteps = false, eventStepId, version, raw = false, page = 1, perPage = 20, pick } = {})
        {
            const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : { spaceId });
            if (error) return error;

            if (eventStepId !== undefined)
            {
                if (raw)
                {
                    const tree = await client.tree();
                    const ws = tree.ok ? tree.workspaces.find((w) => w.id === scope.workspaceId) : null;
                    if (ws && ws.hasAccessToRawBundleEventLogs !== true)
                    {
                        return ok({ eventStepId, raw: null, note: rawLogsOff(ws) });
                    }

                    const res = await client.call({
                        verb: 'GET', path: '/bundle/events/steps/:id/raw-logs', params: { id: eventStepId },
                        query: version ? { version } : {}, scope,
                    });
                    if (res.status === 403) return ok({ eventStepId, raw: null, note: rawLogsOff(ws) });
                    // Бэк хранит сырые логи 10 дней (RawLogSearch::LIFETIME_SECONDS) и на старый шаг
                    // отвечает ошибкой валидации — это не сбой, а «логов уже нет».
                    if (!res.ok && /maximum interval/i.test((res.errors ?? []).join(' ')))
                    {
                        return ok({ eventStepId, requests: [], note: `${RAW_LOGS_EXPIRED} Ответ API: ${res.errors.join('; ')}` });
                    }
                    if (!res.ok) return explain(res, { what: 'сырой лог шага', scope });

                    const requests = (Array.isArray(res.data) ? res.data : []).map(rawLogBrief);
                    if (requests.length) return ok({ eventStepId, requests });

                    // Пусто — не значит «запросов не было»: бэк ищет логи по токену шага в окне
                    // «час до времени шага», и иногда не находит их. Даём модели то, по чему
                    // разбирать дальше, и не даём сделать неверный вывод.
                    const step = await client.call({
                        verb: 'GET', path: '/bundle/events/steps/:id', params: { id: eventStepId },
                        query: { expand: 'data', ...(version ? { version } : {}) }, scope,
                    });
                    return ok({
                        eventStepId,
                        requests: [],
                        note: RAW_LOGS_EMPTY,
                        ...(step.ok ? { step: eventStepBrief(step.data), token: step.data?.token ?? null } : {}),
                    });
                }

                const res = await client.call({
                    verb: 'GET', path: '/bundle/events/steps/:id', params: { id: eventStepId },
                    query: { expand: 'data', ...(version ? { version } : {}) }, scope,
                });
                if (!res.ok) return explain(res, { what: 'шаг запуска', scope });

                return ok(applyPick(eventStepBrief(res.data), pick));
            }

            const period = clampPeriod({ dateFrom, dateTo });
            if (!period.ok) return fail(...period.errors);
            if (searchText && String(searchText).length < 3) return fail('searchText: от 3 символов');

            const size = clampInt(perPage, EVENTS_PER_PAGE_MIN, EVENTS_PER_PAGE_MAX, 20);
            const res = await client.call({
                verb: 'GET',
                path: '/bundle/events',
                query: {
                    filter: eventsFilter({ period, bundleId, groupId, status, searchText }),
                    ...(withSteps ? { expand: 'steps' } : {}),
                    page,
                    'per-page': size,
                },
                scope,
            });
            if (!res.ok) return explain(res, { what: 'журнал событий', scope });

            return ok({
                ...pageInfo(res, page, size),
                period: { dateFrom: period.dateFrom, dateTo: period.dateTo },
                ...(period.note ? { note: period.note } : {}),
                events: (res.data ?? []).map((e) => applyPick(eventBrief(e), pick)),
            });
        },

        async logs_report({ kind, spaceId, bundleId, groupId, dateFrom, dateTo, groupBy, detail = false, status, columns, format, stepId, dataStepId, targets, values, valuesFile, jobId, mode } = {})
        {
            if (kind === 'lookup') return lookup({ bundleId, stepId, dataStepId, targets, values, valuesFile, dateFrom, dateTo, jobId, mode });
            if (kind === 'export') return history.exportEvents({ spaceId, bundleId, status, dateFrom, dateTo, columns, format });

            const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : { spaceId });
            if (error) return error;

            if (kind === 'transactions')
            {
                const res = await client.call({
                    verb: 'GET', path: '/bundle/transactions', query: bundleId !== undefined ? { id: [bundleId] } : {}, scope,
                });
                if (!res.ok) return explain(res, { what: 'транзакции', scope });
                return ok({ transactions: res.data });
            }

            if (kind === 'runs')
            {
                // Как у журнала: ранний dateFrom обрезается по сроку хранения, с пояснением.
                const clamped = dateFrom ? clampPeriod({ dateFrom, dateTo }) : null;
                if (clamped && !clamped.ok) return fail(...clamped.errors);
                if (clamped) { dateFrom = clamped.dateFrom; dateTo = clamped.dateTo; }
                const res = await client.callAll({
                    verb: 'GET',
                    path: '/bundle/stats/runs',
                    query: {
                        ...(dateFrom ? { dateFrom } : {}),
                        ...(dateTo ? { dateTo } : {}),
                        ...(groupBy ? { groupBy } : {}),
                        ...(bundleId !== undefined ? { bundleIds: [bundleId] } : {}),
                        ...(groupId !== undefined ? { groupId } : {}),
                    },
                    scope,
                    maxPages: 20,
                });
                if (!res.ok) return explain(res, { what: 'статистика запусков', scope });

                // Метка периода — полночь по часовому поясу воркспейса.
                const offset = await client.timezoneOffset(scope.workspaceId);
                const rows = (res.data ?? []).map((r) => ({ period: periodLabel(r.timestamp, offset, groupBy), ...omit(r, ['timestamp']) }));

                return ok({
                    ...summarizeRuns(rows),
                    ...(clamped?.note ? { periodNote: clamped.note } : {}),
                    ...(detail ? { rows } : { note: 'свод; построчно — detail: true' }),
                    ...(res.truncated ? { truncated: res.truncated } : {}),
                });
            }

            if (kind === 'errors')
            {
                const period = clampPeriod({ dateFrom, dateTo });
                if (!period.ok) return fail(...period.errors);

                const filter = eventsFilter({ period, bundleId, groupId, status: 2 });
                const events = [];
                let pageCount = 1;
                let total = null;
                for (let p = 1; p <= Math.min(pageCount, REPORT_MAX_PAGES); p += 1)
                {
                    const res = await client.call({
                        verb: 'GET', path: '/bundle/events', query: { filter, expand: 'steps', page: p, 'per-page': REPORT_PAGE }, scope,
                    });
                    if (!res.ok) return explain(res, { what: 'журнал событий', scope });
                    events.push(...(res.data ?? []));
                    pageCount = res.pagination?.pageCount ?? 1;
                    total = res.pagination?.total ?? total;
                }

                return ok({
                    period: { dateFrom: period.dateFrom, dateTo: period.dateTo },
                    ...(period.note ? { note: period.note } : {}),
                    ...summarizeErrors(events),
                    ...(total !== null && total > events.length
                        ? { partial: `разобрано ${events.length} из ${total} событий с ошибками — сузь период или bundleId` }
                        : {}),
                });
            }

            return fail('kind: runs, errors, transactions или export');
        },

        async describe({ topic })
        {
            const text = describeTopic(topic);
            return text ? ok(text) : fail(`нет темы «${topic}». Есть: ${TOPICS.join(', ')}`);
        },
    };

    /** Поля предыдущих шагов с готовыми тегами и примерами из сэмплов. */
    const prevFields = async (step, scope) => {
        const res = await client.call({
            verb: 'GET',
            path: '/bundle/:bundleId/steps/:id/prev-step-fields',
            params: { bundleId: step.bundleId, id: step.id },
            scope,
        });
        if (!res.ok) return { error: explain(res).errors[0] };

        const prev = Array.isArray(res.data) ? res.data : [];
        const prevIds = prev.map((p) => p.id);

        // Примеры значений — из сэмплов предыдущих шагов (активный, иначе первый).
        const samples = prevIds.length
            ? await client.callAll({
                verb: 'GET', path: '/bundle/data', query: { filter: { id: { in: prevIds } }, expand: 'samples' }, scope,
            })
            : { ok: true, data: [] };
        const byId = new Map((samples.ok ? samples.data : []).map((d) => [Number(d.id), d]));
        await catalog.warm({
            partnerIds: [...byId.values()].map((d) => d.partnerId),
            triggerActionIds: [...byId.values()].map((d) => d.triggerActionId),
        });

        return prev.map((p) => {
            const data = byId.get(Number(p.id));
            const list = Array.isArray(data?.samples) ? data.samples : [];
            const sample = list.find((s) => s.id === data?.activeSampleId) ?? list[0];
            const values = sample?.data?.variables ?? {};
            const vars = Array.isArray(p.variables) ? p.variables : [];

            return {
                stepId: p.id,
                ...(data ? { app: data.partnerId === 1 ? 'Инструменты' : appTitle(data.partnerId), step: stepTitle(data) } : {}),
                fields: trim(vars.map((v) => {
                    const example = values[v.name]?.v ?? v.value;
                    return {
                        tag: `{%${p.id}:${v.name}%}`,
                        label: typeof v.label === 'string' ? v.label.trim() : v.label,
                        ...(example !== undefined && example !== null && example !== '' ? { example } : {}),
                    };
                }), { maxString: 80, maxItems: 150 }),
                ...(sample ? {} : { noSample: true }),
            };
        });
    };

    const wizardOf = async (query, scope) => {
        const res = await client.call({ verb: 'GET', path: '/bundle/credentials-wizard', query, scope });
        return res.ok ? wizardBrief(res.data).steps : { error: explain(res).errors[0] };
    };

    // Записи состояния: свой модуль, общие с чтением контекст и разбор ошибок.
    const actions = createActionTools({ client, state, tokenName, elicit, scopeOr, explain });

    // Сборка; после записи отдаёт свежую карту связки тем же get_bundle_tree.
    const readTree = async (bundleId) => {
        const res = await handlers.get_bundle_tree({ bundleId, checks: false });
        return res.ok ? res.data : null;
    };
    const build = createBuildTools({ client, state, tokenName, elicit, scopeOr, explain, catalog, readTree, appChoices });

    // Маппинг; после записи отдаёт шаги так же, как get_steps.
    const readSteps = async (bundleId, ids) => {
        const res = await handlers.get_steps({ ids, bundleId });
        return res.ok ? res.data.steps : null;
    };
    const mapping = createMappingTools({ client, state, tokenName, elicit, scopeOr, explain, catalog, readSteps });

    // Тесты: пошагово в приоритете, прогон связки — отдельно.
    const testing = createTestingTools({ client, state, tokenName, elicit, scopeOr, explain, catalog, ...(sleep ? { sleep } : {}) });

    const all = { ...handlers, ...actions.handlers, ...build.handlers, ...mapping.handlers, ...testing.handlers, ...history.handlers, ...options.handlers, ...billing.handlers };

    // Ссылки на связки в кабинет — одним проходом по ответу, а не в каждом туле (links.mjs).
    const linked = Object.fromEntries(Object.entries(all).map(([name, fn]) => [name, LINKED_TOOLS.has(name)
        ? async (args) => {
            const res = await fn(args);
            return res?.ok ? { ...res, data: withBundleLinks(res.data, baseUrl, { rootIsBundle: name === 'get_bundle_tree' }) } : res;
        }
        : fn]));

    return {
        definitions: [...definitions, ...actions.definitions, ...build.definitions, ...mapping.definitions, ...testing.definitions, ...history.definitions, ...options.definitions, ...billing.definitions],
        handlers: linked,
        catalog, tokenName, state,
    };
};

/* ───────────────────────── помощники ───────────────────────── */

/** Фильтр /bundle/events: дата по поясу воркспейса, searchText — через like (EventLog safe-атрибуты). */
const eventsFilter = ({ period, bundleId, groupId, status, searchText }) => ({
    dateCreated: { gte: `${period.dateFrom} 00:00:00`, lte: `${period.dateTo} 23:59:59` },
    ...(bundleId !== undefined ? { bundleId } : {}),
    ...(groupId !== undefined ? { groupId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(searchText ? { searchText: { like: searchText } } : {}),
});

const RAW_LOGS_EXPIRED = 'Сырые логи хранятся 10 дней — для этого шага их уже нет. Разбирай по данным шага (get_logs с eventStepId без raw).';

const RAW_LOGS_EMPTY = 'API не нашло сырых логов этого шага. Это НЕ значит, что запроса к приложению не было: ' +
    'бэк ищет их по токену шага в окне «час до времени шага» и находит не всегда. Разбирай по данным шага ' +
    '(step: ошибка, значения полей, код ответа) — их достаточно, чтобы понять, что ушло и почему отклонено.';

const rawLogsOff = (ws) => `сырые логи в воркспейсе${ws ? ` «${ws.title}»` : ''} не включены. Разбирай по шагу ` +
    'запуска (get_logs с eventStepId без raw): там статус, ошибка и данные шага.';

/** Результат /bundle/check: готовность и причины. Запущенная связка всегда «уже запущена». */
export const checksBrief = (result, res) => {
    if (!res) return null;
    if (!res.ok) return { error: (res.errors ?? []).join('; ') };
    if (!result) return { ready: null, note: 'бэк не вернул проверку этой связки' };

    const bundleErrors = result.bundleErrors ?? [];
    const running = bundleErrors.some((e) => /already started|уже запущ/i.test(String(e)));
    const stepsErrors = Array.isArray(result.stepsErrors)
        ? result.stepsErrors
        : Object.entries(result.stepsErrors ?? {}).map(([stepId, errors]) => ({ stepId: Number(stepId), errors }));

    return {
        ready: !result.hasErrors,
        ...(bundleErrors.length ? { bundleErrors } : {}),
        ...(stepsErrors.length ? { stepsErrors: trim(stepsErrors) } : {}),
        ...(running ? { note: 'связка уже запущена — бэк проверяет готовность только у остановленной' } : {}),
    };
};

/** Шаг запуска: статус, ошибка, данные шага (обрезанные). */
export const eventStepBrief = (s) => ({
    id: s.id,
    stepId: s.bundleDataId,
    triggerActionId: s.triggerActionId,
    order: s.stepLevel,
    date: s.dateCreated,
    status: s.status,
    ...(s.resultMessage ? { result: s.resultMessage } : {}),
    ...(s.error ? { error: s.error } : {}),
    ...(s.warning ? { warning: s.warning } : {}),
    ...(s.hasActiveRerun ? { rerunning: true } : {}),
    ...(s.data
        ? {
            data: {
                values: Object.fromEntries((s.data.variables ?? []).map((v) => [v.n, trim(v.v, { maxString: 200 })])),
                ...(Array.isArray(s.data.rowSections) && s.data.rowSections.length ? { rowSections: trim(s.data.rowSections, { maxItems: 3, maxString: 120 }) } : {}),
            },
        }
        : {}),
});

/** Запись сырого лога: секреты скрыты, тела обрезаны. */
export const rawLogBrief = (r) => ({
    at: r.dateTime,
    request: {
        method: r.requestMethod,
        url: maskUrl(r.requestUrl),
        headers: (r.requestHeaders ?? []).map(maskHeaderLine),
        ...(r.requestBody ? { body: trim(maskBody(r.requestBody), { maxString: 2000 }) } : {}),
    },
    response: {
        status: String((r.responseHeaders ?? [])[0] ?? '').trim() || null,
        headers: (r.responseHeaders ?? []).slice(1).map(maskHeaderLine),
        ...(r.responseBody ? { body: trim(maskBody(r.responseBody), { maxString: 2000 }) } : {}),
    },
});

/** Текст ошибки без чисел и id — чтобы одинаковые ошибки сложились в одну группу. */
const errorKey = (text) => String(text ?? '').replace(/\d+/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 160);

/** Свод ошибок журнала: по тексту (с шагами и примером) и по связкам. */
export const summarizeErrors = (events) => {
    const byText = new Map();
    const byBundle = new Map();

    for (const e of events)
    {
        const steps = (Array.isArray(e.steps) ? e.steps.flat() : []).filter((s) => s?.error);
        const errors = steps.length ? steps.map((s) => ({ text: s.error, stepId: s.bundleDataId })) : [{ text: e.error ?? '(без текста ошибки)', stepId: null }];

        const b = byBundle.get(e.bundleId) ?? { bundleId: e.bundleId, errors: 0, last: null };
        b.errors += 1;
        if (!b.last || e.dateCreated > b.last) b.last = e.dateCreated;
        byBundle.set(e.bundleId, b);

        for (const err of errors)
        {
            const key = errorKey(err.text);
            const g = byText.get(key) ?? { error: shorten(String(err.text), 300), count: 0, bundles: new Set(), steps: new Set(), last: null, exampleEventId: e.id };
            g.count += 1;
            g.bundles.add(e.bundleId);
            if (err.stepId) g.steps.add(err.stepId);
            if (!g.last || e.dateCreated > g.last) { g.last = e.dateCreated; g.exampleEventId = e.id; }
            byText.set(key, g);
        }
    }

    return {
        eventsWithErrors: events.length,
        byError: [...byText.values()].sort((a, b) => b.count - a.count).slice(0, 20)
            .map((g) => ({ ...g, bundles: [...g.bundles], steps: [...g.steps].slice(0, 10) })),
        byBundle: [...byBundle.values()].sort((a, b) => b.errors - a.errors).slice(0, 20),
    };
};

export { validationOf };
