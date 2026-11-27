/**
 * Записи состояния. Главное — безопасность: dryRun ничего не пишет, play/pause/delete
 * без согласия не выполняются, elicitation главнее confirmed, перед play — проверка готовности.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data, status = 200) => new Response(JSON.stringify({ success: status < 400, ...(status < 400 ? { data } : { errors: data }) }), { status });
const bare = (data) => new Response(JSON.stringify(data), { status: 200 });

/** Аккаунт с одним спейсом и состоянием связок, которое меняют записи. */
const setup = ({ elicitAnswer = null } = {}) => {
    const bundles = [
        { id: 1, title: 'Лиды', status: 0, groupId: 0, steps: [], schedule: { mode: 3, frequency: 5, timeIntervalFrom: '00:00:00', timeIntervalTo: '23:59:59' } },
        { id: 2, title: 'Сделки', status: 1, groupId: 0, steps: [] },
        { id: 3, title: 'Не готова', status: 0, groupId: 0, steps: [] },
        { id: 4, title: 'Удалённая', status: 0, groupId: 0, steps: [], dateDeleted: '2026-11-01' },
    ];
    const groups = [{ id: 9, name: 'Продажи' }];
    const workspaces = [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles }] }];
    const writes = [];

    const api = fakeApi({
        workspaces,
        extra: ({ path, u, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (init.method !== 'GET') writes.push({ method: init.method, path, body });

            if (path === '/bundle/check')
            {
                return bare(body.ids.map((id) => ({ id, hasErrors: id === 3, bundleErrors: id === 3 ? ['Нет подключения'] : [], stepsErrors: [] })));
            }
            const verb = /^\/bundle\/(play|pause|delete|restore)$/.exec(path);
            if (verb)
            {
                return bare(body.ids.map((id) => {
                    const b = bundles.find((x) => x.id === id);
                    if (verb[1] === 'play') b.status = 1;
                    if (verb[1] === 'pause') b.status = 0;
                    if (verb[1] === 'delete') b.dateDeleted = 'now';
                    if (verb[1] === 'restore') delete b.dateDeleted;
                    return { id, status: b.status, deleted: Boolean(b.dateDeleted), error: null };
                }));
            }
            const copy = /^\/bundle\/copy\/(\d+)$/.exec(path);
            if (copy) return respond({ newBundleId: 100 + Number(copy[1]) });
            const move = /^\/bundle\/move-to-group\/(\d+)$/.exec(path);
            if (move) return respond({ groupId: Number(move[1]), ids: body.ids });
            if (/^\/bundle\/\d+\/available-frequency$/.test(path)) return respond([1, 5, 15, 60]);
            if (/^\/bundle\/\d+\/schedule$/.test(path)) return respond({ ...body });
            if (/^\/bundle\/\d+\/launch-mode$/.test(path)) return respond({ id: 1 });
            const edit = /^\/bundle\/(\d+)$/.exec(path);
            if (edit && init.method === 'PUT')
            {
                Object.assign(bundles.find((x) => x.id === Number(edit[1])), body);
                return respond({});
            }
            const group = /^\/bundle\/group\/(\d+)$/.exec(path);
            if (group && init.method === 'GET')
            {
                const g = groups.find((x) => x.id === Number(group[1]));
                return g ? respond(g) : new Response(JSON.stringify({ success: false, errors: ['Not found'] }), { status: 200 });
            }
            if (group && init.method === 'DELETE') return respond({ id: Number(group[1]) });
            if (path === '/bundle/group' && init.method === 'POST') return respond({ id: 10, name: body.name });
            if (path === '/bundle' && u.searchParams.get('filter[groupId]')) return respond([]);
            return null;
        },
    });

    const audited = [];
    const state = { audit: { write: (e) => audited.push(e) }, session: { record() {} } };
    const elicit = elicitAnswer ? async () => elicitAnswer : null;
    const { handlers } = createTools({ client: api.client, state, elicit });
    return { handlers, writes, audited, bundles };
};

test('play: без согласия — только превью; неготовая и уже запущенная пропускаются с причиной', async () => {
    const { handlers, writes } = setup();
    const res = await handlers.bundles_action({ action: 'play', ids: [1, 2, 3, 404] });

    assert.equal(res.data.needsConfirmation, true);
    assert.deepEqual(res.data.willStart.map((b) => b.id), [1]);
    assert.deepEqual(res.data.skipped.map((s) => [s.id, s.reason]), [[2, 'уже запущена'], [3, 'не готова к запуску']]);
    assert.deepEqual(res.data.skipped[1].errors, ['Нет подключения']);
    assert.deepEqual(res.data.notFound, [404]);
    assert.match(res.data.howTo, /Сам не подтверждай/);
    assert.equal(writes.filter((w) => w.path === '/bundle/play').length, 0);
});

test('play: с confirmed запускает только готовые и пишет в журнал', async () => {
    const { handlers, writes, audited } = setup();
    const res = await handlers.bundles_action({ action: 'play', ids: [1, 2, 3], confirmed: true });

    assert.deepEqual(res.data.done, [{ id: 1, title: 'Лиды', before: 'остановлена', after: 'запущена (опрашивает)' }]);
    assert.deepEqual(writes.find((w) => w.path === '/bundle/play').body, { ids: [1] });
    assert.equal(audited[0].action, 'play');
    assert.deepEqual(audited[0].ids, [1]);
    assert.equal(audited[0].account, 'default');
});

test('elicitation главнее confirmed: человек отказал — не выполняется даже с confirmed', async () => {
    const { handlers, writes } = setup({ elicitAnswer: 'decline' });
    const res = await handlers.bundles_action({ action: 'pause', ids: [2], confirmed: true });

    assert.equal(res.data.cancelled, true);
    assert.equal(writes.filter((w) => w.path === '/bundle/pause').length, 0);

    const yes = setup({ elicitAnswer: 'accept' });
    const done = await yes.handlers.bundles_action({ action: 'pause', ids: [2] });
    assert.equal(done.data.done[0].after, 'остановлена');
});

test('dryRun ничего не пишет; массовых действий без ids нет', async () => {
    const { handlers, writes } = setup();
    const dry = await handlers.bundles_action({ action: 'delete', ids: [1, 4], dryRun: true });
    assert.equal(dry.data.dryRun, true);
    assert.deepEqual(dry.data.willChange.map((b) => b.id), [1]);
    assert.equal(dry.data.skipped[0].reason, 'уже удалена');
    assert.equal(writes.length, 0);

    const all = await handlers.bundles_action({ action: 'pause' });
    assert.equal(all.ok, false);
    assert.match(all.errors[0], /явный список ids/);
});

test('restore, move_to_group и copy — без подтверждения; копия запоминается', async () => {
    const { handlers, writes } = setup();
    const restored = await handlers.bundles_action({ action: 'restore', ids: [4, 1] });
    assert.deepEqual(restored.data.done.map((d) => d.id), [4]);
    assert.equal(restored.data.skipped[0].reason, 'не удалена');

    const moved = await handlers.bundles_action({ action: 'move_to_group', ids: [1], groupId: 9 });
    assert.deepEqual(moved.data.done, [{ id: 1, title: 'Лиды', groupId: 9 }]);

    const copied = await handlers.bundles_action({ action: 'copy', ids: [1], title: 'Копия' });
    assert.equal(copied.data.done[0].copyId, 101);
    assert.deepEqual(writes.find((w) => w.path === '/bundle/copy/1').body, { title: 'Копия', normalizeLevels: true });
});

test('update_bundle: частота только из доступных; меняется только переданное', async () => {
    const { handlers, writes } = setup();

    const bad = await handlers.update_bundle({ bundleId: 1, schedule: { frequency: 7 } });
    assert.match(bad.errors[0], /доступны 1, 5, 15, 60/);

    const same = await handlers.update_bundle({ bundleId: 1, schedule: { frequency: 5 }, title: 'Лиды' });
    assert.match(same.data.note, /менять нечего/);

    const res = await handlers.update_bundle({ bundleId: 1, title: 'Лиды FB', schedule: { frequency: 15 } });
    assert.deepEqual(res.data.applied, ['title/groupId', 'schedule']);
    assert.deepEqual(res.data.changes.schedule, { before: { frequency: 5 }, after: { frequency: 15 } });
    assert.deepEqual(writes.find((w) => w.path === '/bundle/1/schedule').body, { frequency: 15 });
    assert.deepEqual(writes.find((w) => w.path === '/bundle/1').body, { title: 'Лиды FB' });
});

test('update_bundle: исторический режим — тип обязателен, согласие обязательно, расписание уходит целиком', async () => {
    const { handlers, writes } = setup();

    const noType = await handlers.update_bundle({ bundleId: 1, launchMode: 1 });
    assert.match(noType.errors[0], /historicRunType/);

    const ask = await handlers.update_bundle({ bundleId: 1, launchMode: 1, historicRunType: 1 });
    assert.equal(ask.data.needsConfirmation, true);
    assert.match(ask.data.note, /тратит транзакции/);

    await handlers.update_bundle({ bundleId: 1, launchMode: 1, historicRunType: 1, confirmed: true });
    const sent = writes.find((w) => w.path === '/bundle/1/launch-mode').body;
    assert.equal(sent.launchMode, 1);
    assert.equal(sent.schedule.frequency, 5);
});

test('группы: создание, удаление со связками требует согласия только если связки есть', async () => {
    const { handlers } = setup();
    const created = await handlers.bundles_action({ action: 'create_group', name: 'Новая' });
    assert.deepEqual(created.data.group, { id: 10, name: 'Новая' });

    const missing = await handlers.bundles_action({ action: 'rename_group', groupId: 404, name: 'x' });
    assert.match(missing.errors[0], /не найдена/);

    const del = await handlers.bundles_action({ action: 'delete_group', groupId: 9, withBundles: true });
    assert.deepEqual(del.data, { deletedGroup: 9, deletedBundles: [] });
});
