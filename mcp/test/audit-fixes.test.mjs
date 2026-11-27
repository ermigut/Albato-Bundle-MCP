/**
 * Регрессии: дубли у экшена, пустые обязательные видно до записи, копия шага,
 * компактные варианты у шагов с десятками списков, период у logs_report runs.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSessionLog } from '@albato/mcp-core/state';

import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'x-pagination-page-count': '1' } });

const setup = ({ dupApplicable = 1, manyLists = false } = {}) => {
    const lists = manyLists
        ? Array.from({ length: 12 }, (_, i) => ({ name: `l${i}`, label: `List ${i}`, type: 1, value: null, data: [{ key: 'a', label: 'A' }] }))
        : [];
    const steps = [
        { id: 1, bundleId: 10, branchId: 1, level: 0, type: 1, partnerId: 23, triggerActionId: 23011, triggerAction: { label: 'Lead', variables: [{ name: 'email', label: 'Email', type: 1, value: null }] } },
        { id: 2, bundleId: 10, branchId: 1, level: 1, type: 2, partnerId: 37351, triggerActionId: 600, dupAction: 1, triggerAction: {
            label: 'Создать или обновить строку', isDupActionApplicable: dupApplicable, dupSearch: [], dupData: [],
            variables: [
                { name: 'email', label: 'Email', type: 1, value: null, isRequired: true, isSearchable: true, isUpdatable: true },
                { name: 'phone', label: 'Phone', type: 1, value: null, isRequired: true, isSearchable: false, isUpdatable: true },
                { name: 'id', label: 'ID', type: 1, value: null, isSearchable: true, isUpdatable: false },
                ...lists,
            ],
        } },
    ];
    const bundle = { id: 10, title: 'B', status: 0, steps };
    const calls = [];
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [bundle] }] }],
        triggerActions: { 23011: { name: 'Lead', isAction: false, partnerId: 23 }, 600: { name: 'Создать или обновить строку', isAction: true, partnerId: 37351 } },
        extra: ({ path, u, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            calls.push({ method: init.method, path, body, query: Object.fromEntries(u.searchParams) });
            if (path === '/bundle' && init.method === 'GET') return respond([{ ...bundle, mainBranch: { id: 1, childBranches: [] } }]);
            if (path === '/bundle/data' && init.method === 'GET') return respond(steps.filter((s) => !u.searchParams.get('filter[id]') || String(s.id) === u.searchParams.get('filter[id]')));
            if (path === '/bundle/10/steps/2/prev-step-fields') return respond([{ id: 1, variables: [{ name: 'email', label: 'Email' }] }]);
            if (path === '/bundle/data/2' && init.method === 'PUT') return respond({ id: 2 });
            if (path === '/bundle/data/copy/2') return respond({ id: 3 });
            if (path === '/bundle/stats/runs') return respond([]);
            return null;
        },
    });
    const session = createSessionLog();
    session.record({ kind: 'bundle', id: 10 });
    const { handlers } = createTools({ client: api.client, state: { audit: { write() {} }, session } });
    return { handlers, calls };
};

test('update_steps: дубли — режим, поля поиска и что писать в найденный; ошибки до записи', async () => {
    const { handlers, calls } = setup();

    const bad = await handlers.update_steps({ bundleId: 10, steps: [{ id: 2, onDuplicate: 'update_or_create', duplicateSearch: ['phone', 'Email'], duplicateUpdate: { id: 'x' } }] });
    const text = bad.errors.join('\n');
    assert.match(text, /по полю «phone» приложение дубли не ищет/);
    assert.match(text, /поле поиска дублей «email» пустое/);
    assert.match(text, /«id» у найденной записи не обновляется/);

    const done = await handlers.update_steps({ bundleId: 10, steps: [{
        id: 2, fields: { email: '{trigger.email}' },
        onDuplicate: 'update_or_create', duplicateSearch: ['Email'], duplicateUpdate: { phone: '{trigger.email}' },
    }] });
    assert.equal(done.ok, true, JSON.stringify(done.errors));
    const put = calls.find((c) => c.path === '/bundle/data/2' && c.method === 'PUT').body;
    assert.equal(put.dupAction, 3);
    assert.deepEqual(put.data2, { email: true });
    assert.deepEqual(put.data3, { phone: '{%1:email%}' });
});

test('update_steps: дубли у экшена, который сам решает, — отказ', async () => {
    const { handlers } = setup({ dupApplicable: 0 });
    const res = await handlers.update_steps({ bundleId: 10, steps: [{ id: 2, onDuplicate: 'skip' }] });
    // Нет встроенного поиска — не значит «нельзя»: подсказка собрать шагами.
    assert.match(res.errors[0], /нет встроенного поиска дублей/);
    assert.match(res.errors[0], /экшен поиска.*ветвление Branching \(1068\).*обновления.*создания/s);
});

test('get_steps: у экшена со встроенным поиском — понятное состояние дублей и по чему можно искать', async () => {
    const { handlers } = setup();
    const res = await handlers.get_steps({ ids: [2], bundleId: 10 });
    assert.deepEqual(res.data.steps[0].duplicates, {
        mode: 'none — не искать', searchable: ['email', 'id'], how: 'update_steps {onDuplicate, duplicateSearch, duplicateUpdate}',
    });

    const plain = setup({ dupApplicable: 0 });
    const noDup = await plain.handlers.get_steps({ ids: [2], bundleId: 10 });
    assert.equal(noDup.data.steps[0].duplicates, undefined);
});

test('search_catalog: экшены со встроенным поиском дублей помечены, без пометки — подсказка про шаги', async () => {
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [] }] }],
        triggerActions: {
            600: { name: 'Create row', isAction: true, partnerId: 37351, isDupActionApplicable: 1 },
            601: { name: 'Find row', isAction: true, partnerId: 37351, isDupActionApplicable: 0 },
        },
    });
    const res = await createTools({ client: api.client }).handlers.search_catalog({ appIds: [37351] });
    const [create, find] = res.data.capabilities[0].actions;
    assert.equal(create.duplicateSearch, true);
    assert.equal(find.duplicateSearch, undefined);
    assert.match(res.data.capabilities[0].duplicatesNote, /шагами: поиск → ветвление Branching/);
});

test('update_steps dryRun: какие обязательные останутся пустыми — видно до записи', async () => {
    const { handlers, calls } = setup();
    const res = await handlers.update_steps({ bundleId: 10, steps: [{ id: 2, fields: { email: '{trigger.email}' } }], dryRun: true });
    assert.deepEqual(res.data.willChange[0].missingRequiredAfter, ['phone']);
    assert.equal(calls.some((c) => c.method === 'PUT'), false);
});

test('create_steps copyOf: копия экшена — отдельной пачкой, триггер не копируется', async () => {
    const { handlers, calls } = setup();
    const mixed = await handlers.create_steps({ bundleId: 10, steps: [{ copyOf: 2 }, { type: 600 }] });
    assert.match(mixed.errors[0], /отдельной пачкой/);

    const trigger = await handlers.create_steps({ bundleId: 10, steps: [{ copyOf: 1 }] });
    assert.match(trigger.errors[0], /триггер не копируется/);

    const done = await handlers.create_steps({ bundleId: 10, steps: [{ copyOf: 2 }] });
    assert.deepEqual(done.data.copied, [{ copyOf: 2, id: 3 }]);
    assert.ok(calls.some((c) => c.path === '/bundle/data/copy/2'));
});

test('get_steps options: 12 полей-списков — компактно, без вариантов', async () => {
    const { handlers } = setup({ manyLists: true });
    const res = await handlers.get_steps({ ids: [2], bundleId: 10, expand: ['options'] });
    const { options } = res.data.steps[0];
    assert.equal(options.fields.length, 12);
    assert.equal(options.fields[0].optionsCount, 1);
    assert.equal(options.fields[0].options, undefined);
    assert.match(options.note, /step_options/);
});

test('logs_report runs: ранний dateFrom обрезается с пояснением', async () => {
    const { handlers, calls } = setup();
    const res = await handlers.logs_report({ kind: 'runs', dateFrom: '2020-01-01' });
    assert.match(res.data.periodNote, /не дольше/);
    assert.notEqual(calls.find((c) => c.path === '/bundle/stats/runs').query.dateFrom, '2020-01-01');
});
