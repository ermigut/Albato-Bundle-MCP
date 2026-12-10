/**
 * Статические кастом-поля обычного экшена: «Кастомный API запрос» (requestParameters со значением,
 * requestHeaders, responseParameters — только объявляются), массив объектов (valueType 99),
 * кастом-поля строковой секции. Динамические кастом-поля приложения — обычные поля.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSessionLog } from '@albato/mcp-core/state';

import { fieldKey, frontMd5 } from '../src/customFields.mjs';
import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';
import { applyStepPut, cfArray, cfVar } from './fixtures/custom-fields-api.mjs';

const respond = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { success: true, data } : { success: false, errors: data }), { status });

// Настоящие ключи шага 1334223 связки 519153 — по правилу фронта.
const PARAM = 'cf__26706b54d5fff42cf9c9688ca5c6867d';
const RESP = 'cf__b0d89b79ff5c40206eb9a1024f4d25d9';
const HEADER = fieldKey('X-Token', 'requestHeaders');
const ITEMS = fieldKey('items', 'responseParameters');
const ITEM_ID = fieldKey('id', 'responseParameters');
const COL = fieldKey('price', 'columns', 'rows');

const GROUPS = [
    { name: 'requestParameters', label: 'Параметры запроса', isEditable: true },
    { name: 'requestHeaders', label: 'Заголовки запроса', isEditable: true },
    { name: 'responseParameters', label: 'Параметры ответа', isEditable: false },
];

const setup = () => {
    const steps = [
        { id: 301, branchId: 1, level: 0, type: 1, partnerId: 10055, triggerActionId: 1, triggerAction: { label: 'Новый контакт', variables: [
            { name: 'email', label: 'Email', type: 1, value: null },
        ] } },
        { id: 302, branchId: 1, level: 1, type: 2, partnerId: 10055, triggerActionId: 10037890, credentialId: 5,
            triggerAction: { label: 'Кастомный API запрос', customFieldGroups: GROUPS,
                rowSections: [
                    { name: 'rows', label: 'Строки', customFieldGroups: [{ name: 'columns', label: 'Колонки', isEditable: true }],
                        variables: [{ name: 'sheet', label: 'Лист', type: 1, value: 'A' }, cfVar('columns', 'price', COL, '{%301:email%}')] },
                    cfArray('responseParameters', 'items', ITEMS, [{ name: 'id', code: ITEM_ID }]),
                ],
                variables: [
                    { name: 'url', label: 'URL', type: 1, value: null, isRequired: true },
                    { name: 'cf_deal_1', label: 'Бюджет', type: 2, value: null, customFieldsSetName: 'dealFields' },
                    cfVar('requestParameters', 'key', PARAM, 'value'),
                    cfVar('requestHeaders', 'X-Token', HEADER, 'abc'),
                    cfVar('responseParameters', 'responseKey', RESP),
                ] } },
        { id: 303, branchId: 1, level: 2, type: 2, partnerId: 33114, triggerActionId: 10052148, triggerAction: { label: 'Сообщение',
            variables: [{ name: 'text', label: 'Текст', type: 1, value: `Ответ: {%302:${RESP}%}, первый: {%302:${ITEMS}:${ITEM_ID}%}` }],
            rowSections: [{ name: 'lines', label: 'Строки', variables: [{ name: 'lines_note', label: 'Заметка', type: 1, value: `id {%302:${RESP}%}` }] }],
        } },
        // Инструмент-фильтр: поля живут в data.
        { id: 304, branchId: 1, level: 3, type: 2, partnerId: 1, triggerActionId: 1001, data: { filter: { type: 'group', fields: [{ type: 'cond', field: `{302}:${RESP}`, cond: 11, value: '' }] } },
            triggerAction: { label: 'Фильтр', variables: [] } },
    ];
    const bundle = { id: 90, title: 'Кастом', status: 0, steps: steps.map(({ triggerAction, ...s }) => s) };
    const puts = [];
    const branchPuts = [];
    const branchList = [{ id: 1, title: 'Основная', condition: [], childBranches: [
        // Как хранит бэк: поле условия — «{шаг}:ключ», значение — тегом.
        { id: 2, title: 'Есть ответ', condition: { type: 'group', op: 1, fields: [{ type: 'cond', field: `{302}:${RESP}`, cond: 1, value: `{%302:${RESP}%}` }] }, childBranches: [] },
    ] }];

    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [bundle] }] }],
        extra: ({ path, u, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (path === '/bundle' && init.method === 'GET') return respond([{ ...bundle, mainBranch: structuredClone(branchList[0]) }]);
            const branch = /^\/bundle\/90\/branches\/(\d+)$/.exec(path);
            if (branch && init.method === 'PUT')
            {
                branchPuts.push({ id: Number(branch[1]), body });
                const b = branchList[0].childBranches.find((x) => x.id === Number(branch[1]));
                b.condition = body.condition;
                return respond({ id: b.id, title: b.title, condition: b.condition });
            }
            if (path === '/bundle/data' && init.method === 'GET')
            {
                const wanted = u.searchParams.getAll('filter[id][in][]').map(Number);
                return respond(structuredClone(steps.filter((s) => !wanted.length || wanted.includes(s.id)).map((s) => ({ ...s, bundleId: 90 }))));
            }
            const prev = /^\/bundle\/90\/steps\/(\d+)\/prev-step-fields$/.exec(path);
            if (prev)
            {
                const me = steps.find((s) => s.id === Number(prev[1]));
                return respond(steps.filter((s) => s.level < me.level).map((s) => ({ id: s.id, variables: s.triggerAction.variables.map(({ name, label }) => ({ name, label, value: null })) })));
            }
            const put = /^\/bundle\/data\/(\d+)$/.exec(path);
            if (put && init.method === 'PUT')
            {
                const id = Number(put[1]);
                puts.push({ id, body });
                const problem = applyStepPut(steps.find((s) => s.id === id), body);
                return problem ? respond([problem], 400) : respond({ id });
            }
            return null;
        },
    });

    const session = createSessionLog();
    session.record({ kind: 'bundle', id: 90 });
    const { handlers } = createTools({ client: api.client, state: { audit: { write() {} }, session } });
    return { handlers, puts, steps, branchPuts, branchList };
};

test('fieldKey: правило фронта — md5("группа_имя"), в секции md5("секция_группа_имя"); md5 по charCodeAt', () => {
    assert.equal(fieldKey('finalMessage', 'fieldsOut'), 'cf__fbbb4336d0637b83734e2914080e7814');
    assert.equal(fieldKey('key', 'requestParameters'), PARAM);
    assert.equal(fieldKey('responseKey', 'responseParameters'), RESP);
    assert.equal(fieldKey('price', 'columns', 'rows'), 'cf__1c610344f9793cccf7163c27e6aec700');
    // Кириллица: фронт кладёт charCodeAt в блоки, это не md5 от UTF-8 (05c8060b…).
    assert.equal(frontMd5('requestParameters_Имя клиента'), '51a3c365587d9f3a13950fe85a70f2b0');
});

test('get_steps: статические кастом-поля по группам, массив объектов с дочерними, секция; динамическое поле — среди обычных', async () => {
    const { handlers } = setup();
    const step = (await handlers.get_steps({ ids: [302], bundleId: 90 })).data.steps[0];

    assert.deepEqual(step.staticCustomFields.requestParameters, {
        label: 'Параметры запроса', mappable: true, fields: [{ name: 'key', type: 'string', key: PARAM, value: 'value' }],
    });
    assert.equal(step.staticCustomFields.responseParameters.mappable, false);
    assert.deepEqual(step.staticCustomFields.responseParameters.fields, [
        { name: 'responseKey', type: 'string', key: RESP, tag: `{%302:${RESP}%}` },
        { name: 'items', type: 'arrayOfObjects', key: ITEMS, children: [{ name: 'id', type: 'string', key: ITEM_ID, tag: `{%302:${ITEMS}:${ITEM_ID}%}` }] },
    ]);
    assert.deepEqual(step.staticCustomFieldsInSections.rows.groups.columns.fields, [{ name: 'price', type: 'string', key: COL, value: '{%301:email%}' }]);
    assert.deepEqual(step.fields.map((f) => f.name), ['url']);
    const all = (await handlers.get_steps({ ids: [302], bundleId: 90, expand: ['allFields'] })).data.steps[0];
    assert.equal(all.fields.find((f) => f.name === 'cf_deal_1').customFieldsSet, 'dealFields');
});

test('update_steps: новый параметр и переименование поля ответа — заголовки, массив и секция пересылаются как были', async () => {
    const { handlers, puts } = setup();
    const res = await handlers.update_steps({ bundleId: 90, steps: [{
        id: 302,
        staticCustomFields: {
            requestParameters: [{ name: 'key' }, { name: 'email', value: '{trigger.email}' }],
            responseParameters: [{ name: 'data.id', from: 'responseKey' }, { name: 'items' }],
        },
    }] });

    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const NEW = fieldKey('data.id', 'responseParameters');
    assert.equal(puts[0].id, 302);
    const { v, rs } = puts[0].body.customFields;
    assert.deepEqual(v.requestHeaders, [{ name: 'X-Token', code: HEADER, valueType: 1, formatCfg: {}, children: [] }]);
    assert.deepEqual(v.responseParameters.map((f) => [f.name, f.code]), [['data.id', NEW], ['items', ITEMS]]);
    assert.deepEqual(v.responseParameters[1].children.map((c) => [c.name, c.code]), [['id', ITEM_ID]]);
    assert.deepEqual(rs, { rows: { v: { columns: [{ name: 'price', code: COL, valueType: 1, formatCfg: {}, children: [] }] } } });
    const emailKey = fieldKey('email', 'requestParameters');
    assert.deepEqual(puts[0].body.data, { [emailKey]: '{%301:email%}' });

    const after = res.data.steps[0].staticCustomFields;
    assert.deepEqual(after.requestParameters.fields.map((f) => [f.name, f.value]), [['key', 'value'], ['email', '{%301:email%}']]);
});

test('update_steps: переименование — ссылки на прежний ключ переписаны в поле, строковой секции, инструменте и условии ветки; откат всё возвращает', async () => {
    const { handlers, puts, steps, branchPuts, branchList } = setup();
    const res = await handlers.update_steps({ bundleId: 90, steps: [{
        id: 302,
        staticCustomFields: { responseParameters: [{ name: 'data.id', from: 'responseKey' }, { name: 'items' }] },
    }] });

    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const NEW = fieldKey('data.id', 'responseParameters');
    assert.deepEqual(puts.map((p) => p.id), [302, 303, 304]);
    assert.deepEqual(puts[1].body, { data: {
        text: `Ответ: {%302:${NEW}%}, первый: {%302:${ITEMS}:${ITEM_ID}%}`,
        lines_note: `id {%302:${NEW}%}`,
    } });
    assert.equal(puts[2].body.data.filter.fields[0].field, `{302}:${NEW}`);
    assert.deepEqual(branchPuts.map((b) => [b.id, b.body.condition.fields[0].field, b.body.condition.fields[0].value]), [[2, `{302}:${NEW}`, `{%302:${NEW}%}`]]);
    assert.deepEqual(res.data.rewired.steps.map((s) => [s.id, s.fields.map((f) => f.field)]), [[303, ['text', 'lines_note']], [304, ['filter']]]);
    assert.deepEqual(res.data.rewired.branches, [{ branchId: 2, title: 'Есть ответ' }]);

    const back = await handlers.update_steps({ bundleId: 90, revert: res.data.applyId });
    assert.equal(back.data.results.every((r) => r.restored), true, JSON.stringify(back.data.results));
    assert.match(steps[2].triggerAction.variables[0].value, new RegExp(`\\{%302:${RESP}%\\}`));
    assert.equal(steps[2].triggerAction.rowSections[0].variables[0].value, `id {%302:${RESP}%}`);
    assert.equal(steps[3].data.filter.fields[0].field, `{302}:${RESP}`);
    assert.equal(branchList[0].childBranches[0].condition.fields[0].field, `{302}:${RESP}`);
});

test('update_steps: переименование в dryRun — превью с тем, что будет переписано, без записи', async () => {
    const { handlers, puts, branchPuts } = setup();
    const res = await handlers.update_steps({ bundleId: 90, dryRun: true, steps: [{
        id: 302, staticCustomFields: { responseParameters: [{ name: 'data.id', from: 'responseKey' }, 'items'] },
    }] });
    assert.equal(res.data.dryRun, true);
    assert.deepEqual(res.data.rewired.steps.map((s) => s.id), [303, 304]);
    assert.equal(puts.length + branchPuts.length, 0);
});

test('update_steps: массив объектов — создать с дочерними; колонка строковой секции со значением', async () => {
    const { handlers, puts } = setup();
    const res = await handlers.update_steps({ bundleId: 90, steps: [{
        id: 302,
        staticCustomFields: {
            responseParameters: ['responseKey', { name: 'items' }, { name: 'contacts', type: 'arrayOfObjects', children: [{ name: 'email' }, { name: 'age', type: 'int' }] }],
        },
        staticCustomFieldsInSections: { rows: { columns: ['price', { name: 'qty', type: 'int', value: 2 }] } },
    }] });

    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const { v, rs } = puts[0].body.customFields;
    const contacts = v.responseParameters[2];
    assert.equal(contacts.code, fieldKey('contacts', 'responseParameters'));
    assert.equal(contacts.valueType, 99);
    assert.deepEqual(contacts.children.map((c) => [c.name, c.code, c.valueType]), [
        ['email', fieldKey('email', 'responseParameters'), 1], ['age', fieldKey('age', 'responseParameters'), 2],
    ]);
    const qty = fieldKey('qty', 'columns', 'rows');
    assert.deepEqual(rs.rows.v.columns.map((f) => [f.name, f.code]), [['price', COL], ['qty', qty]]);
    assert.deepEqual(puts[0].body.data, { [qty]: '2' });

    const after = res.data.steps[0];
    assert.deepEqual(after.staticCustomFields.responseParameters.fields[2].children.map((c) => c.tag),
        [`{%302:${contacts.code}:${contacts.children[0].code}%}`, `{%302:${contacts.code}:${contacts.children[1].code}%}`]);
    assert.deepEqual(after.staticCustomFieldsInSections.rows.groups.columns.fields.map((f) => [f.name, f.value ?? null]), [['price', '{%301:email%}'], ['qty', '2']]);
});

test('update_steps: ошибки — значение у поля ответа, чужая группа, удаление используемых (и дочернего); ключ всегда по текущему имени', async () => {
    const { handlers, puts } = setup();
    const res = await handlers.update_steps({ bundleId: 90, steps: [{
        id: 302,
        staticCustomFields: { responseParameters: [{ name: 'other', value: 'x' }], fieldsIn: [] },
    }] });
    assert.equal(res.ok, false);
    let text = res.errors.join('\n');
    assert.match(text, /значений нет/);
    assert.match(text, /нет группы статических кастом-полей «fieldsIn»/);

    const used = await handlers.update_steps({ bundleId: 90, steps: [{ id: 302, staticCustomFields: { responseParameters: [{ name: 'items', children: [{ name: 'other' }] }] } }] });
    text = used.errors.join('\n');
    assert.match(text, /«responseKey».*используется в шагах 303/);
    assert.match(text, /«id».*используется в шагах 303/);

    assert.equal(puts.length, 0);

    // Ключ идёт за именем: переименовал key → renamed, потом снова завёл key — у него опять md5(группа_key).
    const renamed = await handlers.update_steps({ bundleId: 90, steps: [{ id: 302, staticCustomFields: { requestParameters: [{ name: 'renamed', from: 'key' }] } }] });
    assert.equal(renamed.ok, true, JSON.stringify(renamed.errors));
    const again = await handlers.update_steps({ bundleId: 90, steps: [{ id: 302, staticCustomFields: { requestParameters: ['renamed', 'key'] } }] });
    assert.equal(again.ok, true, JSON.stringify(again.errors));
    assert.deepEqual(again.data.steps[0].staticCustomFields.requestParameters.fields.map((f) => [f.name, f.key]),
        [['renamed', fieldKey('renamed', 'requestParameters')], ['key', PARAM]]);
});

test('update_steps: inputs у обычного шага; секции нет', async () => {
    const { handlers } = setup();
    const res = await handlers.update_steps({ bundleId: 90, steps: [{ id: 302, inputs: [] }] });
    assert.match(res.errors[0], /inputs — только у шагов JavaScript и Python/);

    const noSection = await handlers.update_steps({ bundleId: 90, steps: [{ id: 302, staticCustomFieldsInSections: { nope: { columns: [] } } }] });
    assert.match(noSection.errors[0], /нет строковой секции с кастом-полями «nope»/);
});

test('rewriteTags: тег значения и ключ поля условия; чужие шаги и похожие ключи не трогаются', async () => {
    const { rewriteTags } = await import('../src/customFields.mjs');
    const renames = new Map([[302, new Map([['cf__a', 'cf__b']])]]);
    assert.equal(rewriteTags('x {%302:cf__a%} {%302:arr:cf__a%} {%303:cf__a%}', renames), 'x {%302:cf__b%} {%302:arr:cf__b%} {%303:cf__a%}');
    assert.equal(rewriteTags('{302}:cf__a', renames), '{302}:cf__b');
    assert.equal(rewriteTags('{302}:cf__ab', renames), '{302}:cf__ab');
    assert.equal(rewriteTags('{301}:cf__a', renames), '{301}:cf__a');
});
