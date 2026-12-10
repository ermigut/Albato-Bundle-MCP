/**
 * Шаги с кодом (JavaScript 223004, Python 305000): get_steps показывает код, входы и выходы;
 * update_steps правит их одной записью, не теряя ссылок следующих шагов.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSessionLog } from '@albato/mcp-core/state';

import { assigns, customFieldsView, fieldKey } from '../src/customFields.mjs';
import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';
import { applyStepPut, cfVar } from './fixtures/custom-fields-api.mjs';

const respond = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { success: true, data } : { success: false, errors: data }), { status });

// Ключи как у фронта: md5("fieldsOut_finalMessage") — это настоящий ключ из связки 482923.
const OUT = 'cf__fbbb4336d0637b83734e2914080e7814';
const IN = fieldKey('who', 'fieldsIn');

const setup = ({ language = 'javascript' } = {}) => {
    const codeType = language === 'python' ? 305000 : 223004;
    const steps = [
        { id: 201, branchId: 1, level: 0, type: 1, partnerId: 222, triggerActionId: 222001, triggerAction: { label: 'Запуск', variables: [
            { name: 'date', label: 'Дата', type: 1, value: null },
        ] } },
        { id: 202, branchId: 1, level: 1, type: 2, partnerId: language === 'python' ? 305 : 223, triggerActionId: codeType,
            data: { code: 'const finalMessage = "hi " + who;' },
            triggerAction: { label: 'Запустить код',
                customFieldGroups: [{ name: 'fieldsIn', label: 'Входные данные', isEditable: true }, { name: 'fieldsOut', label: 'Выходные данные', isEditable: false }],
                rowSections: [],
                variables: [cfVar('fieldsIn', 'who', IN, '{%201:date%}'), cfVar('fieldsOut', 'finalMessage', OUT)] } },
        { id: 203, branchId: 1, level: 2, type: 2, partnerId: 33114, triggerActionId: 10052148, triggerAction: { label: 'Отправить сообщение', variables: [
            { name: 'text', label: 'Текст', type: 1, value: `{%202:${OUT}%}`, isRequired: true },
        ] } },
    ];
    const bundle = { id: 80, title: 'Код', status: 0, steps: steps.map(({ triggerAction, ...s }) => s) };
    const puts = [];

    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [bundle] }] }],
        extra: ({ path, u, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (path === '/bundle' && init.method === 'GET') return respond([{ ...bundle, mainBranch: { id: 1, childBranches: [] } }]);
            if (path === '/bundle/data' && init.method === 'GET')
            {
                const wanted = u.searchParams.getAll('filter[id][in][]').map(Number);
                return respond(structuredClone(steps.filter((s) => !wanted.length || wanted.includes(s.id)).map((s) => ({ ...s, bundleId: 80 }))));
            }
            const prev = /^\/bundle\/80\/steps\/(\d+)\/prev-step-fields$/.exec(path);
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
    session.record({ kind: 'bundle', id: 80 });
    const { handlers } = createTools({ client: api.client, state: { audit: { write() {} }, session } });
    return { handlers, puts, steps };
};

test('get_steps: у шага с кодом — codeStep с кодом целиком, входами и выходами; в общих полях их нет', async () => {
    const { handlers } = setup();
    const res = await handlers.get_steps({ ids: [202], bundleId: 80 });
    const step = res.data.steps[0];

    assert.equal(step.codeStep.language, 'javascript');
    assert.equal(step.codeStep.code, 'const finalMessage = "hi " + who;');
    assert.deepEqual(step.codeStep.inputs, [{ name: 'who', type: 'string', key: IN, value: '{%201:date%}' }]);
    assert.deepEqual(step.codeStep.outputs, [{ name: 'finalMessage', type: 'string', key: OUT, tag: `{%202:${OUT}%}` }]);
    assert.equal(step.codeStep.outputsNotAssigned, undefined);
    assert.equal(step.fields.length, 0);
    assert.equal(step.staticCustomFields, undefined);
});

test('update_steps: код, новый вход, переименование выхода — ключ по новому имени, ссылка следующего шага переписана', async () => {
    const { handlers, puts, steps } = setup();
    const code = 'const days = 3;\nlet message = `${who}: ${days}`;';
    const res = await handlers.update_steps({ bundleId: 80, steps: [{
        id: 202,
        code,
        inputs: [{ name: 'who' }, { name: 'count', type: 'int', value: 5 }],
        outputs: [{ name: 'message', from: 'finalMessage' }],
    }] });

    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const NEW = fieldKey('message', 'fieldsOut');
    // Сначала шаг с переименованием (ключ появляется), затем шаг со ссылкой.
    assert.deepEqual(puts.map((p) => p.id), [202, 203]);
    const { customFields, data } = puts[0].body;
    assert.deepEqual(Object.keys(customFields), ['v', 'rs']);
    assert.deepEqual(customFields.v.fieldsOut.map((f) => [f.name, f.code]), [['message', NEW]]);
    const countKey = fieldKey('count', 'fieldsIn');
    assert.deepEqual(customFields.v.fieldsIn.map((f) => [f.name, f.code, f.valueType]), [['who', IN, 1], ['count', countKey, 2]]);
    assert.deepEqual(data, { code, [countKey]: '5' });
    assert.deepEqual(puts[1].body, { data: { text: `{%202:${NEW}%}` } });
    assert.deepEqual(res.data.rewired.steps, [{ id: 203, step: 'Отправить сообщение', fields: [{ field: 'text', before: `{%202:${OUT}%}`, after: `{%202:${NEW}%}` }] }]);

    const view = res.data.steps[0].codeStep;
    assert.equal(view.code, code);
    assert.deepEqual(view.inputs.map((i) => [i.name, i.type, i.value ?? null]), [['who', 'string', '{%201:date%}'], ['count', 'int', '5']]);
    assert.deepEqual(view.outputs.map((o) => [o.name, o.key]), [['message', NEW]]);
    assert.equal(steps[2].triggerAction.variables[0].value, `{%202:${NEW}%}`);

    // Откат возвращает и ключ, и ссылку.
    const back = await handlers.update_steps({ bundleId: 80, revert: res.data.applyId });
    assert.equal(back.data.results.every((r) => r.restored), true);
    assert.equal(steps[2].triggerAction.variables[0].value, `{%202:${OUT}%}`);
    assert.deepEqual(steps[1].triggerAction.variables.filter((v) => v.field.group === 'fieldsOut').map((v) => v.name), [OUT]);
});

test('update_steps: переименование входа переносит его значение на новый ключ', async () => {
    const { handlers, puts } = setup();
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, inputs: [{ name: 'person', from: 'who' }] }] });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const NEW = fieldKey('person', 'fieldsIn');
    assert.deepEqual(puts[0].body.customFields.v.fieldsIn.map((f) => f.code), [NEW]);
    assert.deepEqual(puts[0].body.data, { [NEW]: '{%201:date%}' });
    assert.deepEqual(res.data.steps[0].codeStep.inputs, [{ name: 'person', type: 'string', key: NEW, value: '{%201:date%}' }]);
});

test('update_steps: только код — одна запись без customFields; предупреждения про выходы и fetch', async () => {
    const { handlers, puts } = setup();
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, code: 'fetch("https://x"); const other = 1;' }] });

    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(puts.length, 1);
    assert.deepEqual(puts[0].body, { data: { code: 'fetch("https://x"); const other = 1;' } });
    const text = res.data.warnings.join('\n');
    assert.match(text, /finalMessage/);
    assert.match(text, /fetch не работает/);
});

test('update_steps: нельзя удалить выход, на который ссылаются; имена — идентификаторы; ничего не пишется', async () => {
    const { handlers, puts } = setup();
    const res = await handlers.update_steps({ bundleId: 80, steps: [{
        id: 202,
        inputs: [{ name: 'my field' }, { name: 'class' }],
        outputs: [{ name: 'other' }],
    }] });

    assert.equal(res.ok, false);
    const text = res.errors.join('\n');
    assert.match(text, /«my field».*идентификатор/);
    assert.match(text, /«class».*идентификатор/);
    assert.equal(puts.length, 0);

    const used = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, outputs: [{ name: 'other' }] }] });
    assert.match(used.errors.join('\n'), /«finalMessage» \(outputs\) используется в шагах 203/);
});

test('update_steps: code у обычного шага — ошибка', async () => {
    const { handlers } = setup();
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 203, code: 'x = 1' }] });
    assert.match(res.errors[0], /только у шагов JavaScript и Python/);
});

test('python: выход не присвоен — предупреждение про падение шага', async () => {
    const { handlers } = setup({ language: 'python' });
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, code: 'x = who.upper()' }] });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.match(res.data.warnings.join('\n'), /Python неприсвоенный выход роняет шаг/);
});

test('assigns: присваивание видно в разных формах', () => {
    assert.equal(assigns('javascript', 'const a = 1', 'a'), true);
    assert.equal(assigns('javascript', 'a += 2', 'a'), true);
    assert.equal(assigns('javascript', 'const { a, b } = obj;', 'b'), true);
    assert.equal(assigns('javascript', 'if (a == 1) {}', 'a'), false);
    assert.equal(assigns('javascript', 'x.a = 1', 'a'), false);
    assert.equal(assigns('javascript', 'const ab = 1', 'a'), false);
    assert.equal(assigns('python', 'a = 1', 'a'), true);
    assert.equal(assigns('python', 'b, a = 1, 2', 'a'), true);
    assert.equal(assigns('python', 'if a == 1:\n    pass', 'a'), false);
    assert.equal(assigns('python', 'y = a', 'a'), false);
});

test('customFieldsView: старый JS-шаг — код читается, правка входов помечена как недоступная', () => {
    const { view } = customFieldsView({ id: 5, triggerActionId: 223002, data: { code: 'x' }, triggerAction: { variables: [] } });
    assert.equal(view.codeStep.code, 'x');
    assert.match(view.codeStep.legacy, /не правятся/);
});

test('python: импорт вне белого списка и сетевые модули — предупреждения; разрешённые — тихо', async () => {
    const { handlers } = setup({ language: 'python' });
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, code: 'import json, re\nfrom datetime import datetime\nimport pandas as pd\nimport requests\nfinalMessage = json.dumps({})' }] });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const text = (res.data.warnings ?? []).join('\n');
    assert.match(text, /requests — сеть/);
    assert.match(text, /модулей pandas нет в белом списке/);
    assert.doesNotMatch(text, /json|datetime|\bre\b/);
});

test('javascript: require/import — предупреждение', async () => {
    const { handlers } = setup();
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, code: 'const _ = require("lodash");\nconst finalMessage = "x";' }] });
    assert.match(res.data.warnings.join('\n'), /require\/import/);
});
