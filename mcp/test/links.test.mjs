/**
 * Ссылки на связки и тарифы в кабинете.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bundleUrl, tariffsUrl, withBundleLinks } from '../src/links.mjs';
import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

test('адреса: ru и песочница — new.albato.ru, .com — albato.com/app', () => {
    assert.equal(bundleUrl('https://api.albato.ru', 519948), 'https://new.albato.ru/bundle/edit/519948');
    assert.equal(bundleUrl('https://api-test.albato.ru', '7'), 'https://new.albato.ru/bundle/edit/7');
    assert.equal(bundleUrl('https://api.albato.com', 519948), 'https://albato.com/app/bundle/edit/519948');
    assert.equal(bundleUrl('https://api.albato.ru', null), null);
    assert.equal(tariffsUrl('https://api.albato.com'), 'https://albato.com/app/balance/tariffs');
});

test('withBundleLinks: связки, строки отчётов, корень, копии — да; события журнала без названия — нет', () => {
    const base = 'https://api.albato.ru';
    const out = withBundleLinks({
        bundleId: 5,                                              // корень (create_bundle, create_steps)
        bundles: [{ id: 1, title: 'A' }],
        bundle: { id: 2, title: 'B' },
        top: [{ bundleId: 3, title: 'C' }],
        rows: [{ bundleId: 4, bundleTitle: 'D' }],
        events: [{ id: 9, bundleId: 6, status: 'ошибка' }],      // журнал — без ссылки
        steps: [{ id: 100, title: 'шаг' }],                       // шаг — не связка
        done: [{ id: 1, title: 'A', copyId: 8 }],
    }, base);

    assert.equal(out.url, 'https://new.albato.ru/bundle/edit/5');
    assert.equal(out.bundles[0].url, 'https://new.albato.ru/bundle/edit/1');
    assert.equal(out.bundle.url, 'https://new.albato.ru/bundle/edit/2');
    assert.equal(out.top[0].url, 'https://new.albato.ru/bundle/edit/3');
    assert.equal(out.rows[0].url, 'https://new.albato.ru/bundle/edit/4');
    assert.equal(out.events[0].url, undefined);
    assert.equal(out.steps[0].url, undefined);
    assert.equal(out.done[0].copyUrl, 'https://new.albato.ru/bundle/edit/8');

    // Корень-связка — только для get_bundle_tree.
    assert.equal(withBundleLinks({ id: 7, title: 'T' }, base).url, undefined);
    assert.equal(withBundleLinks({ id: 7, title: 'T' }, base, { rootIsBundle: true }).url, 'https://new.albato.ru/bundle/edit/7');
});

test('тулы: get_bundles отдаёт ссылки на связки стенда .com', async () => {
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [{ id: 519948, title: 'Лиды', status: 1, steps: [] }] }] }],
    });
    const { handlers } = createTools({ client: api.client, state: null, baseUrl: 'https://api.albato.com' });
    const res = await handlers.get_bundles({});
    assert.equal(res.data.bundles[0].url, 'https://albato.com/app/bundle/edit/519948');
});
