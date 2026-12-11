/**
 * Каркас связки: create_bundle, create_steps, delete_steps, manage_branches.
 * Маппинг полей и подключения — в mapping.mjs (update_steps) и connections.mjs.
 *
 * Пачки: вся пачка проверяется до первой записи (опечатка в 37-м шаге не
 * оставит связку наполовину собранной), пишется по одному (массовых методов у API нет).
 * Если запись всё-таки упала посреди пачки — созданное этой пачкой удаляется в обратном
 * порядке, и в ответе видно, что откатилось.
 *
 * Чужие связки: изменения в связке, которую агент не создал в этой сессии, — только с согласия
 * человека. Свои — без вопросов: это и есть сборка.
 *
 * Формат и правила бэка — docs/step-data-format.md.
 */

import { BUNDLE_STATUS, RUNNING_STATUSES, label } from './statuses.mjs';

export const MAX_STEP_OPS = 100;
/** Веток за вызов manage_branches. */
export const MAX_BRANCH_OPS = 30;
/**
 * Роутер с ветками — инструмент 1068 «Branching» (Action::ALBATO_BRANCH_ROUTER). 1030 «Router» —
 * старый, с переходами gotoSuccess/gotoFailure: веток у него нет, и шаги после него ставить можно.
 */
export const ROUTER = 1068;

/** Операторы условия ветки (ConditionOperator) — словами и кодами. */
export const CONDITION = {
    equals: 1, not_equals: 2, contains: 3, not_contains: 4, begins_with: 5,
    gt: 6, gte: 7, lt: 8, lte: 9, empty: 10, not_empty: 11, in: 12, not_in: 13,
};

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });

const WRITE_FLAGS = {
    dryRun: bool('Только проверить и показать план, без записи'),
    confirmed: bool('Человек согласился на изменение чужой связки. Ставить только после его явного «да»'),
};

/**
 * Подключения пользователя. id подключения НЕ уникален: у разных приложений бывают одинаковые id
 * (маршрут /credentials/:partnerId/:id; живьём — 119 совпадений из 782). Подключение — это пара
 * «приложение + id», и сверять надо её.
 */
export const credentialIndex = (list = []) => {
    const pairs = new Set(list.map((c) => `${Number(c.partnerId)}:${Number(c.id)}`));
    const appsById = new Map();
    for (const c of list)
    {
        const id = Number(c.id);
        if (!appsById.has(id)) appsById.set(id, new Set());
        appsById.get(id).add(Number(c.partnerId));
    }
    return {
        size: list.length,
        /** null — подключение подходит; иначе текст ошибки. */
        check: (partnerId, credentialId) => {
            const id = Number(credentialId);
            if (pairs.has(`${Number(partnerId)}:${id}`)) return null;
            const apps = appsById.get(id);
            return apps?.size
                ? `credentialId ${id} — подключение другого приложения (${[...apps].join(', ')}), а шаг — приложения ${partnerId}`
                : `credentialId ${id} — нет такого подключения (credentials {action: "list", appId: ${partnerId}})`;
        },
    };
};

const isRef = (value) => typeof value === 'string' && value.trim() !== '' && !/^\d+$/.test(value.trim());

export const createBuildTools = ({ client, state, tokenName, elicit, scopeOr, explain, catalog, readTree, appChoices = null }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });
    const remember = (kind, id) => state?.session?.record({ kind, id });
    const own = (bundleId) => Boolean(state?.session?.touched?.('bundle')?.has(String(bundleId)));

    /** Согласие человека — как в bundles_action. null — можно выполнять. */
    const gate = async ({ needed, dryRun, confirmed, message, preview }) => {
        if (dryRun) return ok({ dryRun: true, ...preview });
        if (!needed) return null;

        const answer = elicit ? await elicit({ message, title: 'Изменить' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'человек не подтвердил', ...preview });
        if (confirmed === true) return null;

        return ok({
            needsConfirmation: true,
            ...preview,
            howTo: 'Связку собирал не ты в этой сессии: покажи план человеку и вызови с confirmed: true только ' +
                'после его явного согласия. Сам не подтверждай.',
        });
    };

    /** Связка, её шаги и ветки — одним чтением для проверок пачки. */
    const loadStructure = async (bundleId) => {
        const { scope, error } = await scopeOr({ bundleId });
        if (error) return { error };

        const [list, steps] = await Promise.all([
            client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: bundleId }, expand: 'mainBranch.childBranches' }, scope }),
            client.callAll({ verb: 'GET', path: '/bundle/:bundleId/steps', params: { bundleId }, scope }),
        ]);
        if (!list.ok) return { error: explain(list, { what: 'чтение связки', scope }) };
        const bundle = (list.data ?? []).find((b) => String(b.id) === String(bundleId));
        if (!bundle) return { error: fail(`связка ${bundleId} не найдена`) };
        if (!steps.ok) return { error: explain(steps, { what: 'чтение шагов', scope }) };

        const branches = new Map();
        const walk = (b, parent) => {
            if (!b) return;
            branches.set(Number(b.id), { id: Number(b.id), parentBranchId: parent, title: b.title, condition: b.condition });
            for (const child of b.childBranches ?? []) walk(child, Number(b.id));
        };
        walk(bundle.mainBranch, null);

        return { scope, bundle, steps: steps.data, branches, mainBranchId: Number(bundle.mainBranch?.id) };
    };

    /** Чужая связка или запущенная — причина спросить человека. */
    const needsConsent = (bundle) => {
        if (!own(bundle.id)) return `связка ${bundle.id} «${bundle.title}» создана не в этой сессии`;
        return null;
    };

    const runningNote = (bundle) => (RUNNING_STATUSES.has(Number(bundle.status))
        ? `связка запущена (${label(BUNDLE_STATUS, bundle.status)}) — изменения начнут работать сразу`
        : null);

    /* ───────────────────────── определения ───────────────────────── */

    const definitions = [
        {
            name: 'create_bundle',
            description:
                'Новая пустая связка (статус «настройка не завершена»): title, groupId. Если спейсов несколько — ' +
                'spaceId (спроси человека, в какой). Дальше — create_steps.',
            inputSchema: {
                type: 'object',
                properties: {
                    title: str('Название связки — по смыслу задачи'),
                    groupId: num('ID группы'),
                    spaceId: num('ID спейса — если их несколько'),
                    dryRun: WRITE_FLAGS.dryRun,
                },
                required: ['title'],
            },
        },
        {
            name: 'create_steps',
            description:
                `Добавить шаги пачкой (до ${MAX_STEP_OPS}): триггер, экшены, инструменты. Пачка проверяется ` +
                'целиком до записи; упала запись — созданное пачкой откатывается. Шаг: {type, after?, branchId?, ' +
                'credentialId?, title?, ref?}; type — triggerActionId или id инструмента (search_catalog); ' +
                'after — id шага или ref шага из этой же пачки, после которого встать; "start" — в начало ветки; ' +
                'без after — в конец ветки (главной, если branchId нет). Приложение, выбранное человеком из ' +
                'нескольких похожих (apps.choose в search_catalog), — в chosenApps. Порядок и ветки — describe {topic: "build"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    bundleId: num('ID связки'),
                    steps: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                type: num('triggerActionId или id инструмента'),
                                copyOf: num('Копия этого экшена со всеми настройками — встанет сразу после него (вместо type)'),
                                after: { type: ['number', 'string'], description: 'id шага, ref из пачки или "start"' },
                                branchId: num('Ветка (по умолчанию главная или ветка шага after)'),
                                credentialId: num('Подключение того же приложения'),
                                title: str('Название шага'),
                                ref: str('Метка, чтобы ссылаться на шаг в after следующих шагов'),
                            },
                        },
                    },
                    chosenApps: {
                        type: 'array',
                        items: { type: 'number' },
                        description: 'appId, которые человек сам выбрал из похожих вариантов (apps.choose) — только после его ответа',
                    },
                    ...WRITE_FLAGS,
                },
                required: ['bundleId', 'steps'],
            },
        },
        {
            name: 'delete_steps',
            description:
                'Удалить шаги связки (без восстановления). Удаление ветвления (Branching) удаляет его ветки: шаги первой ' +
                'непустой ветки переезжают на место ветвления, остальные удаляются. В чужой связке — с согласия человека.',
            inputSchema: {
                type: 'object',
                properties: {
                    bundleId: num('ID связки'),
                    ids: { type: 'array', items: { type: 'number' }, description: 'ID шагов' },
                    ...WRITE_FLAGS,
                },
                required: ['bundleId', 'ids'],
            },
        },
        {
            name: 'manage_branches',
            description:
                'Ветки шага-ветвления Branching (1068). action: create (routerStepId, title, conditions, afterBranchId), update ' +
                '(branchId, title, conditions), delete (branchId — вместе с шагами), copy (branchId). Несколько веток — ' +
                'одним вызовом: create/update с branches: [{title, conditions, match}] / [{branchId, …}], встают по порядку. conditions — ' +
                '[{field: "{%шаг:поле%}", cond: "equals"|"not_empty"|…, value}] + match: "all"|"any"; пустой ' +
                'список — ветка «иначе». Операторы — describe {topic: "build"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['create', 'update', 'delete', 'copy'] },
                    bundleId: num('ID связки'),
                    routerStepId: num('create: шаг ветвления Branching (1068)'),
                    branchId: num('update, delete, copy: ветка'),
                    afterBranchId: num('create: после какой ветки встать (по умолчанию — последней)'),
                    title: str('Название ветки'),
                    conditions: { type: 'array', items: { type: 'object' }, description: '[{field, cond, value}]' },
                    match: { type: 'string', enum: ['all', 'any'], description: 'И / ИЛИ между условиями (all)' },
                    branches: {
                        type: 'array',
                        items: { type: 'object' },
                        description: `create, update: пачка до ${MAX_BRANCH_OPS} веток вместо title/conditions — [{title, conditions, match}] или [{branchId, title, conditions, match}]`,
                    },
                    ...WRITE_FLAGS,
                },
                required: ['action', 'bundleId'],
            },
        },
    ];

    /* ───────────────────────── обработчики ───────────────────────── */

    const handlers = {
        async create_bundle({ title, groupId, spaceId, dryRun = false } = {})
        {
            if (!title || !String(title).trim()) return fail('title: нужно название связки');

            const { scope, error } = await scopeOr({ spaceId });
            if (error) return fail(`${error.errors[0]} Спроси человека, в каком спейсе создать связку.`);

            const body = { title: String(title).trim(), ...(groupId ? { groupId } : {}), createByMCP: true };
            if (dryRun) return ok({ dryRun: true, create: body, spaceId: scope.spaceId });

            const res = await client.call({ verb: 'POST', path: '/bundle', body, scope });
            if (!res.ok) return explain(res, { what: 'создание связки', scope });

            const id = res.data?.id;
            remember('bundle', id);
            client.rememberBundle(id, scope);
            audit({ action: 'create_bundle', bundleId: id, spaceId: scope.spaceId, title: body.title });

            return ok({
                bundleId: id,
                title: res.data?.title ?? body.title,
                status: label(BUNDLE_STATUS, res.data?.status),
                spaceId: scope.spaceId,
                mainBranchId: res.data?.mainBranch?.id ?? null,
                next: 'create_steps: триггер, затем экшены',
            });
        },

        async create_steps({ bundleId, steps, chosenApps = [], dryRun = false, confirmed = false } = {})
        {
            if (!Array.isArray(steps) || !steps.length) return fail('steps: нужен хотя бы один шаг');
            if (steps.length > MAX_STEP_OPS) return fail(`за вызов — до ${MAX_STEP_OPS} шагов, пришло ${steps.length}`);

            const s = await loadStructure(bundleId);
            if (s.error) return s.error;

            // Копии шагов (copyOf): бэк ставит копию сразу после оригинала со всеми настройками.
            // Копировать можно экшен — не триггер и не ветвление; в одной пачке с новыми шагами не смешиваем.
            const copies = steps.filter((x) => x.copyOf !== undefined);
            if (copies.length)
            {
                if (copies.length !== steps.length) return fail('copyOf — отдельной пачкой, без новых шагов (у копии своя позиция: сразу после оригинала)');
                await catalog.warm({ triggerActionIds: s.steps.map((x) => x.triggerActionId) });
                const problems = [];
                for (const [i, c] of copies.entries())
                {
                    const original = s.steps.find((x) => Number(x.id) === Number(c.copyOf));
                    const ta = original ? catalog.triggerAction(original.triggerActionId) : null;
                    if (!original) problems.push(`шаг #${i + 1}: шага ${c.copyOf} нет в связке`);
                    else if (Number(original.triggerActionId) === ROUTER) problems.push(`шаг #${i + 1}: ветвление (Branching) не копируется`);
                    else if (ta && !ta.isAction && !ta.instrument) problems.push(`шаг #${i + 1}: триггер не копируется`);
                }
                if (problems.length) return fail(...problems);

                const preview = { bundle: { id: s.bundle.id, title: s.bundle.title }, willCopy: copies.map((c) => c.copyOf) };
                const reason = needsConsent(s.bundle);
                const stop = await gate({ needed: Boolean(reason), dryRun, confirmed, preview, message: `Скопировать шаги ${copies.map((c) => c.copyOf).join(', ')} в ${reason}?` });
                if (stop) return stop;

                const done = [];
                for (const c of copies)
                {
                    const res = await client.call({ verb: 'POST', path: '/bundle/data/copy/:id', params: { id: c.copyOf }, scope: s.scope });
                    done.push({ copyOf: c.copyOf, ...(res.ok ? { id: res.data?.id } : { error: explain(res).errors[0] }) });
                }
                audit({ action: 'copy_steps', bundleId: s.bundle.id, result: done });
                const tree = await readTree(s.bundle.id);
                return ok({ bundleId: s.bundle.id, copied: done, ...(tree ? { branches: tree.branches } : {}) });
            }

            // Каталог: что за type у каждого шага и чьё подключение.
            await catalog.warm({ triggerActionIds: steps.map((x) => x.type) });
            const credIds = [...new Set(steps.map((x) => x.credentialId).filter(Boolean))];
            const creds = credIds.length
                ? await client.callAll({ verb: 'GET', path: '/credentials/list', scope: s.scope })
                : { ok: true, data: [] };
            const credApp = credentialIndex(creds.ok ? creds.data : []);

            const plan = planSteps(steps, s, { catalog, credApp });
            if (plan.errors.length) return fail(...plan.errors.map((e) => `шаг #${e.index + 1}: ${e.error}`));

            // Приложение из нескольких похожих — только по выбору человека (chosenApps).
            if (appChoices)
            {
                if (Array.isArray(chosenApps)) appChoices.choose(chosenApps);
                const unchosen = new Map();
                for (const p of plan.items)
                {
                    const appId = catalog.triggerAction(p.type)?.partnerId;
                    const alternatives = appId ? appChoices.pending(appId) : null;
                    if (alternatives && !unchosen.has(Number(appId))) unchosen.set(Number(appId), { step: p, alternatives });
                }
                if (unchosen.size)
                {
                    return fail(
                        ...[...unchosen].map(([appId, { step, alternatives }]) => {
                            const self = alternatives.find((a) => Number(a.appId) === appId);
                            return `шаг #${step.index + 1} (${step.name}): приложение «${self?.title ?? appId}» (${appId}) — одно из ` +
                                `похожих: ${alternatives.map((a) => `«${a.title}» (${a.appId})`).join(', ')}. Человек не выбирал.`;
                        }),
                        'Покажи человеку варианты с описанием (search_catalog) и спроси, какое взять. «Любой аккаунт» — ' +
                        'про подключение, не про приложение. После его ответа повтори с chosenApps: [appId]; сам не ставь.',
                    );
                }
            }

            const preview = {
                bundle: { id: s.bundle.id, title: s.bundle.title, status: label(BUNDLE_STATUS, s.bundle.status) },
                willCreate: plan.items.map((p) => ({
                    '#': p.index + 1,
                    ...(userRef(p.ref) ? { ref: p.ref } : {}),
                    step: p.name,
                    kind: p.kind,
                    position: p.positionText,
                })),
                ...(runningNote(s.bundle) ? { note: runningNote(s.bundle) } : {}),
            };

            const reason = needsConsent(s.bundle);
            const stop = await gate({
                needed: Boolean(reason), dryRun, confirmed, preview,
                message: `Добавить ${plan.items.length} шаг(ов) в ${reason}?\n` +
                    plan.items.map((p) => `• ${p.name} — ${p.positionText}`).join('\n'),
            });
            if (stop) return stop;

            const created = [];
            const refs = new Map();
            for (const p of plan.items)
            {
                const prevDataId = p.after === 'start' ? 0 : (typeof p.after === 'string' ? refs.get(p.after) : p.after);
                const body = {
                    bundleId: s.bundle.id,
                    type: p.type,
                    branchId: p.branchId,
                    prevDataId: prevDataId ?? 0,
                    level: p.level,
                    ...(p.credentialId ? { credentialId: p.credentialId } : {}),
                    ...(p.title ? { title: p.title } : {}),
                };
                const res = await client.call({ verb: 'POST', path: '/bundle/data', body, scope: s.scope });

                if (!res.ok || !res.data?.id)
                {
                    const why = res.ok ? 'бэк не вернул id шага' : explain(res, { what: 'создание шага', scope: s.scope }).errors[0];
                    const rolledBack = await rollback(created, s.scope);
                    audit({ action: 'create_steps', bundleId: s.bundle.id, failedAt: p.index + 1, error: why, rolledBack });
                    return fail(`шаг #${p.index + 1} (${p.name}): ${why}. ` +
                        (created.length ? `Созданное пачкой откатено: ${rolledBack.deleted.join(', ') || 'нет'}` +
                            (rolledBack.failed.length ? `; не удалось удалить: ${rolledBack.failed.join(', ')}` : '') : 'Ничего не создано.'));
                }

                const id = res.data.id;
                created.push(id);
                if (p.ref) refs.set(p.ref, id);
            }

            audit({ action: 'create_steps', bundleId: s.bundle.id, created });

            const tree = await readTree(s.bundle.id);
            return ok({
                bundleId: s.bundle.id,
                created: plan.items.map((p, i) => ({ id: created[i], ...(userRef(p.ref) ? { ref: p.ref } : {}), step: p.name })),
                ...(tree ? { branches: tree.branches } : {}),
                next: 'поля шагов — get_steps (expand prevFields), маппинг — следующий шаг сборки',
            });
        },

        async delete_steps({ bundleId, ids: raw, dryRun = false, confirmed = false } = {})
        {
            const list = [...new Set((Array.isArray(raw) ? raw : []).map(Number).filter(Number.isFinite))];
            if (!list.length) return fail('ids: нужен хотя бы один ID шага');

            const s = await loadStructure(bundleId);
            if (s.error) return s.error;

            await catalog.warm({ triggerActionIds: s.steps.map((x) => x.triggerActionId) });
            const byId = new Map(s.steps.map((x) => [Number(x.id), x]));
            const missing = list.filter((id) => !byId.has(id));
            if (missing.length) return fail(`шагов ${missing.join(', ')} нет в связке ${bundleId}`);

            const items = list.map((id) => {
                const step = byId.get(id);
                const router = Number(step.triggerActionId) === ROUTER;
                const children = router
                    ? [...s.branches.values()].filter((b) => b.parentBranchId === Number(step.branchId)).map((b) => ({
                        branchId: b.id, title: b.title, steps: s.steps.filter((x) => Number(x.branchId) === b.id).length,
                    }))
                    : [];
                return {
                    id,
                    step: catalog.triggerAction(step.triggerActionId)?.name ?? `type ${step.triggerActionId}`,
                    order: step.level,
                    ...(router && children.length ? { router: true, branches: children } : {}),
                };
            });

            const preview = {
                bundle: { id: s.bundle.id, title: s.bundle.title },
                willDelete: items,
                note: 'без восстановления' + (runningNote(s.bundle) ? `; ${runningNote(s.bundle)}` : ''),
            };
            const reason = needsConsent(s.bundle);
            const stop = await gate({
                needed: Boolean(reason), dryRun, confirmed, preview,
                message: `Удалить ${items.length} шаг(ов) из ${reason}? Восстановления нет.\n` +
                    items.map((x) => `• ${x.id} ${x.step}${x.router ? ' (ветвление — с ветками)' : ''}`).join('\n'),
            });
            if (stop) return stop;

            const done = [];
            // С конца ветки к началу: удаление сдвигает следующие шаги.
            for (const id of [...list].sort((a, b) => (byId.get(b).level ?? 0) - (byId.get(a).level ?? 0)))
            {
                const res = await client.call({ verb: 'POST', path: '/bundle/data/delete/:id', params: { id }, scope: s.scope });
                done.push({ id, ...(res.ok ? { deleted: true } : { error: explain(res).errors[0] }) });
            }

            audit({ action: 'delete_steps', bundleId: s.bundle.id, result: done });
            const tree = await readTree(s.bundle.id);
            return ok({ bundleId: s.bundle.id, done, ...(tree ? { branches: tree.branches } : {}) });
        },

        async manage_branches({ action, bundleId, routerStepId, branchId, afterBranchId, title, conditions, match = 'all', branches: batch, dryRun = false, confirmed = false } = {})
        {
            if (!['create', 'update', 'delete', 'copy'].includes(action)) return fail('action: create, update, delete или copy');
            if (batch !== undefined && !['create', 'update'].includes(action)) return fail('branches — только для create и update');

            const s = await loadStructure(bundleId);
            if (s.error) return s.error;

            if (batch !== undefined) return branchBatch(s, { action, routerStepId, afterBranchId, batch, dryRun, confirmed });

            let condition;
            if (conditions !== undefined)
            {
                const built = buildCondition(conditions, match, { target: 'branch', stepIds: new Set(s.steps.map((x) => Number(x.id))) });
                if (built.error) return fail(built.error);
                condition = built.condition;
            }

            const reason = needsConsent(s.bundle);
            const base = { bundle: { id: s.bundle.id, title: s.bundle.title }, ...(runningNote(s.bundle) ? { note: runningNote(s.bundle) } : {}) };

            if (action === 'create')
            {
                const router = s.steps.find((x) => Number(x.id) === Number(routerStepId));
                if (!router) return fail(`create: routerStepId ${routerStepId} — нет такого шага в связке (нужен шаг ветвления Branching)`);
                if (Number(router.triggerActionId) !== ROUTER) return fail(`create: ветки добавляются только к шагу ветвления Branching (инструмент ${ROUTER}); 1030 «Router» — старый инструмент переходов, веток у него нет`);
                if (!title) return fail('create: нужно title');
                if (afterBranchId !== undefined && s.branches.get(Number(afterBranchId))?.parentBranchId !== Number(router.branchId))
                {
                    return fail(`afterBranchId ${afterBranchId} — не ветка этого ветвления`);
                }

                // Без prevBranchId бэк ставит ветку в начало — по умолчанию добавляем в конец.
                const siblings = [...s.branches.values()].filter((b) => b.parentBranchId === Number(router.branchId));
                const prevBranchId = afterBranchId !== undefined ? Number(afterBranchId) : siblings.at(-1)?.id;
                const body = {
                    parentDataId: Number(routerStepId), title,
                    condition: condition ?? [],
                    ...(prevBranchId !== undefined ? { prevBranchId } : {}),
                };
                const stop = await gate({ needed: Boolean(reason), dryRun, confirmed, preview: { ...base, create: body }, message: `Добавить ветку «${title}» в ${reason}?` });
                if (stop) return stop;

                const res = await client.call({ verb: 'POST', path: '/bundle/:bundleId/branches', params: { bundleId: s.bundle.id }, body, scope: s.scope });
                if (!res.ok || res.data?.errors) return explain(res.ok ? { status: 400, errors: [JSON.stringify(res.data.errors)] } : res, { what: 'создание ветки', scope: s.scope });
                audit({ action: 'branch_create', bundleId: s.bundle.id, branchId: res.data?.id, title });
                // Название бэк хранит отдельно (BranchInfo) и в ответе на создание отдаёт пустым.
                return ok({
                    branchId: res.data?.id, title: res.data?.title || title, condition: res.data?.condition ?? body.condition,
                    position: prevBranchId !== undefined ? `после ветки ${prevBranchId}` : 'первая ветка ветвления',
                });
            }

            const branch = s.branches.get(Number(branchId));
            if (!branch) return fail(`${action}: ветки ${branchId} нет в связке`);
            if (branch.parentBranchId === null) return fail('главную ветку нельзя удалить, скопировать или переназвать');

            if (action === 'update')
            {
                const body = { ...(title !== undefined ? { title } : {}), ...(condition !== undefined ? { condition } : {}) };
                if (!Object.keys(body).length) return fail('update: нужно title и/или conditions');
                const stop = await gate({
                    needed: Boolean(reason), dryRun, confirmed,
                    preview: { ...base, branch: branchId, before: { title: branch.title, condition: branch.condition }, after: body },
                    message: `Изменить ветку «${branch.title}» в ${reason}?`,
                });
                if (stop) return stop;

                const res = await client.call({ verb: 'PUT', path: '/bundle/:bundleId/branches/:id', params: { bundleId: s.bundle.id, id: branchId }, body, scope: s.scope });
                if (!res.ok) return explain(res, { what: 'изменение ветки', scope: s.scope });
                audit({ action: 'branch_update', bundleId: s.bundle.id, branchId, before: { title: branch.title, condition: branch.condition }, after: body });
                return ok({ branchId, title: res.data?.title, condition: res.data?.condition });
            }

            if (action === 'copy')
            {
                const body = { ...(title ? { title } : {}), ...(condition !== undefined ? { condition } : {}) };
                const stop = await gate({ needed: Boolean(reason), dryRun, confirmed, preview: { ...base, copy: branchId, ...body }, message: `Скопировать ветку «${branch.title}» в ${reason}?` });
                if (stop) return stop;

                const res = await client.call({ verb: 'COPY', path: '/bundle/:bundleId/branches/:id', params: { bundleId: s.bundle.id, id: branchId }, body, scope: s.scope });
                if (!res.ok) return explain(res, { what: 'копирование ветки', scope: s.scope });
                audit({ action: 'branch_copy', bundleId: s.bundle.id, branchId, newBranchId: res.data?.id });
                return ok({ copyOf: branchId, branchId: res.data?.id, title: res.data?.title });
            }

            // delete: шаги ветки (и вложенных) удаляются — всегда показываем, что именно.
            const nested = [];
            const collect = (id) => {
                nested.push(id);
                for (const b of s.branches.values()) if (b.parentBranchId === id) collect(b.id);
            };
            collect(branch.id);
            const lost = s.steps.filter((x) => nested.includes(Number(x.branchId))).map((x) => x.id);

            const stop = await gate({
                needed: Boolean(reason) || lost.length > 0, dryRun, confirmed,
                preview: { ...base, deleteBranch: { id: branch.id, title: branch.title }, stepsDeleted: lost },
                message: `Удалить ветку «${branch.title}»${lost.length ? ` и ${lost.length} шаг(ов) в ней` : ''}? Восстановления нет.`,
            });
            if (stop) return stop;

            const res = await client.call({ verb: 'DELETE', path: '/bundle/:bundleId/branches/:id', params: { bundleId: s.bundle.id, id: branchId }, scope: s.scope });
            if (!res.ok) return explain(res, { what: 'удаление ветки', scope: s.scope });
            audit({ action: 'branch_delete', bundleId: s.bundle.id, branchId, stepsDeleted: lost });
            return ok({ deletedBranch: branchId, stepsDeleted: lost });
        },
    };

    /**
     * Пачка веток одним вызовом: всё проверяется до записи, одно согласие на пачку. create — ветки
     * встают друг за другом (первая — после afterBranchId или последней); упала запись — созданные
     * пачкой ветки (они ещё пустые) удаляются.
     */
    const branchBatch = async (s, { action, routerStepId, afterBranchId, batch, dryRun, confirmed }) => {
        if (!Array.isArray(batch) || !batch.length) return fail('branches: нужен хотя бы один элемент');
        if (batch.length > MAX_BRANCH_OPS) return fail(`за вызов — до ${MAX_BRANCH_OPS} веток, пришло ${batch.length}`);

        const reason = needsConsent(s.bundle);
        const base = { bundle: { id: s.bundle.id, title: s.bundle.title }, ...(runningNote(s.bundle) ? { note: runningNote(s.bundle) } : {}) };
        const errors = [];
        const stepIds = new Set(s.steps.map((x) => Number(x.id)));
        const items = batch.map((raw, i) => {
            const err = (text) => { errors.push(`branches[${i}]: ${text}`); return null; };
            if (!raw || typeof raw !== 'object') return err('нужен объект');
            let condition;
            if (raw.conditions !== undefined)
            {
                const built = buildCondition(raw.conditions, raw.match ?? 'all', { target: 'branch', stepIds });
                if (built.error) return err(built.error);
                condition = built.condition;
            }
            return { raw, condition };
        });

        if (action === 'create')
        {
            const router = s.steps.find((x) => Number(x.id) === Number(routerStepId));
            if (!router) return fail(`create: routerStepId ${routerStepId} — нет такого шага в связке (нужен шаг ветвления Branching)`);
            if (Number(router.triggerActionId) !== ROUTER) return fail(`create: ветки добавляются только к шагу ветвления Branching (инструмент ${ROUTER})`);
            const siblings = [...s.branches.values()].filter((b) => b.parentBranchId === Number(router.branchId));
            if (afterBranchId !== undefined && !siblings.some((b) => b.id === Number(afterBranchId))) return fail(`afterBranchId ${afterBranchId} — не ветка этого ветвления`);

            // Одинаковые названия — почти всегда повтор (параллельный вызов, ретрай), а не замысел.
            const taken = new Set(siblings.map((b) => String(b.title ?? '').trim().toLowerCase()));
            items.forEach((it, i) => {
                if (!it) return;
                const t = String(it.raw.title ?? '').trim();
                if (!t) { errors.push(`branches[${i}]: нужно title`); return; }
                if (taken.has(t.toLowerCase())) errors.push(`branches[${i}]: ветка «${t}» у этого ветвления уже есть`);
                taken.add(t.toLowerCase());
            });
            if (errors.length) return fail(...errors);

            const prevBranchId = afterBranchId !== undefined ? Number(afterBranchId) : siblings.at(-1)?.id;
            const preview = {
                ...base, routerStepId: Number(routerStepId),
                willCreate: items.map((it) => ({ title: String(it.raw.title).trim(), condition: it.condition ?? [] })),
                position: prevBranchId !== undefined ? `после ветки ${prevBranchId}, по порядку` : 'первыми, по порядку',
            };
            const stop = await gate({
                needed: Boolean(reason), dryRun, confirmed, preview,
                message: `Добавить ${items.length} ветк(и) в ${reason}?\n` + preview.willCreate.map((b) => `• ${b.title}`).join('\n'),
            });
            if (stop) return stop;

            const created = [];
            let prev = prevBranchId;
            for (const [i, it] of items.entries())
            {
                const body = {
                    parentDataId: Number(routerStepId), title: String(it.raw.title).trim(), condition: it.condition ?? [],
                    ...(prev !== undefined ? { prevBranchId: prev } : {}),
                };
                const res = await client.call({ verb: 'POST', path: '/bundle/:bundleId/branches', params: { bundleId: s.bundle.id }, body, scope: s.scope });
                if (!res.ok || res.data?.errors || !res.data?.id)
                {
                    const why = !res.ok ? explain(res, { what: 'создание ветки', scope: s.scope }).errors[0]
                        : res.data?.errors ? JSON.stringify(res.data.errors) : 'бэк не вернул id ветки';
                    const rolledBack = [];
                    for (const c of [...created].reverse())
                    {
                        const del = await client.call({ verb: 'DELETE', path: '/bundle/:bundleId/branches/:id', params: { bundleId: s.bundle.id, id: c.branchId }, scope: s.scope });
                        if (del.ok) rolledBack.push(c.branchId);
                    }
                    audit({ action: 'branch_create', bundleId: s.bundle.id, failedAt: i, error: why, rolledBack });
                    return fail(`branches[${i}] «${body.title}»: ${why}. ` + (created.length ? `Созданные пачкой ветки удалены: ${rolledBack.join(', ') || 'нет'}` : 'Ничего не создано.'));
                }
                created.push({ branchId: res.data.id, title: body.title, condition: res.data.condition ?? body.condition });
                prev = res.data.id;
            }
            audit({ action: 'branch_create', bundleId: s.bundle.id, created: created.map((c) => c.branchId) });
            return ok({ routerStepId: Number(routerStepId), created, next: 'шаги в ветки — create_steps одной пачкой, у каждого branchId' });
        }

        // update
        items.forEach((it, i) => {
            if (!it) return;
            const b = s.branches.get(Number(it.raw.branchId));
            if (!b) errors.push(`branches[${i}]: ветки ${it.raw.branchId} нет в связке`);
            else if (b.parentBranchId === null) errors.push(`branches[${i}]: главную ветку не переназвать`);
            else if (it.raw.title === undefined && it.condition === undefined) errors.push(`branches[${i}]: нужно title и/или conditions`);
        });
        if (errors.length) return fail(...errors);

        const changes = items.map((it) => {
            const b = s.branches.get(Number(it.raw.branchId));
            return {
                branchId: b.id,
                before: { title: b.title, condition: b.condition },
                after: { ...(it.raw.title !== undefined ? { title: it.raw.title } : {}), ...(it.condition !== undefined ? { condition: it.condition } : {}) },
            };
        });
        const stop = await gate({
            needed: Boolean(reason), dryRun, confirmed, preview: { ...base, willUpdate: changes },
            message: `Изменить ${changes.length} ветк(и) в ${reason}?\n` + changes.map((c) => `• ${c.before.title}`).join('\n'),
        });
        if (stop) return stop;

        const done = [];
        for (const c of changes)
        {
            const res = await client.call({ verb: 'PUT', path: '/bundle/:bundleId/branches/:id', params: { bundleId: s.bundle.id, id: c.branchId }, body: c.after, scope: s.scope });
            done.push(res.ok ? { branchId: c.branchId, title: res.data?.title ?? c.after.title ?? c.before.title } : { branchId: c.branchId, error: explain(res).errors[0] });
        }
        audit({ action: 'branch_update', bundleId: s.bundle.id, changes, result: done });
        return ok({ updated: done });
    };

    /** Откат пачки: созданные шаги — с конца. */
    const rollback = async (created, scope) => {
        const deleted = [];
        const failed = [];
        for (const id of [...created].reverse())
        {
            const res = await client.call({ verb: 'POST', path: '/bundle/data/delete/:id', params: { id }, scope });
            (res.ok ? deleted : failed).push(id);
        }
        return { deleted, failed };
    };

    return { definitions, handlers };
};

/**
 * План пачки шагов: позиция каждого и все ошибки до записи. Моделирует ветки так же, как бэк:
 * триггер — один и первым в главной ветке, ветвление — последним в ветке, after — шаг этой
 * связки или ref из пачки выше.
 */
export const planSteps = (steps, { steps: existing, branches, mainBranchId }, { catalog, credApp = credentialIndex([]) }) => {
    const errors = [];
    const items = [];

    // Модель веток: branchId → [{id|ref, type}] в порядке level.
    const lanes = new Map([...branches.keys()].map((id) => [id, []]));
    for (const st of [...existing].sort((a, b) => (a.level ?? 0) - (b.level ?? 0)))
    {
        const lane = lanes.get(Number(st.branchId)) ?? [];
        lane.push({ key: Number(st.id), type: Number(st.triggerActionId) });
        lanes.set(Number(st.branchId), lane);
    }
    const where = new Map();   // key → branchId
    for (const [b, lane] of lanes) for (const x of lane) where.set(x.key, b);

    const refs = new Set();

    steps.forEach((raw, index) => {
        const type = Number(raw.type);
        const ta = catalog.triggerAction(type);
        const err = (error) => errors.push({ index, error });

        if (!Number.isFinite(type)) return err('нужен type — triggerActionId или id инструмента');
        if (!ta) return err(`type ${type} не найден в каталоге (search_catalog)`);

        const isTrigger = !ta.isAction && !ta.instrument;
        if (raw.ref !== undefined)
        {
            if (!isRef(raw.ref)) return err('ref — строка, не число');
            if (refs.has(raw.ref)) return err(`ref «${raw.ref}» уже есть в пачке`);
        }

        // Ветка и позиция.
        let after = raw.after;
        if (typeof after === 'string' && /^\d+$/.test(after.trim())) after = Number(after);
        let branchId = raw.branchId !== undefined ? Number(raw.branchId) : null;

        if (after !== undefined && after !== null && after !== 'start')
        {
            const key = typeof after === 'string' ? after : Number(after);
            if (typeof key === 'string' && !refs.has(key)) return err(`after: ref «${key}» не задан выше в пачке`);
            if (typeof key === 'number' && !where.has(key)) return err(`after: шага ${key} нет в связке`);
            const actual = where.get(key);
            if (branchId !== null && branchId !== actual) return err(`after: шаг ${key} в ветке ${actual}, а не в ${branchId}`);
            branchId = actual;
        }
        if (branchId === null) branchId = mainBranchId;
        if (!lanes.has(branchId)) return err(`ветки ${branchId} нет в связке`);

        const lane = lanes.get(branchId);
        const isMain = branchId === mainBranchId;

        let position;
        if (after === 'start') position = isMain && !isTrigger && lane[0] && !isActionType(lane[0].type, catalog) ? 1 : 0;
        else if (after === undefined || after === null) position = lane.length;
        else position = lane.findIndex((x) => x.key === (typeof after === 'string' ? after : Number(after))) + 1;

        if (isTrigger)
        {
            if (!isMain) return err('триггер — только в главной ветке');
            if (lane.some((x) => !isActionType(x.type, catalog))) return err('в связке уже есть триггер — он один');
            position = 0;
        }
        else if (isMain && position === 0 && lane.length && !isActionType(lane[0].type, catalog))
        {
            position = 1;   // экшен в начало главной ветки бэк ставит после триггера
        }

        const routerBefore = lane.slice(0, position).some((x) => x.type === ROUTER);
        if (routerBefore) return err('после ветвления (Branching) в той же ветке шагов не бывает — добавляй в его ветки (manage_branches, branchId)');

        if (raw.credentialId !== undefined && credApp.size && ta.partnerId)
        {
            const problem = credApp.check(ta.partnerId, raw.credentialId);
            if (problem) return err(problem);
        }

        const key = raw.ref ?? `#${index + 1}`;
        if (raw.ref) refs.add(raw.ref);
        lane.splice(position, 0, { key, type });
        where.set(key, branchId);

        // Для записи: после кого встать. Позиция 0 — начало ветки.
        const prev = position === 0 ? 'start' : lane[position - 1].key;
        items.push({
            index,
            type,
            ref: raw.ref ?? null,
            name: ta.name ?? `type ${type}`,
            kind: ta.instrument ? 'инструмент' : ta.isAction ? 'экшен' : 'триггер',
            branchId,
            // level — как у фронта: триггер 0, дальше по одному; ветка без триггера (дочерняя или главная
            // без него) начинается с 1. Позиция — на момент записи: шаги пачки пишутся по порядку.
            level: position + (lane[0] && !isActionType(lane[0].type, catalog) ? 0 : 1),
            after: typeof prev === 'string' && prev.startsWith('#') ? `__auto${prev}` : prev,
            positionText: `${isMain ? 'главная ветка' : `ветка ${branchId}`}, позиция ${position}` +
                (position === 0 ? '' : ` (после ${typeof prev === 'number' ? `шага ${prev}` : `«${prev}»`})`),
            credentialId: raw.credentialId,
            title: raw.title,
        });
    });

    // Шаги без ref, на которые сослались автоматически (вставка в конец за шагом из пачки).
    for (const it of items)
    {
        if (typeof it.after === 'string' && it.after.startsWith('__auto#'))
        {
            const n = Number(it.after.slice('__auto#'.length)) - 1;
            const target = items.find((x) => x.index === n);
            if (target && !target.ref) target.ref = `__auto#${n + 1}`;
        }
    }

    return { items, errors };
};

const userRef = (ref) => Boolean(ref) && !String(ref).startsWith('__auto#');

const isActionType = (type, catalog) => {
    const ta = catalog.triggerAction(type);
    return ta ? Boolean(ta.isAction || ta.instrument) : true;
};

/**
 * Поле условия в формате бэка. Ветка (BaseFilterTrait::_isStepKey/_splitKey) — ключ «{<шаг>}:<поле>»:
 * тег {%шаг:поле%} бэк там не узнаёт, и условие молча не срабатывает. Триггер (Trigger::filterData) —
 * голое имя поля: фильтр проверяет сырую запись триггера по ключу. Принимаем тег, ключ и имя.
 */
const conditionField = (raw, target, { stepIds, triggerStepId } = {}) => {
    const text = String(raw).trim();
    const m = text.match(/^\{%(\d+):([^%]+)%\}$/) ?? text.match(/^\{(\d+)\}:(.+)$/);
    if (!m && /[{}%]/.test(text)) return { error: `field «${text}» — нужен тег поля шага {%шаг:поле%}; системные теги и склейки в поле условия не работают (их место — value)` };
    const step = m ? Number(m[1]) : null;
    const name = (m ? m[2] : text).trim();
    if (name.includes(':')) return { error: `field «${text}» — поля строковых секций в условии не поддерживаются` };

    if (target === 'trigger')
    {
        if (step !== null && triggerStepId !== undefined && step !== Number(triggerStepId))
        {
            return { error: `field «${text}» — фильтр триггера проверяет только поля самого триггера (шаг ${triggerStepId}): {%${triggerStepId}:поле%} или имя поля` };
        }
        return { field: name };
    }

    if (step === null) return { error: `field «${text}» — нужен тег поля {%шаг:поле%} (поля предыдущих шагов — get_steps expand: prevFields)` };
    if (stepIds && !stepIds.has(step)) return { error: `field «${text}» — шага ${step} нет в связке` };
    return { field: `{${step}}:${name}` };
};

/**
 * Условие ветки или фильтр триггера: человеческий формат → формат фильтра бэка. [] — ветка «иначе» / без фильтра.
 * opts.target: 'branch' (по умолчанию) | 'trigger'; opts.stepIds — шаги связки, opts.triggerStepId — шаг триггера.
 */
export const buildCondition = (conditions, match = 'all', opts = {}) => {
    if (!Array.isArray(conditions)) return { error: 'conditions — массив [{field, cond, value}]' };
    if (!conditions.length) return { condition: [] };

    const target = opts.target ?? 'branch';
    const fields = [];
    for (const [i, c] of conditions.entries())
    {
        if (!c || typeof c !== 'object') return { error: `conditions[${i}]: нужен объект {field, cond, value}` };
        if (Array.isArray(c.fields))
        {
            if (!c.fields.length) return { error: `conditions[${i}]: пустая группа — бэк её не примет` };
            const inner = buildCondition(c.fields, c.match, opts);
            if (inner.error) return { error: `conditions[${i}].${inner.error}` };
            fields.push(inner.condition);
            continue;
        }
        if (!c.field) return { error: `conditions[${i}]: нужно field — ${target === 'trigger' ? 'имя поля триггера' : 'тег поля {%шаг:поле%}'}` };

        const f = conditionField(c.field, target, opts);
        if (f.error) return { error: `conditions[${i}]: ${f.error}` };

        const cond = typeof c.cond === 'number' ? c.cond : CONDITION[String(c.cond ?? '').toLowerCase()];
        if (!Object.values(CONDITION).includes(cond)) return { error: `conditions[${i}]: cond — одно из ${Object.keys(CONDITION).join(', ')}` };

        fields.push({ type: 'cond', field: f.field, cond, value: c.value === undefined || c.value === null ? '' : String(c.value) });
    }

    // type: 'group' в корне обязателен: без него Filter::_validateFilterGroup отклоняет условие.
    return { condition: { type: 'group', op: match === 'any' ? 0 : 1, fields } };
};
