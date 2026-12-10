/**
 * Маппинг полей и настройки шагов: update_steps.
 *
 * Что с чем мапить, решает модель. Задача сервера — принять человеческий формат,
 * перевести в теги бэка и не дать записать мусор:
 *   - "{123.email}", "{123.Email}" (по подписи), "{trigger.email}", "{123.rows.price}" — ссылки на
 *     поля предыдущих шагов → {%123:email%}; готовые теги {%…%} и системные {%_year_%} — как есть;
 *   - поле существует, не служебное и не только для чтения; источник — предыдущий шаг;
 *   - значение списка — из допустимых (подпись переводится в ключ), мультивыбор — через запятую;
 *   - константа подходит по типу (число, дробное, да/нет);
 *   - связка остановлена — иначе бэк правку не примет.
 *
 * Пачка: всё проверяется до записи; записи — по шагу; перед записью запоминается «как было».
 * Упала запись посреди пачки — уже записанное возвращается к прежнему. Удачную пачку можно
 * откатить позже: update_steps {revert: applyId} (живёт 30 минут).
 */

import { createShelf } from '@albato/mcp-core/state';

import { BUNDLE_STATUS, label } from './statuses.mjs';
import { buildCondition, credentialIndex } from './build.mjs';
import { CUSTOM_EDIT_KEYS, planCustomEdit, planRewires, referencesTo, refPattern, rewriteDeep } from './customFields.mjs';

const isCustomEdit = (edit) => CUSTOM_EDIT_KEYS.some((k) => edit[k] !== undefined);

export const MAX_STEP_EDITS = 100;

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });

/** Типы переменных (VarType). */
export const VAR_TYPE = {
    1: 'строка', 2: 'целое', 3: 'дробное', 4: 'да/нет', 5: 'дата и время', 6: 'телефон', 7: 'файл',
    8: 'дата', 9: 'да/нет', 100: 'массив',
};

const ON_ERROR = { stop: 0, ignore: 1, goto: 2 };

/**
 * «Найти или создать» без встроенного поиска дублей — шагами. Встроенный поиск есть далеко не у всех
 * экшенов, и его отсутствие не значит, что так нельзя: у приложения обычно есть отдельные экшены
 * поиска, создания и обновления.
 */
export const FIND_OR_CREATE_STEPS =
    'Встроенного поиска дублей у этого экшена нет — «найти и обновить, иначе создать» собирается шагами: ' +
    'экшен поиска приложения (Find/Search/Get — search_catalog {appIds}) → ветвление Branching (1068) с ветками: ' +
    '«нашлось» (условие not_empty по id из поиска) → экшен обновления, «иначе» → экшен создания. ' +
    'Проверь тестом, что отдаёт поиск, когда ничего не нашёл: пусто — ветка «иначе»; ошибка — поставь поиску onError: "ignore".';

/** Что делать с дублем (Action::DUP_ACTION_*): только у экшенов с isDupActionApplicable. */
export const ON_DUPLICATE = { none: 1, skip: 2, update_or_create: 3, update_only: 4 };

const TAG = /\{%[^%]+%\}/g;
/**
 * Ссылка в фигурных скобках: {123.email}, {trigger.Email}, {123.rows.price}. Ссылка — только если
 * слева число или trigger: остальное в скобках ({order.id} в шаблоне письма, JSON) — обычный текст.
 */
const REF = /\{(?!%)\s*(\d+|trigger)\.([^{}]+?)\s*\}/g;

const hasTags = (value) => typeof value === 'string' && /\{%[^%]+%\}/.test(value);

/** Строковые секции бэк пишет тегом из трёх частей; их поля prev-step-fields не отдаёт. */
const splitPath = (path) => String(path).split('.').map((x) => x.trim()).filter(Boolean);

/**
 * Значение поля в формате модели → строка для бэка.
 * prev — [{stepId, fields: Map(имя → {name, label}), byLabel: Map(подпись в нижнем → имя)}],
 * triggerId — id триггера (для {trigger.x}). Возвращает {value, refs, errors, warnings}.
 */
export const resolveValue = (raw, { prev, triggerId }) => {
    const errors = [];
    const warnings = [];
    const refs = [];

    if (raw === null) return { value: '', refs, errors, warnings };
    if (typeof raw === 'number' || typeof raw === 'boolean') return { value: String(raw), refs, errors, warnings };
    if (typeof raw !== 'string') return { value: null, refs, errors: ['значение — строка, число, да/нет или null (очистить)'], warnings };

    const value = raw.replace(REF, (all, stepPart, path) => {
        const stepId = stepPart === 'trigger' ? triggerId : Number(stepPart);
        if (!Number.isFinite(stepId)) { errors.push(`${all}: в связке нет триггера`); return all; }

        const source = prev.find((p) => p.stepId === stepId);
        if (!source) { errors.push(`${all}: шаг ${stepId} не стоит раньше этого шага`); return all; }

        const parts = splitPath(path);
        if (parts.length === 2)
        {
            // Строковая секция: {шаг.секция.поле}. Поля секций prev-step-fields не отдаёт — не сверяем.
            warnings.push(`${all}: поле строковой секции — его наличие сервер не проверяет`);
            refs.push({ stepId, field: parts.join(':') });
            return `{%${stepId}:${parts[0]}:${parts[1]}%}`;
        }

        const key = parts[0];
        const name = source.fields.has(key) ? key : source.byLabel.get(key.toLowerCase());
        if (!name)
        {
            errors.push(`${all}: у шага ${stepId} нет поля «${key}»${suggest(key, [...source.fields.keys(), ...source.fields.values()].map((f) => (typeof f === 'string' ? f : f.label)))}`);
            return all;
        }
        refs.push({ stepId, field: name });
        return `{%${stepId}:${name}%}`;
    });

    // Готовые теги: сверяем те, что указывают на шаг и поле, системные ({%_year_%}) — как есть.
    for (const tag of value.match(TAG) ?? [])
    {
        const inner = tag.slice(2, -2);
        if (/^_.*_$/.test(inner)) continue;
        const [stepPart, ...rest] = inner.split(':');
        const stepId = Number(stepPart);
        if (!Number.isFinite(stepId)) { warnings.push(`${tag}: необычный тег — передан как есть`); continue; }
        if (refs.some((r) => r.stepId === stepId && r.field === rest.join(':'))) continue;

        const source = prev.find((p) => p.stepId === stepId);
        if (!source) { errors.push(`${tag}: шаг ${stepId} не стоит раньше этого шага`); continue; }
        if (rest.length === 1 && !source.fields.has(rest[0])) errors.push(`${tag}: у шага ${stepId} нет поля «${rest[0]}»`);
        refs.push({ stepId, field: rest.join(':') });
    }

    return { value, refs, errors, warnings };
};

/** Константа (без тегов) против типа и списка поля. Возвращает {value, errors, warnings}. */
export const checkField = (variable, value, { enumItems = null } = {}) => {
    const errors = [];
    const warnings = [];
    const tagged = hasTags(value);
    let out = value;

    const items = Array.isArray(variable.data) && variable.data.length ? variable.data : enumItems;
    const multi = Boolean(variable.keyAppendComma || variable.keyPrependComma);

    if (items && items.length && value !== '' && !tagged)
    {
        const parts = multi ? String(value).split(',').map((x) => x.trim()).filter(Boolean) : [String(value)];
        const mapped = [];
        for (const part of parts)
        {
            const byKey = items.find((i) => String(i.key) === part);
            const byLabel = items.find((i) => String(i.label).toLowerCase() === part.toLowerCase());
            if (byKey) mapped.push(String(byKey.key));
            else if (byLabel) mapped.push(String(byLabel.key));
            else if (variable.dataReplace !== false)
            {
                errors.push(`«${part}» нет в списке. Допустимо: ${items.slice(0, 15).map((i) => `${i.key} (${i.label})`).join(', ')}` +
                    `${items.length > 15 ? ` и ещё ${items.length - 15}` : ''}`);
            }
            else mapped.push(part);
        }
        out = mapped.join(',');
    }
    else if (items && items.length && tagged)
    {
        warnings.push('поле-список заполнено тегом: значение придёт из предыдущего шага и должно совпасть с ключом списка');
    }

    if (!tagged && value !== '' && !(items && items.length))
    {
        const t = Number(variable.type);
        if (t === 2 && !/^-?\d+$/.test(String(value).trim())) errors.push(`ждёт целое число, а не «${value}»`);
        if (t === 3 && !Number.isFinite(Number(String(value).replace(',', '.')))) errors.push(`ждёт число, а не «${value}»`);
        if ((t === 4 || t === 9) && !/^(true|false|1|0|да|нет)$/i.test(String(value).trim())) errors.push(`ждёт да/нет (true/false, 1/0), а не «${value}»`);
        if ((t === 5 || t === 8) && Number.isNaN(Date.parse(String(value)))) warnings.push(`«${value}» не похоже на дату — проверь формат`);
    }

    return { value: out, errors, warnings };
};

const suggest = (needle, pool) => {
    const n = String(needle).toLowerCase();
    const hits = [...new Set(pool.filter(Boolean).map(String))]
        .filter((x) => x.toLowerCase().includes(n) || n.includes(x.toLowerCase())).slice(0, 5);
    return hits.length ? `. Похожие: ${hits.join(', ')}` : '';
};

export const createMappingTools = ({ client, state, tokenName, elicit, scopeOr, explain, catalog, readSteps }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });
    const own = (bundleId) => Boolean(state?.session?.touched?.('bundle')?.has(String(bundleId)));
    const applies = createShelf('apply');

    const gate = async ({ needed, dryRun, confirmed, message, preview }) => {
        if (dryRun) return ok({ dryRun: true, ...preview });
        if (!needed) return null;
        const answer = elicit ? await elicit({ message, title: 'Изменить' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'человек не подтвердил', ...preview });
        if (confirmed === true) return null;
        return ok({
            needsConfirmation: true, ...preview,
            howTo: 'Связку собирал не ты в этой сессии: покажи план человеку и вызови с confirmed: true только после его явного согласия.',
        });
    };

    const definitions = [
        {
            name: 'update_steps',
            description:
                `Настроить шаги пачкой (до ${MAX_STEP_EDITS}): fields — маппинг полей, title, isActive, credentialId, ` +
                'onError, filter (условия триггера), onDuplicate + duplicateSearch + duplicateUpdate (дубли у экшена). Значение поля — константа или ссылки на поля предыдущих шагов: ' +
                '"{123.email}", "{trigger.email}", "Имя: {123.first} {123.last}"; null — очистить; список — ключом или ' +
                'подписью. Вся пачка проверяется до записи, ответ — поля после записи и ошибки валидации бэка. ' +
                'Шаги JavaScript и Python: code — текст кода, inputs и outputs — полный список входов и выходов ' +
                '[{name, type, from?, value?}] (value входа — как значение поля). Статические кастом-поля любого шага (заведённые человеком: ' +
                'параметры, заголовки, поля ответа, колонки строковых секций) — staticCustomFields и staticCustomFieldsInSections. ' +
                'Связка должна быть остановлена. revert: applyId — откатить пачку. Подробно — describe {topic: "mapping"}, код — describe {topic: "code"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    bundleId: num('ID связки'),
                    steps: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                id: num('ID шага'),
                                fields: { type: 'object', description: '{имя или подпись поля: значение}' },
                                title: str('Название шага'),
                                isActive: bool('Шаг активен'),
                                credentialId: num('Подключение того же приложения'),
                                onError: { type: 'string', enum: ['stop', 'ignore', 'goto'] },
                                onErrorGoTo: num('onError goto: id шага'),
                                filter: { type: 'array', items: { type: 'object' }, description: 'Триггер: [{field: имя поля триггера (или {%id триггера:поле%}), cond, value}], [] — без фильтра' },
                                filterMatch: { type: 'string', enum: ['all', 'any'] },
                                onDuplicate: { type: 'string', enum: ['none', 'skip', 'update_or_create', 'update_only'], description: 'Экшен: что делать, если запись уже есть' },
                                duplicateSearch: { type: 'array', items: { type: 'string' }, description: 'Поля, по которым искать дубль' },
                                duplicateUpdate: { type: 'object', description: 'Что записать в найденный дубль: {поле: значение}' },
                                code: str('Шаг JavaScript/Python: код целиком (заменяет прежний)'),
                                inputs: {
                                    type: 'array',
                                    items: { type: 'object' },
                                    description: 'Шаг JavaScript/Python: ВСЕ входы — [{name, type?, from?, value?}]; name — переменная в коде, ' +
                                        'type — string, int, decimal, boolean, date, datetime, stringArray…; from — прежнее имя при переименовании (ключ новый, ссылки других шагов переписываются); ' +
                                        'value — что подать: "{123.email}" или константа. Не названный в списке вход удаляется',
                                },
                                staticCustomFields: {
                                    type: 'object',
                                    description: 'Статические кастом-поля шага — те, что человек заводит сам (параметры и заголовки кастомного запроса, поля ответа…), ' +
                                        'не динамические из API приложения: {группа: ВСЕ поля группы [{name, type?, from?, value?, children?}]}. ' +
                                        'Группы и поля — get_steps (staticCustomFields). value — только у групп с mappable: true. ' +
                                        'Массив объектов — type "arrayOfObjects" + children [{name, type?, value?}]. Не названное в списке поле удаляется. ' +
                                        'Переименование — {name, from}: ключ пересчитывается, ссылки других шагов и веток переписываются той же пачкой',
                                },
                                staticCustomFieldsInSections: {
                                    type: 'object',
                                    description: 'Статические кастом-поля строковых секций: {секция: {группа: ВСЕ поля [{name, type?, from?, value?}]}}. ' +
                                        'Секции и группы — get_steps (staticCustomFieldsInSections)',
                                },
                                outputs: {
                                    type: 'array',
                                    items: { type: 'object' },
                                    description: 'Шаг JavaScript/Python: ВСЕ выходы — [{name, type?, from?}]; код присваивает переменную с этим именем. ' +
                                        'Переименование — через from (ключ новый, ссылки следующих шагов и веток сервер переписывает); удалить выход, на который ссылаются, нельзя',
                                },
                            },
                            required: ['id'],
                        },
                    },
                    revert: str('applyId пачки, которую откатить'),
                    dryRun: bool('Только проверить и показать, что запишется'),
                    confirmed: bool('Человек согласился менять чужую связку'),
                },
                required: ['bundleId'],
            },
        },
    ];

    /** Всё, что нужно для проверки: связка, шаги с полями, поля предыдущих шагов, подключения. */
    const loadContext = async (bundleId, stepIds) => {
        const { scope, error } = await scopeOr({ bundleId });
        if (error) return { error };

        const [list, steps] = await Promise.all([
            client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: bundleId } }, scope }),
            client.callAll({ verb: 'GET', path: '/bundle/data', query: { filter: { bundleId } }, scope }),
        ]);
        if (!list.ok) return { error: explain(list, { what: 'чтение связки', scope }) };
        const bundle = (list.data ?? []).find((b) => String(b.id) === String(bundleId));
        if (!bundle) return { error: fail(`связка ${bundleId} не найдена`) };
        if (!steps.ok) return { error: explain(steps, { what: 'чтение шагов', scope }) };

        const byId = new Map(steps.data.map((s) => [Number(s.id), s]));
        const trigger = steps.data.find((s) => Number(s.type) === 1) ?? null;

        const prev = new Map();
        await Promise.all(stepIds.filter((id) => byId.has(id)).map(async (id) => {
            const res = await client.call({
                verb: 'GET', path: '/bundle/:bundleId/steps/:id/prev-step-fields', params: { bundleId, id }, scope,
            });
            prev.set(id, (res.ok && Array.isArray(res.data) ? res.data : []).map((p) => {
                const fields = new Map((p.variables ?? []).map((v) => [v.name, { name: v.name, label: typeof v.label === 'string' ? v.label.trim() : v.label }]));
                const byLabel = new Map([...fields.values()].filter((f) => f.label).map((f) => [String(f.label).toLowerCase(), f.name]));
                return { stepId: Number(p.id), fields, byLabel };
            }));
        }));

        return { scope, bundle, byId, trigger, prev };
    };

    /** Элементы динамического списка — когда в поле их нет (data пустой). */
    const enumItemsOf = async (stepId, varName, scope) => {
        const res = await client.call({ verb: 'GET', path: '/bundle/data/var-enum-items/:id', params: { id: stepId }, query: { varName }, scope });
        return res.ok && Array.isArray(res.data) ? res.data.map((i) => ({ key: i.key, label: i.label })) : null;
    };

    const revert = async ({ bundleId, applyId }) => {
        const entry = applies.get(applyId);
        if (!entry) return fail(`applyId ${applyId} не найден или старше 30 минут`);
        if (Number(entry.bundleId) !== Number(bundleId)) return fail(`applyId ${applyId} — от связки ${entry.bundleId}`);

        const { scope, error } = await scopeOr({ bundleId });
        if (error) return error;
        const results = await restore(entry.before, scope);
        audit({ action: 'update_steps_revert', bundleId, applyId, results });
        return ok({ reverted: applyId, results });
    };

    /** Вернуть шаги (и условия веток) к записанному «до». */
    const restore = async (before, scope) => Promise.all(before.map(async (b) => {
        const res = b.branchId
            ? await client.call({ verb: 'PUT', path: '/bundle/:bundleId/branches/:id', params: { bundleId: b.bundleId, id: b.branchId }, body: b.body, scope })
            : await client.call({ verb: 'PUT', path: '/bundle/data/:id', params: { id: b.id }, body: b.body, scope });
        const id = b.branchId ? `ветка ${b.branchId}` : b.id;
        return { id, ...(res.ok ? { restored: true } : { error: explain(res).errors[0] }) };
    }));

    const handlers = {
        async update_steps({ bundleId, steps, revert: applyId, dryRun = false, confirmed = false } = {})
        {
            if (applyId) return revert({ bundleId, applyId });
            if (!Array.isArray(steps) || !steps.length) return fail('steps: нужен хотя бы один шаг (или revert: applyId)');
            if (steps.length > MAX_STEP_EDITS) return fail(`за вызов — до ${MAX_STEP_EDITS} шагов, пришло ${steps.length}`);

            const ids = steps.map((s) => Number(s.id));
            const ctx = await loadContext(bundleId, ids);
            if (ctx.error) return ctx.error;
            const { scope, bundle, byId, trigger, prev } = ctx;

            if (Number(bundle.status) !== 0)
            {
                return fail(`связка ${bundle.id} — ${label(BUNDLE_STATUS, bundle.status)}: бэк правит шаги только у остановленной. ` +
                    'Останови её (bundles_action pause, с согласия человека) и повтори.');
            }

            const needsCreds = steps.some((s) => s.credentialId !== undefined);
            const creds = needsCreds ? await client.callAll({ verb: 'GET', path: '/credentials/list', scope }) : null;
            const credApp = credentialIndex(creds?.ok ? creds.data : []);

            // Правка кода и статических кастом-полей: все шаги связки — с группами и строковыми секциями.
            // Без секций можно стереть поле-массив или поля секций; ссылки на удаляемое ищутся и в секциях других шагов.
            // Ветки — для ссылок в условиях: переименованный ключ переписывается и там.
            const full = new Map();
            const branches = [];
            if (steps.some(isCustomEdit))
            {
                const [res, tree] = await Promise.all([
                    client.callAll({
                        verb: 'GET', path: '/bundle/data',
                        query: { filter: { bundleId: bundle.id }, expand: 'triggerAction.customFieldGroups,triggerAction.rowSections' },
                        scope,
                    }),
                    client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: bundle.id }, expand: 'mainBranch.childBranches' }, scope }),
                ]);
                if (!res.ok) return explain(res, { what: 'чтение кастом-полей шагов', scope });
                for (const s of res.data ?? []) full.set(Number(s.id), s);
                const walk = (b) => {
                    if (!b) return;
                    branches.push({ id: Number(b.id), title: b.title, condition: b.condition });
                    (b.childBranches ?? []).forEach(walk);
                };
                if (tree.ok) walk((tree.data ?? []).find((b) => String(b.id) === String(bundle.id))?.mainBranch);
            }
            const branchUses = (stepId, key) => {
                const tag = refPattern(stepId, key);
                return branches.filter((b) => tag.test(JSON.stringify(b.condition ?? []))).map((b) => `ветка «${b.title ?? b.id}»`);
            };

            const errors = [];
            const warnings = [];
            const plan = [];
            /** Переименованные статические кастом-поля: stepId → Map(прежний ключ → новый). */
            const renames = new Map();

            for (const [i, edit] of steps.entries())
            {
                const where = `шаг #${i + 1} (${edit.id})`;
                const step = byId.get(Number(edit.id));
                if (!step) { errors.push(`${where}: нет в связке ${bundle.id}`); continue; }

                const vars = step.triggerAction?.variables ?? [];
                const byName = new Map(vars.map((v) => [v.name, v]));
                const byLabel = new Map(vars.filter((v) => typeof v.label === 'string').map((v) => [v.label.trim().toLowerCase(), v]));
                const body = {};
                const before = {};
                const changes = [];

                const fieldOf = (key) => byName.get(key) ?? byLabel.get(String(key).trim().toLowerCase());

                /** Значение поля: ссылки → теги, проверки списка и типа. null — ошибка уже записана. */
                const resolveField = async (variable, raw, what = 'поле') => {
                    const resolved = resolveValue(raw, { prev: prev.get(Number(edit.id)) ?? [], triggerId: trigger ? Number(trigger.id) : null });
                    errors.push(...resolved.errors.map((e) => `${where}, ${what} «${variable.name}»: ${e}`));
                    warnings.push(...resolved.warnings.map((e) => `${where}, ${what} «${variable.name}»: ${e}`));
                    if (resolved.value === null || resolved.errors.length) return null;

                    const dynamic = Array.isArray(variable.data) && !variable.data.length && 'data' in variable && !hasTags(resolved.value) && resolved.value !== '';
                    const items = dynamic ? await enumItemsOf(step.id, variable.name, scope) : null;
                    const checked = checkField(variable, resolved.value, { enumItems: items });
                    errors.push(...checked.errors.map((e) => `${where}, ${what} «${variable.name}»: ${e}`));
                    warnings.push(...checked.warnings.map((e) => `${where}, ${what} «${variable.name}»: ${e}`));
                    return checked.errors.length ? null : checked.value;
                };

                for (const [key, raw] of Object.entries(edit.fields ?? {}))
                {
                    const variable = fieldOf(key);
                    if (!variable) { errors.push(`${where}: нет поля «${key}»${suggest(key, vars.map((v) => v.name))}`); continue; }
                    if (variable.name.startsWith('__cw__')) { errors.push(`${where}: «${variable.name}» — ответ визарда подключения, не поле маппинга`); continue; }
                    if (variable.isReadOnly) { errors.push(`${where}: поле «${variable.name}» только для чтения`); continue; }

                    const value = await resolveField(variable, raw);
                    if (value === null) continue;
                    const checked = { value };

                    body.data ??= {};
                    body.data[variable.name] = checked.value;
                    before.data ??= {};
                    before.data[variable.name] = variable.value ?? '';
                    changes.push({ field: variable.name, label: variable.label?.trim?.() ?? variable.label, before: variable.value ?? null, after: checked.value });
                }

                if (edit.title !== undefined) { body.title = edit.title; before.title = step.title ?? ''; changes.push({ title: edit.title }); }
                if (edit.isActive !== undefined) { body.isActive = edit.isActive ? 1 : 0; before.isActive = Number(step.isActive); changes.push({ isActive: Boolean(edit.isActive) }); }

                if (edit.credentialId !== undefined)
                {
                    const problem = credApp.check(step.partnerId, edit.credentialId);
                    if (problem) errors.push(`${where}: ${problem}`);
                    else { body.credentialId = Number(edit.credentialId); before.credentialId = step.credentialId ?? null; changes.push({ credentialId: edit.credentialId }); }
                }

                if (edit.onError !== undefined)
                {
                    if (!(edit.onError in ON_ERROR)) errors.push(`${where}: onError — stop, ignore или goto`);
                    else if (edit.onError === 'goto' && !byId.has(Number(edit.onErrorGoTo))) errors.push(`${where}: onError goto — нужен onErrorGoTo, id шага этой связки`);
                    else
                    {
                        body.errorHandlingType = ON_ERROR[edit.onError];
                        body.errorGoToStepDataId = edit.onError === 'goto' ? Number(edit.onErrorGoTo) : null;
                        before.errorHandlingType = Number(step.errorHandlingType ?? 0);
                        before.errorGoToStepDataId = step.errorGoToStepDataId ?? null;
                        changes.push({ onError: edit.onError, ...(edit.onError === 'goto' ? { goTo: Number(edit.onErrorGoTo) } : {}) });
                    }
                }

                if (edit.filter !== undefined)
                {
                    if (Number(step.type) !== 1) errors.push(`${where}: filter — только у триггера; у экшена фильтр — отдельный шаг-инструмент`);
                    else
                    {
                        const built = buildCondition(edit.filter, edit.filterMatch, { target: 'trigger', triggerStepId: Number(step.id) });
                        if (built.error) errors.push(`${where}: filter: ${built.error}`);
                        else
                        {
                            body.data2 = built.condition;
                            // data2 API не отдаёт; текущий фильтр триггера лежит в triggerAction.filter.
                            before.data2 = step.triggerAction?.filter ?? [];
                            changes.push({ filter: built.condition });
                        }
                    }
                }

                // Дубли: что делать, по каким полям искать, что писать в найденный (Action::dupAction, data2, data3).
                if (edit.onDuplicate !== undefined || edit.duplicateSearch !== undefined || edit.duplicateUpdate !== undefined)
                {
                    const ta = step.triggerAction ?? {};
                    if (Number(step.type) !== 2 || !Number(ta.isDupActionApplicable))
                    {
                        errors.push(`${where}: у «${ta.label ?? edit.id}» нет встроенного поиска дублей (onDuplicate). ${FIND_OR_CREATE_STEPS}`);
                    }
                    else
                    {
                        const mode = edit.onDuplicate !== undefined ? ON_DUPLICATE[edit.onDuplicate] : Number(step.dupAction ?? 1);
                        if (mode === undefined) errors.push(`${where}: onDuplicate — ${Object.keys(ON_DUPLICATE).join(', ')}`);

                        const search = [];
                        for (const key of edit.duplicateSearch ?? [])
                        {
                            const variable = fieldOf(key);
                            if (!variable) { errors.push(`${where}: поиск дублей — нет поля «${key}»`); continue; }
                            if (!variable.isSearchable) { errors.push(`${where}: по полю «${variable.name}» приложение дубли не ищет`); continue; }
                            const filled = body.data?.[variable.name] ?? variable.value;
                            if (filled === undefined || filled === null || filled === '') errors.push(`${where}: поле поиска дублей «${variable.name}» пустое — замапь его`);
                            search.push(variable.name);
                        }
                        const savedSearch = Array.isArray(ta.dupSearch) ? ta.dupSearch.length : Object.keys(ta.dupSearch ?? {}).length;
                        if (mode > 1 && edit.duplicateSearch !== undefined && !search.length) errors.push(`${where}: для onDuplicate нужно хотя бы одно поле в duplicateSearch`);
                        if (mode > 1 && edit.duplicateSearch === undefined && !savedSearch) errors.push(`${where}: для onDuplicate укажи duplicateSearch — по каким полям искать дубль`);

                        const update = {};
                        for (const [key, raw] of Object.entries(edit.duplicateUpdate ?? {}))
                        {
                            const variable = fieldOf(key);
                            if (!variable) { errors.push(`${where}: обновление дубля — нет поля «${key}»`); continue; }
                            if (!variable.isUpdatable) { errors.push(`${where}: поле «${variable.name}» у найденной записи не обновляется`); continue; }
                            const value = await resolveField(variable, raw, 'обновление дубля, поле');
                            if (value !== null) update[variable.name] = value;
                        }

                        if (mode !== undefined)
                        {
                            body.dupAction = mode;
                            before.dupAction = Number(step.dupAction ?? 1);
                            if (edit.duplicateSearch !== undefined) { body.data2 = Object.fromEntries(search.map((n) => [n, true])); before.data2 = ta.dupSearch ?? []; }
                            if (Object.keys(update).length) { body.data3 = update; before.data3 = ta.dupData ?? []; }
                            changes.push({
                                onDuplicate: Object.keys(ON_DUPLICATE).find((k) => ON_DUPLICATE[k] === mode),
                                ...(search.length ? { duplicateSearch: search } : {}),
                                ...(Object.keys(update).length ? { duplicateUpdate: update } : {}),
                            });
                        }
                    }
                }

                // Код (JavaScript/Python) и статические кастом-поля шага.
                // Одна запись, как у фронта: бэк разбирает customFields раньше data (ksort), так что значения
                // новых полей принимаются тем же запросом.
                if (isCustomEdit(edit))
                {
                    const planned = await planCustomEdit(full.get(Number(edit.id)) ?? step, edit, {
                        where, errors, warnings,
                        resolve: (raw, variable, what) => resolveField(variable, raw, what),
                        usage: (key) => [...referencesTo([...(full.size ? full : byId).values()], step.id, key), ...branchUses(step.id, key)],
                    });
                    if (planned)
                    {
                        if (planned.renamed.size) renames.set(Number(edit.id), planned.renamed);
                        if (planned.body.customFields) { body.customFields = planned.body.customFields; before.customFields = planned.before.customFields; }
                        if (planned.body.data) body.data = { ...(body.data ?? {}), ...planned.body.data };
                        if (planned.before.data) before.data = { ...(before.data ?? {}), ...planned.before.data };
                        changes.push(...planned.changes);
                    }
                }

                // Обязательные, которые останутся пустыми после записи, — видно и в dryRun, до записи.
                const stillMissing = vars.filter((v) => v.isRequired && !String(v.name).startsWith('__cw__'))
                    .filter((v) => {
                        const after = body.data && v.name in body.data ? body.data[v.name] : v.value;
                        return after === undefined || after === null || after === '';
                    }).map((v) => v.name);

                if (Object.keys(body).length) plan.push({ id: Number(edit.id), name: step.triggerAction?.label ?? `шаг ${edit.id}`, body, before, changes, ...(stillMissing.length ? { missingRequired: stillMissing } : {}) });
            }

            if (errors.length) return fail(...errors);
            if (!plan.length) return ok({ note: 'менять нечего', ...(warnings.length ? { warnings } : {}) });

            // Переименование меняет ключ поля (правило фронта: ключ — от группы и имени). Ссылки на прежний
            // ключ в других шагах и условиях веток переписываются той же пачкой, чтобы маппинг не сбился.
            const rewires = planRewires({ steps: [...full.values()], branches, renames });
            const rewired = [];
            for (const [id, r] of rewires.steps)
            {
                const step = full.get(id);
                const p = plan.find((x) => x.id === id);
                const stepName = step?.triggerAction?.label ?? `шаг ${id}`;
                rewired.push({ id, step: stepName, fields: r.fields.map((f) => ({ field: f.field, before: f.before, after: f.after })) });
                if (p)
                {
                    // Шаг и сам правится в пачке: его значения важнее, ссылки в них переписываются ниже.
                    for (const [k, v] of Object.entries(r.data ?? {}))
                    {
                        if (p.body.data && k in p.body.data) continue;
                        p.body.data = { ...(p.body.data ?? {}), [k]: v };
                        p.before.data = { ...(p.before.data ?? {}), [k]: r.dataBefore[k] };
                    }
                    if (r.data3 && !p.body.data3) { p.body.data3 = r.data3; p.before.data3 = r.data3Before; }
                    p.changes.push({ rewired: r.fields.map((f) => f.field) });
                }
                else
                {
                    plan.push({
                        id, name: stepName,
                        body: { ...(r.data ? { data: r.data } : {}), ...(r.data3 ? { data3: r.data3 } : {}) },
                        before: { ...(r.dataBefore ? { data: r.dataBefore } : {}), ...(r.data3Before ? { data3: r.data3Before } : {}) },
                        changes: [{ rewired: r.fields.map((f) => f.field) }],
                        rewireOnly: true,
                    });
                }
            }
            if (renames.size)
            {
                // Значения, записанные этой же пачкой со ссылкой на прежний ключ, — тоже на новый.
                for (const p of plan) if (p.body.data) p.body.data = rewriteDeep(p.body.data, renames);
                // Сначала шаги с переименованием: новые ключи должны появиться раньше ссылок на них.
                plan.sort((a, b) => Number(renames.has(b.id)) - Number(renames.has(a.id)) || Number(Boolean(a.rewireOnly)) - Number(Boolean(b.rewireOnly)));
            }

            const reason = own(bundle.id) ? null : `связка ${bundle.id} «${bundle.title}» создана не в этой сессии`;
            const preview = {
                bundle: { id: bundle.id, title: bundle.title },
                willChange: plan.filter((p) => !p.rewireOnly).map((p) => ({ id: p.id, step: p.name, changes: p.changes, ...(p.missingRequired ? { missingRequiredAfter: p.missingRequired } : {}) })),
                ...(rewired.length || rewires.branches.length
                    ? { rewired: {
                        why: 'у переименованных полей новый ключ — ссылки на них в других шагах и ветках переписываются',
                        steps: rewired,
                        ...(rewires.branches.length ? { branches: rewires.branches.map((b) => ({ branchId: b.branchId, title: b.title })) } : {}),
                    } }
                    : {}),
                ...(warnings.length ? { warnings } : {}),
            };
            const stop = await gate({
                needed: Boolean(reason), dryRun, confirmed, preview,
                message: `Изменить ${plan.length} шаг(ов)${rewires.branches.length ? ` и ${rewires.branches.length} ветк(и)` : ''} в ${reason}?\n` +
                    plan.map((p) => `• ${p.id} ${p.name}: ${p.rewireOnly ? 'ссылки на переименованные поля' : `${p.changes.length} изменений`}`).join('\n'),
            });
            if (stop) return stop;

            const written = [];
            const fault = async (what, why) => {
                const restored = written.length ? await restore(written.map((w) => w.undo), scope) : [];
                audit({ action: 'update_steps', bundleId: bundle.id, failedAt: what, error: why, restored });
                return fail(`${what}: ${why}. ` +
                    (written.length ? `Уже записанное возвращено: ${restored.map((r) => `${r.id}${r.error ? ` — не удалось: ${r.error}` : ''}`).join(', ')}` : 'Ничего не записано.'));
            };
            for (const p of plan)
            {
                const res = await client.call({ verb: 'PUT', path: '/bundle/data/:id', params: { id: p.id }, body: p.body, scope });
                if (!res.ok) return fault(`шаг ${p.id} (${p.name})`, explain(res, { what: 'запись шага', scope }).errors[0]);
                written.push({ undo: { id: p.id, body: p.before } });
            }
            for (const b of rewires.branches)
            {
                const res = await client.call({ verb: 'PUT', path: '/bundle/:bundleId/branches/:id', params: { bundleId: bundle.id, id: b.branchId }, body: { condition: b.after }, scope });
                if (!res.ok) return fault(`ветка ${b.branchId} (${b.title})`, explain(res, { what: 'запись условия ветки', scope }).errors[0]);
                written.push({ undo: { branchId: b.branchId, bundleId: bundle.id, body: { condition: b.before } } });
            }

            const entry = applies.put({ bundleId: bundle.id, before: written.map((w) => w.undo) });
            audit({ action: 'update_steps', bundleId: bundle.id, applyId: entry.id, changes: plan.map((p) => ({ id: p.id, changes: p.changes })), branches: rewires.branches.map((b) => b.branchId) });

            const after = await readSteps(bundle.id, plan.filter((p) => !p.rewireOnly).map((p) => p.id));
            return ok({
                applyId: entry.id,
                steps: after,
                ...(preview.rewired ? { rewired: preview.rewired } : {}),
                ...(warnings.length ? { warnings } : {}),
                note: 'Откатить — update_steps {bundleId, revert: applyId} в течение 30 минут.',
            });
        },
    };

    return { definitions, handlers };
};
