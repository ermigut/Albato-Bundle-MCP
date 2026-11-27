/**
 * Контекст «воркспейс → спейс → связка»: какие заголовки уходят и как находится спейс.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTools } from '../src/tools.mjs';
import { MANY_SPACES, ONE_SPACE, fakeApi } from './fixtures/fake-api.mjs';

test('один воркспейс и один спейс: заголовки ставятся молча, дерево читается раз', async () => {
    const api = fakeApi({ workspaces: ONE_SPACE, partners: { 23: 'Facebook', 10055: 'HubSpot' } });
    const { handlers } = createTools({ client: api.client });

    const [a, b] = await Promise.all([handlers.get_bundles(), handlers.get_logs()]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.deepEqual(a.data.bundles[0].apps, ['Facebook', 'HubSpot']);
    assert.equal(a.data.bundles[0].status, 'запущена (опрашивает)');

    assert.equal(api.seen.filter((r) => r.path === '/workspaces').length, 1);
    const bundleReq = api.seen.find((r) => r.path === '/bundle');
    assert.equal(bundleReq.ws, '7');
    assert.equal(bundleReq.sp, '70');
    // удалённые связки не нужны
    assert.equal(bundleReq.query['filter[dateDeleted][NULL]'], '');
});

test('несколько спейсов: get_bundles без spaceId собирает все и помечает спейс', async () => {
    const api = fakeApi({ workspaces: MANY_SPACES });
    const { handlers } = createTools({ client: api.client });

    const res = await handlers.get_bundles();
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.bundles.map((b) => [b.id, b.spaceId]).sort(), [[10, 70], [20, 71], [30, 80]]);
    assert.equal(res.data.total, 3);

    const batch = await handlers.get_bundles({ ids: [20, 30, 404] });
    assert.deepEqual(batch.data.bundles.map((b) => b.id).sort(), [20, 30]);
    assert.deepEqual(batch.data.notFound, [404]);
});

test('несколько спейсов: тул без связки и без spaceId просит выбрать спейс', async () => {
    const api = fakeApi({ workspaces: MANY_SPACES });
    const { handlers } = createTools({ client: api.client });

    const res = await handlers.get_logs();
    assert.equal(res.ok, false);
    assert.match(res.errors[0], /укажи spaceId/);
    assert.match(res.errors[0], /71 «Маркетинг»/);

    const chosen = await handlers.get_logs({ spaceId: 80 });
    assert.equal(chosen.ok, true);
    const req = api.seen.findLast((r) => r.path === '/bundle/events');
    assert.equal(req.ws, '8');
    assert.equal(req.sp, '80');
});

test('несколько спейсов: спейс находится по связке, после get_bundles — без проб', async () => {
    const api = fakeApi({ workspaces: MANY_SPACES });
    const { handlers } = createTools({ client: api.client });

    const found = await handlers.get_bundle_tree({ bundleId: 20, checks: false });
    assert.equal(found.ok, true);
    assert.equal(found.data.spaceId, 71);

    const api2 = fakeApi({ workspaces: MANY_SPACES });
    const tools2 = createTools({ client: api2.client });
    await tools2.handlers.get_bundles();
    const before = api2.seen.length;
    await tools2.handlers.get_bundle_tree({ bundleId: 30, checks: false });
    const probes = api2.seen.slice(before).filter((r) => r.path === '/bundle' && r.sp !== '80');
    assert.equal(probes.length, 0);
});

test('несколько спейсов: неизвестный spaceId и связка, которой нигде нет', async () => {
    const api = fakeApi({ workspaces: MANY_SPACES });
    const { handlers } = createTools({ client: api.client });

    const bad = await handlers.get_logs({ spaceId: 999 });
    assert.match(bad.errors[0], /спейса 999 нет/);

    const missing = await handlers.get_bundle_tree({ bundleId: 404 });
    assert.match(missing.errors[0], /не найдена ни в одном/);

    const steps = await handlers.get_steps({ ids: [1] });
    assert.match(steps.errors[0], /bundleId/);
});

test('403 — понятным языком', async () => {
    const api = fakeApi({
        workspaces: ONE_SPACE,
        extra: ({ path }) => (path === '/bundle/events'
            ? new Response(JSON.stringify({ success: false, errors: ['You are not allowed to perform this action.'] }), { status: 403 })
            : null),
    });
    const { handlers } = createTools({ client: api.client });

    const res = await handlers.get_logs();
    assert.match(res.errors[0], /нет прав в спейсе 70/);
});

test('list_workspaces: дерево и флаг сырых логов, без лишних полей воркспейса', async () => {
    const api = fakeApi({ workspaces: MANY_SPACES });
    const { handlers } = createTools({ client: api.client });

    const res = await handlers.list_workspaces();
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.workspaces.map((w) => [w.id, w.rawLogs, w.spaces.length, Boolean(w.native)]),
        [[7, true, 2, true], [8, false, 1, false]]);
    assert.match(res.data.note, /spaceId/);
});
