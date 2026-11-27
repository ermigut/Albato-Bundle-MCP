/**
 * Тестирование — один тул test с режимами:
 *
 *   step        — тест шага (POST /bundle/data/test/:id). Путь по умолчанию: экшен тестируется на
 *                 сэмпле предыдущего шага, так что пошагово проверяется вся цепочка. Транзакций не
 *                 тратит. Экшен при этом создаёт реальные данные у приложения → только с согласия.
 *                 Ждёт хук (result 3/4) — URL вебхука берётся из подключения триггера.
 *   samples     — сэмплы шага, выбор активного (select), ожидание хука (wait).
 *   run, run_check, run_cancel — живой прогон всей связки (test-run/one → check → cancel). Отдельный
 *                 сценарий, только по просьбе человека и с его согласия: тратит транзакции, экшены
 *                 выполняются по-настоящему.
 *   test_mode   — тестовый режим (test-run/bundle): триггер сам создаёт тестовое событие. Умеет
 *                 только Facebook Lead Ads (Trigger::testPlay) — остальным отказ до запроса.
 *
 * Ловушка бэка: test-run/one сначала ставит связке статус 6 «тестовый режим», а потом отказывает
 * вебхучным триггерам («Only api triggers can start») — связка остаётся в тестовом режиме. Поэтому
 * тип триггера проверяется до вызова, а при отказе прогон отменяется.
 */

import { trim } from '@albato/mcp-core/shape';

import { BUNDLE_STATUS, label } from './statuses.mjs';
import { sampleBrief } from './projections.mjs';

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const bool = (description) => ({ type: 'boolean', description });

export const STEP_RESULT = {
    0: 'нет данных', 1: 'данные получены', 2: 'ошибка', 3: 'ждёт событие — вебхук подписан автоматически',
    4: 'ждёт событие — вебхук нужно прописать в приложении вручную', 5: 'таймаут',
};
export const RUN_STATUS = { 0: 'ещё идёт', 1: 'успешно', 2: 'частично — есть ошибки', 4: 'нет данных у триггера', 9: 'ошибка' };

/** Facebook Lead Ads — единственный триггер с testPlay (common/io/Facebook/Trigger/AdLead). */
const TEST_MODE_PARTNERS = new Set([23]);

const MAX_WAIT_S = 60;
const POLL_EVERY_MS = 3000;

export const createTestingTools = ({ client, state, tokenName, elicit, scopeOr, explain, catalog, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });

    const consent = async ({ confirmed, message, preview }) => {
        const answer = elicit ? await elicit({ message, title: 'Запустить' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'человек не подтвердил', ...preview });
        if (confirmed === true) return null;
        return ok({
            needsConfirmation: true, ...preview,
            howTo: 'Покажи это человеку и вызови с confirmed: true только после его явного «да». Сам не подтверждай.',
        });
    };

    /** Связка и её шаги (с активными сэмплами) — для проверок перед тестом. */
    const load = async (bundleId, stepId) => {
        const scopeArgs = bundleId !== undefined ? { bundleId } : {};
        const { scope, error } = await scopeOr(scopeArgs);
        if (error) return { error: bundleId === undefined ? fail(`${error.errors[0]} — или передай bundleId`) : error };

        let id = bundleId;
        if (id === undefined && stepId !== undefined)
        {
            const one = await client.call({ verb: 'GET', path: '/bundle/data', query: { filter: { id: stepId } }, scope });
            id = one.ok ? one.data?.[0]?.bundleId : undefined;
            if (id === undefined) return { error: fail(`шаг ${stepId} не найден — передай bundleId`) };
        }

        const [list, steps] = await Promise.all([
            client.call({ verb: 'GET', path: '/bundle', query: { filter: { id } }, scope }),
            client.callAll({ verb: 'GET', path: '/bundle/data', query: { filter: { bundleId: id } }, scope }),
        ]);
        if (!list.ok) return { error: explain(list, { what: 'чтение связки', scope }) };
        const bundle = list.data?.find((b) => String(b.id) === String(id));
        if (!bundle) return { error: fail(`связка ${id} не найдена`) };
        if (!steps.ok) return { error: explain(steps, { what: 'чтение шагов', scope }) };

        const ordered = [...steps.data].sort((a, b) => (a.level ?? 0) - (b.level ?? 0));
        return { scope, bundle, steps: ordered, trigger: ordered.find((s) => Number(s.type) === 1) ?? null };
    };

    /** URL вебхука из подключения шага — только его: остальные поля подключения секретные. */
    const webhookUrlOf = async (step, scope) => {
        if (!step?.credentialId) return null;
        const res = await client.call({
            verb: 'GET', path: '/credentials/:partnerId/:id', params: { partnerId: step.partnerId, id: step.credentialId }, scope,
        });
        if (!res.ok) return null;
        const fields = res.data?.fields ?? {};
        const direct = fields.webhookUrl ?? fields.webhook_url ?? null;
        if (typeof direct === 'string' && direct) return direct;
        const found = Object.values(fields).find((v) => typeof v === 'string' && /\/wh\//.test(v));
        return found ?? null;
    };

    const samplesOf = async (bundleId, stepId, scope) => {
        const res = await client.call({ verb: 'GET', path: '/bundle/:bundleId/steps/:id/samples', params: { bundleId, id: stepId }, scope });
        return res.ok && Array.isArray(res.data) ? res.data : null;
    };

    /** Теги {%id:…%} в значениях шага → id шагов, чьи данные он использует. */
    const usedSteps = (step) => {
        const text = JSON.stringify(step.triggerAction?.variables?.map((v) => v.value) ?? []);
        return [...new Set([...text.matchAll(/\{%(\d+):/g)].map((m) => Number(m[1])))];
    };

    const runResult = (data, ctx) => {
        if (Array.isArray(data) && typeof data[0] === 'string') return { status: 'связка уже не в тестовом режиме', note: data[0] };
        const status = Number(data?.status);
        const byPos = data?.log && typeof data.log === 'object' ? Object.entries(data.log) : [];
        const names = new Map(ctx.steps.map((s) => [Number(s.triggerActionId), s.triggerAction?.label ?? null]));
        return {
            status: RUN_STATUS[status] ?? `код ${status}`,
            statusCode: status,
            ...(byPos.length
                ? { steps: byPos.map(([pos, s]) => ({
                    order: Number(pos), step: names.get(Number(s.triggerActionId)) ?? s.triggerActionId,
                    ...(s.error ? { error: trim(s.error, { maxString: 300 }) } : { ok: true }),
                })) }
                : {}),
        };
    };

    const pollRun = async (bundleId, scope, ctx, waitS) => {
        const deadline = Date.now() + Math.min(Math.max(0, Number(waitS) || 0), MAX_WAIT_S) * 1000;
        for (;;)
        {
            const res = await client.call({ verb: 'GET', path: '/bundle/test-run/check/:id', params: { id: bundleId }, scope });
            if (!res.ok) return explain(res, { what: 'проверка прогона', scope });
            const result = runResult(res.data, ctx);
            if (result.statusCode !== 0 || Date.now() >= deadline) return ok({ bundleId, ...result,
                ...(result.statusCode === 0 ? { note: 'прогон ещё идёт — повтори test {mode: "run_check", bundleId, wait} или run_cancel' } : {}),
                ...(result.statusCode !== 0 && result.statusCode !== undefined ? { next: 'подробности по шагам — get_logs {bundleId, withSteps: true}' } : {}) });
            await sleep(POLL_EVERY_MS);
        }
    };

    const definitions = [{
        name: 'test',
        description:
            'Тесты. mode: step (по умолчанию и в приоритете) — тест шага stepId: триггер получает данные или ждёт ' +
            'событие (дадим URL вебхука), экшен выполняется на сэмпле предыдущего шага — создаёт реальные данные, ' +
            'нужно согласие; транзакций не тратит. samples — сэмплы шага, select — сделать активным, wait — ждать хук ' +
            '(сек). Прогон всей связки — отдельно и только по просьбе человека: run (с согласия: тратит транзакции), ' +
            'run_check, run_cancel; test_mode — тестовое событие (только Facebook Lead Ads). Подробно — describe {topic: "testing"}.',
        inputSchema: {
            type: 'object',
            properties: {
                mode: { type: 'string', enum: ['step', 'samples', 'run', 'run_check', 'run_cancel', 'test_mode'] },
                stepId: num('step, samples: ID шага'),
                bundleId: num('ID связки (для шага — если спейсов несколько)'),
                select: num('samples: ID сэмпла, который сделать активным'),
                wait: num(`samples, run, run_check: сколько секунд ждать (до ${MAX_WAIT_S})`),
                confirmed: bool('Человек согласился на тест экшена или прогон'),
            },
            required: ['mode'],
        },
    }];

    const handlers = {
        async test({ mode = 'step', stepId, bundleId, select, wait, confirmed = false } = {})
        {
            if (mode === 'step' || mode === 'samples')
            {
                if (stepId === undefined) return fail(`${mode}: нужен stepId`);
                const ctx = await load(bundleId, stepId);
                if (ctx.error) return ctx.error;
                const step = ctx.steps.find((s) => Number(s.id) === Number(stepId));
                if (!step) return fail(`шага ${stepId} нет в связке ${ctx.bundle.id}`);
                const name = step.triggerAction?.label ?? `шаг ${stepId}`;
                const isTrigger = Number(step.type) === 1;

                if (mode === 'samples')
                {
                    if (select !== undefined)
                    {
                        if (Number(ctx.bundle.status) !== 0) return fail('выбрать сэмпл можно только у остановленной связки');
                        const res = await client.call({ verb: 'PUT', path: '/bundle/data/:id', params: { id: stepId }, body: { activeSampleId: Number(select) }, scope: ctx.scope });
                        if (!res.ok) return explain(res, { what: 'выбор сэмпла', scope: ctx.scope });
                    }

                    const deadline = Date.now() + Math.min(Math.max(0, Number(wait) || 0), MAX_WAIT_S) * 1000;
                    let samples = await samplesOf(ctx.bundle.id, stepId, ctx.scope);
                    while (samples && !samples.length && Date.now() < deadline)
                    {
                        await sleep(POLL_EVERY_MS);
                        samples = await samplesOf(ctx.bundle.id, stepId, ctx.scope);
                    }
                    if (samples === null) return fail('сэмплы не прочитались');

                    const active = select !== undefined ? Number(select) : step.activeSampleId ?? null;
                    return ok({
                        stepId, step: name,
                        samples: samples.slice(0, 5).map((s) => ({ ...sampleBrief(s), ...(Number(s.id) === Number(active) ? { active: true } : {}) })),
                        ...(samples.length > 5 ? { samplesMore: samples.length - 5 } : {}),
                        ...(!samples.length ? { note: wait ? 'за отведённое время данные не пришли' : 'сэмплов нет — сначала test {mode: "step"}' } : {}),
                    });
                }

                // Шаг использует данные предыдущих — они должны быть протестированы (бэк иначе откажет).
                const untested = usedSteps(step)
                    .map((id) => ctx.steps.find((s) => Number(s.id) === id))
                    .filter((s) => s && (s.level ?? 0) < (step.level ?? 0) && !s.activeSampleId);
                if (untested.length)
                {
                    return fail(`сначала протестируй шаги, чьи данные использует этот: ${untested.map((s) => `${s.id} «${s.triggerAction?.label ?? ''}»`).join(', ')}`);
                }
                if (step.triggerAction?.canBeTested === false)
                {
                    if (!isTrigger) return fail(`шаг «${name}» бэк тестировать не умеет`);
                    // Триггер без тестовых методов (универсальный «Входящий webhook» и т. п.): тест шага бэк
                    // не делает. Даём то, с чем можно работать: URL вебхука и честный путь проверки.
                    const url = await webhookUrlOf(step, ctx.scope);
                    return ok({
                        stepId, step: name, testable: false,
                        ...(url ? { webhookUrl: url } : {}),
                        note: 'Тест этого триггера бэк не поддерживает — сэмплов из теста не будет. ' +
                            (url ? 'URL вебхука — выше: его прописывают в источнике событий. ' : '') +
                            'Поля для маппинга — get_steps (allFields у триггера). Проверить целиком: экшены — test {mode: "step"}, ' +
                            'затем запустить связку (bundles_action play, с согласия человека), сделать событие и смотреть get_logs.',
                    });
                }

                if (!isTrigger)
                {
                    const stop = await consent({
                        confirmed,
                        preview: { step: { id: step.id, name, app: step.partnerId }, warning: 'тест экшена выполнит его по-настоящему — например, создаст контакт у приложения. Транзакции не тратит.' },
                        message: `Протестировать «${name}»? Экшен выполнится по-настоящему — создаст или изменит данные в приложении.`,
                    });
                    if (stop) return stop;
                }

                const res = await client.call({ verb: 'POST', path: '/bundle/data/test/:id', params: { id: stepId }, scope: ctx.scope });
                if (!res.ok) return explain(res, { what: 'тест шага', scope: ctx.scope });

                const code = Number(res.data?.result);
                audit({ action: 'test_step', bundleId: ctx.bundle.id, stepId, result: code });
                const samples = Array.isArray(res.data?.samples) ? res.data.samples : [];
                const out = {
                    stepId, step: name,
                    result: STEP_RESULT[code] ?? `код ${code}`,
                    resultCode: code,
                    ...(res.data?.error ? { error: res.data.error } : {}),
                    ...(samples.length ? { samples: samples.slice(0, 3).map(sampleBrief), ...(samples.length > 3 ? { samplesMore: samples.length - 3 } : {}) } : {}),
                };

                if (code === 3 || code === 4)
                {
                    const url = code === 4 ? await webhookUrlOf(step, ctx.scope) : null;
                    out.howTo = code === 3
                        ? 'Вебхук подписан сам. Попроси человека сделать событие в приложении (новая строка, заявка, сделка), затем test {mode: "samples", stepId, wait: 30}.'
                        : `Попроси человека прописать URL вебхука в приложении${url ? '' : ' (URL — в настройках подключения в Albato)'} и сделать там тестовое событие, затем test {mode: "samples", stepId, wait: 30}.`;
                    if (url) out.webhookUrl = url;
                }
                if (code === 0) out.note = isTrigger ? 'у приложения пока нет подходящих данных — создай запись и повтори' : 'экшен ничего не вернул';
                if (code === 1 && isTrigger) out.next = 'поля и примеры значений для маппинга — get_steps с expand ["prevFields"] у следующего шага';
                return ok(out);
            }

            // ── прогон связки ──
            if (bundleId === undefined) return fail(`${mode}: нужен bundleId`);
            const ctx = await load(bundleId);
            if (ctx.error) return ctx.error;
            const { bundle, scope, trigger } = ctx;

            if (mode === 'run_check') return pollRun(bundle.id, scope, ctx, wait ?? 0);

            if (mode === 'run_cancel')
            {
                const res = await client.call({ verb: 'GET', path: '/bundle/test-run/cancel/:id', params: { id: bundle.id }, scope });
                if (!res.ok) return explain(res, { what: 'отмена прогона', scope });
                audit({ action: 'test_run_cancel', bundleId: bundle.id });
                return ok({ bundleId: bundle.id, cancelled: true });
            }

            if (Number(bundle.status) !== 0)
            {
                return fail(`связка ${bundle.id} — ${label(BUNDLE_STATUS, bundle.status)}: прогон только у остановленной`);
            }
            if (!trigger) return fail('в связке нет триггера');
            await catalog.warm({ partnerIds: [trigger.partnerId], triggerActionIds: [trigger.triggerActionId] });

            if (mode === 'test_mode' && !TEST_MODE_PARTNERS.has(Number(trigger.partnerId)))
            {
                return fail(`тестовый режим умеет только Facebook Lead Ads; триггер «${trigger.triggerAction?.label ?? trigger.triggerActionId}» — нет. ` +
                    'Протестируй шаги по отдельности (test {mode: "step"}) или живой прогон (run).');
            }

            if (mode === 'run')
            {
                // Вебхучный триггер бэк не прогонит, а связку оставит в тестовом режиме — отказываем заранее.
                const info = await client.call({
                    verb: 'GET', path: '/partners/trigger-actions/info',
                    query: { filter: { triggerActionId: trigger.triggerActionId }, fields: 'triggerActionId,bundleActiveStatus' },
                });
                if (info.ok && Number(info.data?.[0]?.bundleActiveStatus) === 2)
                {
                    return fail('триггер ждёт событий извне (вебхук): живой прогон бэк для него не делает. Протестируй шаги ' +
                        'по отдельности (test {mode: "step"}: тестируемый триггер даст URL и дождётся события) или запусти ' +
                        'связку (bundles_action play, с согласия) и проверь журнал get_logs после события.');
                }
            }

            const isFacebook = mode === 'test_mode';
            const stop = await consent({
                confirmed,
                preview: {
                    bundle: { id: bundle.id, title: bundle.title },
                    mode: isFacebook ? 'тестовый режим: в форме Facebook создастся тестовый лид, связка пройдёт по нему' : 'один живой запуск на реальных данных триггера',
                    warning: 'экшены выполнятся по-настоящему; если запуск отработает, спишутся транзакции',
                },
                message: `${isFacebook ? 'Тестовый режим' : 'Живой прогон'} связки ${bundle.id} «${bundle.title}»? Экшены выполнятся по-настоящему, отработавший запуск тратит транзакции.`,
            });
            if (stop) return stop;

            if (isFacebook)
            {
                const res = await client.call({ verb: 'GET', path: '/bundle/test-run/bundle/:id', params: { id: bundle.id }, scope });
                if (!res.ok) return explain(res, { what: 'тестовый режим', scope });
                audit({ action: 'test_mode', bundleId: bundle.id });
                return ok({ bundleId: bundle.id, started: true, next: 'результат — get_logs {bundleId, withSteps: true}' });
            }

            const res = await client.call({ verb: 'GET', path: '/bundle/test-run/one/:id', params: { id: bundle.id }, scope });
            if (!res.ok)
            {
                // Отказ мог оставить связку в тестовом режиме — возвращаем её.
                await client.call({ verb: 'GET', path: '/bundle/test-run/cancel/:id', params: { id: bundle.id }, scope });
                return explain(res, { what: 'живой прогон', scope });
            }
            audit({ action: 'test_run', bundleId: bundle.id });
            return pollRun(bundle.id, scope, ctx, wait ?? 40);
        },
    };

    return { definitions, handlers };
};
