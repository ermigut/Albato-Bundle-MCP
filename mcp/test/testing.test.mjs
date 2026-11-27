/**
 * Тесты. Пошагово — по умолчанию; экшен — только с согласия; прогон — с опросом и без
 * оставленной в тестовом режиме связки.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { success: true, data } : { success: false, errors: data }), { status });
const bare = (data) => new Response(JSON.stringify(data), { status: 200 });

const setup = ({ triggerResult = 1, hook = false, bundleActiveStatus = 1, partnerId = 37351, runStatuses = [0, 1], oneFails = false, sampleAfterPolls = 0 } = {}) => {
    const steps = [
        { id: 1, bundleId: 90, level: 0, type: 1, partnerId, triggerActionId: 700, credentialId: 5, activeSampleId: null,
            triggerAction: { label: 'New row', canBeTested: true, variables: [{ name: 'email', value: null }] } },
        { id: 2, bundleId: 90, level: 1, type: 2, partnerId: 10055, triggerActionId: 555, credentialId: 6, activeSampleId: null,
            triggerAction: { label: 'Create contact', canBeTested: true, variables: [{ name: 'email', value: '{%1:email%}' }] } },
    ];
    const bundle = { id: 90, title: 'Тест', status: 0, steps };
    const calls = [];
    let samplePolls = 0;
    let checks = 0;

    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [bundle] }] }],
        triggerActions: { 700: { name: 'New row', isAction: false, partnerId, bundleActiveStatus } },
        extra: ({ path, u, init }) => {
            calls.push({ method: init.method, path });
            if (path === '/bundle' && init.method === 'GET') return respond([bundle]);
            if (path === '/bundle/data' && init.method === 'GET')
            {
                const id = u.searchParams.get('filter[id]');
                return respond(steps.filter((s) => id === null || String(s.id) === id));
            }
            const t = /^\/bundle\/data\/test\/(\d+)$/.exec(path);
            if (t)
            {
                const step = steps.find((s) => s.id === Number(t[1]));
                if (step.type === 1)
                {
                    if (!hook) step.activeSampleId = 11;
                    return respond({ result: hook ? 4 : triggerResult, samples: hook ? [] : [{ id: 11, data: { variables: { email: { n: 'Email', v: 'a@b.c' } } } }], error: null });
                }
                return respond({ result: 1, samples: [{ id: 12, data: { variables: { id: { n: 'Contact ID', v: '501' } } } }], error: null });
            }
            if (path === '/credentials/37351/5') return respond({ id: 5, fields: { title: 'Мой', apiKey: 'SECRET', webhookUrl: 'https://h.albato.ru/wh/1/x/y/' } });
            if (path === '/bundle/90/steps/1/samples')
            {
                samplePolls += 1;
                return respond(samplePolls > sampleAfterPolls ? [{ id: 13, data: { variables: { email: { n: 'Email', v: 'hook@x' } } } }] : []);
            }
            if (path === '/bundle/test-run/one/90')
            {
                bundle.status = 6;
                return oneFails ? respond(['Only api triggers can start'], 400) : respond({ id: 90 });
            }
            if (path === '/bundle/test-run/check/90')
            {
                const status = runStatuses[Math.min(checks, runStatuses.length - 1)];
                checks += 1;
                if (status !== 0) bundle.status = 0;
                return bare(status === 0 ? { id: 90, status: 0 } : { id: 90, status, log: { 0: { status: 1, triggerActionId: 700, error: null }, 1: { status: 2, triggerActionId: 555, error: status === 2 ? 'email invalid' : null } } });
            }
            if (path === '/bundle/test-run/cancel/90') { bundle.status = 0; return respond({ id: 90 }); }
            if (path === '/bundle/test-run/bundle/90') return respond({ id: 90 });
            return null;
        },
    });

    const audited = [];
    const { handlers } = createTools({ client: api.client, state: { audit: { write: (e) => audited.push(e) } }, sleep: async () => {} });
    return { handlers, calls, bundle, steps, audited };
};

test('step: триггер — без согласия, данные и подсказка про маппинг', async () => {
    const { handlers } = setup();
    const res = await handlers.test({ mode: 'step', stepId: 1 });
    assert.equal(res.data.result, 'данные получены');
    assert.deepEqual(res.data.samples[0].values, { email: 'a@b.c' });
    assert.match(res.data.next, /prevFields/);
});

test('step: экшен до теста триггера — сначала триггер; экшен — только с согласия', async () => {
    const { handlers, calls } = setup();
    const early = await handlers.test({ mode: 'step', stepId: 2 });
    assert.match(early.errors[0], /сначала протестируй.*1 «New row»/);

    await handlers.test({ mode: 'step', stepId: 1 });
    const ask = await handlers.test({ mode: 'step', stepId: 2 });
    assert.equal(ask.data.needsConfirmation, true);
    assert.match(ask.data.warning, /по-настоящему/);
    assert.equal(calls.filter((c) => c.path === '/bundle/data/test/2').length, 0);

    const done = await handlers.test({ mode: 'step', stepId: 2, confirmed: true });
    assert.equal(done.data.result, 'данные получены');
});

test('step: триггер ждёт хук вручную — URL вебхука из подключения, без секретов', async () => {
    const { handlers } = setup({ hook: true });
    const res = await handlers.test({ mode: 'step', stepId: 1 });
    assert.equal(res.data.resultCode, 4);
    assert.equal(res.data.webhookUrl, 'https://h.albato.ru/wh/1/x/y/');
    assert.doesNotMatch(JSON.stringify(res.data), /SECRET/);
    assert.match(res.data.howTo, /samples/);
});

test('samples: ждём, пока придёт хук', async () => {
    const { handlers } = setup({ sampleAfterPolls: 2 });
    const res = await handlers.test({ mode: 'samples', stepId: 1, wait: 30 });
    assert.equal(res.data.samples[0].values.email, 'hook@x');
});

test('run: с согласия, опрос до результата, ошибки по шагам', async () => {
    const { handlers, calls } = setup({ runStatuses: [0, 0, 2] });
    const ask = await handlers.test({ mode: 'run', bundleId: 90 });
    assert.equal(ask.data.needsConfirmation, true);
    assert.match(ask.data.warning, /транзакции/);
    assert.equal(calls.filter((c) => c.path === '/bundle/test-run/one/90').length, 0);

    const res = await handlers.test({ mode: 'run', bundleId: 90, confirmed: true });
    assert.equal(res.data.status, 'частично — есть ошибки');
    assert.deepEqual(res.data.steps.map((s) => s.error ?? 'ok'), ['ok', 'email invalid']);
    assert.equal(calls.filter((c) => c.path === '/bundle/test-run/check/90').length, 3);
});

test('run: вебхучный триггер — отказ до запроса; отказ бэка — связка выходит из тестового режима', async () => {
    const hook = setup({ bundleActiveStatus: 2 });
    const res = await hook.handlers.test({ mode: 'run', bundleId: 90, confirmed: true });
    assert.match(res.errors[0], /вебхук/);
    assert.equal(hook.calls.some((c) => c.path === '/bundle/test-run/one/90'), false);

    const broken = setup({ oneFails: true });
    const fail = await broken.handlers.test({ mode: 'run', bundleId: 90, confirmed: true });
    assert.equal(fail.ok, false);
    assert.equal(broken.bundle.status, 0);
    assert.ok(broken.calls.some((c) => c.path === '/bundle/test-run/cancel/90'));
});

test('test_mode: только Facebook Lead Ads, остальным — отказ до запроса', async () => {
    const sheets = setup();
    const no = await sheets.handlers.test({ mode: 'test_mode', bundleId: 90, confirmed: true });
    assert.match(no.errors[0], /только Facebook Lead Ads/);

    const fb = setup({ partnerId: 23 });
    const yes = await fb.handlers.test({ mode: 'test_mode', bundleId: 90, confirmed: true });
    assert.equal(yes.data.started, true);
});

test('step: триггер без тестовых методов — URL вебхука и честный путь, не голый отказ', async () => {
    const { handlers, steps, calls } = setup();
    steps[0].triggerAction.canBeTested = false;
    const res = await handlers.test({ mode: 'step', stepId: 1 });
    assert.equal(res.data.testable, false);
    assert.equal(res.data.webhookUrl, 'https://h.albato.ru/wh/1/x/y/');
    assert.match(res.data.note, /get_logs/);
    assert.equal(calls.some((c) => c.path === '/bundle/data/test/1'), false);
});
