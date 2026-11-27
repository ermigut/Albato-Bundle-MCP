/**
 * Клиент API связок: ядро + контекст «воркспейс → спейс».
 *
 * Связки живут в спейсе: контроллеры bundle висят на WorkspaceBehaviour + SpaceBehaviour.
 * - WorkspaceId: без заголовка бэк берёт единственный СВОЙ воркспейс; два своих — 400
 *   Invalid Workspace ID.
 * - SpaceId: без заголовка бэк берёт спейс, только если доступ у пользователя к одному
 *   спейсу воркспейса; иначе 400 Invalid Space ID (api/models/behaviour/SpaceBehaviour.php).
 *
 * Поэтому клиент сам читает дерево доступных спейсов и ставит оба заголовка:
 * - один воркспейс и один спейс — молча;
 * - запрос про связку (bundleId) — спейс связки: ищем пробой во всех спейсах, запоминаем;
 *   get_bundles узнаёт спейсы связок даром;
 * - явно заданные workspaceId/spaceId — главнее.
 * Где спейс выбрать нельзя, тул спрашивает его у модели (scopeFor → ошибка со списком).
 */

import { AlbatoClient } from '@albato/mcp-core/client';

export const WORKSPACE_HEADER = 'WorkspaceId';
export const SPACE_HEADER = 'SpaceId';

/** Пути вне воркспейса: по ним и узнают, какие воркспейсы есть. */
const NO_CONTEXT = [/^\/workspaces$/, /^\/user\/profile$/];
/** Пути воркспейса без спейса: дерево спейсов. */
const WORKSPACE_ONLY = /^\/workspaces\/:?\w+/;

const asId = (value) => (value === undefined || value === null || value === '' ? null : Number(value));

/** Родной воркспейс — самый ранний из своих (id с id пользователя не совпадает у новых). */
const nativeOf = (list, userId) => {
    const own = list.filter((w) => userId !== null && String(w.ownerId) === String(userId));
    const pool = own.length ? own : list;
    return [...pool].sort((a, b) => String(a.dateCreated).localeCompare(String(b.dateCreated)))[0];
};

export class BundleClient extends AlbatoClient
{
    constructor(options)
    {
        super(options);
        /** Promise дерева: { workspaces: [{id, title, ..., spaces: [...]}], native } | null */
        this.treePromise = null;
        /** bundleId → {workspaceId, spaceId} или Promise поиска */
        this.bundleSpaces = new Map();
    }

    /**
     * Дерево доступных воркспейсов и спейсов, раз на клиента. Флаги воркспейса (сырые логи)
     * — отсюда же: они приходят в GET /workspaces.
     */
    tree({ refresh = false } = {})
    {
        if (refresh) this.treePromise = null;

        this.treePromise ??= (async () => {
            const res = await this.callAll({ verb: 'GET', path: '/workspaces', headers: {} , noContext: true });
            if (!res.ok)
            {
                this.treePromise = null;
                return { ok: false, errors: res.errors, status: res.status };
            }

            const list = (Array.isArray(res.data) ? res.data : [])
                .filter((w) => Number.isFinite(Number(w?.id)))
                .map((w) => ({
                    id: Number(w.id),
                    title: w.title ?? null,
                    ownerId: w.ownerId ?? null,
                    dateCreated: w.dateCreated ?? null,
                    hasAccessToRawBundleEventLogs: rawLogsFlag(w),
                    ...(w.wlPartnerId ? { wlPartnerId: w.wlPartnerId } : {}),
                    // Часовой пояс — минуты от UTC (180 — Москва); по нему бэк режет сутки статистики.
                    timezone: Number.isFinite(Number(w.timezone)) ? Number(w.timezone) : 0,
                }));

            const workspaces = await Promise.all(list.map(async (w) => {
                const spaces = await this.call({
                    verb: 'GET',
                    path: '/workspaces/:workspaceId/spaces/own',
                    params: { workspaceId: w.id },
                    noContext: true,
                    headers: { [WORKSPACE_HEADER]: w.id },
                });

                return {
                    ...w,
                    spaces: spaces.ok && Array.isArray(spaces.data)
                        ? spaces.data.filter((s) => !s.dateDeleted)
                            .map((s) => ({ id: Number(s.id), title: s.title ?? s.name ?? null }))
                        : [],
                    ...(spaces.ok ? {} : { spacesError: spaces.errors }),
                };
            }));

            let native = workspaces[0]?.id ?? null;
            if (workspaces.length > 1)
            {
                const profile = await this.call({ verb: 'GET', path: '/user/profile', noContext: true });
                native = nativeOf(workspaces, profile.ok ? profile.data?.userId ?? null : null)?.id ?? native;
            }

            return { ok: true, workspaces, native };
        })();

        return this.treePromise;
    }

    /** Все спейсы плоским списком: [{workspaceId, workspaceTitle, spaceId, spaceTitle}]. */
    async spaces()
    {
        const tree = await this.tree();
        if (!tree.ok) return [];

        return tree.workspaces.flatMap((w) => w.spaces.map((s) => ({
            workspaceId: w.id, workspaceTitle: w.title, spaceId: s.id, spaceTitle: s.title,
        })));
    }

    /** Смещение часового пояса воркспейса в минутах. */
    async timezoneOffset(workspaceId)
    {
        const tree = await this.tree();
        if (!tree.ok) return 0;
        return tree.workspaces.find((w) => w.id === Number(workspaceId))?.timezone ?? 0;
    }

    /** Запомнить, где связка, — get_bundles узнаёт это даром. */
    rememberBundle(bundleId, scope)
    {
        this.bundleSpaces.set(String(bundleId), { workspaceId: scope.workspaceId, spaceId: scope.spaceId });
    }

    /** Спейс связки: пробой GET /bundle?filter[id]=… разом во всех спейсах. */
    async locateBundle(bundleId)
    {
        const key = String(bundleId);
        if (!this.bundleSpaces.has(key))
        {
            const search = (async () => {
                const all = await this.spaces();
                if (all.length <= 1)
                {
                    const only = all[0] ?? null;
                    return only ? { workspaceId: only.workspaceId, spaceId: only.spaceId } : null;
                }

                const found = await Promise.all(all.map(async (s) => {
                    const res = await this.call({
                        verb: 'GET',
                        path: '/bundle',
                        query: { filter: { id: bundleId }, 'per-page': 1 },
                        scope: s,
                    });
                    return res.ok && Array.isArray(res.data) && res.data.some((b) => String(b.id) === key) ? s : null;
                }));

                const hit = found.find(Boolean);
                return hit ? { workspaceId: hit.workspaceId, spaceId: hit.spaceId } : null;
            })();

            this.bundleSpaces.set(key, search);
            const result = await search;
            if (result) this.bundleSpaces.set(key, result);
            else this.bundleSpaces.delete(key);
            return result;
        }

        return this.bundleSpaces.get(key);
    }

    /**
     * Контекст запроса для тула: {ok, workspaceId, spaceId} или {ok:false, errors, choices}.
     * Порядок: явный spaceId → спейс связки → единственный спейс → (если required: false)
     * единственный воркспейс без спейса.
     */
    async scopeFor({ spaceId, workspaceId, bundleId, required = true } = {})
    {
        const tree = await this.tree();
        if (!tree.ok)
        {
            return { ok: false, errors: [`не удалось прочитать воркспейсы: ${tree.errors?.join('; ')}`] };
        }

        const all = await this.spaces();

        if (asId(spaceId) !== null)
        {
            const hit = all.find((s) => s.spaceId === asId(spaceId)
                && (asId(workspaceId) === null || s.workspaceId === asId(workspaceId)));
            if (!hit)
            {
                return {
                    ok: false,
                    errors: [`спейса ${spaceId} нет среди доступных. Доступны: ${describeSpaces(all)}`],
                    choices: all,
                };
            }
            return { ok: true, workspaceId: hit.workspaceId, spaceId: hit.spaceId };
        }

        if (asId(bundleId) !== null)
        {
            const found = await this.locateBundle(bundleId);
            if (found) return { ok: true, ...found };
            return { ok: false, errors: [`связка ${bundleId} не найдена ни в одном доступном спейсе (${describeSpaces(all)})`] };
        }

        const pool = asId(workspaceId) === null ? all : all.filter((s) => s.workspaceId === asId(workspaceId));
        if (pool.length === 1) return { ok: true, workspaceId: pool[0].workspaceId, spaceId: pool[0].spaceId };

        if (!required)
        {
            const ws = asId(workspaceId) ?? (tree.workspaces.length === 1 ? tree.workspaces[0].id : tree.native);
            return { ok: true, workspaceId: ws, spaceId: null };
        }

        if (!pool.length)
        {
            return { ok: false, errors: ['у аккаунта нет доступных спейсов: связки смотреть негде'] };
        }

        return {
            ok: false,
            errors: [`спейсов несколько — укажи spaceId. Доступны: ${describeSpaces(pool)}`],
            choices: pool,
        };
    }

    /**
     * Заголовки запроса. Тулы передают scope явно ({workspaceId, spaceId}); без него —
     * единственный воркспейс/спейс, если он один, иначе без заголовков (бэк сам скажет).
     */
    async contextFor(req)
    {
        if (req.noContext || NO_CONTEXT.some((re) => re.test(req.path))) return {};
        if (req.scope) return scopeHeaders(req.scope);
        if (WORKSPACE_ONLY.test(req.path)) return {};

        const scope = await this.scopeFor({ bundleId: req.bundleId, required: false });
        return scope.ok ? scopeHeaders(scope) : {};
    }

    /** Один запрос во всех спейсах: [{scope, res}]. */
    async inEverySpace(req, { all = true } = {})
    {
        const spaces = await this.spaces();
        const run = (s) => (all ? this.callAll({ ...req, scope: s }) : this.call({ ...req, scope: s }));

        return Promise.all(spaces.map(async (s) => ({ scope: s, res: await run(s) })));
    }
}

export const scopeHeaders = (scope) => ({
    ...(asId(scope?.workspaceId) === null ? {} : { [WORKSPACE_HEADER]: scope.workspaceId }),
    ...(asId(scope?.spaceId) === null ? {} : { [SPACE_HEADER]: scope.spaceId }),
});

export const describeSpaces = (spaces) => (spaces.length
    ? spaces.map((s) => `${s.spaceId} «${s.spaceTitle ?? '?'}» (воркспейс ${s.workspaceId} «${s.workspaceTitle ?? '?'}»)`).join(', ')
    : 'нет');

/**
 * Флаг сырых логов воркспейса: ищем и в корне ответа /workspaces, и во вложенных объектах настроек.
 */
export const rawLogsFlag = (workspace) => {
    const candidates = [
        workspace?.hasAccessToRawBundleEventLogs,
        workspace?.settings?.hasAccessToRawBundleEventLogs,
        workspace?.features?.hasAccessToRawBundleEventLogs,
        workspace?.permissions?.hasAccessToRawBundleEventLogs,
    ];
    const value = candidates.find((v) => v !== undefined && v !== null);
    return value === undefined ? null : Boolean(value);
};
