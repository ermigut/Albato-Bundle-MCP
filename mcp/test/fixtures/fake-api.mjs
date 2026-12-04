/**
 * Фейковый API Albato для оффлайн-тестов: ведёт себя как бэк в части контекста.
 *
 * - WorkspaceId: без заголовка — только если воркспейс у аккаунта один (свой).
 * - SpaceId: без заголовка — только если спейс в воркспейсе один; иначе 400 Invalid Space ID.
 * Запросы копятся в seen: путь, query и заголовки контекста.
 */

import { BundleClient } from '../../src/client.mjs';

const json = (data, status = 200, headers = {}) => new Response(
    JSON.stringify(status < 400 ? { success: true, data } : { success: false, errors: data }),
    { status, headers: { 'x-pagination-page-count': '1', 'x-pagination-total-count': String(Array.isArray(data) ? data.length : 1), ...headers } },
);

/**
 * workspaces: [{id, title, ownerId, dateCreated, hasAccessToRawBundleEventLogs, timezone,
 *               spaces: [{id, title, bundles: [{id, title, status, steps: [...]}]}]}]
 */
export const fakeApi = ({ workspaces, userId = 1, partners = {}, triggerActions = {}, instruments = [], extra = () => null }) => {
    const seen = [];

    const fetchImpl = async (url, init) => {
        const u = new URL(url);
        const path = u.pathname;
        const ws = init.headers.WorkspaceId ?? null;
        const sp = init.headers.SpaceId ?? null;
        seen.push({ path, method: init.method, ws, sp, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : null });

        if (path === '/workspaces') return json(workspaces.map(({ spaces, ...w }) => w));
        // Профиль с expand — данные воркспейса (биллинг): дальше, через extra.
        if (path === '/user/profile' && !u.searchParams.get('expand')) return json({ userId });

        const spacesOwn = /^\/workspaces\/(\d+)\/spaces\/own$/.exec(path);
        if (spacesOwn)
        {
            const w = workspaces.find((x) => String(x.id) === spacesOwn[1]);
            return w ? json(w.spaces.map(({ bundles, ...s }) => ({ ...s, workspaceId: w.id }))) : json(['Not found'], 404);
        }

        // Каталог — вне спейса.
        if (path === '/partners/info')
        {
            const wanted = u.searchParams.getAll('filter[partnerId][in][]').map(Number);
            return json(Object.entries(partners).filter(([id]) => !wanted.length || wanted.includes(Number(id)))
                .map(([id, title]) => ({ partnerId: Number(id), title, shortName: title.toLowerCase() })));
        }
        if (path === '/partners/trigger-actions/info')
        {
            const wanted = u.searchParams.getAll('filter[triggerActionId][in][]').map(Number);
            return json(Object.entries(triggerActions).filter(([id]) => !wanted.length || wanted.includes(Number(id)))
                .map(([id, t]) => ({ triggerActionId: Number(id), ...t })));
        }
        if (path === '/instruments') return json(instruments);

        // Дальше — как WorkspaceBehaviour + SpaceBehaviour.
        const workspace = ws !== null
            ? workspaces.find((w) => String(w.id) === String(ws))
            : (workspaces.length === 1 ? workspaces[0] : null);
        if (!workspace) return json(['Invalid Workspace ID'], 400);

        const space = sp !== null
            ? workspace.spaces.find((s) => String(s.id) === String(sp))
            : (workspace.spaces.length === 1 ? workspace.spaces[0] : null);
        if (!space) return json(['Invalid Space ID'], 400);

        const custom = extra({ path, u, init, workspace, space });
        if (custom) return custom;

        if (path === '/bundle')
        {
            const id = u.searchParams.get('filter[id]');
            const among = u.searchParams.getAll('filter[id][in][]');
            const list = space.bundles.filter((b) => (id === null || String(b.id) === id)
                && (!among.length || among.includes(String(b.id))));
            return json(list.map((b) => ({ ...b, mainBranch: b.mainBranch ?? null })));
        }

        const steps = /^\/bundle\/(\d+)\/steps$/.exec(path);
        if (steps)
        {
            const b = space.bundles.find((x) => String(x.id) === steps[1]);
            return b ? json(b.steps) : json(['Not found'], 404);
        }

        if (path === '/bundle/data')
        {
            const all = space.bundles.flatMap((b) => b.steps.map((st) => ({ ...st, bundleId: b.id })));
            const byBundle = u.searchParams.get('filter[bundleId]');
            const wanted = u.searchParams.getAll('filter[id][in][]').map(Number);
            const list = all.filter((st) => (byBundle === null || String(st.bundleId) === byBundle)
                && (!wanted.length || wanted.includes(Number(st.id))));
            return json(list.map((st) => ({ triggerAction: { variables: [] }, type: st.level === 0 ? 1 : 2, status: 0, ...st })));
        }

        if (path === '/bundle/credentials-wizard')
        {
            return json([{ index: 0, title: 'Аккаунт', required: true, isValid: true, value: 1 }, { index: 1, title: 'Воронка', required: true, isValid: false, value: null }]);
        }

        if (/^\/bundle\/events\/steps\/\d+\/raw-logs$/.test(path))
        {
            if (!workspace.hasAccessToRawBundleEventLogs) return json(['Forbidden'], 403);
            return json([{ dateTime: 'd', requestUrl: 'https://x.test/a?api_key=SECRET&q=1', requestMethod: 'POST',
                requestHeaders: ['Authorization: Bearer SECRET', 'Accept: */*'], requestBody: '{"token":"SECRET","name":"Ann"}',
                responseHeaders: ['HTTP/1.1 401', 'X-A: b'], responseBody: 'x'.repeat(3000) }]);
        }

        if (path === '/bundle/check')
        {
            const body = JSON.parse(init.body);
            return new Response(JSON.stringify(body.ids.map((id) => ({ id, hasErrors: false, bundleErrors: [], stepsErrors: [] }))), { status: 200 });
        }

        if (path === '/bundle/events') return json([{ id: 1, bundleId: 10, status: 3, event: 6, error: null, dateCreated: '2026-11-20 10:00:00' }]);

        return json([]);
    };

    return { seen, client: new BundleClient({ baseUrl: 'https://api.test', token: 't', fetchImpl }) };
};

export const ONE_SPACE = [{
    id: 7, title: 'Мой', ownerId: 1, dateCreated: '2020-01-01', hasAccessToRawBundleEventLogs: false, timezone: 180,
    spaces: [{ id: 70, title: 'Проект', bundles: [
        { id: 10, title: 'Лиды', status: 1, dateUpdated: '2026-11-01', steps: [
            { id: 101, branchId: 1, level: 0, partnerId: 23, triggerActionId: 23011, credentialId: 5, isActive: 1 },
            { id: 102, branchId: 1, level: 1, partnerId: 10055, triggerActionId: 555, credentialId: null, isActive: 1 },
        ] },
    ] }],
}];

export const MANY_SPACES = [
    {
        id: 7, title: 'Мой', ownerId: 1, dateCreated: '2020-01-01', hasAccessToRawBundleEventLogs: true, timezone: 0,
        spaces: [
            { id: 70, title: 'Продажи', bundles: [{ id: 10, title: 'Лиды', status: 1, steps: [] }] },
            { id: 71, title: 'Маркетинг', bundles: [{ id: 20, title: 'Рассылка', status: 0, steps: [] }] },
        ],
    },
    {
        id: 8, title: 'Команда', ownerId: 99, dateCreated: '2024-01-01', hasAccessToRawBundleEventLogs: false, timezone: 0,
        spaces: [{ id: 80, title: 'Общий', bundles: [{ id: 30, title: 'Склад', status: 2, steps: [] }] }],
    },
];
