/**
 * Перезапуск упавших запусков и экспорт журнала.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { toCsv } from '../src/history.mjs';
import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data, headers = {}) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'x-pagination-page-count': '1', ...headers } });

const EVENTS = [
    { id: 1, bundleId: 10, status: 3, event: 6, dateCreated: '2026-11-25 10:00:00', version: 2, steps: [[{ bundleDataId: 102, error: 'Token expired' }]] },
    { id: 2, bundleId: 10, status: 3, event: 6, dateCreated: '2026-11-25 11:00:00', version: 1, steps: [[{ bundleDataId: 102, error: 'Token expired' }]] },
    { id: 3, bundleId: 10, status: 2, event: 6, dateCreated: '2026-11-25 12:00:00', version: 2, error: 'Нет данных, "ошибка"', steps: [] },
];

const setup = ({ exportDir = null } = {}) => {
    const calls = [];
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [{ id: 10, title: 'Лиды', status: 1, steps: [] }] }] }],
        extra: ({ path, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            calls.push({ method: init.method, path, body });
            if (path === '/bundle/events') return respond(EVENTS, { 'x-pagination-total-count': '3' });
            if (/^\/bundle\/history\/\d+\/rerun$/.test(path)) return respond(null);
            if (path === '/bundle/history/rerun') return respond([{ bundleId: 10, numberOfSuccess: 2, numberOfErrors: 0 }]);
            return null;
        },
    });
    const audited = [];
    const { handlers } = createTools({
        client: api.client, state: { audit: { write: (e) => audited.push(e) } }, exportDir,
    });
    return { handlers, calls, audited };
};

test('rerun: без events и bundleIds — отказ; точечно — превью, затем по одному с version', async () => {
    const { handlers, calls } = setup();

    const nothing = await handlers.rerun({});
    assert.match(nothing.errors[0], /всего упавшего в спейсе/);

    const ask = await handlers.rerun({ events: [{ id: 1, version: 2 }, 2] });
    assert.equal(ask.data.needsConfirmation, true);
    assert.match(ask.data.note, /без version/);
    assert.equal(calls.filter((c) => /rerun/.test(c.path)).length, 0);

    const done = await handlers.rerun({ events: [{ id: 1, version: 2 }], confirmed: true });
    assert.equal(done.data.queued, 1);
    assert.deepEqual(calls.find((c) => c.path === '/bundle/history/1/rerun').body, { version: 2 });
});

test('rerun пакетно: превью считает только запуски с данными и ошибкой, затем один запрос со связками', async () => {
    const { handlers, calls } = setup();
    const ask = await handlers.rerun({ bundleIds: [10], dateFrom: '2026-11-20', dateTo: '2026-11-26' });
    assert.equal(ask.data.total, 2);
    assert.deepEqual(ask.data.bundles[0].topErrors, [{ text: 'Token expired', count: 2 }]);
    assert.equal(ask.data.bundles[0].title, 'Лиды');

    const done = await handlers.rerun({ bundleIds: [10], dateFrom: '2026-11-20', dateTo: '2026-11-26', confirmed: true });
    assert.deepEqual(done.data.results[0], { bundleId: 10, title: 'Лиды', queued: 2, notQueued: 0 });
    const bulk = calls.find((c) => c.path === '/bundle/history/rerun').body;
    assert.deepEqual(bulk, { bundleIds: [10], dateFrom: '2026-11-20 00:00:00', dateTo: '2026-11-26 23:59:59' });
});

test('export: CSV-файл локально, строки — в удалённом режиме; лишние колонки — отказ', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'albato-export-'));
    try
    {
        const local = setup({ exportDir: dir });
        const res = await local.handlers.logs_report({ kind: 'export', bundleId: 10, dateFrom: '2026-11-20', columns: ['id', 'bundle', 'stepError', 'error'] });
        assert.equal(res.data.rows, 3);
        const text = readFileSync(res.data.file, 'utf8');
        assert.equal(text.split('\n')[0], '﻿id,bundle,stepError,error');
        assert.match(text, /1,Лиды,Token expired,/);
        assert.match(text, /"Нет данных, ""ошибка"""/);

        const remote = setup();
        const inline = await remote.handlers.logs_report({ kind: 'export', bundleId: 10, format: 'json', columns: ['id', 'version'] });
        assert.deepEqual(inline.data.data, [{ id: 1, version: 2 }, { id: 2, version: 1 }, { id: 3, version: 2 }]);

        const bad = await remote.handlers.logs_report({ kind: 'export', columns: ['password'] });
        assert.match(bad.errors[0], /нет password/);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('toCsv: запятые, кавычки и переносы экранируются', () => {
    assert.equal(toCsv([{ a: 'x,y', b: 'say "hi"', c: 'l1\nl2', d: null }], ['a', 'b', 'c', 'd']),
        'a,b,c,d\n"x,y","say ""hi""","l1\nl2",');
});

test('get_logs: version у события — для точного перезапуска', async () => {
    const { handlers } = setup();
    const res = await handlers.get_logs({ bundleId: 10 });
    assert.deepEqual(res.data.events.map((e) => e.version), [2, 1, 2]);
});

test('get_logs: шаг, который уже перезапускается, помечен rerunning', async () => {
    const { handlers } = setup();
    EVENTS[0].steps[0][0].hasActiveRerun = true;
    try
    {
        const res = await handlers.get_logs({ bundleId: 10, withSteps: true });
        assert.equal(res.data.events[0].steps[0].rerunning, true);
        assert.equal(res.data.events[1].steps[0].rerunning, undefined);
    }
    finally { delete EVENTS[0].steps[0][0].hasActiveRerun; }
});
