/**
 * Списки и кастом-поля шага — «+» у поля в связке.
 *
 *   Чтение: get_steps {expand: ["options"]} — у полей-списков варианты (статичные — из поля,
 *   динамические — var-enum-items), признак «можно создать» (creator: какие поля нужны новому
 *   элементу), «можно обновить» (canBeUpdated); наборы кастом-полей шага и их создатели.
 *
 *   Запись — тул step_options:
 *     items          — элементы списка поля, с поиском;
 *     create_item    — создать элемент списка в приложении (этап, тег, статус) — POST create-var-enum-item;
 *     refresh        — перечитать список у приложения — POST update-var-enum;
 *     create_field   — создать кастом-поле в приложении — POST create-custom-field;
 *     refresh_fields — перечитать набор кастом-полей — POST update-custom-vars.
 *   Создание — запись в приложение человека → только с его согласия. Обновление ничего не меняет у
 *   приложения — без вопросов.
 *
 * Ответ создания (ItemCreationResult): 0 — не создано, 1 — создано, но список обновить не удалось,
 * 2 — создано и список обновлён.
 */

import { trim } from '@albato/mcp-core/shape';

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });

export const CREATION_RESULT = { 0: 'не создано', 1: 'создано, но список обновить не удалось — refresh', 2: 'создано' };

const MAX_OPTIONS = 30;
/** Сколько динамических списков подтягивать за один get_steps — каждый это запрос к приложению. */
const MAX_DYNAMIC = 8;
/** Больше полей-списков — без вариантов, только названия: у крупных CRM их десятки, ответ раздувался. */
const MAX_FULL_FIELDS = 10;

const isList = (v) => Array.isArray(v?.data);

const itemsBrief = (items) => (items ?? []).map((i) => ({ key: i.key ?? i.value ?? i.id, label: i.label ?? i.title ?? i.name }));

/** Поля, которые нужны новому элементу (creator.variables), — коротко. */
export const creatorBrief = (creator) => (creator
    ? {
        title: creator.title ?? null,
        fields: (creator.variables ?? []).map((v) => ({
            name: v.name,
            label: typeof v.label === 'string' ? v.label.trim() : v.label,
            ...(v.isRequired ? { required: true } : {}),
            ...(isList(v) && v.data.length ? { values: itemsBrief(v.data).slice(0, MAX_OPTIONS) } : {}),
        })),
    }
    : null);

export const createOptionTools = ({ client, state, tokenName, elicit, scopeOr, explain }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });

    const consent = async ({ confirmed, message, preview }) => {
        const answer = elicit ? await elicit({ message, title: 'Создать' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'человек не подтвердил', ...preview });
        if (confirmed === true) return null;
        return ok({
            needsConfirmation: true, ...preview,
            howTo: 'Это создаст запись в приложении человека. Покажи превью и вызови с confirmed: true только после его «да».',
        });
    };

    const enumItems = async (stepId, varName, scope, { query, rowSectionName } = {}) => {
        const res = await client.call({
            verb: 'GET', path: '/bundle/data/var-enum-items/:id', params: { id: stepId },
            query: { varName, ...(rowSectionName ? { rowSectionName } : {}), ...(query ? { query } : {}) }, scope,
        });
        return res.ok && Array.isArray(res.data) ? itemsBrief(res.data) : null;
    };

    /**
     * Варианты для get_steps expand options: поля-списки шага и наборы кастом-полей.
     * step — как из /bundle/data с expand triggerAction.customVariablesSets.
     */
    const optionsOf = async (step, scope, { onlyFields = null } = {}) => {
        const vars = (step.triggerAction?.variables ?? []).filter((v) => isList(v) && !String(v.name).startsWith('__cw__'));
        const wanted = onlyFields ? vars.filter((v) => onlyFields.has(v.name)) : vars;

        // Полей-списков много — только названия, число вариантов и что можно создать; варианты — step_options items.
        if (!onlyFields && wanted.length > MAX_FULL_FIELDS)
        {
            const sets = Array.isArray(step.triggerAction?.customVariablesSets) ? step.triggerAction.customVariablesSets : [];
            return {
                fields: wanted.map((v) => ({
                    field: v.name,
                    label: typeof v.label === 'string' ? v.label.trim() : v.label,
                    ...(v.data.length ? { optionsCount: v.data.length } : { dynamic: true }),
                    ...(v.creator ? { canCreate: creatorBrief(v.creator) } : {}),
                    ...(v.canBeUpdated ? { refreshable: true } : {}),
                })),
                note: `полей-списков ${wanted.length} — варианты поля: step_options {action: "items", field}`,
                ...(sets.length ? { customFieldSets: sets.map((set) => ({ set: set.name, title: set.title, ...(set.creator ? { canCreate: creatorBrief(set.creator) } : {}) })) } : {}),
            };
        }

        let dynamicLeft = MAX_DYNAMIC;
        const fields = [];
        for (const v of wanted)
        {
            const staticItems = v.data.length ? itemsBrief(v.data) : null;
            let items = staticItems;
            let note = null;
            if (!items)
            {
                if (dynamicLeft > 0) { dynamicLeft -= 1; items = await enumItems(step.id, v.name, scope); }
                else note = 'список не подтянут — step_options {action: "items"}';
            }
            fields.push({
                field: v.name,
                label: typeof v.label === 'string' ? v.label.trim() : v.label,
                ...(items ? { options: items.slice(0, MAX_OPTIONS), ...(items.length > MAX_OPTIONS ? { optionsMore: items.length - MAX_OPTIONS } : {}) } : {}),
                ...(staticItems ? {} : { dynamic: true }),
                ...(v.keyAppendComma || v.keyPrependComma ? { multiple: true } : {}),
                ...(v.dataReplace === false ? { freeText: true } : {}),
                ...(v.creator ? { canCreate: creatorBrief(v.creator) } : {}),
                ...(v.canBeUpdated ? { refreshable: true } : {}),
                ...(note ? { note } : {}),
            });
        }

        const sets = Array.isArray(step.triggerAction?.customVariablesSets) ? step.triggerAction.customVariablesSets : [];
        return {
            fields,
            ...(sets.length
                ? { customFieldSets: sets.map((set) => ({
                    set: set.name,
                    title: set.title,
                    fields: (set.variables ? Object.values(set.variables) : []).length,
                    ...(set.creator ? { canCreate: creatorBrief(set.creator) } : {}),
                })) }
                : {}),
        };
    };

    /** Шаг связки с переменными и наборами кастом-полей. */
    const loadStep = async ({ stepId, bundleId }) => {
        const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : {});
        if (error) return { error: bundleId === undefined ? fail(`${error.errors[0]} — или передай bundleId`) : error };
        const res = await client.call({
            verb: 'GET', path: '/bundle/data',
            query: { filter: { id: stepId }, expand: 'triggerAction.customVariablesSets' }, scope,
        });
        if (!res.ok) return { error: explain(res, { what: 'чтение шага', scope }) };
        const step = res.data?.find((d) => String(d.id) === String(stepId));
        if (!step) return { error: fail(`шаг ${stepId} не найден${bundleId ? '' : ' — передай bundleId'}`) };
        return { step, scope };
    };

    /** Поле по имени или подписи. */
    const fieldOf = (step, key) => {
        const vars = step.triggerAction?.variables ?? [];
        return vars.find((v) => v.name === key)
            ?? vars.find((v) => typeof v.label === 'string' && v.label.trim().toLowerCase() === String(key).trim().toLowerCase());
    };

    /** Проверка item по полям создателя: обязательные заполнены, значения списков — из допустимых. */
    const checkItem = (creator, item) => {
        if (!item || typeof item !== 'object') return [`нужно item — поля: ${(creator.variables ?? []).map((v) => v.name).join(', ')}`];
        const errors = [];
        const names = new Set((creator.variables ?? []).map((v) => v.name));
        for (const key of Object.keys(item)) if (!names.has(key)) errors.push(`у нового элемента нет поля «${key}» (есть: ${[...names].join(', ')})`);
        for (const v of creator.variables ?? [])
        {
            const value = item[v.name];
            if (v.isRequired && (value === undefined || value === null || value === '')) errors.push(`обязательно «${v.name}» (${v.label ?? ''})`);
            if (value !== undefined && isList(v) && v.data.length && !v.data.some((i) => String(i.key) === String(value)))
            {
                errors.push(`«${v.name}»: ${value} — нет среди ${itemsBrief(v.data).slice(0, 10).map((i) => `${i.key} (${i.label})`).join(', ')}`);
            }
        }
        return errors;
    };

    const definitions = [{
        name: 'step_options',
        description:
            'Списки и кастом-поля шага — то, что в связке под кнопкой «+». items — элементы списка поля (query — ' +
            'поиск); create_item — создать элемент списка в приложении (этап, тег, статус: field + item); refresh — ' +
            'перечитать список у приложения; create_field — создать кастом-поле в приложении (set + item); ' +
            'refresh_fields — перечитать набор кастом-полей. Что можно создать и какие поля нужны — get_steps ' +
            '{expand: ["options"]}. Создание — только с согласия человека.',
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['items', 'create_item', 'refresh', 'create_field', 'refresh_fields'] },
                stepId: num('ID шага'),
                bundleId: num('ID связки — если спейсов несколько'),
                field: str('items, create_item, refresh: поле-список (имя или подпись)'),
                rowSection: str('Строковая секция поля, если поле в ней'),
                set: str('create_field, refresh_fields: набор кастом-полей (set из get_steps options)'),
                item: { type: 'object', description: 'create_item, create_field: поля нового элемента (canCreate.fields)' },
                query: str('items: поиск'),
                dryRun: bool('create_*: проверить без записи'),
                confirmed: bool('create_*: человек согласился'),
            },
            required: ['action', 'stepId'],
        },
    }];

    const handlers = {
        async step_options({ action, stepId, bundleId, field, rowSection, set, item, query, dryRun = false, confirmed = false } = {})
        {
            const { step, scope, error } = await loadStep({ stepId, bundleId });
            if (error) return error;
            const stepName = step.triggerAction?.label ?? `шаг ${stepId}`;

            if (['items', 'create_item', 'refresh'].includes(action))
            {
                if (!field) return fail(`${action}: нужно field — поле-список`);
                const v = fieldOf(step, field);
                if (!v) return fail(`у шага «${stepName}» нет поля «${field}»`);
                if (!isList(v)) return fail(`поле «${v.name}» — не список`);

                if (action === 'items')
                {
                    const items = v.data.length && !query ? itemsBrief(v.data) : await enumItems(step.id, v.name, scope, { query, rowSectionName: rowSection });
                    if (!items) return fail(`элементы поля «${v.name}» не прочитались`);
                    return ok({
                        field: v.name, label: v.label?.trim?.() ?? v.label,
                        items: trim(items, { maxItems: 100, maxString: 120 }),
                        ...(v.creator ? { canCreate: creatorBrief(v.creator) } : {}),
                        ...(v.canBeUpdated ? { refreshable: true } : {}),
                    });
                }

                if (action === 'refresh')
                {
                    if (!v.canBeUpdated) return fail(`список поля «${v.name}» приложение обновлять не умеет`);
                    const res = await client.call({
                        verb: 'POST', path: '/bundle/data/update-var-enum/:id', params: { id: step.id },
                        body: { varName: v.name, ...(rowSection ? { rowSectionName: rowSection } : {}) }, scope,
                    });
                    if (!res.ok) return explain(res, { what: 'обновление списка', scope });
                    const items = itemsBrief(res.data?.items);
                    return ok({ field: v.name, result: res.data?.result, items: trim(items, { maxItems: 100, maxString: 120 }) });
                }

                // create_item
                if (!v.creator) return fail(`в список поля «${v.name}» приложение элементы не добавляет`);
                const problems = checkItem(v.creator, item);
                if (problems.length) return fail(...problems.map((p) => `create_item: ${p}`));

                const preview = { step: { id: step.id, name: stepName }, field: v.name, create: item, creator: v.creator.title ?? null };
                if (dryRun) return ok({ dryRun: true, ...preview });
                const stop = await consent({
                    confirmed, preview,
                    message: `Создать в приложении элемент списка «${v.label?.trim?.() ?? v.name}»: ${JSON.stringify(item)}?`,
                });
                if (stop) return stop;

                const before = new Set((await enumItems(step.id, v.name, scope, { rowSectionName: rowSection }) ?? []).map((i) => String(i.key)));
                const res = await client.call({
                    verb: 'POST', path: '/bundle/data/create-var-enum-item/:id', params: { id: step.id },
                    body: { varName: v.name, ...(rowSection ? { rowSectionName: rowSection } : {}), item }, scope,
                });
                if (!res.ok) return explain(res, { what: 'создание элемента', scope });
                const code = Number(res.data?.result);
                audit({ action: 'create_list_item', stepId: step.id, field: v.name, item, result: code });
                if (code === 0) return fail(...(res.data?.errors ?? ['элемент не создан']));

                const after = itemsBrief(res.data?.variable?.data?.length ? res.data.variable.data : await enumItems(step.id, v.name, scope, { rowSectionName: rowSection }));
                const created = after.filter((i) => !before.has(String(i.key)));
                return ok({
                    field: v.name,
                    result: CREATION_RESULT[code] ?? `код ${code}`,
                    ...(created.length ? { created } : {}),
                    next: created.length === 1 ? `значение для поля — update_steps {fields: {"${v.name}": "${created[0].key}"}}` : 'найди новый элемент через items',
                });
            }

            if (action === 'create_field' || action === 'refresh_fields')
            {
                const sets = Array.isArray(step.triggerAction?.customVariablesSets) ? step.triggerAction.customVariablesSets : [];
                if (!set) return fail(`${action}: нужно set — набор кастом-полей. У шага: ${sets.map((s) => `${s.name} «${s.title}»`).join(', ') || 'нет'}`);
                const target = sets.find((s) => s.name === set || String(s.title).toLowerCase() === String(set).toLowerCase());
                if (!target) return fail(`у шага «${stepName}» нет набора «${set}». Есть: ${sets.map((s) => s.name).join(', ') || 'нет'}`);

                if (action === 'refresh_fields')
                {
                    const res = await client.call({ verb: 'POST', path: '/bundle/data/update-custom-vars/:id', params: { id: step.id }, body: { name: target.name }, scope });
                    if (!res.ok) return explain(res, { what: 'обновление кастом-полей', scope });
                    const items = Array.isArray(res.data?.items) ? res.data.items : Object.values(res.data?.items ?? {});
                    return ok({ set: target.name, result: res.data?.result, fields: items.map((f) => ({ name: f.name, label: f.label })).slice(0, 100) });
                }

                if (!target.creator) return fail(`в набор «${target.title}» приложение поля не добавляет`);
                const problems = checkItem(target.creator, item);
                if (problems.length) return fail(...problems.map((p) => `create_field: ${p}`));

                const preview = { step: { id: step.id, name: stepName }, set: target.name, create: item, creator: target.creator.title ?? null };
                if (dryRun) return ok({ dryRun: true, ...preview });
                const stop = await consent({ confirmed, preview, message: `Создать в приложении кастом-поле в наборе «${target.title}»: ${JSON.stringify(item)}?` });
                if (stop) return stop;

                const res = await client.call({ verb: 'POST', path: '/bundle/data/create-custom-field/:id', params: { id: step.id }, body: { name: target.name, item }, scope });
                if (!res.ok) return explain(res, { what: 'создание кастом-поля', scope });
                const code = Number(res.data?.result);
                audit({ action: 'create_custom_field', stepId: step.id, set: target.name, item, result: code });
                if (code === 0) return fail(...(res.data?.errors ?? ['поле не создано']));
                return ok({
                    set: target.name,
                    result: CREATION_RESULT[code] ?? `код ${code}`,
                    ...(res.data?.errors?.length ? { warnings: res.data.errors } : {}),
                    next: 'новое поле — get_steps {expand: ["allFields"]}, маппинг — update_steps',
                });
            }

            return fail('action: items, create_item, refresh, create_field или refresh_fields');
        },
    };

    return { definitions, handlers, optionsOf };
};
