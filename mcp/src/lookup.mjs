/**
 * logs_report {kind: "lookup"} — поиск списка значений в журнале связок.
 *
 * Зачем: «есть ли в журнале эти 10 000 ID и дошли ли они до шага X» агент делал скриптом —
 * по вызову get_logs на значение, десятки тысяч вызовов, ошибки API без повторов, перезапись
 * файлов. Здесь то же делает сервер:
 *   - на каждое значение один запрос /bundle/events с filter[searchText][like] и шагами;
 *   - параллельно, но в пределах очереди клиента; временные сбои клиент повторяет сам;
 *   - работа идёт порциями по времени (BUDGET_MS), чтобы вызов тула не упирался в таймаут
 *     MCP-клиента: не успели — в ответе jobId, следующий вызов продолжает с места остановки;
 *   - у каждой задачи своя папка — прошлые результаты не перезаписываются;
 *   - значение, на котором API упал и после повторов клиента, проверяется ещё раз (до MAX_ATTEMPTS);
 *     повторный вызов законченной задачи с jobId перепроверяет только такие.
 *
 * Два способа, выбираются по связке (mode: auto — по оценке времени):
 *   search — поиск API по значению. Цена ∝ числу значений × длине журнала: на связке с 24 тыс.
 *     запусков в месяц — около секунды на значение, и параллельность не помогает (упор в API).
 *     Совпадение по подстроке: «839020063» совпадёт и с «1839020063».
 *   scan — один проход по журналу: список запусков мелкими страницами по дням, затем данные
 *     одного шага каждого запуска (по умолчанию — первого, триггера; иначе dataStepId).
 *     Цена ∝ числу запусков и не зависит от числа значений; совпадение точное — по значению поля
 *     или слову в нём. Замер на связке с 24 тыс. запусков в месяц: ~100 мс на запуск целиком
 *     (список и данные шага) — месяц ≈ 40 мин при любом числе значений, поиск 10 тыс. значений ≈ 3 ч.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

import { clampPeriod } from './period.mjs';

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });

export const LOOKUP_MAX_VALUES = 20_000;
/** В удалённом режиме итог возвращается в ответе — список меньше. */
export const LOOKUP_MAX_VALUES_REMOTE = 1_000;
export const LOOKUP_MAX_TARGETS = 5;
const MAX_ATTEMPTS = 3;
const PER_PAGE = 100;
const SAVE_EVERY = 200;
const ERROR_TEXT = 200;

/** Страница списка при проходе: мелкие страницы с шагами бэк отдаёт быстро и параллельно. */
const SCAN_PAGE = 25;
/** Запуски с данными или ошибкой — пустые и системные события значений не несут. */
const SCAN_STATUS = 3;

/**
 * Оценка времени, мс (замеры на живом API, 8 запросов разом; прогон 10 тыс. значений
 * по связке с 8 800 запусками за месяц: список — 3,5 мин, данные шагов — 7 мин):
 *   search — на значение: база + длина журнала связки за период;
 *   scan — на запуск: строка в списке и данные шага-источника, у них разная цена.
 */
const SEARCH_MS = (events) => 140 + events * 0.04;
const LIST_MS = 25;
const READ_MS = 50;
const SCAN_MS = (events) => events * (LIST_MS + READ_MS);
export const LOOKUP_MODES = ['auto', 'search', 'scan'];

/** Итог по значению: с шагом — дошло ли до него успешно; без шага — нашлось ли. */
export const LOOKUP_STATUS = {
    sent: 'найдено, шаг выполнен успешно',
    step_error: 'найдено, шаг завершился ошибкой',
    step_not_reached: 'найдено, но до шага запуск не дошёл',
    found: 'найдено',
    not_found: 'в журнале за период не найдено',
    error: 'не проверено: ошибка API',
};

/** Статус шага запуска — та же маска, что у события: 1 данные, 2 ошибка, 4 данные отклонены. */
const stepOk = (s) => (Number(s.status) & 1) === 1 && (Number(s.status) & 2) === 0 && !s.error;
const stepFailed = (s) => Boolean(s.error) || (Number(s.status) & 2) === 2;

/** События, найденные по значению → итог по значению. */
export const classify = (events, stepId) => {
    if (!events.length) return { status: 'not_found' };
    const first = events[0];
    const base = { eventId: first.id, date: first.dateCreated, events: events.length };
    if (stepId === undefined || stepId === null) return { status: 'found', ...base };

    const hits = events.flatMap((e) => (Array.isArray(e.steps) ? e.steps.flat() : [])
        .filter((s) => s && Number(s.bundleDataId) === Number(stepId))
        .map((s) => ({ e, s })));
    const good = hits.find(({ s }) => stepOk(s));
    if (good) return { status: 'sent', eventId: good.e.id, date: good.e.dateCreated, events: events.length };
    const bad = hits.find(({ s }) => stepFailed(s));
    if (bad)
    {
        return {
            status: 'step_error', eventId: bad.e.id, date: bad.e.dateCreated, events: events.length,
            ...(bad.s.error ? { error: String(bad.s.error).slice(0, ERROR_TEXT) } : {}),
        };
    }
    return { status: 'step_not_reached', ...base };
};

const csvCell = (value) => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** Слова из данных шага: значения полей целиком и по словам — для точного совпадения. */
export const tokensOf = (data, out = new Set()) => {
    if (data === null || data === undefined) return out;
    if (typeof data === 'string' || typeof data === 'number')
    {
        const text = String(data).trim();
        if (!text) return out;
        out.add(text);
        for (const word of text.split(/[\s,;:"'()[\]{}<>|/\\=]+/)) if (word) out.add(word);
        return out;
    }
    if (Array.isArray(data)) { for (const item of data) tokensOf(item, out); return out; }
    if (typeof data === 'object') for (const value of Object.values(data)) tokensOf(value, out);
    return out;
};

const daysOf = (from, to) => {
    const out = [];
    for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1))
    {
        out.push(d.toISOString().slice(0, 10));
    }
    return out;
};

const parseValues = (text) => [...new Set(String(text).split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#')))];

export const createLookup = ({
    client, scopeOr, explain, exportDir = null, now = () => new Date(),
    budgetMs = 35_000, concurrency = 6, scanConcurrency = 8, clock = () => Date.now(),
}) => {
    const jobs = new Map();

    const dirOf = (jobId) => (exportDir ? join(exportDir, 'lookups', jobId) : null);

    const save = (job) => {
        const dir = dirOf(job.jobId);
        if (!dir) return;
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'job.json'), JSON.stringify(job), 'utf8');
    };

    const load = (jobId) => {
        if (jobs.has(jobId)) return jobs.get(jobId);
        if (!/^[\w-]+$/.test(jobId)) return null;
        const dir = dirOf(jobId);
        if (!dir || !existsSync(join(dir, 'job.json'))) return null;
        const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
        jobs.set(jobId, job);
        return job;
    };

    /** Значения и связки новой задачи из аргументов. */
    const create = ({ bundleId, stepId, dataStepId, targets, values, valuesFile, dateFrom, dateTo, mode = 'auto' }) => {
        if (!LOOKUP_MODES.includes(mode)) return { error: fail(`lookup: mode — ${LOOKUP_MODES.join(', ')}`) };
        const list = Array.isArray(targets) && targets.length
            ? targets
            : (bundleId !== undefined ? [{ bundleId, stepId, dataStepId }] : []);
        const optional = (v) => (v !== undefined && v !== null ? Number(v) : undefined);
        const clean = list.map((t) => {
            const step = optional(t?.stepId);
            const dataStep = optional(t?.dataStepId);
            return {
                bundleId: Number(t?.bundleId),
                ...(step !== undefined ? { stepId: step } : {}),
                ...(dataStep !== undefined ? { dataStepId: dataStep } : {}),
            };
        });
        if (!clean.length) return { error: fail('lookup: нужна связка — bundleId (и stepId), или targets: [{bundleId, stepId}]') };
        if (clean.length > LOOKUP_MAX_TARGETS) return { error: fail(`lookup: до ${LOOKUP_MAX_TARGETS} связок за задачу`) };
        if (clean.some((t) => [t.bundleId, t.stepId, t.dataStepId].some((v) => v !== undefined && !Number.isFinite(v))))
        {
            return { error: fail('lookup: bundleId, stepId и dataStepId — числа') };
        }

        let all;
        if (valuesFile)
        {
            if (!exportDir) return { error: fail('lookup: valuesFile — только в локальном режиме; передай values списком') };
            const path = resolve(String(valuesFile));
            if (!existsSync(path)) return { error: fail(`lookup: файла ${path} нет`) };
            all = parseValues(readFileSync(path, 'utf8'));
        }
        else if (Array.isArray(values)) all = parseValues(values.map(String).join('\n'));
        else return { error: fail('lookup: нужны values — список значений, или valuesFile — файл, по значению в строке') };

        const max = exportDir ? LOOKUP_MAX_VALUES : LOOKUP_MAX_VALUES_REMOTE;
        if (!all.length) return { error: fail('lookup: список значений пуст') };
        if (all.length > max) return { error: fail(`lookup: до ${max} значений за задачу, а их ${all.length} — раздели список`) };
        const short = all.filter((v) => v.length < 3);
        if (short.length) return { error: fail(`lookup: поиск — от 3 символов; короче: ${short.slice(0, 5).join(', ')}`) };

        const period = clampPeriod({ dateFrom, dateTo, now: now() });
        if (!period.ok) return { error: fail(...period.errors) };

        const stamp = now().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        const job = {
            jobId: `lookup-${stamp}-${randomBytes(3).toString('hex')}`,
            period: { dateFrom: period.dateFrom, dateTo: period.dateTo },
            ...(period.note ? { periodNote: period.note } : {}),
            mode,
            targets: clean,
            values: all,
            results: Object.fromEntries(clean.map((t) => [t.bundleId, {}])),
            scan: {},
        };
        return { job };
    };

    /** Способ для каждой связки: заданный или дешевле по оценке (нужна длина журнала за период). */
    const plan = async (job, scopes) => {
        for (const target of job.targets)
        {
            let events = null;
            // Длина журнала нужна для выбора способа и для оценки времени прохода.
            if (job.mode !== 'search')
            {
                const res = await client.call({
                    verb: 'GET', path: '/bundle/events', scope: scopes.get(target.bundleId),
                    query: { filter: { ...dayFilter(job.period.dateFrom, job.period.dateTo), bundleId: target.bundleId, status: SCAN_STATUS }, page: 1, 'per-page': 10 },
                });
                if (!res.ok) return explain(res, { what: 'журнал событий' });
                events = res.pagination?.total ?? (Array.isArray(res.data) ? res.data.length : 0);
            }
            const searchMs = events === null ? Infinity : job.values.length * SEARCH_MS(events);
            const scanMs = events === null ? Infinity : SCAN_MS(events);
            target.mode = job.mode !== 'auto' ? job.mode : (scanMs < searchMs ? 'scan' : 'search');
            if (events !== null)
            {
                target.estimate = { runs: events, searchMin: Math.ceil(searchMs / 60_000), scanMin: Math.ceil(scanMs / 60_000) };
            }
            if (target.mode === 'scan')
            {
                job.scan[target.bundleId] = {
                    pages: daysOf(job.period.dateFrom, job.period.dateTo).map((day) => ({ day, page: 1, attempts: 0 })),
                    events: [],
                    matches: {},
                    failedPages: 0,
                    done: false,
                };
            }
        }
        return null;
    };

    const dayFilter = (from, to) => ({ dateCreated: { gte: `${from} 00:00:00`, lte: `${to} 23:59:59` } });

    /** Страница списка запусков одного дня → компактные события: только нужное для итога. */
    const listPage = async ({ job, target, scope, unit, seen }) => {
        const state = job.scan[target.bundleId];
        const res = await client.call({
            verb: 'GET', path: '/bundle/events', scope,
            query: { filter: { ...dayFilter(unit.day, unit.day), bundleId: target.bundleId, status: SCAN_STATUS }, expand: 'steps', page: unit.page, 'per-page': SCAN_PAGE },
        });
        if (!res.ok)
        {
            unit.attempts += 1;
            if (unit.attempts >= MAX_ATTEMPTS) { state.failedPages += 1; return 'drop'; }
            return 'retry';
        }
        if (unit.page === 1)
        {
            for (let p = 2; p <= (res.pagination?.pageCount ?? 1); p += 1) state.pages.push({ day: unit.day, page: p, attempts: 0 });
        }
        for (const e of Array.isArray(res.data) ? res.data : [])
        {
            if (seen.has(e.id)) continue;
            seen.add(e.id);
            const steps = (Array.isArray(e.steps) ? e.steps.flat() : []).filter(Boolean);
            const source = target.dataStepId !== undefined
                ? steps.find((s) => Number(s.bundleDataId) === target.dataStepId)
                : steps.reduce((min, s) => (min === null || Number(s.stepLevel) < Number(min.stepLevel) ? s : min), null);
            state.events.push({
                id: e.id,
                d: e.dateCreated,
                ...(e.version ? { v: e.version } : {}),
                ...(source ? { ds: source.id } : {}),
                st: target.stepId === undefined ? [] : steps.filter((s) => Number(s.bundleDataId) === target.stepId)
                    .map((s) => [s.status, s.error ? String(s.error).slice(0, ERROR_TEXT) : null]),
                r: source ? 0 : 1,
                a: 0,
            });
        }
        return 'done';
    };

    /** Данные шага-источника одного запуска → какие значения в нём есть. */
    const readEvent = async ({ job, target, scope, index, wanted }) => {
        const state = job.scan[target.bundleId];
        const e = state.events[index];
        const res = await client.call({
            verb: 'GET', path: '/bundle/events/steps/:id', params: { id: e.ds },
            query: { expand: 'data', ...(e.v ? { version: e.v } : {}) }, scope,
        });
        if (!res.ok)
        {
            e.a += 1;
            if (e.a >= MAX_ATTEMPTS) e.r = -1;
            return;
        }
        for (const token of tokensOf(res.data?.data))
        {
            if (!wanted.has(token)) continue;
            (state.matches[token] ??= []).push(index);
        }
        e.r = 1;
    };

    /**
     * Сколько ещё ждать, мс. Проход: непрочитанные страницы — запуски, которых ещё нет в списке
     * (их число известно из оценки), плюс данные всех непрочитанных запусков — у каждой части своя
     * цена. Поиск: оставшиеся значения × цена по длине журнала или по скорости этого вызова.
     */
    const etaMs = (job, { searchDone, searchMs }) => {
        let ms = 0;
        for (const target of job.targets)
        {
            if (target.mode === 'scan')
            {
                const state = job.scan[target.bundleId];
                const listed = state.events.length;
                const expected = Math.max(target.estimate?.runs ?? 0, listed);
                const unlisted = state.pages.length ? Math.max(expected - listed, state.pages.length) : 0;
                const unread = state.events.filter((e) => e.r === 0).length + unlisted;
                ms += unlisted * LIST_MS + unread * READ_MS;
                continue;
            }
            const left = job.values.filter((value) => {
                const r = job.results[target.bundleId][value];
                return !r || (r.status === 'error' && r.attempts < MAX_ATTEMPTS);
            }).length;
            const perValue = target.estimate ? SEARCH_MS(target.estimate.runs) : (searchDone ? searchMs / searchDone : SEARCH_MS(0));
            ms += left * perValue;
        }
        return ms;
    };

    const scanLeft = (state) => state.pages.length + state.events.filter((e) => e.r === 0).length;

    /** Проход по журналу связок в режиме scan — до дедлайна. Сколько единиц работы сделано. */
    const runScan = async (job, scopes, deadline) => {
        let doneNow = 0;
        const wanted = new Set(job.values);
        const scanning = job.targets.filter((t) => t.mode === 'scan' && !job.scan[t.bundleId].done);
        const seen = new Map(scanning.map((t) => [t.bundleId, new Set(job.scan[t.bundleId].events.map((e) => e.id))]));

        while (clock() < deadline)
        {
            // Пока у связки есть непрочитанные страницы — сначала они; потом данные запусков.
            const units = scanning.flatMap((target) => {
                const state = job.scan[target.bundleId];
                if (state.pages.length) return state.pages.map((unit) => ({ target, unit }));
                return state.events.flatMap((e, index) => (e.r === 0 ? [{ target, index }] : []));
            });
            if (!units.length) break;

            let next = 0;
            const worker = async () => {
                while (next < units.length && clock() < deadline)
                {
                    const item = units[next];
                    next += 1;
                    const scope = scopes.get(item.target.bundleId);
                    if (item.unit)
                    {
                        const outcome = await listPage({ job, target: item.target, scope, unit: item.unit, seen: seen.get(item.target.bundleId) });
                        if (outcome !== 'retry')
                        {
                            const pages = job.scan[item.target.bundleId].pages;
                            pages.splice(pages.indexOf(item.unit), 1);
                        }
                    }
                    else await readEvent({ job, target: item.target, scope, index: item.index, wanted });
                    doneNow += 1;
                    if (doneNow % (SAVE_EVERY * 5) === 0) save(job);
                }
            };
            await Promise.all(Array.from({ length: Math.min(scanConcurrency, units.length) }, worker));
        }

        // Связка дочитана — итог по значениям из найденных запусков.
        for (const target of scanning)
        {
            const state = job.scan[target.bundleId];
            if (scanLeft(state)) continue;
            for (const value of job.values)
            {
                const events = (state.matches[value] ?? []).map((i) => state.events[i]).map((e) => ({
                    id: e.id, dateCreated: e.d, steps: [e.st.map(([status, error]) => ({ bundleDataId: target.stepId, status, ...(error ? { error } : {}) }))],
                }));
                job.results[target.bundleId][value] = classify(events, target.stepId);
            }
            state.done = true;
        }
        return doneNow;
    };

    const checkOne = async ({ job, target, scope, value }) => {
        const res = await client.call({
            verb: 'GET',
            path: '/bundle/events',
            query: {
                filter: {
                    dateCreated: { gte: `${job.period.dateFrom} 00:00:00`, lte: `${job.period.dateTo} 23:59:59` },
                    bundleId: target.bundleId,
                    searchText: { like: value },
                },
                expand: 'steps',
                page: 1,
                'per-page': PER_PAGE,
            },
            scope,
        });
        const prev = job.results[target.bundleId][value];
        if (!res.ok)
        {
            return { status: 'error', attempts: (prev?.attempts ?? 0) + 1, error: explain(res, { what: 'журнал событий' }).errors[0].slice(0, ERROR_TEXT) };
        }
        const events = Array.isArray(res.data) ? res.data : [];
        const total = res.pagination?.total ?? events.length;
        return { ...classify(events, target.stepId), ...(total > events.length ? { more: total } : {}) };
    };

    const pending = (job) => job.targets.filter((t) => t.mode !== 'scan').flatMap((target) => job.values
        .filter((value) => {
            const r = job.results[target.bundleId][value];
            return !r || (r.status === 'error' && r.attempts < MAX_ATTEMPTS);
        })
        .map((value) => ({ target, value })));

    const counts = (job, target) => {
        const out = {};
        for (const value of job.values)
        {
            const status = job.results[target.bundleId][value]?.status ?? 'pending';
            out[status] = (out[status] ?? 0) + 1;
        }
        return out;
    };

    /** Что считаем «не подтверждено»: с шагом — всё, кроме sent; без шага — не найдено и ошибки. */
    const unconfirmed = (job, target) => job.values.filter((value) => {
        const status = job.results[target.bundleId][value]?.status;
        return target.stepId !== undefined ? status !== 'sent' : status !== 'found';
    });

    const finish = (job) => {
        const dir = dirOf(job.jobId);
        const summary = job.targets.map((target) => {
            const bad = unconfirmed(job, target);
            const row = {
                bundleId: target.bundleId,
                ...(target.stepId !== undefined ? { stepId: target.stepId } : {}),
                counts: counts(job, target),
                unconfirmed: bad.length,
            };
            if (dir)
            {
                const unconfirmedFile = join(dir, `${target.bundleId}-unconfirmed.txt`);
                writeFileSync(unconfirmedFile, bad.length ? `${bad.join('\n')}\n` : '', 'utf8');
                const lines = ['value,status,eventId,date,events,error', ...job.values.map((value) => {
                    const r = job.results[target.bundleId][value] ?? {};
                    return [value, r.status, r.eventId, r.date, r.events, r.error].map(csvCell).join(',');
                })];
                const resultsFile = join(dir, `${target.bundleId}-results.csv`);
                writeFileSync(resultsFile, `﻿${lines.join('\n')}`, 'utf8');
                return { ...row, files: { unconfirmed: unconfirmedFile, results: resultsFile } };
            }
            return { ...row, unconfirmedValues: bad };
        });

        const errors = summary.reduce((sum, t) => sum + (t.counts.error ?? 0), 0);
        const gaps = job.targets.filter((t) => t.mode === 'scan').map((t) => {
            const state = job.scan[t.bundleId];
            return { bundleId: t.bundleId, pages: state.failedPages, runs: state.events.filter((e) => e.r === -1).length };
        }).filter((g) => g.pages || g.runs);
        const scanned = job.targets.some((t) => t.mode === 'scan');
        const searched = job.targets.some((t) => t.mode !== 'scan');
        return ok({
            jobId: job.jobId,
            done: true,
            period: job.period,
            ...(job.periodNote ? { periodNote: job.periodNote } : {}),
            checked: job.values.length,
            targets: summary.map((row, i) => ({
                ...row, mode: job.targets[i].mode, ...(job.targets[i].estimate ? { estimate: job.targets[i].estimate } : {}),
            })),
            statuses: LOOKUP_STATUS,
            ...(errors ? { warning: `${errors} проверок не удались из-за API и после ${MAX_ATTEMPTS} попыток — они в unconfirmed со статусом error, это не «не найдено»` } : {}),
            ...(gaps.length ? { scanGaps: gaps, scanWarning: 'часть журнала не прочитана из-за API (pages — страниц списка, runs — запусков): not_found у этих связок может быть неточным' } : {}),
            note: [
                searched ? 'search — поиск по подстроке: значение может совпасть с частью другого.' : null,
                scanned ? 'scan — точное совпадение со значением поля или словом в нём, в данных шага-источника (по умолчанию триггера; другой — dataStepId).' : null,
                'Перед выводами проверь 2–3 значения из unconfirmed через get_logs {bundleId, searchText, withSteps: true}.',
            ].filter(Boolean).join(' '),
        });
    };

    /** Порция работы: до budgetMs, затем либо итог, либо jobId для продолжения. */
    const run = async (job) => {
        const scopes = new Map();
        for (const target of job.targets)
        {
            const { scope, error } = await scopeOr({ bundleId: target.bundleId });
            if (error) return error;
            scopes.set(target.bundleId, scope);
        }

        if (!job.targets.every((t) => t.mode))
        {
            const failed = await plan(job, scopes);
            if (failed) return failed;
            save(job);
        }

        const started = clock();
        const deadline = started + budgetMs;
        let doneNow = await runScan(job, scopes, deadline);
        const searchStarted = clock();
        const scanDone = doneNow;

        // Проход по непроверенным; упавшие на API — ещё раз, пока есть время и попытки.
        for (let queue = pending(job); queue.length && clock() < deadline; queue = pending(job))
        {
            let next = 0;
            const worker = async () => {
                while (next < queue.length && clock() < deadline)
                {
                    const { target, value } = queue[next];
                    next += 1;
                    job.results[target.bundleId][value] = await checkOne({ job, target, scope: scopes.get(target.bundleId), value });
                    doneNow += 1;
                    if (doneNow % SAVE_EVERY === 0) save(job);
                }
            };
            await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
        }
        save(job);

        const scanStates = job.targets.filter((t) => t.mode === 'scan').map((t) => job.scan[t.bundleId]);
        const scanUnits = scanStates.reduce((sum, state) => sum + scanLeft(state), 0);
        const left = pending(job).length;
        if (!left && !scanUnits) return finish(job);

        const searchTargets = job.targets.filter((t) => t.mode !== 'scan').length;
        const total = job.values.length * searchTargets;
        const etaMin = Math.ceil(etaMs(job, { searchDone: doneNow - scanDone, searchMs: clock() - searchStarted }) / 60_000);
        return ok({
            jobId: job.jobId,
            done: false,
            modes: Object.fromEntries(job.targets.map((t) => [t.bundleId, { mode: t.mode, ...(t.estimate ? { estimate: t.estimate } : {}) }])),
            progress: {
                ...(searchTargets ? { search: { checked: total - left, total } } : {}),
                ...(scanStates.length ? {
                    scan: job.targets.filter((t) => t.mode === 'scan').map((t) => {
                        const state = job.scan[t.bundleId];
                        return { bundleId: t.bundleId, daysOrPagesLeft: state.pages.length, runsListed: state.events.length, runsRead: state.events.filter((e) => e.r !== 0).length };
                    }),
                } : {}),
                thisCall: doneNow,
            },
            eta: `≈${etaMin} мин`,
            next: `вызови logs_report {kind: "lookup", jobId: "${job.jobId}"} — продолжу с места остановки. ` +
                'Не запускай новую задачу на тот же список и не пиши свой скрипт.',
        });
    };

    return async (args = {}) => {
        if (args.jobId)
        {
            const job = load(String(args.jobId));
            if (!job) return fail(`lookup: задачи ${args.jobId} нет (в удалённом режиме задачи живут до перезапуска сервера)`);
            // Задача уже закончена — повторный вызов перепроверяет то, что не удалось из-за API.
            if (!pending(job).length)
            {
                for (const byValue of Object.values(job.results))
                {
                    for (const r of Object.values(byValue)) if (r.status === 'error') r.attempts = 0;
                }
            }
            return run(job);
        }
        const { job, error } = create(args);
        if (error) return error;
        jobs.set(job.jobId, job);
        save(job);
        return run(job);
    };
};
