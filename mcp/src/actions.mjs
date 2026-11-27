/**
 * Управление состоянием связок — два тула:
 *   bundles_action — play / pause / delete / restore / copy / move_to_group по ids,
 *                    группы (create_group / rename_group / delete_group), отмена исторического запуска;
 *   update_bundle  — название, группа, расписание, режим запуска.
 *
 * Безопасность:
 *  - dryRun у всех записей: что изменится, без записи;
 *  - подтверждение человека для play, pause, delete, delete_group со связками, перехода в
 *    исторический режим и для любой операции над многими связками (MASS_CONFIRM и больше).
 *    Хост умеет elicitation — спрашиваем человека мимо модели. Не умеет — первый вызов
 *    отдаёт превью, второй с confirmed: true выполняет; превью модель обязана показать человеку;
 *  - связки — только явным списком ids (никакого «всё в спейсе»), до MAX_IDS за вызов;
 *  - перед play — /bundle/check: неготовые не запускаются, причина — в ответе;
 *  - каждая выполненная запись — в журнал (.state/audit.jsonl) без токенов; созданное — в лог сессии.
 */

import { BUNDLE_STATUS, HISTORIC_RUN_TYPE, LAUNCH_MODE, RUNNING_STATUSES, label } from './statuses.mjs';

export const MAX_IDS = 50;
/** С какого числа связок подтверждение нужно для любого действия. */
export const MASS_CONFIRM = 10;

const CONFIRM_ALWAYS = new Set(['play', 'pause', 'delete']);
const BUNDLE_ACTIONS = ['play', 'pause', 'delete', 'restore', 'copy', 'move_to_group', 'cancel_historic_run'];
const GROUP_ACTIONS = ['create_group', 'rename_group', 'delete_group'];

/** Режим расписания (Schedule.mode). */
export const SCHEDULE_MODE = {
    0: 'свой график', 1: 'одноразово', 2: '1 раз в день', 3: 'ежедневно', 4: 'по дням месяца', 5: 'по дням недели',
};
const SCHEDULE_KEYS = ['mode', 'oneTime', 'frequency', 'startDate', 'endDate', 'timeIntervalFrom', 'timeIntervalTo', 'daysOfWeek', 'daysOfMonth'];

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });

const ids = (value) => [...new Set((Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
    .map(Number).filter(Number.isFinite))];

const WRITE_FLAGS = {
    dryRun: bool('Только показать, что изменится, без записи'),
    confirmed: bool('Человек увидел превью и согласился. Ставить только после его явного «да» в чате'),
};

export const createActionTools = ({ client, state, tokenName, elicit, scopeOr, explain }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });
    const remember = (kind, id) => state?.session?.record({ kind, id });

    /**
     * Согласие человека. Возвращает null — можно выполнять, или готовый ответ тула
     * (превью / отказ). Elicitation главнее confirmed: модель не может согласиться за человека.
     */
    const gate = async ({ needed, dryRun, confirmed, message, preview }) => {
        if (dryRun) return ok({ dryRun: true, ...preview });
        if (!needed) return null;

        const answer = elicit ? await elicit({ message, title: 'Выполнить' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'человек не подтвердил', ...preview });

        if (confirmed === true) return null;
        return ok({
            needsConfirmation: true,
            ...preview,
            howTo: 'Покажи это превью человеку целиком. Только после его явного согласия в чате вызови ' +
                'тот же запрос с confirmed: true. Сам не подтверждай.',
        });
    };

    /** Связки по ids, сгруппированные по спейсам: {groups: [{scope, bundles}], missing}. */
    const loadBundles = async (list, { withSchedule = false } = {}) => {
        const located = await Promise.all(list.map(async (id) => ({ id, scope: await client.scopeFor({ bundleId: id }) })));
        const missing = located.filter((x) => !x.scope.ok).map((x) => x.id);

        const bySpace = new Map();
        for (const { id, scope } of located.filter((x) => x.scope.ok))
        {
            const key = `${scope.workspaceId}:${scope.spaceId}`;
            if (!bySpace.has(key)) bySpace.set(key, { scope, ids: [] });
            bySpace.get(key).ids.push(id);
        }

        const groups = await Promise.all([...bySpace.values()].map(async ({ scope, ids: group }) => {
            const res = await client.call({
                verb: 'GET',
                path: '/bundle',
                query: { filter: { id: { in: group } }, 'per-page': MAX_IDS, ...(withSchedule ? { expand: 'schedule' } : {}) },
                scope,
            });
            return { scope, ids: group, res, bundles: res.ok ? res.data : [] };
        }));

        const failed = groups.find((g) => !g.res.ok);
        if (failed) return { error: explain(failed.res, { what: 'чтение связок', scope: failed.scope }) };

        const found = new Set(groups.flatMap((g) => g.bundles.map((b) => Number(b.id))));
        return { groups, missing: [...missing, ...list.filter((id) => !missing.includes(id) && !found.has(id))] };
    };

    /** Что умеет триггер связки: режимы запуска и типы исторического. null — не узнали. */
    const historicSupport = async (bundleId, scope) => {
        const steps = await client.call({ verb: 'GET', path: '/bundle/:bundleId/steps', params: { bundleId }, query: { 'per-page': 50 }, scope });
        const trigger = steps.ok ? [...steps.data].sort((a, b) => (a.level ?? 0) - (b.level ?? 0))[0] : null;
        if (!trigger) return null;

        const info = await client.call({
            verb: 'GET', path: '/partners/trigger-actions/info',
            query: { filter: { triggerActionId: trigger.triggerActionId }, fields: 'triggerActionId,name,bundleLaunchModes,historicRunTypes' },
        });
        const t = info.ok ? info.data?.[0] : null;
        if (!t) return null;

        const types = t.historicRunTypes && typeof t.historicRunTypes === 'object'
            ? Object.entries(t.historicRunTypes).filter(([, on]) => Number(on)).map(([k]) => Number(k))
            : [];
        return { name: t.name, modes: (t.bundleLaunchModes ?? [0]).map(Number), types };
    };

    const brief = (b) => ({ id: b.id, title: b.title, status: label(BUNDLE_STATUS, b.status), ...(b.dateDeleted ? { deleted: true } : {}) });

    /** Ответ /bundle/play|pause|delete|restore: [{id, status, deleted, error}] → по связкам. */
    const resultRows = (data, before) => (Array.isArray(data) ? data : []).map((r) => ({
        id: r.id,
        title: before.get(Number(r.id))?.title ?? null,
        before: before.has(Number(r.id)) ? label(BUNDLE_STATUS, before.get(Number(r.id)).status) : null,
        after: label(BUNDLE_STATUS, r.status),
        ...(r.deleted ? { deleted: true } : {}),
        ...(r.error ? { error: r.error } : {}),
    }));

    /* ───────────────────────── определения ───────────────────────── */

    const definitions = [
        {
            name: 'bundles_action',
            description:
                `Действие над связками по явному списку ids (до ${MAX_IDS}): play, pause, delete (в корзину), restore, ` +
                'copy, move_to_group, cancel_historic_run; группы: create_group, rename_group, delete_group. ' +
                'play, pause, delete и действия над многими связками — с согласия человека: первый вызов вернёт ' +
                'превью для него. Подробности — describe {topic: "actions"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: [...BUNDLE_ACTIONS, ...GROUP_ACTIONS] },
                    ids: { type: 'array', items: { type: 'number' }, description: 'ID связок' },
                    groupId: num('move_to_group, rename_group, delete_group: ID группы'),
                    name: str('create_group, rename_group: название группы'),
                    title: str('copy: название копии (только для одной связки)'),
                    withBundles: bool('delete_group: удалить и связки группы'),
                    spaceId: num('Группы: ID спейса, если спейсов несколько'),
                    ...WRITE_FLAGS,
                },
                required: ['action'],
            },
        },
        {
            name: 'update_bundle',
            description:
                'Свойства связки: title, groupId, schedule, launchMode (исторический — с согласия человека). ' +
                'Меняется только переданное; ответ — что было и что стало. Поля расписания и режимы — ' +
                'describe {topic: "actions"}; dryRun покажет и доступные частоты.',
            inputSchema: {
                type: 'object',
                properties: {
                    bundleId: num('ID связки'),
                    title: str('Новое название'),
                    groupId: num('ID группы, 0 — без группы'),
                    schedule: { type: 'object', description: 'Меняемые поля расписания' },
                    launchMode: num('0 обычный, 1 исторический'),
                    historicRunType: num('1 все данные, 2 за период'),
                    historicRunConfig: { type: 'object', description: '{timeFrom, timeTo, interval (дней), includeToday}' },
                    ...WRITE_FLAGS,
                },
                required: ['bundleId'],
            },
        },
    ];

    /* ───────────────────────── обработчики ───────────────────────── */

    const groupAction = async ({ action, groupId, name, withBundles = false, spaceId, dryRun, confirmed }) => {
        const { scope, error } = await scopeOr({ spaceId });
        if (error) return error;

        if (action === 'create_group')
        {
            if (!name) return fail('create_group: нужно name');
            const stop = await gate({ needed: false, dryRun, preview: { create: { name }, spaceId: scope.spaceId } });
            if (stop) return stop;
            const res = await client.call({ verb: 'POST', path: '/bundle/group', body: { name }, scope });
            if (!res.ok) return explain(res, { what: 'создание группы', scope });
            audit({ action, spaceId: scope.spaceId, groupId: res.data?.id, name });
            remember('group', res.data?.id);
            return ok({ group: { id: res.data?.id, name: res.data?.name ?? name } });
        }

        if (groupId === undefined) return fail(`${action}: нужен groupId`);
        const current = await client.call({ verb: 'GET', path: '/bundle/group/:id', params: { id: groupId }, scope });
        // Несуществующая группа приходит как success:false с HTTP 200.
        if (!current.ok || !current.data) return fail(`группа ${groupId} не найдена в спейсе ${scope.spaceId}`);

        if (action === 'rename_group')
        {
            if (!name) return fail('rename_group: нужно name');
            const stop = await gate({ needed: false, dryRun, preview: { group: groupId, before: current.data.name, after: name } });
            if (stop) return stop;
            const res = await client.call({ verb: 'PUT', path: '/bundle/group/:id', params: { id: groupId }, body: { name }, scope });
            if (!res.ok) return explain(res, { what: 'переименование группы', scope });
            audit({ action, spaceId: scope.spaceId, groupId, before: current.data.name, after: name });
            return ok({ group: { id: groupId, before: current.data.name, after: res.data?.name ?? name } });
        }

        // delete_group: связки группы — чтобы превью было честным.
        const members = await client.callAll({
            verb: 'GET', path: '/bundle', query: { filter: { groupId, dateDeleted: { NULL: '' } } }, scope,
        });
        const bundles = members.ok ? members.data.map(brief) : [];
        const preview = {
            deleteGroup: { id: groupId, name: current.data.name },
            bundles: withBundles ? { delete: bundles } : { keep: bundles.length, note: 'связки останутся, без группы' },
        };
        const stop = await gate({
            needed: withBundles && bundles.length > 0,
            dryRun, confirmed, preview,
            message: `Удалить группу «${current.data.name}» и ${bundles.length} связок в ней?\n` +
                bundles.map((b) => `• ${b.id} ${b.title} (${b.status})`).join('\n'),
        });
        if (stop) return stop;

        const res = await client.call({
            verb: 'DELETE', path: '/bundle/group/:id', params: { id: groupId },
            query: withBundles ? { withBundles: 'true' } : {}, scope,
        });
        if (!res.ok) return explain(res, { what: 'удаление группы', scope });
        audit({ action, spaceId: scope.spaceId, groupId, withBundles, bundles: bundles.map((b) => b.id) });
        return ok({ deletedGroup: groupId, ...(withBundles ? { deletedBundles: bundles.map((b) => b.id) } : {}) });
    };

    const handlers = {
        async bundles_action(args = {})
        {
            const { action, ids: raw, groupId, title, dryRun = false, confirmed = false } = args;
            if (GROUP_ACTIONS.includes(action)) return groupAction(args);
            if (!BUNDLE_ACTIONS.includes(action)) return fail(`action: одно из ${[...BUNDLE_ACTIONS, ...GROUP_ACTIONS].join(', ')}`);

            const list = ids(raw);
            if (!list.length) return fail(`${action}: нужен явный список ids — массовых действий «по всем» нет`);
            if (list.length > MAX_IDS) return fail(`за вызов — до ${MAX_IDS} связок, пришло ${list.length}`);
            if (action === 'move_to_group' && groupId === undefined) return fail('move_to_group: нужен groupId (0 — без группы)');
            if (action === 'copy' && title && list.length > 1) return fail('copy: title — только для копии одной связки');

            const loaded = await loadBundles(list);
            if (loaded.error) return loaded.error;
            const all = loaded.groups.flatMap((g) => g.bundles);
            const before = new Map(all.map((b) => [Number(b.id), b]));

            // Что реально будет сделано и что пропускается — заранее, чтобы превью не врало.
            const skip = [];
            let plan = all;
            let checks = new Map();

            if (action === 'play')
            {
                const results = await Promise.all(loaded.groups.map((g) => client.call({
                    verb: 'POST', path: '/bundle/check', body: { ids: g.ids }, scope: g.scope,
                })));
                checks = new Map(results.flatMap((r) => (r.ok && Array.isArray(r.data) ? r.data : [])).map((c) => [Number(c.id), c]));

                plan = all.filter((b) => {
                    if (b.dateDeleted) { skip.push({ ...brief(b), reason: 'удалена' }); return false; }
                    if (RUNNING_STATUSES.has(Number(b.status))) { skip.push({ ...brief(b), reason: 'уже запущена' }); return false; }
                    if (Number(b.status) === 3) { skip.push({ ...brief(b), reason: 'настройка не завершена' }); return false; }
                    const c = checks.get(Number(b.id));
                    if (c?.hasErrors)
                    {
                        skip.push({ ...brief(b), reason: 'не готова к запуску', errors: [...(c.bundleErrors ?? []), ...flatStepErrors(c.stepsErrors)] });
                        return false;
                    }
                    return true;
                });
            }
            if (action === 'pause')
            {
                plan = all.filter((b) => {
                    if (!RUNNING_STATUSES.has(Number(b.status))) { skip.push({ ...brief(b), reason: 'не запущена' }); return false; }
                    return true;
                });
            }
            if (action === 'delete') plan = all.filter((b) => (b.dateDeleted ? (skip.push({ ...brief(b), reason: 'уже удалена' }), false) : true));
            if (action === 'restore') plan = all.filter((b) => (!b.dateDeleted ? (skip.push({ ...brief(b), reason: 'не удалена' }), false) : true));
            if (action === 'cancel_historic_run')
            {
                plan = all.filter((b) => {
                    if (!b.historicRun || Number(b.historicRun.status) !== 4 || Number(b.status) !== 0)
                    {
                        skip.push({ ...brief(b), reason: 'нет приостановленного исторического запуска у остановленной связки' });
                        return false;
                    }
                    return true;
                });
            }

            const verbs = {
                play: 'Запустить', pause: 'Остановить', delete: 'Удалить (в корзину)', restore: 'Восстановить',
                copy: 'Скопировать', move_to_group: `Переместить в группу ${groupId}`, cancel_historic_run: 'Отменить исторический запуск',
            };
            const preview = {
                action,
                [action === 'play' ? 'willStart' : 'willChange']: plan.map(brief),
                ...(skip.length ? { skipped: skip } : {}),
                ...(loaded.missing.length ? { notFound: loaded.missing } : {}),
                ...(action === 'play' ? { note: 'после запуска связка тратит операции и транзакции по своему расписанию' } : {}),
            };

            if (!plan.length) return ok({ ...preview, done: [], note: 'нечего выполнять' });

            const stop = await gate({
                needed: CONFIRM_ALWAYS.has(action) || plan.length >= MASS_CONFIRM,
                dryRun, confirmed, preview,
                message: `${verbs[action]} — ${plan.length} связ.:\n${plan.map((b) => `• ${b.id} ${b.title} (${label(BUNDLE_STATUS, b.status)})`).join('\n')}` +
                    (skip.length ? `\n\nПропускаются: ${skip.map((s) => `${s.id} — ${s.reason}`).join('; ')}` : ''),
            });
            if (stop) return stop;

            const planIds = new Set(plan.map((b) => Number(b.id)));
            const done = [];
            const errors = [];

            for (const g of loaded.groups)
            {
                const group = g.ids.filter((id) => planIds.has(id));
                if (!group.length) continue;

                if (['play', 'pause', 'delete', 'restore'].includes(action))
                {
                    const res = await client.call({ verb: 'POST', path: `/bundle/${action}`, body: { ids: group }, scope: g.scope });
                    if (!res.ok) { errors.push(explain(res, { what: action, scope: g.scope }).errors[0]); continue; }
                    done.push(...resultRows(res.data, before));
                }
                else if (action === 'move_to_group')
                {
                    const res = await client.call({
                        verb: 'POST', path: '/bundle/move-to-group/:groupId', params: { groupId }, body: { ids: group }, scope: g.scope,
                    });
                    if (!res.ok) { errors.push(explain(res, { what: 'перемещение в группу', scope: g.scope }).errors[0]); continue; }
                    const moved = new Set((res.data?.ids ?? []).map(Number));
                    done.push(...group.map((id) => ({
                        id, title: before.get(id)?.title, groupId: moved.has(id) ? groupId : before.get(id)?.groupId ?? 0,
                        ...(moved.has(id) ? {} : { error: 'бэк не переместил (связка решения?)' }),
                    })));
                }
                else if (action === 'copy')
                {
                    for (const id of group)
                    {
                        const res = await client.call({
                            verb: 'POST', path: '/bundle/copy/:id', params: { id },
                            body: { ...(title ? { title } : {}), normalizeLevels: true }, scope: g.scope,
                        });
                        if (!res.ok) { done.push({ id, title: before.get(id)?.title, error: explain(res).errors[0] }); continue; }
                        const newId = res.data?.newBundleId ?? res.data?.id ?? null;
                        if (newId) { remember('bundle', newId); client.rememberBundle(newId, g.scope); }
                        done.push({ id, title: before.get(id)?.title, copyId: newId, note: 'копия создаётся остановленной' });
                    }
                }
                else if (action === 'cancel_historic_run')
                {
                    for (const id of group)
                    {
                        const res = await client.call({ verb: 'POST', path: '/bundle/:id/historic-run/cancel', params: { id }, scope: g.scope });
                        done.push({ id, title: before.get(id)?.title, ...(res.ok ? { cancelled: true } : { error: explain(res).errors[0] }) });
                    }
                }
            }

            for (const row of done) if (!row.error) remember('bundle-touched', row.id);
            audit({ action, ids: [...planIds], ...(groupId !== undefined ? { groupId } : {}), result: done, ...(errors.length ? { errors } : {}) });

            return ok({
                action,
                done,
                ...(skip.length ? { skipped: skip } : {}),
                ...(loaded.missing.length ? { notFound: loaded.missing } : {}),
                ...(errors.length ? { errors } : {}),
            });
        },

        async update_bundle({ bundleId, title, groupId, schedule, launchMode, historicRunType, historicRunConfig, dryRun = false, confirmed = false } = {})
        {
            const loaded = await loadBundles(ids(bundleId), { withSchedule: true });
            if (loaded.error) return loaded.error;
            const group = loaded.groups[0];
            const bundle = group?.bundles[0];
            if (!bundle) return fail(`связка ${bundleId} не найдена`);
            const { scope } = group;

            const changes = {};
            if (title !== undefined && title !== bundle.title) changes.title = { before: bundle.title, after: title };
            if (groupId !== undefined && Number(groupId) !== Number(bundle.groupId ?? 0)) changes.groupId = { before: bundle.groupId ?? 0, after: groupId };

            let scheduleBody = null;
            if (schedule && typeof schedule === 'object')
            {
                const unknown = Object.keys(schedule).filter((k) => !SCHEDULE_KEYS.includes(k));
                if (unknown.length) return fail(`schedule: неизвестные поля ${unknown.join(', ')}. Есть: ${SCHEDULE_KEYS.join(', ')}`);

                const current = bundle.schedule ?? {};
                const diff = Object.fromEntries(Object.entries(schedule)
                    .filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(current[k])));
                if (Object.keys(diff).length)
                {
                    scheduleBody = diff;
                    changes.schedule = {
                        before: Object.fromEntries(Object.keys(diff).map((k) => [k, current[k] ?? null])),
                        after: diff,
                        ...(diff.mode !== undefined ? { mode: label(SCHEDULE_MODE, diff.mode) } : {}),
                    };
                }
            }

            const switching = launchMode !== undefined && Number(launchMode) !== Number(bundle.launchMode ?? 0);
            if (switching)
            {
                changes.launchMode = { before: label(LAUNCH_MODE, bundle.launchMode ?? 0), after: label(LAUNCH_MODE, launchMode) };
                if (Number(launchMode) === 1)
                {
                    if (![1, 2].includes(Number(historicRunType))) return fail('исторический режим: нужен historicRunType — 1 все данные, 2 за период');
                    changes.launchMode.historicRunType = label(HISTORIC_RUN_TYPE, historicRunType);
                    if (historicRunConfig) changes.launchMode.historicRunConfig = historicRunConfig;

                    // Исторический режим умеет не каждый триггер: bundleLaunchModes и historicRunTypes
                    // ({"2": 1} — тип 2 доступен) — в каталоге триггеров.
                    const support = await historicSupport(bundle.id, scope);
                    if (support && !support.modes.includes(1))
                    {
                        return fail(`триггер «${support.name}» не поддерживает исторический запуск`);
                    }
                    if (support && support.types.length && !support.types.includes(Number(historicRunType)))
                    {
                        return fail(`триггер «${support.name}» умеет исторический запуск только так: ` +
                            support.types.map((t) => `${t} — ${label(HISTORIC_RUN_TYPE, t)}`).join(', '));
                    }
                }
            }

            // Частоту проверяем по доступным связке — бэк иначе ответит невнятной ошибкой валидации.
            let frequencies = null;
            if (scheduleBody?.frequency !== undefined || dryRun)
            {
                const res = await client.call({ verb: 'GET', path: '/bundle/:id/available-frequency', params: { id: bundle.id }, scope });
                frequencies = res.ok && Array.isArray(res.data) ? res.data.map(Number) : null;
                if (scheduleBody?.frequency !== undefined && frequencies && !frequencies.includes(Number(scheduleBody.frequency)))
                {
                    return fail(`frequency ${scheduleBody.frequency}: связке доступны ${frequencies.join(', ')} (минуты)`);
                }
            }

            const preview = {
                bundle: { id: bundle.id, title: bundle.title, status: label(BUNDLE_STATUS, bundle.status) },
                changes,
                ...(frequencies ? { availableFrequency: frequencies } : {}),
                ...(switching && Number(launchMode) === 1
                    ? { note: 'исторический запуск выгружает историю разом и тратит транзакции на каждую запись' }
                    : {}),
            };
            if (!Object.keys(changes).length) return ok({ ...preview, note: 'менять нечего: значения уже такие' });

            const stop = await gate({
                needed: switching && Number(launchMode) === 1,
                dryRun, confirmed, preview,
                message: `Перевести связку ${bundle.id} «${bundle.title}» в исторический режим ` +
                    `(${label(HISTORIC_RUN_TYPE, historicRunType)})? Выгрузка истории тратит транзакции.`,
            });
            if (stop) return stop;

            const applied = [];
            const fails = [];
            const put = async (what, req) => {
                const res = await client.call({ ...req, params: { id: bundle.id }, scope });
                if (res.ok) applied.push(what);
                else fails.push(`${what}: ${explain(res, { what, scope }).errors[0]}`);
                return res;
            };

            if (changes.title || changes.groupId)
            {
                await put('title/groupId', {
                    verb: 'PUT', path: '/bundle/:id',
                    body: { ...(changes.title ? { title } : {}), ...(changes.groupId ? { groupId } : {}) },
                });
            }
            if (scheduleBody) await put('schedule', { verb: 'PUT', path: '/bundle/:id/schedule', body: scheduleBody });
            if (switching)
            {
                // Смена режима требует расписание (RelationValidator required) — шлём текущее с правками.
                const fullSchedule = { ...pickSchedule(bundle.schedule), ...(scheduleBody ?? {}) };
                await put('launchMode', {
                    verb: 'PUT', path: '/bundle/:id/launch-mode',
                    body: {
                        launchMode: Number(launchMode),
                        schedule: fullSchedule,
                        ...(historicRunType !== undefined ? { historicRunType } : {}),
                        ...(historicRunConfig ? { historicRunConfig } : {}),
                    },
                });
            }

            remember('bundle-touched', bundle.id);
            audit({ action: 'update_bundle', bundleId: bundle.id, changes, applied, ...(fails.length ? { errors: fails } : {}) });

            const after = await client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: bundle.id }, expand: 'schedule' }, scope });
            const now = after.ok ? after.data?.[0] : null;

            return ok({
                bundleId: bundle.id,
                applied,
                ...(fails.length ? { errors: fails } : {}),
                changes,
                ...(now ? {
                    now: {
                        title: now.title, groupId: now.groupId ?? 0, status: label(BUNDLE_STATUS, now.status),
                        launchMode: label(LAUNCH_MODE, now.launchMode ?? 0), schedule: pickSchedule(now.schedule),
                    },
                } : {}),
            });
        },
    };

    return { definitions, handlers };
};

const pickSchedule = (schedule) => Object.fromEntries(SCHEDULE_KEYS
    .filter((k) => schedule && schedule[k] !== undefined).map((k) => [k, schedule[k]]));

/** stepsErrors из /bundle/check — массив или объект {stepId: [ошибки]} — в плоский список строк. */
const flatStepErrors = (stepsErrors) => {
    if (!stepsErrors) return [];
    const entries = Array.isArray(stepsErrors) ? stepsErrors.map((e, i) => [e?.stepId ?? i, e?.errors ?? e]) : Object.entries(stepsErrors);
    return entries.flatMap(([stepId, errs]) => (Array.isArray(errs) ? errs : [errs]).map((e) => `шаг ${stepId}: ${typeof e === 'string' ? e : JSON.stringify(e)}`));
};
