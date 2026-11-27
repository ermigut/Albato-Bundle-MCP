/**
 * Подключения. Ссылка вместо ключей в чате, визард на запись с проверкой бэком.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSessionLog } from '@albato/mcp-core/state';

import { answerKey, connectBase } from '../src/connections.mjs';
import { wizardBrief } from '../src/projections.mjs';
import { createTools } from '../src/tools.mjs';
import { ONE_SPACE, fakeApi } from './fixtures/fake-api.mjs';

const respond = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { success: true, data } : { success: false, errors: data }), { status });

const WIZARD = [
    { index: 0, title: 'Connection', isValid: true, values: { 56: 'Мой HubSpot' }, value: 56, required: true, hasMultipleChoice: false, creator: null },
    { index: 1, title: 'Pipeline', isValid: false, values: { p1: 'Продажи', p2: 'Партнёры' }, value: null, required: true, hasMultipleChoice: false,
        creator: { title: 'Новая воронка', variables: [{ name: 'name', label: 'Name', isRequired: true }] } },
];

const setup = ({ own = true, rejectPipeline = null, alreadyShared = false } = {}) => {
    const calls = [];
    const api = fakeApi({
        workspaces: ONE_SPACE,
        extra: ({ path, u, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            calls.push({ method: init.method, path, query: Object.fromEntries(u.searchParams), body });

            if (path === '/credentials/grant-access-sharing' && init.method === 'POST')
            {
                if (alreadyShared && body.credentialId) return respond([{ field: 'credentialId', message: 'This credential is already shared' }], 400);
                return respond({ id: 77, partnerId: body.partnerId, token: 'tok', status: 0, credentialId: body.credentialId ?? null, title: body.title, dateCreated: '2026-11-23 10:00:00' });
            }
            if (path === '/credentials/grant-access-sharing' && init.method === 'GET') return respond([{ id: 70, partnerId: 10055, credentialId: 56, status: 3 }]);
            if (path === '/credentials/grant-access-sharing/70' && init.method === 'PUT') return respond({ id: 70, partnerId: 10055, token: 'new', status: 0, credentialId: 56, dateCreated: '2026-11-23 11:00:00' });
            if (path === '/credentials/grant-access-sharing/77' && init.method === 'GET') return respond({ id: 77, partnerId: 10055, token: 'tok', status: 1, credentialId: 900, title: 'HubSpot' });
            if (path === '/bundle/credentials-wizard' && init.method === 'GET') return respond(WIZARD);
            if (path === '/bundle/credentials-wizard' && init.method === 'POST')
            {
                const chosen = body.data['1']?.value;
                return respond(WIZARD.map((s) => (s.index === 1 ? { ...s, value: chosen ?? null, isValid: chosen !== rejectPipeline && Boolean(chosen) } : s)));
            }
            if (path === '/bundle/credentials-wizard/save') return respond({ result: true });
            return null;
        },
    });
    const session = createSessionLog();
    if (own) session.record({ kind: 'bundle', id: 10 });
    const { handlers } = createTools({ client: api.client, state: { audit: { write() {} }, session }, baseUrl: 'https://api.albato.com' });
    return { handlers, calls };
};

test('connectBase: зона из стенда API, переопределение через env', () => {
    assert.equal(connectBase('https://api.albato.ru', {}), 'https://connect.integrations-hub.ru');
    assert.equal(connectBase('https://api.albato.com/', {}), 'https://connect.integrations-hub.com');
    assert.equal(connectBase('https://api.albato.net', {}), 'https://connect.integrations-hub.net');
    assert.equal(connectBase('https://api.albato.ru', { ALBATO_CONNECT_URL: 'https://wl.example/connect/' }), 'https://wl.example/connect');
});

test('link: ссылка с id и токеном, статус с credentialId и подсказкой', async () => {
    const { handlers } = setup();
    const link = await handlers.credentials({ action: 'link', appId: 10055, title: 'HubSpot клиента' });
    assert.equal(link.data.url, 'https://connect.integrations-hub.com?id=77&token=tok');
    assert.equal(link.data.status, 'ждёт, пока человек откроет ссылку');
    assert.match(link.data.howTo, /секреты через чат не идут/);

    const status = await handlers.credentials({ action: 'link_status', linkId: 77 });
    assert.equal(status.data.credentialId, 900);
    assert.equal(status.data.url, undefined);
    assert.match(status.data.next, /credentialId: 900/);

    const noTitle = await handlers.credentials({ action: 'link', appId: 10055 });
    assert.match(noTitle.errors[0], /title/);
});

test('link: подключение уже расшарено — обновляем существующую ссылку', async () => {
    const { handlers, calls } = setup({ alreadyShared: true });
    const res = await handlers.credentials({ action: 'link', appId: 10055, credentialId: 56 });
    assert.equal(res.data.refreshed, true);
    assert.equal(res.data.url, 'https://connect.integrations-hub.com?id=70&token=new');
    assert.ok(calls.some((c) => c.method === 'PUT' && c.path === '/credentials/grant-access-sharing/70'));
});

test('wizardBrief: values-объект бэка → список, выбранное подписью, создатель', () => {
    const [conn, pipe] = wizardBrief(WIZARD).steps;
    assert.deepEqual(conn.values, [{ value: '56', title: 'Мой HubSpot' }]);
    assert.equal(conn.valueLabel, 'Мой HubSpot');
    assert.equal(pipe.valid, false);
    assert.deepEqual(pipe.creator, { title: 'Новая воронка', fields: [{ name: 'name', label: 'Name', required: true }] });
});

test('answerKey: подпись → ключ, чужое значение, список на одиночный шаг', () => {
    assert.deepEqual(answerKey(WIZARD[1], 'партнёры'), { value: 'p2' });
    assert.deepEqual(answerKey(WIZARD[1], 'p1'), { value: 'p1' });
    assert.match(answerKey(WIZARD[1], 'Склад').error, /нет среди значений/);
    assert.match(answerKey(WIZARD[1], ['p1']).error, /один вариант/);
});

test('wizard_save: подпись → ключ, проверка бэком до записи, сохранение со всеми ответами', async () => {
    const { handlers, calls } = setup();
    const res = await handlers.credentials({ action: 'wizard_save', bundleStepId: 101, bundleId: 10, answers: { 1: 'Продажи' } });

    assert.equal(res.data.saved, true, JSON.stringify(res));
    const save = calls.find((c) => c.path === '/bundle/credentials-wizard/save');
    assert.deepEqual(save.body, { data: { 0: { value: 56 }, 1: { value: 'p1' } } });
    assert.equal(save.query.bundleStepId, '101');
});

test('wizard_save: бэк не принял — ничего не сохраняется, в ответе допустимые значения', async () => {
    const { handlers, calls } = setup({ rejectPipeline: 'p2' });
    const res = await handlers.credentials({ action: 'wizard_save', bundleStepId: 101, bundleId: 10, answers: { 1: 'p2' } });
    assert.equal(res.data.saved, false);
    assert.equal(res.data.notValid[0].title, 'Pipeline');
    assert.equal(res.data.notValid[0].values.length, 2);
    assert.equal(calls.some((c) => c.path === '/bundle/credentials-wizard/save'), false);
});

test('wizard_save в чужой связке — только с согласия', async () => {
    const { handlers, calls } = setup({ own: false });
    const res = await handlers.credentials({ action: 'wizard_save', bundleStepId: 101, bundleId: 10, answers: { 1: 'p1' } });
    assert.equal(res.data.needsConfirmation, true);
    assert.equal(calls.some((c) => c.path === '/bundle/credentials-wizard/save'), false);
});

test('wizard_save пачкой: общие ответы + свои у шага, сначала проверка всех, потом запись', async () => {
    const { handlers, calls } = setup();
    const res = await handlers.credentials({
        action: 'wizard_save', bundleId: 10, answers: { 0: 56 },
        steps: [{ bundleStepId: 101, answers: { 1: 'Продажи' } }, { bundleStepId: 102, answers: { 1: 'Партнёры' } }],
    });
    assert.equal(res.data.saved, true, JSON.stringify(res));
    const saves = calls.filter((c) => c.path === '/bundle/credentials-wizard/save');
    assert.deepEqual(saves.map((c) => [c.query.bundleStepId, c.body.data['1'].value]), [['101', 'p1'], ['102', 'p2']]);
});

test('wizard_save пачкой: один шаг не прошёл — не сохраняется ни один', async () => {
    const { handlers, calls } = setup({ rejectPipeline: 'p2' });
    const res = await handlers.credentials({
        action: 'wizard_save', bundleId: 10,
        steps: [{ bundleStepId: 101, answers: { 1: 'p1' } }, { bundleStepId: 102, answers: { 1: 'p2' } }],
    });
    assert.equal(res.data.saved, false);
    assert.equal(res.data.steps[0].bundleStepId, 102);
    assert.equal(calls.some((c) => c.path === '/bundle/credentials-wizard/save'), false);
});

test('wizard_create_item пачкой: каждый элемент отдельно, value созданного и подсказка сохранить', async () => {
    let n = 0;
    // create-step-item отвечает созданным элементом, выбранным в step.value
    const api = fakeApi({
        workspaces: ONE_SPACE,
        extra: ({ path, init }) => {
            if (path === '/bundle/credentials-wizard' && init.method === 'GET') return respond(WIZARD);
            if (path === '/bundle/credentials-wizard/create-step-item/1')
            {
                n += 1;
                const id = `p${10 + n}`;
                return respond({ result: 2, step: { ...WIZARD[1], values: { ...WIZARD[1].values, [id]: JSON.parse(init.body).item.name }, value: id } });
            }
            return null;
        },
    });
    const session = createSessionLog();
    session.record({ kind: 'bundle', id: 10 });
    const tools = createTools({ client: api.client, state: { audit: { write() {} }, session } });
    const res = await tools.handlers.credentials({ action: 'wizard_create_item', bundleStepId: 101, bundleId: 10, index: 1, items: [{ name: 'A' }, { name: 'B' }] });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.data.created.map((c) => [c.value, c.label]), [['p11', 'A'], ['p12', 'B']]);
    assert.equal(res.data.saved, false);
    assert.match(res.data.next, /wizard_save/);
});
