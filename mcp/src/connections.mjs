/**
 * Подключения у шагов. Расширяет тул credentials:
 *
 *   link / link_status / link_cancel — подключение по ссылке (credentials/grant-access-sharing).
 *     Основной путь для OAuth и вообще для любых ключей и паролей: человек проходит авторизацию
 *     по ссылке сам, секреты не идут через чат с моделью. Ссылка одноразовая, живёт 48 часов;
 *     для протухшего подключения — та же ссылка с credentialId (новый токен).
 *     URL: https://connect.integrations-hub.<зона>?id=<id>&token=<token>, зона — из ALBATO_BASE_URL
 *     (api.albato.ru → ru, .com, .net); ALBATO_CONNECT_URL — переопределить.
 *   wizard_save / wizard_refresh / wizard_create_item — визард подключения шага на запись:
 *     ответы проверяются бэком (POST /bundle/credentials-wizard) до сохранения, подписи значений
 *     переводятся в ключи.
 *
 * Подключение к шагу цепляется update_steps {credentialId} — там проверяется, что оно того же
 * приложения. Создавать подключение по ключам из чата (POST /credentials/:partnerId) сервер
 * сознательно не умеет: ключ из чата оседает в контексте модели и в логах хоста.
 */

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });

export const LINK_STATUS = { 0: 'ждёт, пока человек откроет ссылку', 1: 'доступ получен', 2: 'ждёт завершения OAuth', 3: 'отозвана' };
export const LINK_LIFETIME_HOURS = 48;

/** Пачки визарда: элементов за вызов wizard_create_item, шагов за вызов wizard_save. */
export const MAX_WIZARD_ITEMS = 30;
export const MAX_WIZARD_STEPS = 50;

const omitKey = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));

export const CONNECTION_ACTIONS =['link', 'link_status', 'link_cancel', 'wizard_save', 'wizard_refresh', 'wizard_create_item'];

/** База ссылки по стенду API: зона домена api.albato.<зона>. */
export const connectBase = (baseUrl, env = process.env) => {
    if (env.ALBATO_CONNECT_URL) return env.ALBATO_CONNECT_URL.replace(/\/+$/, '');
    let host = '';
    try { host = new URL(baseUrl).hostname; } catch { /* ниже — по умолчанию */ }
    const zone = /\.(ru|com|net)$/.exec(host)?.[1] ?? 'ru';
    return `https://connect.integrations-hub.${zone}`;
};

export const linkUrl = (base, sharing) => `${base}?id=${encodeURIComponent(sharing.id)}&token=${encodeURIComponent(sharing.token)}`;

/** Шеринг коротко; токен — только внутри ссылки. */
const linkBrief = (s, base) => {
    const created = s.dateCreated ? new Date(String(s.dateCreated).replace(' ', 'T')) : null;
    const expires = created && !Number.isNaN(created.getTime()) ? new Date(created.getTime() + LINK_LIFETIME_HOURS * 3_600_000) : null;
    const active = [0, 2].includes(Number(s.status));

    return {
        linkId: s.id,
        appId: s.partnerId,
        title: s.title || null,
        status: LINK_STATUS[s.status] ?? `код ${s.status}`,
        statusCode: s.status,
        credentialId: s.credentialId ?? null,
        ...(active && s.token ? { url: linkUrl(base, s) } : {}),
        ...(s.dateCreated ? { created: s.dateCreated } : {}),
        ...(expires && active ? { expiresAround: expires.toISOString().slice(0, 16).replace('T', ' ') } : {}),
        ...(Array.isArray(s.lastAttemptErrors) && s.lastAttemptErrors.length ? { lastAttemptErrors: s.lastAttemptErrors } : {}),
    };
};

/** Ответы визарда {index: значение} → тело бэка {data: {"0": {value}}}. */
export const wizardBody = (answers) => ({
    data: Object.fromEntries(Object.entries(answers ?? {}).map(([index, value]) => [String(index), { value }])),
});

/** Подпись значения → ключ по values шага ({ключ: подпись}); мультивыбор — массив. */
export const answerKey = (step, value) => {
    const values = step?.values && typeof step.values === 'object' && !Array.isArray(step.values) ? step.values : null;
    const one = (v) => {
        if (!values) return { value: v };
        if (Object.prototype.hasOwnProperty.call(values, String(v))) return { value: v };
        const byLabel = Object.entries(values).find(([, l]) => String(l).toLowerCase() === String(v).toLowerCase());
        return byLabel ? { value: byLabel[0] } : { error: `«${v}» нет среди значений шага ${step.index} «${step.title}»` };
    };

    if (Array.isArray(value))
    {
        if (!step?.hasMultipleChoice) return { error: `шаг ${step?.index} «${step?.title}» — один вариант, а не список` };
        const parts = value.map(one);
        const bad = parts.find((p) => p.error);
        return bad ?? { value: parts.map((p) => p.value) };
    }
    return one(value);
};

export const createConnectionHandlers = ({ client, state, tokenName, baseUrl, scopeOr, explain, wizardBrief, own }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });
    const base = connectBase(baseUrl);

    const wizardOf = async (query, scope) => {
        const res = await client.call({ verb: 'GET', path: '/bundle/credentials-wizard', query, scope });
        return res.ok && Array.isArray(res.data) ? { steps: res.data } : { error: explain(res, { what: 'визард', scope }) };
    };

    /** Проверка бэком: ответы → шаги визарда с valid и values. */
    const checkAnswers = async (query, merged, scope) => {
        const res = await client.call({ verb: 'POST', path: '/bundle/credentials-wizard', query, body: wizardBody(merged), scope });
        return res.ok ? { steps: Array.isArray(res.data) ? res.data : res.data?.steps ?? [] } : { error: explain(res, { what: 'проверка ответов визарда', scope }) };
    };

    /**
     * Ответы одного шага связки → проверенный бэком набор для save. Подписи переводятся в ключи по
     * values шага; values следующих шагов зависят от предыдущих ответов (лист — от таблицы), поэтому
     * подпись, которой ещё нет в сохранённом визарде, ищется второй раз — в ответе проверки.
     */
    const prepareSave = async ({ bundleStepId: stepId, answers: given }, scope) => {
        const query = { bundleStepId: stepId };
        const current = await wizardOf(query, scope);
        if (current.error) return { bundleStepId: stepId, errors: current.error.errors };

        const errors = [];
        const deferred = [];
        const merged = Object.fromEntries(current.steps.filter((s) => s.value !== null && s.value !== undefined).map((s) => [s.index, s.value]));
        const sorted = Object.entries(given).sort(([a], [b]) => Number(a) - Number(b));
        for (const [idx, raw] of sorted)
        {
            const step = current.steps.find((s) => s.index === Number(idx));
            if (!step) { errors.push(`шага ${idx} в визарде нет (есть: ${current.steps.map((s) => `${s.index} «${s.title}»`).join(', ')})`); continue; }
            const key = answerKey(step, raw);
            const dependsOnEarlier = sorted.some(([other]) => Number(other) < Number(idx));
            if (key.error && dependsOnEarlier) { deferred.push([step.index, raw]); merged[step.index] = raw; }
            else if (key.error) errors.push(key.error);
            else merged[step.index] = key.value;
        }
        if (errors.length) return { bundleStepId: stepId, errors };

        let check = await checkAnswers(query, merged, scope);
        if (check.error) return { bundleStepId: stepId, errors: check.error.errors };
        if (deferred.length)
        {
            for (const [idx, raw] of deferred)
            {
                const key = answerKey(check.steps.find((s) => s.index === idx), raw);
                if (key.error) errors.push(key.error);
                else merged[idx] = key.value;
            }
            if (errors.length) return { bundleStepId: stepId, errors };
            check = await checkAnswers(query, merged, scope);
            if (check.error) return { bundleStepId: stepId, errors: check.error.errors };
        }

        const checked = wizardBrief(check.steps).steps;
        const invalid = checked.filter((s) => s.valid === false || (s.required && (s.value === undefined || s.value === null || s.value === '')));
        if (invalid.length)
        {
            return { bundleStepId: stepId, notValid: invalid.map((s) => ({ index: s.index, title: s.title, value: s.value ?? null, ...(s.values ? { values: s.values } : {}) })) };
        }
        return {
            bundleStepId: stepId, merged,
            preview: { bundleStepId: stepId, answers: checked.map((s) => ({ index: s.index, title: s.title, value: s.value, ...(s.valueLabel ? { label: s.valueLabel } : {}) })) },
        };
    };

    return async (args) => {
        const { action, spaceId, appId, credentialId, title, linkId, bundleStepId, bundleId, triggerActionId, index, answers, item, items, steps, dryRun = false, confirmed = false } = args;

        if (action === 'link')
        {
            if (appId === undefined) return fail('link: нужен appId (partnerId приложения)');
            if (credentialId === undefined && !title) return fail('link: для нового подключения нужно title — как его назвать');

            const { scope, error } = await scopeOr({ spaceId });
            if (error) return error;

            const body = { partnerId: appId, ...(credentialId !== undefined ? { credentialId } : {}), ...(title ? { title } : {}) };
            if (dryRun) return ok({ dryRun: true, create: body, spaceId: scope.spaceId });

            let res = await client.call({ verb: 'POST', path: '/credentials/grant-access-sharing', body, scope });
            let refreshed = false;

            // Подключение уже расшарено — обновляем существующую ссылку (новый токен, ещё 48 часов).
            if (!res.ok && credentialId !== undefined && /already shared/i.test((res.errors ?? []).join(' ')))
            {
                const list = await client.callAll({
                    verb: 'GET', path: '/credentials/grant-access-sharing', query: { filter: { credentialId, partnerId: appId } }, scope,
                });
                const existing = list.ok ? list.data.find((s) => Number(s.credentialId) === Number(credentialId)) : null;
                if (existing)
                {
                    res = await client.call({ verb: 'PUT', path: '/credentials/grant-access-sharing/:id', params: { id: existing.id }, body: {}, scope });
                    refreshed = true;
                }
            }
            if (!res.ok) return explain(res, { what: 'ссылка на подключение', scope });
            if (res.data?.errors) return fail(...[].concat(res.data.errors).map((e) => (typeof e === 'string' ? e : JSON.stringify(e))));

            audit({ action: refreshed ? 'link_refresh' : 'link_create', appId, linkId: res.data?.id, credentialId: credentialId ?? null });
            return ok({
                ...linkBrief(res.data, base),
                ...(refreshed ? { refreshed: true } : {}),
                howTo: 'Отдай url человеку: он откроет ссылку и сам введёт ключи или пройдёт OAuth — без входа в Albato, ' +
                    'секреты через чат не идут. Ссылка одноразовая, живёт 48 часов. Когда он скажет, что готово, — ' +
                    'credentials {action: "link_status", linkId}: появится credentialId, его цепляют к шагу через update_steps.',
            });
        }

        if (action === 'link_status' || action === 'link_cancel')
        {
            if (linkId === undefined) return fail(`${action}: нужен linkId`);
            const { scope, error } = await scopeOr({ spaceId });
            if (error) return error;

            if (action === 'link_status')
            {
                const res = await client.call({ verb: 'GET', path: '/credentials/grant-access-sharing/:id', params: { id: linkId }, scope });
                // Отменённую ссылку без подключения бэк удаляет — дальше она 404.
                if (res.status === 404) return fail(`ссылки ${linkId} нет: её отменили (без подключения она удаляется) или она из другого спейса`);
                if (!res.ok) return explain(res, { what: 'статус ссылки', scope });
                const brief = linkBrief(res.data, base);
                return ok({
                    ...brief,
                    ...(brief.credentialId && Number(res.data.status) === 1
                        ? { next: `подключение готово: update_steps {steps: [{id: <шаг>, credentialId: ${brief.credentialId}}]}` }
                        : {}),
                });
            }

            const res = await client.call({ verb: 'DELETE', path: '/credentials/grant-access-sharing/:id', params: { id: linkId }, scope });
            if (!res.ok) return explain(res, { what: 'отмена ссылки', scope });
            audit({ action: 'link_cancel', linkId });
            return ok({ linkId, status: LINK_STATUS[3], note: 'ссылка больше не работает; созданное по ней подключение остаётся' });
        }

        // ── визард на запись ──
        if (bundleStepId === undefined && triggerActionId === undefined && !(action === 'wizard_save' && steps !== undefined))
        {
            return fail(`${action}: нужен bundleStepId (шаг в связке) или triggerActionId + credentialId`);
        }
        const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : { spaceId });
        if (error) return error;
        const query = {
            ...(bundleStepId !== undefined ? { bundleStepId } : {}),
            ...(triggerActionId !== undefined ? { triggerActionId } : {}),
            ...(credentialId !== undefined ? { credentialId } : {}),
        };

        if (action === 'wizard_refresh' || action === 'wizard_create_item')
        {
            if (index === undefined) return fail(`${action}: нужен index шага визарда`);
            const current = await wizardOf(query, scope);
            if (current.error) return current.error;
            const known = Object.fromEntries(current.steps.filter((s) => s.index < index && s.value !== null && s.value !== undefined).map((s) => [s.index, s.value]));
            const prior = { ...known, ...(answers ?? {}) };

            if (action === 'wizard_refresh')
            {
                const res = await client.call({ verb: 'POST', path: '/bundle/credentials-wizard/update-step/:index', params: { index }, query, body: wizardBody(prior), scope });
                if (!res.ok) return explain(res, { what: 'обновление шага визарда', scope });
                return ok({ index, step: wizardBrief(Array.isArray(res.data) ? res.data : [res.data?.step ?? res.data]).steps[0] ?? res.data });
            }

            const step = current.steps.find((s) => s.index === Number(index));
            if (!step?.creator) return fail(`шаг ${index} визарда не умеет создавать элементы`);
            const list = items !== undefined ? items : item !== undefined ? [item] : [];
            if (!Array.isArray(list) || !list.length || list.some((x) => !x || typeof x !== 'object'))
            {
                return fail(`wizard_create_item: нужно item или items — поля: ${(step.creator.variables ?? []).map((v) => v.name).join(', ')}`);
            }
            if (list.length > MAX_WIZARD_ITEMS) return fail(`items: до ${MAX_WIZARD_ITEMS} за вызов, пришло ${list.length}`);
            if (dryRun) return ok({ dryRun: true, index, create: list, creator: step.creator.title });

            // По одному: метода пачкой у бэка нет. Упал элемент — остальные всё равно пробуем, в ответе видно какой.
            const created = [];
            let lastStep = null;
            let refreshFailed = false;
            for (const one of list)
            {
                const res = await client.call({
                    verb: 'POST', path: '/bundle/credentials-wizard/create-step-item/:index', params: { index }, query,
                    body: { ...wizardBody(prior), item: one }, scope,
                });
                if (!res.ok) { created.push({ item: one, error: explain(res, { what: 'создание элемента визарда', scope }).errors[0] }); continue; }
                if (Number(res.data?.result) === 0) { created.push({ item: one, error: (res.data?.errors ?? ['элемент не создан']).join('; ') }); continue; }
                if (Number(res.data?.result) === 1) refreshFailed = true;
                // Бэк выбирает созданный элемент в ответе (step.value), но в шаге связки его не сохраняет.
                const brief = res.data?.step ? wizardBrief([res.data.step]).steps[0] : null;
                if (brief) lastStep = brief;
                created.push({ item: one, value: brief?.value ?? null, ...(brief?.valueLabel ? { label: brief.valueLabel } : {}) });
            }
            const good = created.filter((c) => !c.error);
            audit({ action: 'wizard_create_item', bundleStepId: bundleStepId ?? null, index, items: created });
            if (!good.length) return fail(...created.map((c) => c.error));

            return ok({
                index,
                ...(list.length === 1 ? { created: true, value: good[0].value, ...(lastStep ? { step: lastStep } : {}) } : { created, ...(lastStep ? { values: lastStep.values } : {}) }),
                ...(refreshFailed ? { note: 'создано, но список значений обновить не удалось — wizard_refresh' } : {}),
                saved: false,
                next: `в шаге не сохранено: выбери value в wizard_save {answers: {${index}: value}}; ` +
                    `элементы следующего шага визарда по нему — wizard_items {index: ${Number(index) + 1}, answers: {${index}: value}}`,
            });
        }

        if (action === 'wizard_save')
        {
            const common = answers && typeof answers === 'object' ? answers : {};
            const batch = steps !== undefined
                ? steps
                : bundleStepId !== undefined ? [{ bundleStepId, answers: common }] : null;
            if (!batch) return fail('wizard_save: нужен bundleStepId (или steps: [{bundleStepId, answers}]) — сохраняется визард шага связки');
            if (!Array.isArray(batch) || !batch.length) return fail('steps: нужен хотя бы один шаг');
            if (batch.length > MAX_WIZARD_STEPS) return fail(`steps: до ${MAX_WIZARD_STEPS} за вызов, пришло ${batch.length}`);

            const jobs = batch.map((x) => ({
                bundleStepId: Number(x?.bundleStepId),
                answers: { ...(steps !== undefined ? common : {}), ...(x?.answers && typeof x.answers === 'object' ? x.answers : {}) },
            }));
            const bad = jobs.filter((j) => !Number.isFinite(j.bundleStepId) || !Object.keys(j.answers).length);
            if (bad.length) return fail('wizard_save: у каждого шага нужен bundleStepId и answers {index: значение} (общие — в answers верхнего уровня)');

            // Сначала проверяются все шаги: не прошёл хоть один — не сохраняется ничего.
            const prepared = await Promise.all(jobs.map((j) => prepareSave(j, scope)));
            const failed = prepared.filter((p) => p.errors || p.notValid);
            if (failed.length)
            {
                if (jobs.length === 1 && failed[0].errors) return fail(...failed[0].errors);
                return ok({
                    saved: false,
                    ...(jobs.length === 1 ? omitKey(failed[0], 'bundleStepId') : { steps: failed }),
                    note: 'ничего не сохранено. ' + (failed.some((p) => p.notValid)
                        ? 'Бэк не принял ответы: выбери из values (или wizard_refresh / credentials wizard_items) и повтори'
                        : 'Исправь ответы и повтори'),
                });
            }

            const previews = prepared.map((p) => p.preview);
            const preview = jobs.length === 1 ? previews[0] : { steps: previews };
            if (dryRun) return ok({ dryRun: true, ...preview });
            if (!own(bundleId) && !confirmed)
            {
                return ok({
                    needsConfirmation: true, ...preview,
                    howTo: 'Связку собирал не ты в этой сессии: покажи ответы человеку и повтори с confirmed: true после его согласия.',
                });
            }

            const results = [];
            for (const p of prepared)
            {
                const res = await client.call({ verb: 'POST', path: '/bundle/credentials-wizard/save', query: { bundleStepId: p.bundleStepId }, body: wizardBody(p.merged), scope });
                results.push(res.ok ? { bundleStepId: p.bundleStepId, saved: true } : { bundleStepId: p.bundleStepId, saved: false, error: explain(res, { what: 'сохранение визарда', scope }).errors[0] });
                if (res.ok) audit({ action: 'wizard_save', bundleStepId: p.bundleStepId, answers: p.merged });
            }

            if (jobs.length === 1)
            {
                if (!results[0].saved) return fail(results[0].error);
                return ok({ saved: true, ...previews[0], next: 'поля шага могли поменяться — get_steps' });
            }
            return ok({
                saved: results.every((r) => r.saved),
                steps: results.map((r, i) => ({ ...r, answers: previews[i].answers })),
                next: 'поля шагов могли поменяться — get_steps пачкой',
            });
        }

        return fail(`action: ${CONNECTION_ACTIONS.join(', ')}`);
    };
};
