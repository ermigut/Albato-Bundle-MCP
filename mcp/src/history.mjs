/**
 * Журнал сверх чтения (чтение — get_logs, logs_report в tools.mjs):
 *
 *   rerun — перезапуск упавших запусков (POST /bundle/history/:id/rerun, /bundle/history/rerun).
 *     Бэк продолжает запуск с упавшего шага на его входных данных (RerunHelper::rerun): отработавшие
 *     экшены не повторяются. Запуск без данных не перезапускается, уже перезапущенный — тоже.
 *     Перезапуск тратит транзакции и выполняет экшены → всегда превью и согласие человека.
 *     Пакетно — только по явному списку связок: без bundleIds бэк перезапустил бы всё упавшее в спейсе.
 *   export — logs_report {kind: "export"}: события за период CSV/JSON с выбранными колонками; локально
 *     пишется файл (ALBATO_EXPORT_DIR), в удалённом режиме строки приходят в ответе.
 *
 * Группы ошибок (/bundle/events/groups) не берём: это внутренний инструмент категоризации ошибок для
 * сотрудников — глобальный список без привязки к спейсу.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { clampPeriod } from './period.mjs';
import { EVENT_KIND, eventStatus, label } from './statuses.mjs';

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });

export const MAX_RERUN_IDS = 50;
const PAGE = 500;
const MAX_PAGES = 6;

/** Маска события: данные (1) и ошибка (2) — такие бэк перезапускает (EventLog STATUS_DATA_ERROR и с отклонёнными). */
const rerunnable = (mask) => (Number(mask) & 3) === 3;

export const EXPORT_COLUMNS = ['id', 'date', 'bundleId', 'bundle', 'event', 'status', 'error', 'stepId', 'stepError', 'version'];

const csvCell = (value) => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export const toCsv = (rows, columns) => [columns.join(','), ...rows.map((r) => columns.map((c) => csvCell(r[c])).join(','))].join('\n');

/** Событие журнала → плоская строка для экспорта: ошибка упавшего шага рядом с событием. */
export const exportRow = (e, titles) => {
    const failed = (Array.isArray(e.steps) ? e.steps.flat() : []).find((s) => s?.error);
    return {
        id: e.id,
        date: e.dateCreated,
        bundleId: e.bundleId,
        bundle: titles.get(Number(e.bundleId)) ?? null,
        event: label(EVENT_KIND, e.event),
        status: eventStatus(e.status),
        error: e.error ?? null,
        stepId: failed?.bundleDataId ?? null,
        stepError: failed?.error ?? null,
        version: e.version ?? null,
    };
};

export const createHistoryTools = ({ client, state, tokenName, elicit, scopeOr, explain, exportDir = null, now = () => new Date() }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });

    const consent = async ({ confirmed, message, preview }) => {
        const answer = elicit ? await elicit({ message, title: 'Перезапустить' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'человек не подтвердил', ...preview });
        if (confirmed === true) return null;
        return ok({
            needsConfirmation: true, ...preview,
            howTo: 'Покажи это человеку и вызови с confirmed: true только после его явного «да». Сам не подтверждай.',
        });
    };

    /** События за период по фильтру, листая страницы. */
    const eventsFor = async ({ scope, period, bundleId, status, withSteps = true }) => {
        const filter = {
            dateCreated: { gte: `${period.dateFrom} 00:00:00`, lte: `${period.dateTo} 23:59:59` },
            ...(bundleId !== undefined ? { bundleId } : {}),
            ...(status !== undefined ? { status } : {}),
        };
        const events = [];
        let pageCount = 1;
        let total = null;
        for (let p = 1; p <= Math.min(pageCount, MAX_PAGES); p += 1)
        {
            const res = await client.call({
                verb: 'GET', path: '/bundle/events', query: { filter, ...(withSteps ? { expand: 'steps' } : {}), page: p, 'per-page': PAGE }, scope,
            });
            if (!res.ok) return { error: explain(res, { what: 'журнал событий', scope }) };
            events.push(...(res.data ?? []));
            pageCount = res.pagination?.pageCount ?? 1;
            total = res.pagination?.total ?? total;
        }
        return { events, total };
    };

    const titlesOf = async (ids, scope) => {
        if (!ids.length) return new Map();
        const res = await client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: { in: ids } }, 'per-page': 50 }, scope });
        return new Map((res.ok ? res.data : []).map((b) => [Number(b.id), b.title]));
    };

    const definitions = [{
        name: 'rerun',
        description:
            'Перезапуск упавших запусков: бэк продолжает каждый с упавшего шага на тех же данных — отработавшие ' +
            `экшены не повторяются. events — до ${MAX_RERUN_IDS} запусков из get_logs ({id, version}); или пакетно — ` +
            'bundleIds + период (dateFrom/dateTo): все запуски с данными и ошибкой. Всегда с согласия человека: ' +
            'первый вызов вернёт превью (сколько и что упало). Тратит транзакции. Сначала почини причину ошибки.',
        inputSchema: {
            type: 'object',
            properties: {
                events: { type: 'array', items: { type: ['object', 'number'] }, description: '[{id, version}] из get_logs или id' },
                bundleIds: { type: 'array', items: { type: 'number' }, description: 'Пакетно: связки' },
                dateFrom: str('Пакетно: YYYY-MM-DD (по умолчанию 7 дней назад)'),
                dateTo: str('Пакетно: YYYY-MM-DD (по умолчанию сегодня)'),
                spaceId: num('Если спейсов несколько'),
                confirmed: bool('Человек увидел превью и согласился'),
            },
        },
    }];

    const handlers = {
        async rerun({ events, bundleIds, dateFrom, dateTo, spaceId, confirmed = false } = {})
        {
            const items = (Array.isArray(events) ? events : [])
                .map((e) => (typeof e === 'object' && e ? { id: Number(e.id), version: e.version ? Number(e.version) : null } : { id: Number(e), version: null }))
                .filter((e) => Number.isFinite(e.id));
            const bundles = [...new Set((Array.isArray(bundleIds) ? bundleIds : []).map(Number).filter(Number.isFinite))];

            if (items.length && bundles.length) return fail('либо events (точечно), либо bundleIds + период (пакетно)');
            if (!items.length && !bundles.length) return fail('нужно events — запуски из get_logs, или bundleIds + период. Перезапуска «всего упавшего в спейсе» нет');
            if (items.length > MAX_RERUN_IDS) return fail(`за вызов — до ${MAX_RERUN_IDS} запусков`);
            if (bundles.length > MAX_RERUN_IDS) return fail(`за вызов — до ${MAX_RERUN_IDS} связок`);

            const { scope, error } = await scopeOr(bundles.length === 1 ? { bundleId: bundles[0] } : { spaceId });
            if (error) return error;

            if (items.length)
            {
                const noVersion = items.filter((e) => !e.version).length;
                const preview = {
                    rerun: items.map((e) => ({ id: e.id, ...(e.version ? { version: e.version } : {}) })),
                    warning: 'каждый запуск продолжится с упавшего шага: экшены выполнятся, отработавшие запуски спишут транзакции',
                    ...(noVersion ? { note: `у ${noVersion} без version — бэк сначала ищет в журнале версии 1; бери {id, version} из get_logs` } : {}),
                };
                const stop = await consent({ confirmed, preview, message: `Перезапустить ${items.length} упавших запусков? Экшены выполнятся с упавшего шага, транзакции спишутся.` });
                if (stop) return stop;

                const results = [];
                for (const e of items)
                {
                    const res = await client.call({
                        verb: 'POST', path: '/bundle/history/:id/rerun', params: { id: e.id },
                        body: e.version ? { version: e.version } : {}, scope,
                    });
                    results.push({ id: e.id, ...(res.ok ? { queued: true } : { error: explain(res).errors[0] }) });
                }
                audit({ action: 'rerun', events: items, results });
                return ok({
                    queued: results.filter((r) => r.queued).length,
                    results,
                    next: 'результат — через минуту в get_logs {bundleId, withSteps: true}',
                });
            }

            const period = clampPeriod({ dateFrom, dateTo, now: now() });
            if (!period.ok) return fail(...period.errors);

            // Превью честное: сколько запусков с данными и ошибкой у каждой связки и что за ошибки.
            const perBundle = [];
            for (const bundleId of bundles)
            {
                const got = await eventsFor({ scope, period, bundleId, status: 2 });
                if (got.error) return got.error;
                const candidates = got.events.filter((e) => rerunnable(e.status));
                const errors = new Map();
                for (const e of candidates)
                {
                    const text = (Array.isArray(e.steps) ? e.steps.flat() : []).find((s) => s?.error)?.error ?? e.error ?? '(без текста)';
                    const key = String(text).slice(0, 120);
                    errors.set(key, (errors.get(key) ?? 0) + 1);
                }
                perBundle.push({
                    bundleId,
                    willRerun: candidates.length,
                    ...(got.total !== null && got.total > got.events.length ? { note: `проверено ${got.events.length} из ${got.total} событий с ошибками` } : {}),
                    topErrors: [...errors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([text, count]) => ({ text, count })),
                });
            }

            const titles = await titlesOf(bundles, scope);
            const total = perBundle.reduce((sum, b) => sum + b.willRerun, 0);
            const preview = {
                period: { dateFrom: period.dateFrom, dateTo: period.dateTo },
                ...(period.note ? { periodNote: period.note } : {}),
                bundles: perBundle.map((b) => ({ ...b, title: titles.get(b.bundleId) ?? null })),
                total,
                warning: 'каждый запуск продолжится с упавшего шага: экшены выполнятся, отработавшие запуски спишут транзакции',
            };
            if (!total) return ok({ ...preview, note: 'перезапускать нечего: запусков с данными и ошибкой за период нет' });

            const stop = await consent({
                confirmed, preview,
                message: `Перезапустить ${total} упавших запусков в ${bundles.length} связк(ах) за ${period.dateFrom} — ${period.dateTo}? ` +
                    'Экшены выполнятся с упавшего шага, транзакции спишутся.',
            });
            if (stop) return stop;

            const res = await client.call({
                verb: 'POST', path: '/bundle/history/rerun',
                body: { bundleIds: bundles, dateFrom: `${period.dateFrom} 00:00:00`, dateTo: `${period.dateTo} 23:59:59` },
                scope,
            });
            if (!res.ok) return explain(res, { what: 'пакетный перезапуск', scope });

            const rows = Array.isArray(res.data) ? res.data : [];
            audit({ action: 'rerun_bulk', bundleIds: bundles, period, result: rows });
            return ok({
                period: preview.period,
                results: rows.map((r) => ({ bundleId: r.bundleId, title: titles.get(Number(r.bundleId)) ?? null, queued: r.numberOfSuccess, notQueued: r.numberOfErrors })),
                note: 'notQueued — без данных или уже перезапущены. Результат — через минуту в get_logs.',
            });
        },
    };

    /** logs_report {kind: "export"} — вызывается из tools.mjs. */
    const exportEvents = async ({ spaceId, bundleId, status, dateFrom, dateTo, columns, format = 'csv' }) => {
        const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : { spaceId });
        if (error) return error;
        const period = clampPeriod({ dateFrom, dateTo, now: now() });
        if (!period.ok) return fail(...period.errors);

        const cols = Array.isArray(columns) && columns.length ? columns : EXPORT_COLUMNS.filter((c) => c !== 'version');
        const unknown = cols.filter((c) => !EXPORT_COLUMNS.includes(c));
        if (unknown.length) return fail(`columns: нет ${unknown.join(', ')}. Есть: ${EXPORT_COLUMNS.join(', ')}`);
        if (!['csv', 'json'].includes(format)) return fail('format: csv или json');

        const got = await eventsFor({ scope, period, bundleId, status });
        if (got.error) return got.error;
        const titles = await titlesOf([...new Set(got.events.map((e) => Number(e.bundleId)))].slice(0, 50), scope);
        const rows = got.events.map((e) => exportRow(e, titles));
        const picked = rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]])));
        const text = format === 'csv' ? toCsv(picked, cols) : JSON.stringify(picked, null, 2);
        const partial = got.total !== null && got.total > got.events.length
            ? { partial: `выгружено ${got.events.length} из ${got.total} — сузь период или выбери связку` } : {};

        if (exportDir)
        {
            mkdirSync(exportDir, { recursive: true });
            const stamp = now().toISOString().slice(0, 19).replace(/[:T]/g, '-');
            const file = join(exportDir, `events-${period.dateFrom}_${period.dateTo}${bundleId ? `-b${bundleId}` : ''}-${stamp}.${format}`);
            writeFileSync(file, format === 'csv' ? `﻿${text}` : text, 'utf8');
            audit({ action: 'export', file, rows: picked.length });
            return ok({ file, rows: picked.length, columns: cols, period: { dateFrom: period.dateFrom, dateTo: period.dateTo }, preview: picked.slice(0, 3), ...partial });
        }

        // Удалённый режим: файла у человека не будет — отдаём строки, но не больше разумного.
        const INLINE = 200;
        return ok({
            rows: picked.length, columns: cols, format,
            ...(format === 'csv' ? { csv: toCsv(picked.slice(0, INLINE), cols) } : { data: picked.slice(0, INLINE) }),
            ...(picked.length > INLINE ? { truncated: `показано ${INLINE} из ${picked.length}: в удалённом режиме файл не пишется — сузь период` } : {}),
            ...partial,
        });
    };

    return { definitions, handlers, exportEvents };
};
