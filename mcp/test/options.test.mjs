/**
 * Списки и кастом-поля шага: варианты в get_steps, создание элемента и кастом-поля — с согласия.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { success: true, data } : { success: false, errors: data }), { status });

const CREATOR = { title: 'Новый этап', variables: [{ name: 'name', label: 'Name', isRequired: true }, { name: 'color', label: 'Color', data: [{ key: 'red', label: 'Red' }] }] };

const setup = () => {
    const stages = [{ key: 's1', label: 'Новая' }, { key: 's2', label: 'В работе' }];
    const step = {
        id: 102, bundleId: 10, level: 1, type: 2, partnerId: 10055, triggerActionId: 555,
        triggerAction: {
            label: 'Create deal',
            variables: [
                { name: 'stage', label: 'Stage', type: 1, value: null, data: [], dataReplace: true, canBeUpdated: true, creator: CREATOR },
                { name: 'currency', label: 'Currency', type: 1, value: null, data: [{ key: 'RUB', label: 'Рубль' }], dataReplace: true },
                { name: 'title', label: 'Title', type: 1, value: null },
            ],
            customVariablesSets: [{ name: 'dealFields', title: 'Поля сделки', variables: { cf_1: { name: 'cf_1' } },
                creator: { title: 'Новое поле', variables: [{ name: 'label', label: 'Label', isRequired: true }] } }],
        },
    };
    const calls = [];
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [{ id: 10, title: 'B', status: 0, steps: [] }] }] }],
        extra: ({ path, u, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            calls.push({ method: init.method, path, body, expand: u.searchParams.get('expand') });
            if (path === '/bundle/data' && init.method === 'GET') return respond([step]);
            if (path === '/bundle/data/var-enum-items/102') return respond(stages);
            if (path === '/bundle/data/create-var-enum-item/102')
            {
                stages.push({ key: 's3', label: body.item.name });
                return respond({ result: 2, variable: { name: 'stage', data: stages } });
            }
            if (path === '/bundle/data/update-var-enum/102') return respond({ result: 'success', items: stages });
            if (path === '/bundle/data/create-custom-field/102') return respond({ result: 2 });
            if (path === '/bundle/data/update-custom-vars/102') return respond({ result: 'success', items: [{ name: 'cf_1', label: 'Источник' }] });
            return null;
        },
    });
    const { handlers } = createTools({ client: api.client, state: { audit: { write() {} } } });
    return { handlers, calls };
};

test('get_steps options: статичные и динамические варианты, «можно создать», наборы кастом-полей', async () => {
    const { handlers, calls } = setup();
    const res = await handlers.get_steps({ ids: [102], bundleId: 10, expand: ['options'] });
    const { options } = res.data.steps[0];

    const stage = options.fields.find((f) => f.field === 'stage');
    assert.deepEqual(stage.options, [{ key: 's1', label: 'Новая' }, { key: 's2', label: 'В работе' }]);
    assert.equal(stage.dynamic, true);
    assert.equal(stage.refreshable, true);
    assert.deepEqual(stage.canCreate.fields.map((f) => f.name), ['name', 'color']);
    assert.deepEqual(options.fields.find((f) => f.field === 'currency').options, [{ key: 'RUB', label: 'Рубль' }]);
    assert.equal(options.fields.some((f) => f.field === 'title'), false);
    assert.deepEqual(options.customFieldSets[0], { set: 'dealFields', title: 'Поля сделки', fields: 1, canCreate: { title: 'Новое поле', fields: [{ name: 'label', label: 'Label', required: true }] } });
    assert.match(calls.find((c) => c.path === '/bundle/data').expand, /customVariablesSets/);
});

test('create_item: проверка полей до записи, согласие, в ответе — созданный элемент и подсказка', async () => {
    const { handlers, calls } = setup();

    const bad = await handlers.step_options({ action: 'create_item', stepId: 102, bundleId: 10, field: 'Stage', item: { color: 'blue' } });
    assert.match(bad.errors.join('\n'), /обязательно «name»/);
    assert.match(bad.errors.join('\n'), /blue — нет среди red \(Red\)/);

    const ask = await handlers.step_options({ action: 'create_item', stepId: 102, bundleId: 10, field: 'Stage', item: { name: 'Отложена' } });
    assert.equal(ask.data.needsConfirmation, true);
    assert.equal(calls.some((c) => c.path.includes('create-var-enum-item')), false);

    const done = await handlers.step_options({ action: 'create_item', stepId: 102, bundleId: 10, field: 'Stage', item: { name: 'Отложена' }, confirmed: true });
    assert.deepEqual(done.data.created, [{ key: 's3', label: 'Отложена' }]);
    assert.match(done.data.next, /"stage": "s3"/);
    assert.deepEqual(calls.find((c) => c.path.includes('create-var-enum-item')).body, { varName: 'stage', item: { name: 'Отложена' } });

    const noCreator = await handlers.step_options({ action: 'create_item', stepId: 102, bundleId: 10, field: 'currency', item: {} });
    assert.match(noCreator.errors[0], /не добавляет/);
});

test('refresh и кастом-поля: обновление без согласия, создание поля — с согласия', async () => {
    const { handlers, calls } = setup();

    const refreshed = await handlers.step_options({ action: 'refresh', stepId: 102, bundleId: 10, field: 'stage' });
    assert.equal(refreshed.data.items.length, 2);
    const noRefresh = await handlers.step_options({ action: 'refresh', stepId: 102, bundleId: 10, field: 'currency' });
    assert.match(noRefresh.errors[0], /не умеет/);

    const fields = await handlers.step_options({ action: 'refresh_fields', stepId: 102, bundleId: 10, set: 'Поля сделки' });
    assert.deepEqual(fields.data.fields, [{ name: 'cf_1', label: 'Источник' }]);

    const ask = await handlers.step_options({ action: 'create_field', stepId: 102, bundleId: 10, set: 'dealFields', item: { label: 'UTM' } });
    assert.equal(ask.data.needsConfirmation, true);
    const done = await handlers.step_options({ action: 'create_field', stepId: 102, bundleId: 10, set: 'dealFields', item: { label: 'UTM' }, confirmed: true });
    assert.equal(done.data.result, 'создано');
    assert.deepEqual(calls.find((c) => c.path.includes('create-custom-field')).body, { name: 'dealFields', item: { label: 'UTM' } });

    const noSet = await handlers.step_options({ action: 'create_field', stepId: 102, bundleId: 10, item: {} });
    assert.match(noSet.errors[0], /dealFields «Поля сделки»/);
});
