/**
 * Раздел «Финансы» (биллинг) воркспейса — только чтение. Один тул billing, режим — kind:
 *
 *   overview  — активный тариф, оплачен до, обновление лимитов, баланс и долг, транзакции
 *               (потрачено / лимит / осталось), расширения (докупленные подключения и пакеты), автоплатёж.
 *               GET /user/profile?expand=transactions с WorkspaceId — как кабинет.
 *   plans     — тарифы, доступные воркспейсу, и расширения: цены за месяц и при оплате за год, лимиты,
 *               возможности. GET /billing/services (валюта и поколение тарифов воркспейса).
 *   invoices  — счета на оплату: статус, дата, сумма и состав (по заказу), ссылка на PDF.
 *               GET /billing/bank-invoices + GET /billing/order/details/:orderId?expand=services.
 *   payments  — история оплаты: пополнения, плановые платежи, отказы банка. GET /user/balance/history.
 *   payments_report — отчёт об оплатах за период: по месяцам и по видам, неудачные списания.
 *   usage     — отчёт о расходе: сколько потратила каждая связка за период (по всем спейсам), доля,
 *               топ, сравнение с прошлым таким же периодом, аномалии (всплески по дням, дорогие запуски,
 *               много ошибок, разовые исторические выгрузки). /bundle/stats/runs.
 *   recommend — подбор тарифа: расход транзакций по месяцам (/bundle/stats/runs во всех спейсах),
 *               прогноз текущего периода, активные связки и их приложения → стоимость каждого тарифа
 *               с перерасходом, что мешает и что теряется при переходе.
 *
 * Биллинг живёт в воркспейсе (заголовок WorkspaceId) и требует права BILLING_ACCESS: в чужом
 * воркспейсе без прав — 403. Спейс не нужен — кроме статистики для recommend.
 *
 * Покупка, продление, купоны, отключение автоплатежа здесь сознательно не сделаны: это деньги
 * человека — он делает это в кабинете сам; ответы дают ссылку на тарифы в кабинете (tariffsUrl).
 *
 * Как тратятся транзакции (бэк): за каждый успешный шаг, у которого triggerActionId чётный
 * (TriggerAction::isAction — экшены и инструменты, включая ветвление Branching), 1 транзакция; массив — 1 на
 * каждые начатые 1000 элементов (TrxHelper::calcDataTrx). Триггер и шаги с ошибкой не тратят. Ветвление —
 * 1 транзакция за запуск, сколько бы веток ни проверило, и выполняется одна ветка (сверено на связке с 9
 * ветками: 3 запуска = 6 транзакций). Операции — все шаги с триггером.
 * Поэтому у новых связок (история — пара тестов) расход прогнозируем по структуре: действий на запуск ×
 * запусков в месяц, которые называет человек (expectedRuns), либо сценариями.
 */

import { periodLabel } from './projections.mjs';
import { tariffsUrl } from './links.mjs';

export { tariffsUrl };
import { RUNNING_STATUSES } from './statuses.mjs';

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });

export const KINDS = ['overview', 'plans', 'invoices', 'payments', 'payments_report', 'recommend', 'usage'];

/** common/models/billing/Service.php */
export const SERVICE_TYPE = { 1: 'тариф', 2: 'доп. подключения', 3: 'доп. транзакции', 4: 'разовая услуга', 5: 'пополнение баланса' };

/** common/models/billing/payment/bank/Invoice.php */
export const INVOICE_STATUS = { 1: 'новый', 2: 'обработан', 3: 'доставлен', 4: 'оплачен', 5: 'отклонён' };

/** AbstractService::TRX_* — что тариф считает «транзакцией». */
export const TRX_METRIC = {
    // bundle/stats/runs: trxCount = SUM(IF(isAction = 1, trxCount, 0)) — успешные выполнения экшенов, триггер не в счёт;
    // operationCount = SUM(trxCount) — все шаги, с триггером (api/modules/bundle/models/StatsRun.php).
    1: { name: 'транзакции', note: 'успешные выполнения действий (экшенов); триггер не считается', stat: 'trxCount' },
    2: { name: 'операции', note: 'выполнения всех шагов связки, включая триггер', stat: 'operationCount' },
};

/** Запас сверх нужного объёма, при котором тариф считаем «влезает». */
export const HEADROOM = 0.1;
/**
 * Новая связка (моложе NEW_DAYS) считается по факту, только если уже потратила столько транзакций —
 * иначе это тесты и первые запуски, и её объём спрашиваем у человека.
 */
export const NEW_ENOUGH_TRX = 300;
/** Связка моложе — «новая»: её редкие запуски ещё ни о чём не говорят. */
export const NEW_DAYS = 30;
/** Ветвление Branching (Action::ALBATO_BRANCH_ROUTER): у связки с ним цена запуска считается по веткам. */
export const BRANCHING = 1068;
/** Сценарии «запусков в месяц на связку» для связок без истории, если человек объём не назвал. */
export const SCENARIO_RUNS = [100, 500, 1000, 3000];
/** Связок без истории в ответе — не больше. */
const MAX_PROFILES = 30;
/**
 * Большие аккаунты. Статистика — строка на связку × месяц, бэк отдаёт по 15 строк: до 300 страниц
 * (4500 строк). Активные связки — без шагов, по 50: до 100 страниц. Шаги — только тем, кому нужны:
 * связкам без истории (цена запуска) и, если в каталоге есть запреты на приложения, всем активным.
 */
const STATS_MAX_PAGES = 300;
const BUNDLES_MAX_PAGES = 100;
const MAX_STEPS_THIN = 300;
const MAX_STEPS_ALL = 1000;
const ID_CHUNK = 50;
/** Связок с ветвлением, у которых дочитываем ветки (запрос на связку). */
const MAX_BRANCHED = 50;

/** Сколько полных месяцев статистики берём для подбора. */
const USAGE_MONTHS = 6;
/** Счетов, по которым дочитываем сумму и состав заказа. */
const MAX_INVOICE_DETAILS = 30;
const PAYMENTS_MAX_PAGES = 20;

/** Возможности тарифа: ключ Plan → как назвать; numeric: 'more' — больше лучше, 'less' — меньше лучше. */
const FEATURES = [
    ['canUseFilter', 'фильтры'],
    ['canUseWebhookTriggers', 'вебхук-триггеры'],
    ['isHistoricalAllowed', 'перенос исторических данных'],
    ['canUseBuilder', 'свои приложения (билдер)'],
    ['canUseRouter', 'ветвление'],
    ['canAutoRerunErrors', 'автоперезапуск ошибок'],
    ['canUseCustomApiRequest', 'свой API-запрос'],
    ['canDownloadLogs', 'выгрузка логов'],
    ['canUsePremiumService', 'премиум-приложения'],
    ['isTeamsEnabled', 'команда'],
    ['dedicatedManager', 'персональный менеджер'],
    ['agreementSign', 'договор и SLA'],
    ['liveChatSupport', 'чат поддержки'],
    ['canUseAlbatoAi', 'Albato AI'],
];
const NUMERIC = [
    ['logStorageDays', 'хранение логов, дней', 'more'],
    ['bundleFrequencyLimit', 'минимальный интервал опроса, мин', 'less'],
    ['countBundleSteps', 'шагов в связке', 'more'],
    ['teamSizeLimit', 'размер команды', 'more'],
];

const n = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round2 = (v) => Math.round(v * 100) / 100;
/** 0 у лимитов тарифа — «без ограничений». */
const limitText = (v) => (n(v) === 0 ? 'без ограничений' : n(v) === -1 ? 'нет' : n(v));
const unlimited = (v) => n(v) === 0 || n(v) === null;

const day = (d) => d.toISOString().slice(0, 10);
const addMonths = (date, k) => {
    const d = new Date(date);
    d.setUTCMonth(d.getUTCMonth() + k);
    return d;
};

/** Дата API «Y-m-d H:i:s» или «d.m.Y» → «YYYY-MM». */
export const monthOf = (value) => {
    const s = String(value ?? '');
    let m = /^(\d{4})-(\d{2})/.exec(s);
    if (m) return `${m[1]}-${m[2]}`;
    m = /^\d{2}\.(\d{2})\.(\d{4})/.exec(s);
    return m ? `${m[2]}-${m[1]}` : null;
};

/* ───────────────────────── проекции ───────────────────────── */

/** Тариф воркспейса из /workspaces/:id?expand=transactions. */
export const overviewOf = (w) => {
    const p = w?.plan ?? {};
    const metric = TRX_METRIC[n(p.trx)] ?? TRX_METRIC[1];
    const limit = n(p.transactionsLimit);
    const planLimit = n(p.planTransactionsLimit);
    const used = n(p.transactions);

    return {
        workspace: { id: w?.id, title: w?.title ?? null, currency: w?.currency ?? null },
        plan: {
            id: p.id ?? null,
            name: p.name ?? null,
            ...(p.isTrial ? { trial: true, trialDays: p.trialPeriodDays ?? null } : {}),
            ...(p.isFinishedTrial ? { trialFinished: true } : {}),
            ...(p.isFree ? { free: true } : {}),
            ...(p.isInfinite ? { infinite: true } : {}),
            paidUntil: p.datePaidPeriodEnd ?? null,
            limitsResetOn: p.dateCurrentEnd ?? null,
            monthlyPrice: n(p.trxPacketPrice) ?? n(p.price),
        },
        balance: n(w?.balance),
        ...(n(w?.debt) ? { debt: n(w.debt) } : {}),
        usage: {
            metric: metric.name,
            used,
            limit,
            available: n(p.availableTransactions),
            ...(limit && used !== null ? { usedPercent: Math.round((used / limit) * 1000) / 10 } : {}),
            ...(n(p.operations) !== null && metric.stat !== 'operationCount' ? { operations: n(p.operations) } : {}),
            ...(p.trxLimitSoon ? { warning: 'лимит скоро закончится' } : {}),
            ...(p.trxLimited ? { warning: 'лимит исчерпан — связки остановлены до обновления или докупки' } : {}),
        },
        extensions: {
            planTransactions: planLimit,
            boughtTransactions: limit !== null && planLimit !== null && limit > planLimit ? limit - planLimit : 0,
            planCredentials: limitText(p.planCredentials),
            extraCredentials: n(p.extraCredentials) ?? 0,
            overage: n(p.trxPacketOverheadPrice)
                ? { pricePerTransaction: n(p.trxPacketOverheadPrice), autoBuy: n(p.trxAutoExpandCount) ?? null }
                : 'нет: на лимите связки останавливаются',
        },
        autoPayment: w?.autoPayment?.bankCard
            ? { on: true, card: [w.autoPayment.bankCard.type, w.autoPayment.bankCard.number].filter(Boolean).join(' '), bank: w.autoPayment.bankCard.issuerName ?? null }
            : { on: Boolean(w?.enableAutoPayment) },
    };
};

/** Цена за месяц при оплате на k месяцев (со скидкой, если бэк её даёт). */
const perMonth = (months, k) => {
    const m = (months ?? []).find((x) => n(x.months) === k);
    return m && n(m.discountedAmount) !== null ? round2(n(m.discountedAmount) / k) : null;
};

/**
 * Варианты тарифа: без пакетов — один, с пакетами (trxPackets) — по варианту на пакет:
 * цена = price тарифа + price пакета, лимит = count пакета, перерасход — свой у пакета.
 */
export const planTiers = (s) => {
    const ratio = n(s.yearlyDiscountRatio) ?? 0;
    const yearly = (monthly) => (ratio > 0 ? Math.ceil(monthly * (1 - ratio)) : null);
    const base = {
        planId: s.id,
        name: s.title ?? s.name ?? `тариф ${s.id}`,
        trx: n(s.trx) ?? 1,
        bundles: n(s.bundlesLimit ?? s.countBundles),
        credentials: n(s.credentialsLimit ?? s.countCredentials),
        forbiddenPartnerIds: (s.forbiddenPartnerIds ?? []).map(Number),
        isInfinite: Boolean(s.isInfinite),
        raw: s,
    };

    const packets = Array.isArray(s.trxPackets) ? s.trxPackets.filter((p) => !p?.hide) : [];
    if (!packets.length)
    {
        const monthly = n(s.monthlyPrice) ?? n(s.price) ?? 0;
        // Скидку за год берём из months (12), иначе — по yearlyDiscountRatio, как показывает кабинет.
        const year = perMonth(s.months, 12);
        return [{
            ...base,
            limit: n(s.transactionsLimit ?? s.monthlyTrx),
            monthly,
            annualPerMonth: year !== null && year < monthly ? year : yearly(monthly),
            overheadPrice: n(s.trxOverheadPrice ?? s.extraTransactionPrice) ?? 0,
            autoExpand: n(s.trxAutoExpandCount) ?? 500,
        }];
    }

    return packets.map((p) => {
        const monthly = (n(s.price) ?? 0) + (n(p.price) ?? 0);
        return {
            ...base,
            tier: n(p.count),
            limit: n(p.count),
            monthly,
            annualPerMonth: yearly(monthly),
            overheadPrice: n(p.overheadPrice) ?? n(s.trxOverheadPrice) ?? 0,
            autoExpand: n(p.autoExpandCount) ?? n(s.trxAutoExpandCount) ?? 500,
        };
    });
};

const featuresOf = (s) => ({
    yes: FEATURES.filter(([k]) => s[k] === true).map(([, t]) => t),
    no: FEATURES.filter(([k]) => s[k] === false).map(([, t]) => t),
    ...Object.fromEntries(NUMERIC.filter(([k]) => n(s[k]) !== null).map(([k]) => [k, n(s[k])])),
});

/** Каталог /billing/services → тарифы и расширения. */
export const catalogOf = (services) => {
    const list = Array.isArray(services) ? services : [];
    const plans = list.filter((s) => n(s.type) === 1);
    const extras = list.filter((s) => n(s.type) !== 1);

    return {
        currency: list[0]?.currency ?? null,
        plans: plans.map((s) => ({
            id: s.id,
            name: s.title ?? s.name ?? `тариф ${s.id}`,
            counts: (TRX_METRIC[n(s.trx)] ?? TRX_METRIC[1]).name,
            tiers: planTiers(s).map((t) => ({
                ...(t.tier !== undefined ? { packet: t.tier } : {}),
                limit: t.limit,
                monthly: t.monthly,
                ...(t.annualPerMonth !== null ? { annualPerMonth: t.annualPerMonth } : {}),
                overage: t.overheadPrice ? `${t.overheadPrice} за единицу, докупка по ${t.autoExpand}` : 'нет',
            })),
            ...(Array.isArray(s.months) && s.months.length > 1
                ? { terms: s.months.map((m) => ({ months: m.months, amount: m.amount, discounted: m.discountedAmount })) }
                : {}),
            bundles: limitText(s.bundlesLimit ?? s.countBundles),
            credentials: limitText(s.credentialsLimit ?? s.countCredentials),
            ...(n(s.trialPeriodDays) ? { trialDays: n(s.trialPeriodDays) } : {}),
            ...(s.isInfinite ? { infinite: true } : {}),
            features: featuresOf(s),
        })),
        extensions: extras.map((s) => ({
            id: s.id,
            kind: SERVICE_TYPE[n(s.type)] ?? `тип ${s.type}`,
            ...(Array.isArray(s.counts) ? { counts: s.counts.map((c) => c.count) } : {}),
        })),
    };
};

/** Счёт + детали заказа. */
export const invoiceOf = (inv, order, titles = new Map()) => {
    const raw = order?.services ?? null;
    const items = raw && typeof raw === 'object'
        ? Object.entries(raw).flatMap(([key, v]) => (Array.isArray(v) ? v.map((x) => [key, x]) : [[key, v]]))
            .filter(([, v]) => v && typeof v === 'object')
        : [];
    const services = items.map(([key, v]) => ({
        title: v.title ?? titles.get(Number(v.serviceId ?? key)) ?? `услуга ${v.serviceId ?? key}`,
        ...(n(v.months) ? { months: n(v.months) } : {}),
        ...(n(v.amountToBuy ?? v.count) ? { count: n(v.amountToBuy ?? v.count) } : {}),
        amount: n(v.discountedAmount) ?? n(v.amount),
    }));
    const amount = services.reduce((acc, s) => acc + (s.amount ?? 0), 0);

    return {
        id: inv.id,
        status: INVOICE_STATUS[n(inv.status)] ?? `статус ${inv.status}`,
        date: inv.dateCreated,
        ...(inv.invoiceNumberIn1c ? { number: inv.invoiceNumberIn1c } : {}),
        ...(order ? { amount: round2(amount), services } : {}),
        ...(inv.orderId ? { orderId: inv.orderId } : {}),
        ...(inv.filePath ? { pdf: inv.filePath } : {}),
    };
};

/** Строка истории оплаты. */
export const paymentOf = (p) => ({
    id: p.id,
    date: p.dateCreated,
    description: p.description ?? null,
    amount: n(p.amount),
    ...(p.orderId ? { orderId: p.orderId } : {}),
    ...(p.invoiceId ? { invoiceId: p.invoiceId } : {}),
});

/** «Списание не удалось» — строка из очереди платежей с отказом (тип −1). */
const isFailed = (p) => /не удал|отказ|fail|declin/i.test(String(p.description ?? ''));

/** Отчёт об оплатах: итоги, по месяцам, по видам, неудачные списания. */
export const paymentsReport = (rows) => {
    const list = rows.map(paymentOf);
    const ok = list.filter((p) => !isFailed(p));
    const failed = list.filter(isFailed);
    const sum = (xs) => round2(xs.reduce((a, p) => a + (p.amount ?? 0), 0));

    const months = new Map();
    for (const p of list)
    {
        const k = monthOf(p.date) ?? '?';
        if (!months.has(k)) months.set(k, { month: k, topUps: 0, charges: 0, failed: 0 });
        const m = months.get(k);
        if (isFailed(p)) m.failed += 1;
        else if ((p.amount ?? 0) >= 0) m.topUps = round2(m.topUps + p.amount);
        else m.charges = round2(m.charges - p.amount);
    }

    const kinds = new Map();
    for (const p of ok)
    {
        const k = p.description ?? '—';
        if (!kinds.has(k)) kinds.set(k, { description: k, count: 0, amount: 0 });
        const x = kinds.get(k);
        x.count += 1;
        x.amount = round2(x.amount + (p.amount ?? 0));
    }

    const charges = ok.filter((p) => (p.amount ?? 0) < 0);
    return {
        total: {
            topUps: sum(ok.filter((p) => (p.amount ?? 0) > 0)),
            charges: round2(-sum(charges)),
            operations: list.length,
            failedPayments: failed.length,
        },
        byMonth: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)),
        byKind: [...kinds.values()].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)),
        ...(failed.length ? { failed: failed.map(({ date, description, amount }) => ({ date, description, amount })) } : {}),
        ...(charges.length ? { lastCharge: { date: charges[0].date, description: charges[0].description, amount: charges[0].amount } } : {}),
    };
};

/* ───────────────────────── подбор тарифа ───────────────────────── */

/**
 * Расход по месяцам из строк /bundle/stats/runs (groupBy month): { 'YYYY-MM': {trxCount, operationCount} }.
 */
export const monthlyUsage = (rows, offset = 0) => {
    const out = new Map();
    for (const r of rows)
    {
        const k = (periodLabel(r.timestamp, offset, 'month') ?? '').slice(0, 7);
        if (!k) continue;
        if (!out.has(k)) out.set(k, { month: k, trxCount: 0, operationCount: 0 });
        const m = out.get(k);
        m.trxCount += Number(r.trxCount) || 0;
        m.operationCount += Number(r.operationCount) || 0;
    }
    return [...out.values()].sort((a, b) => a.month.localeCompare(b.month));
};

/** Прогноз текущего периода лимитов: потрачено / прошло дней × длина периода. */
export const projectPeriod = ({ used, limit, periodEnd, now }) => {
    if (used === null || !periodEnd) return null;
    const end = new Date(`${periodEnd}T00:00:00Z`);
    const start = addMonths(end, -1);
    const total = Math.max(1, Math.round((end - start) / 86_400_000));
    const elapsed = Math.min(total, Math.max(1, Math.ceil((now - start) / 86_400_000)));
    const projected = Math.round((used / elapsed) * total);
    const perDay = used / elapsed;
    const runsOutOn = limit && perDay > 0 && projected > limit
        ? day(new Date(start.getTime() + Math.ceil(limit / perDay) * 86_400_000))
        : null;

    return {
        periodStart: day(start), periodEnd, daysElapsed: elapsed, daysInPeriod: total,
        used, projected, ...(runsOutOn ? { limitRunsOutAbout: runsOutOn } : {}),
    };
};

/** Стоимость месяца на варианте тарифа при расходе need. */
export const costOf = (tier, need) => {
    if (tier.limit === null || tier.limit === 0 || need <= tier.limit) return { total: tier.monthly, extra: 0, overageCost: 0, stops: false };
    const extra = need - tier.limit;
    if (!tier.overheadPrice) return { total: tier.monthly, extra, overageCost: null, stops: true };
    const chunk = Math.max(1, tier.autoExpand || 1);
    const bought = Math.ceil(extra / chunk) * chunk;
    const overageCost = round2(bought * tier.overheadPrice);
    return { total: round2(tier.monthly + overageCost), extra, overageCost, stops: false };
};

/**
 * Сравнение вариантов тарифов: need — объём, под который подбираем (в единицах тарифа),
 * activeBundles, usedPartnerIds — что уже работает в аккаунте, current — каталог текущего тарифа.
 */
export const compareTiers = ({ tiers, needFor, activeBundles, usedPartnerIds, current, partnerTitle = (id) => `приложение ${id}` }) => {
    const options = tiers.filter((t) => !t.raw.isFinishedTrial && !(n(t.raw.trialPeriodDays) && !t.monthly)).map((t) => {
        const need = needFor(t.trx);
        const cost = costOf(t, need);
        const blockers = [];
        if (!unlimited(t.bundles) && activeBundles !== null && activeBundles > t.bundles)
        {
            blockers.push(`активных связок ${activeBundles}, а тариф допускает ${t.bundles}`);
        }
        const forbidden = usedPartnerIds.filter((id) => t.forbiddenPartnerIds.includes(id));
        if (forbidden.length) blockers.push(`недоступны приложения, которые уже в связках: ${forbidden.map(partnerTitle).join(', ')}`);
        if (cost.stops) blockers.push(`лимит ${t.limit} меньше нужных ${need}, а докупки на тарифе нет — связки встанут`);

        const loses = current
            ? [
                ...FEATURES.filter(([k]) => current[k] === true && t.raw[k] === false).map(([, x]) => x),
                ...NUMERIC.filter(([k, , dir]) => n(current[k]) !== null && n(t.raw[k]) !== null
                    && (dir === 'more' ? (n(t.raw[k]) < n(current[k]) && n(t.raw[k]) !== 0) || (n(current[k]) === 0 && n(t.raw[k]) > 0)
                        : n(t.raw[k]) > n(current[k])))
                    .map(([k, x]) => `${x}: ${n(current[k]) === 0 ? 'без ограничений' : n(current[k])} → ${n(t.raw[k])}`),
            ]
            : [];

        return {
            planId: t.planId,
            name: t.name,
            ...(t.tier !== undefined ? { packet: t.tier } : {}),
            limit: t.limit === 0 ? 'без ограничений' : t.limit,
            need,
            headroom: t.limit ? `${Math.round(((t.limit - need) / t.limit) * 100)}%` : null,
            monthly: t.monthly,
            ...(t.annualPerMonth !== null ? { annualPerMonth: t.annualPerMonth } : {}),
            ...(t.annualPerMonth !== null && cost.overageCost ? { annualTotalPerMonth: round2(t.annualPerMonth + cost.overageCost) } : {}),
            ...(cost.extra && !cost.stops ? { overage: { extra: cost.extra, cost: cost.overageCost } } : {}),
            totalMonthly: cost.stops ? null : cost.total,
            fits: !blockers.length && (t.limit === 0 || t.limit === null || need * (1 + HEADROOM) <= t.limit),
            ...(blockers.length ? { blockers } : {}),
            ...(loses.length ? { loses } : {}),
        };
    });

    return options.sort((a, b) => (a.totalMonthly ?? Infinity) - (b.totalMonthly ?? Infinity));
};

/** Выбор: самый дешёвый без блокеров; при равной цене — с бо́льшим запасом. */
export const pickBest = (options) => {
    const usable = options.filter((o) => !o.blockers && o.totalMonthly !== null);
    if (!usable.length) return null;
    const fitting = usable.filter((o) => o.fits);
    const cheapestFit = fitting[0] ?? null;
    const cheapest = usable[0];
    // С перерасходом дешевле, чем с запасом, — показываем оба, выбираем с запасом, если разница < 10%.
    if (cheapestFit && cheapest !== cheapestFit && cheapest.totalMonthly < cheapestFit.totalMonthly * 0.9)
    {
        return { best: cheapest, alternative: cheapestFit, reason: 'с перерасходом выходит заметно дешевле, чем тариф с запасом' };
    }
    return { best: cheapestFit ?? cheapest, alternative: cheapestFit && cheapest !== cheapestFit ? cheapest : null, reason: cheapestFit ? 'самый дешёвый, в который расход влезает с запасом' : 'запаса нет ни у одного — самый дешёвый с учётом перерасхода' };
};

/* ───────────────────────── отчёт о расходе ───────────────────────── */

/** Пороги аномалий — подобраны так, чтобы шум мелких связок не лез в отчёт. */
export const ANOMALY = {
    /** Всплеск: день в SPIKE_RATIO раз выше обычного дня связки (медиана активных дней) и не меньше SPIKE_MIN. */
    SPIKE_RATIO: 4,
    SPIKE_MIN: 50,
    /** Сколько активных дней нужно, чтобы было с чем сравнивать. */
    SPIKE_DAYS: 5,
    /** Дорогой запуск: транзакций на запуск больше действий в EXPENSIVE_RATIO раз, при расходе от EXPENSIVE_MIN. */
    EXPENSIVE_RATIO: 1.5,
    EXPENSIVE_MIN: 100,
    /** Много ошибок: от ERRORS_MIN ошибок шагов и не меньше ERRORS_RATIO от успешных действий. */
    ERRORS_MIN: 20,
    ERRORS_RATIO: 0.3,
};
const LIST_MAX = 10;

const median = (xs) => {
    if (!xs.length) return 0;
    const a = [...xs].sort((x, y) => x - y);
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);
const change = (now_, before) => (before ? Math.round(((now_ - before) / before) * 1000) / 10 : null);

/** Строки статистики → по связкам: суммы, ряд по дням (без исторических выгрузок) и исторические отдельно. */
export const byBundle = (rows, { offset = 0, groupBy = 'day' } = {}) => {
    const out = new Map();
    for (const r of rows)
    {
        const key = String(r.bundleId);
        if (!out.has(key))
        {
            out.set(key, {
                bundleId: Number(r.bundleId) || r.bundleId, title: r.bundleTitle ?? null, spaceId: r.spaceId ?? null,
                transactions: 0, operations: 0, errors: 0, historicTransactions: 0, series: new Map(),
            });
        }
        const b = out.get(key);
        const trx = Number(r.trxCount) || 0;
        const ops = Number(r.operationCount) || 0;
        b.errors += Number(r.errorsCount) || 0;
        if (Number(r.isHistoric))
        {
            b.historicTransactions += trx;
            continue;
        }
        b.transactions += trx;
        b.operations += ops;
        const label = periodLabel(r.timestamp, offset, groupBy) ?? '?';
        b.series.set(label, (b.series.get(label) ?? 0) + trx);
    }
    // Срабатывания триггера = операции − транзакции: все выполнения триггера, включая пустые опросы.
    // Настоящих запусков с данными столько же или меньше — в статистике их нет, а журнал по связке
    // трогать нельзя: запрос с filter[bundleId] перезаписывает фильтр журнала связки в интерфейсе.
    for (const b of out.values()) b.triggerExecutions = Math.max(0, b.operations - b.transactions);
    return out;
};

/**
 * Отчёт о расходе. cur, prev — Map из byBundle; actions — Map bundleId → действий на запуск (для
 * «дорогих запусков», есть не у всех); limit — лимит тарифа на период (для доли).
 */
export const usageReport = ({ cur, prev = new Map(), actions = new Map(), top = 10, limit = null, groupBy = 'day' }) => {
    const list = [...cur.values()];
    const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
    const total = {
        transactions: sum(list, (b) => b.transactions),
        operations: sum(list, (b) => b.operations),
        triggerExecutions: sum(list, (b) => b.triggerExecutions),
        errors: sum(list, (b) => b.errors),
        historicTransactions: sum(list, (b) => b.historicTransactions),
        bundles: list.filter((b) => b.transactions || b.operations || b.historicTransactions).length,
    };
    const prevTotal = sum([...prev.values()], (b) => b.transactions);
    const prevOf = (b) => prev.get(String(b.bundleId))?.transactions ?? 0;

    const row = (b) => ({
        bundleId: b.bundleId,
        title: b.title,
        ...(b.spaceId !== null ? { spaceId: b.spaceId } : {}),
        transactions: b.transactions,
        share: pct(b.transactions, total.transactions),
        operations: b.operations,
        triggerExecutions: b.triggerExecutions,
        ...(b.errors ? { errors: b.errors } : {}),
        ...(b.historicTransactions ? { historicTransactions: b.historicTransactions } : {}),
        previous: prevOf(b),
        ...(prevOf(b) ? { changePercent: change(b.transactions, prevOf(b)) } : {}),
    });

    const ranked = list.filter((b) => b.transactions > 0).sort((a, b) => b.transactions - a.transactions);
    const deltas = [...new Set([...cur.keys(), ...prev.keys()])].map((k) => {
        const c = cur.get(k);
        const p = prev.get(k);
        return {
            bundleId: (c ?? p).bundleId, title: (c ?? p).title,
            transactions: c?.transactions ?? 0, previous: p?.transactions ?? 0,
            delta: (c?.transactions ?? 0) - (p?.transactions ?? 0),
        };
    });

    // Всплески: день сильно выше обычного дня этой связки.
    const spikes = list.flatMap((b) => {
        const days = [...b.series.entries()].filter(([, v]) => v > 0);
        if (days.length < ANOMALY.SPIKE_DAYS) return [];
        const typical = median(days.map(([, v]) => v));
        return days
            .filter(([, v]) => v >= ANOMALY.SPIKE_MIN && v >= typical * ANOMALY.SPIKE_RATIO)
            .map(([date, v]) => ({ bundleId: b.bundleId, title: b.title, [groupBy === 'day' ? 'date' : 'period']: date, transactions: v, typical: Math.round(typical), times: Math.round((v / Math.max(1, typical)) * 10) / 10 }));
    }).sort((a, b) => (b.transactions - b.typical) - (a.transactions - a.typical)).slice(0, LIST_MAX);

    // Дорогие запуски: транзакций на срабатывание триггера больше, чем действий на пути запуска, — массивы
    // (1 транзакция на 1000 элементов). Срабатываний не меньше настоящих запусков, поэтому это нижняя
    // граница цены запуска: попала сюда связка — она точно тратит больше своих действий.
    const expensive = list.flatMap((b) => {
        const a = actions.get(String(b.bundleId));
        if (!a || !b.triggerExecutions || b.transactions < ANOMALY.EXPENSIVE_MIN) return [];
        const perRun = b.transactions / b.triggerExecutions;
        return perRun > a * ANOMALY.EXPENSIVE_RATIO
            ? [{ bundleId: b.bundleId, title: b.title, transactionsPerRunAtLeast: Math.round(perRun * 100) / 100, actionsPerRun: a, transactions: b.transactions, why: 'на запуск уходит больше транзакций, чем действий: в шаги приходят массивы (строки, товары) — 1 транзакция на каждые 1000 элементов' }]
            : [];
    }).sort((a, b) => b.transactions - a.transactions).slice(0, LIST_MAX);

    // Много ошибок: шаги падают часто относительно успешных действий — транзакции на них не тратятся, но данные теряются.
    const errorsHeavy = list.filter((b) => b.errors >= ANOMALY.ERRORS_MIN && b.errors >= b.transactions * ANOMALY.ERRORS_RATIO)
        .map((b) => ({
            bundleId: b.bundleId, title: b.title, errors: b.errors, transactions: b.transactions,
            why: 'шаги часто падают — logs_report {kind: "errors", bundleId}',
        }))
        .sort((a, b) => b.errors - a.errors).slice(0, LIST_MAX);

    const historic = list.filter((b) => b.historicTransactions > 0)
        .map((b) => ({ bundleId: b.bundleId, title: b.title, transactions: b.historicTransactions }))
        .sort((a, b) => b.transactions - a.transactions).slice(0, LIST_MAX);

    return {
        total: {
            ...total,
            ...(limit ? { shareOfPlanLimit: pct(total.transactions + total.historicTransactions, limit) } : {}),
            previous: prevTotal,
            ...(prevTotal ? { changePercent: change(total.transactions, prevTotal) } : {}),
        },
        top: ranked.slice(0, top).map(row),
        ...(ranked.length > top ? { rest: { bundles: ranked.length - top, transactions: sum(ranked.slice(top), (b) => b.transactions) } } : {}),
        movers: {
            grew: deltas.filter((d) => d.delta > 0 && d.previous > 0).sort((a, b) => b.delta - a.delta).slice(0, 5),
            dropped: deltas.filter((d) => d.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, 5),
            started: deltas.filter((d) => d.previous === 0 && d.transactions > 0).sort((a, b) => b.transactions - a.transactions).slice(0, 5),
        },
        anomalies: {
            spikes,
            expensiveRuns: expensive,
            manyErrors: errorsHeavy,
            historicExports: historic,
        },
    };
};

/* ───────────────────────── прогноз по структуре ───────────────────────── */

/** Шаг тратит транзакцию при успехе: чётный triggerActionId (экшен или инструмент, ветвление тоже); триггер — нет. */
export const isBilledStep = (st) => {
    const id = n(st?.triggerActionId);
    return id !== null ? id % 2 === 0 : n(st?.type) === 2;
};

export const hasBranching = (steps) => (steps ?? []).some((st) => n(st?.triggerActionId) === BRANCHING);

/**
 * Цена одного успешного запуска связки: действий (транзакции) и шагов (операции, с триггером).
 * Без веток — все активные шаги. С ветками (у шагов есть branchId, из /bundle/data) — по пути запуска:
 * шаги ветки + самая дорогая из её дочерних веток (выполняется одна), рекурсивно. Это верхняя оценка.
 */
export const runCost = (steps) => {
    const list = (steps ?? []).filter((st) => st?.isActive !== false && st?.isActive !== 0 && n(st?.isActive) !== 0);
    const flat = { actions: list.filter(isBilledStep).length, steps: list.length };
    if (!list.some((st) => st?.branchId !== undefined && st?.branchId !== null)) return flat;

    const byBranch = new Map();
    const branchOfStep = new Map();
    for (const st of list)
    {
        const b = String(st.branchId);
        if (!byBranch.has(b)) byBranch.set(b, []);
        byBranch.get(b).push(st);
        branchOfStep.set(String(st.id), b);
    }
    // Ветка — дочерняя у ветки шага, от которого начинается (parentDataId — шаг ветвления).
    const parentOf = new Map();
    for (const [b, xs] of byBranch)
    {
        const from = xs.find((st) => st.parentDataId)?.parentDataId;
        const parent = from !== undefined ? branchOfStep.get(String(from)) : undefined;
        if (parent !== undefined && parent !== b) parentOf.set(b, parent);
    }
    const main = [...byBranch.entries()].find(([, xs]) => xs.some((st) => !isBilledStep(st)))?.[0]
        ?? [...byBranch.keys()].find((b) => !parentOf.has(b));
    if (main === undefined) return flat;
    // Ветки без найденного родителя — от главной: так оценка не занизится.
    for (const b of byBranch.keys()) if (b !== main && !parentOf.has(b)) parentOf.set(b, main);

    const cost = (b, seen = new Set()) => {
        if (seen.has(b)) return { actions: 0, steps: 0 };
        seen.add(b);
        const xs = byBranch.get(b) ?? [];
        const kids = [...parentOf.entries()].filter(([, p]) => p === b).map(([k]) => cost(k, seen));
        return {
            actions: xs.filter(isBilledStep).length + Math.max(0, ...kids.map((k) => k.actions)),
            steps: xs.length + Math.max(0, ...kids.map((k) => k.steps)),
        };
    };
    return { ...cost(main), branched: true };
};

/**
 * Профили связок: цена запуска по структуре и наблюдаемый расход — за прошлый месяц или текущий,
 * пересчитанный на полный (что больше; у созданной в этом месяце — по дням с её создания).
 * Исторические выгрузки — разовые, в рабочий объём не идут.
 *
 * Приоритет — реальные данные, и судим по транзакциям, а не по срабатываниям триггера (в них пустые
 * опросы). Связка «с историей» (берём её фактический расход, без угадывания), если она запущена и:
 * старше NEW_DAYS дней и тратила транзакции в прошлом месяце (редкая, но настоящая), либо уже потратила
 * от NEW_ENOUGH_TRX. «Без истории» — новая с парой запусков, старая без расхода в прошлом месяце (запущена
 * недавно) или ещё не запущенная (planned): только их считаем по структуре.
 */
export const bundleProfiles = ({ bundles, statRows, offset = 0, today, planned = new Set() }) => {
    const thisMonth = day(today).slice(0, 7);
    const lastMonth = day(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1))).slice(0, 7);
    const daysInMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)).getUTCDate();

    const by = new Map();
    for (const r of statRows)
    {
        if (Number(r.isHistoric)) continue;
        const month = (periodLabel(r.timestamp, offset, 'month') ?? '').slice(0, 7);
        if (month !== thisMonth && month !== lastMonth) continue;
        const key = String(r.bundleId);
        if (!by.has(key)) by.set(key, { [thisMonth]: { trx: 0, ops: 0 }, [lastMonth]: { trx: 0, ops: 0 } });
        const m = by.get(key)[month];
        m.trx += Number(r.trxCount) || 0;
        m.ops += Number(r.operationCount) || 0;
    }

    return bundles.map((b) => {
        const cost = runCost(b.steps);
        const s = by.get(String(b.id));
        const created = b.dateCreated ? new Date(`${String(b.dateCreated).slice(0, 10)}T00:00:00Z`) : null;
        const ageDays = created ? Math.floor((today - created) / 86_400_000) + 1 : Infinity;
        // Текущий месяц — на полный: по дням, что связка в нём жила.
        const monthScale = daysInMonth / Math.max(1, Math.min(today.getUTCDate(), ageDays));
        const pick = (f) => (s ? Math.max(f(s[lastMonth]), Math.round(f(s[thisMonth]) * monthScale)) : 0);
        const seen = s ? s[lastMonth].trx + s[thisMonth].trx : 0;
        const spentLastMonth = s ? s[lastMonth].trx > 0 : false;
        const isPlanned = planned.has(String(b.id));
        return {
            bundleId: b.id,
            title: b.title ?? null,
            ...cost,
            transactionsSeen: seen,
            trxPerMonth: pick((m) => m.trx),
            opsPerMonth: pick((m) => m.ops),
            thin: isPlanned || !((ageDays >= NEW_DAYS && spentLastMonth) || seen >= NEW_ENOUGH_TRX),
            ...(isPlanned ? { planned: true } : {}),
        };
    });
};

/**
 * Прогноз по структуре. Связки с историей — их наблюдаемый объём; без истории — запуски × цена
 * запуска, если человек назвал запуски (expectedRuns: число на каждую или {bundleId: число}).
 */
export const structuralForecast = ({ profiles, expectedRuns = null }) => {
    const known = profiles.filter((p) => !p.thin);
    const unknown = profiles.filter((p) => p.thin);
    const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
    const base = { trx: sum(known, (p) => p.trxPerMonth), ops: sum(known, (p) => p.opsPerMonth) };
    const perRun = { trx: sum(unknown, (p) => p.actions), ops: sum(unknown, (p) => p.steps) };

    const runsOf = (p) => (typeof expectedRuns === 'number'
        ? expectedRuns
        : expectedRuns && typeof expectedRuns === 'object' ? n(expectedRuns[p.bundleId] ?? expectedRuns[String(p.bundleId)]) : null);
    const given = expectedRuns !== null && expectedRuns !== undefined;
    const missing = given ? unknown.filter((p) => runsOf(p) === null).map((p) => p.bundleId) : [];
    const expected = given
        ? {
            trx: base.trx + sum(unknown, (p) => (runsOf(p) ?? 0) * p.actions),
            ops: base.ops + sum(unknown, (p) => (runsOf(p) ?? 0) * p.steps),
        }
        : null;

    return {
        known: { bundles: known.length, ...base },
        unknown,
        perRun,
        expected,
        missing,
        at: (runs) => ({ trx: base.trx + runs * perRun.trx, ops: base.ops + runs * perRun.ops }),
    };
};

/* ───────────────────────── тул ───────────────────────── */

export const createBillingTools = ({ client, explain, appTitle = () => null, warm = async () => {}, baseUrl = client?.baseUrl, now = () => new Date() }) => {
    /** Воркспейс биллинга: явный → единственный → свой (родной). */
    const workspaceOf = async (workspaceId) => {
        const tree = await client.tree();
        if (!tree.ok) return { error: fail(`не удалось прочитать воркспейсы: ${(tree.errors ?? []).join('; ')}`) };
        const list = tree.workspaces;
        if (workspaceId !== undefined && workspaceId !== null)
        {
            const hit = list.find((w) => w.id === Number(workspaceId));
            return hit ? { ws: hit } : { error: fail(`воркспейса ${workspaceId} нет среди доступных: ${list.map((w) => `${w.id} «${w.title}»`).join(', ')}`) };
        }
        const ws = list.length === 1 ? list[0] : list.find((w) => w.id === tree.native) ?? list[0];
        if (!ws) return { error: fail('у аккаунта нет воркспейсов') };
        return {
            ws,
            ...(list.length > 1 ? { note: `взят свой воркспейс ${ws.id} «${ws.title}»; другие: ${list.filter((w) => w !== ws).map((w) => `${w.id} «${w.title}»`).join(', ')} — передай workspaceId` } : {}),
        };
    };

    const scope = (ws) => ({ workspaceId: ws.id });
    const link = { tariffsUrl: tariffsUrl(baseUrl), linkNote: 'сменить тариф, оплатить, купить расширения — человек сам в кабинете по этой ссылке' };
    const what = (x) => `${x} (раздел «Финансы»: нужны права на биллинг воркспейса)`;

    // Как кабинет: профиль с expand=transactions в контексте воркспейса. /workspaces/:id?expand=transactions
    // на проде отвечает 500, а /user/profile клиент шлёт без контекста — заголовок ставим явно.
    const workspaceData = (ws) => client.call({
        verb: 'GET', path: '/user/profile', query: { expand: 'transactions' }, headers: { WorkspaceId: ws.id },
    });
    const services = (ws) => client.call({ verb: 'GET', path: '/billing/services', scope: scope(ws) });

    /**
     * История оплаты. Фильтр по дате бэк не принимает (Unknown filter attribute "dateCreated"),
     * поэтому период режем здесь: список приходит от новых к старым, листаем целиком.
     */
    const paymentRows = async (ws, { dateFrom, dateTo, page, perPage, all }) => {
        const headers = { WorkspaceId: ws.id };
        if (!all && !dateFrom && !dateTo)
        {
            return client.call({ verb: 'GET', path: '/user/balance/history', query: { page, 'per-page': perPage }, headers });
        }

        const res = await client.callAll({ verb: 'GET', path: '/user/balance/history', headers, maxPages: PAYMENTS_MAX_PAGES });
        if (!res.ok) return res;
        const inPeriod = (p) => {
            const d = String(p.dateCreated ?? '').slice(0, 10);
            return (!dateFrom || d >= dateFrom) && (!dateTo || d <= dateTo);
        };
        const rows = (res.data ?? []).filter(inPeriod);
        if (all) return { ...res, data: rows };

        const start = (page - 1) * perPage;
        return {
            ...res,
            data: rows.slice(start, start + perPage),
            pagination: { page, perPage, pageCount: Math.max(1, Math.ceil(rows.length / perPage)), total: rows.length },
        };
    };

    /** Шаги связок пачками по ID_CHUNK в их спейсах: Map bundleId → steps. */
    const stepsOf = async (rows) => {
        const bySpace = new Map();
        for (const b of rows)
        {
            const key = String(b.space?.spaceId);
            if (!bySpace.has(key)) bySpace.set(key, { scope: b.space, ids: [] });
            bySpace.get(key).ids.push(Number(b.id));
        }
        const calls = [...bySpace.values()].flatMap(({ scope: sc, ids }) => Array.from(
            { length: Math.ceil(ids.length / ID_CHUNK) },
            (_, i) => client.call({
                verb: 'GET', path: '/bundle',
                query: { expand: 'steps', filter: { id: { in: ids.slice(i * ID_CHUNK, (i + 1) * ID_CHUNK) } }, 'per-page': ID_CHUNK },
                scope: sc,
            }),
        ));
        const out = new Map();
        for (const res of await Promise.all(calls))
        {
            for (const b of res.ok ? res.data ?? [] : []) out.set(String(b.id), b.steps ?? []);
        }

        // С ветвлением — шаги с ветками из /bundle/data (branchId, parentDataId): цена запуска по одной ветке.
        const spaceOf = new Map(rows.map((b) => [String(b.id), b.space]));
        const branched = [...out.entries()].filter(([, st]) => hasBranching(st)).slice(0, MAX_BRANCHED);
        await Promise.all(branched.map(async ([id]) => {
            const res = await client.callAll({
                verb: 'GET', path: '/bundle/data', query: { filter: { bundleId: Number(id) } }, scope: spaceOf.get(id), perPage: 50, maxPages: 4,
            });
            if (res.ok && Array.isArray(res.data) && res.data.length) out.set(id, res.data);
        }));
        return out;
    };

    const DATE = /^\d{4}-\d{2}-\d{2}$/;
    const badDate = (dateFrom, dateTo) => [['dateFrom', dateFrom], ['dateTo', dateTo]]
        .find(([, v]) => v !== undefined && !DATE.test(String(v)));

    const kinds = {
        async overview(ws)
        {
            const res = await workspaceData(ws);
            if (!res.ok) return explain(res, { what: what('тариф и баланс') });
            return ok({ ...overviewOf(res.data), ...link });
        },

        async plans(ws)
        {
            const res = await services(ws);
            if (!res.ok) return explain(res, { what: what('тарифы') });
            const cat = catalogOf(res.data);
            return ok({ ...cat, ...link, note: 'annualPerMonth — цена в месяц при оплате за год; features.no — чего на тарифе нет; лимиты 0 — без ограничений' });
        },

        async invoices(ws, { status, page = 1, perPage = 20 })
        {
            const res = await client.call({
                verb: 'GET', path: '/billing/bank-invoices',
                query: { ...(status !== undefined ? { filter: { status } } : {}), sort: '-id', page, 'per-page': Math.min(50, Math.max(1, perPage)) },
                scope: scope(ws),
            });
            if (!res.ok) return explain(res, { what: what('счета') });

            const list = Array.isArray(res.data) ? res.data : [];
            const cat = await services(ws);
            const titles = new Map((cat.ok && Array.isArray(cat.data) ? cat.data : []).map((s) => [Number(s.id), s.title ?? s.name ?? SERVICE_TYPE[n(s.type)]]));
            const withOrder = list.slice(0, MAX_INVOICE_DETAILS);
            const orders = await Promise.all(withOrder.map((inv) => (inv.orderId
                ? client.call({ verb: 'GET', path: '/billing/order/details/:id', params: { id: inv.orderId }, query: { expand: 'services' }, scope: scope(ws) })
                : null)));

            return ok({
                page: res.pagination?.page ?? page,
                pageCount: res.pagination?.pageCount ?? null,
                total: res.pagination?.total ?? list.length,
                invoices: list.map((inv, i) => invoiceOf(inv, orders[i]?.ok ? orders[i].data : null, titles)),
                statuses: INVOICE_STATUS,
                ...link,
            });
        },

        async payments(ws, { dateFrom, dateTo, page = 1, perPage = 20 })
        {
            const res = await paymentRows(ws, { dateFrom, dateTo, page, perPage: Math.min(50, Math.max(1, perPage)) });
            if (!res.ok) return explain(res, { what: what('история оплаты') });
            return ok({
                page: res.pagination?.page ?? page,
                pageCount: res.pagination?.pageCount ?? null,
                total: res.pagination?.total ?? null,
                payments: (res.data ?? []).map(paymentOf),
                note: 'минус — списание с баланса (плановый платёж, превышение), плюс — пополнение; «Списание не удалось» — отказ банка, деньги не списаны',
            });
        },

        async payments_report(ws, { dateFrom, dateTo })
        {
            const from = dateFrom ?? day(addMonths(now(), -12));
            const to = dateTo ?? day(now());
            const [res, info] = await Promise.all([paymentRows(ws, { dateFrom: from, dateTo: to, all: true }), workspaceData(ws)]);
            if (!res.ok) return explain(res, { what: what('история оплаты') });
            const o = info.ok ? overviewOf(info.data) : null;

            return ok({
                period: { dateFrom: from, dateTo: to },
                currency: o?.workspace.currency ?? null,
                ...paymentsReport(res.data ?? []),
                ...(o ? { now: { plan: o.plan.name, paidUntil: o.plan.paidUntil, balance: o.balance, ...(o.debt ? { debt: o.debt } : {}), autoPayment: o.autoPayment } } : {}),
                ...(res.truncated ? { truncated: `прочитано ${PAYMENTS_MAX_PAGES} страниц — сузь период` } : {}),
            });
        },

        async recommend(ws, { months = USAGE_MONTHS, expectedRuns = null, bundleIds = [] })
        {
            const k = Math.min(12, Math.max(1, Number(months) || USAGE_MONTHS));
            const today = now();
            const firstMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - k, 1));

            const spaces = (await client.spaces()).filter((s) => s.workspaceId === ws.id);
            const wanted = (Array.isArray(bundleIds) ? bundleIds : [bundleIds]).map(Number).filter(Number.isFinite).slice(0, 50);
            const [info, cat, stats, bundles, planned] = await Promise.all([
                workspaceData(ws),
                services(ws),
                Promise.all(spaces.map(async (s) => ({
                    s,
                    res: await client.callAll({
                        verb: 'GET', path: '/bundle/stats/runs',
                        query: { dateFrom: day(firstMonth), dateTo: day(today), groupBy: 'month' },
                        scope: s, perPage: 15, maxPages: STATS_MAX_PAGES,
                    }),
                }))),
                // Активные — без шагов: id, дата создания, статус. Шаги дочитываются ниже, только кому нужны.
                Promise.all(spaces.map(async (s) => ({
                    s,
                    res: await client.callAll({
                        verb: 'GET', path: '/bundle',
                        query: { filter: { dateDeleted: { NULL: '' }, status: { in: [...RUNNING_STATUSES] } } },
                        scope: s, perPage: 50, maxPages: BUNDLES_MAX_PAGES,
                    }),
                }))),
                // Связки, которые человек собирается запускать (собраны, но ещё остановлены).
                wanted.length
                    ? Promise.all(spaces.map(async (s) => client.call({
                        verb: 'GET', path: '/bundle',
                        query: { expand: 'steps', filter: { dateDeleted: { NULL: '' }, id: { in: wanted } }, 'per-page': 50 },
                        scope: s,
                    })))
                    : [],
            ]);
            if (!info.ok) return explain(info, { what: what('тариф') });
            if (!cat.ok) return explain(cat, { what: what('тарифы') });

            const o = overviewOf(info.data);
            const offset = await client.timezoneOffset(ws.id);
            const statRows = stats.flatMap(({ res }) => (res.ok ? res.data ?? [] : []));
            const usage = monthlyUsage(statRows, offset);
            const thisMonth = day(today).slice(0, 7);
            const full = usage.filter((m) => m.month < thisMonth);

            const activeRows = bundles.flatMap(({ s, res }) => (res.ok ? (res.data ?? []).map((b) => ({ ...b, space: s })) : []));
            const bundlesOk = bundles.every(({ res }) => res.ok);
            const activeBundles = bundlesOk
                ? bundles.reduce((acc, { res }) => acc + (res.pagination?.total ?? (res.data ?? []).length), 0)
                : null;
            const services0 = Array.isArray(cat.data) ? cat.data : [];
            const anyForbidden = services0.some((x) => n(x.type) === 1 && Array.isArray(x.forbiddenPartnerIds) && x.forbiddenPartnerIds.length);

            // Кому нужны шаги: связкам без истории — цена запуска; всем активным — если тарифы что-то запрещают.
            const draft = bundleProfiles({ bundles: activeRows, statRows, offset, today });
            const thinIds = new Set(draft.filter((p) => p.thin).map((p) => String(p.bundleId)));
            const needSteps = activeRows.filter((b) => anyForbidden || thinIds.has(String(b.id)));
            const cap = anyForbidden ? MAX_STEPS_ALL : MAX_STEPS_THIN;
            const stepsMap = await stepsOf(needSteps.slice(0, cap));
            const withSteps = activeRows.map((b) => (stepsMap.has(String(b.id)) ? { ...b, steps: stepsMap.get(String(b.id)) } : b));
            const usedPartnerIds = [...new Set(withSteps.flatMap((b) => (b.steps ?? []).map((st) => Number(st.partnerId))).filter((id) => id > 1))];
            const bundlesTruncated = bundles.some(({ res }) => res.truncated) || (anyForbidden && needSteps.length > cap);
            const thinTruncated = !anyForbidden && needSteps.length > cap ? needSteps.length - cap : 0;

            const currentMetric = TRX_METRIC[n(info.data?.plan?.trx)] ?? TRX_METRIC[1];
            const projection = projectPeriod({ used: o.usage.used, limit: o.usage.limit, periodEnd: o.plan.limitsResetOn, now: today });

            /** Объём по истории: пик полных месяцев и прогноз текущего периода. */
            const historyNeed = (trx) => {
                const metric = TRX_METRIC[trx] ?? TRX_METRIC[1];
                const peak = Math.max(0, ...full.map((m) => m[metric.stat]));
                const projected = metric === currentMetric && projection ? projection.projected : 0;
                return Math.max(peak, projected);
            };

            // Прогноз по структуре: активные связки и названные человеком (bundleIds).
            const plannedRows = planned.flatMap((res) => (res.ok ? res.data ?? [] : []))
                .filter((b) => !activeRows.some((a) => String(a.id) === String(b.id)));
            const profiles = bundleProfiles({
                bundles: [...withSteps, ...plannedRows], statRows, offset, today,
                planned: new Set(plannedRows.filter((b) => !RUNNING_STATUSES.has(Number(b.status))).map((b) => String(b.id))),
            });
            const forecast = structuralForecast({ profiles, expectedRuns });
            const unitOf = (trx) => ((TRX_METRIC[trx] ?? TRX_METRIC[1]).stat === 'trxCount' ? 'trx' : 'ops');

            /** Нужный объём в единицах тарифа: история и, если человек назвал объём, прогноз по структуре. */
            const needFor = (trx) => Math.max(historyNeed(trx), forecast.expected ? forecast.expected[unitOf(trx)] : 0);

            const services_ = services0;
            const currentRaw = services_.find((s) => String(s.id) === String(o.plan.id)) ?? info.data?.plan ?? null;
            const tiers = services_.filter((s) => n(s.type) === 1).flatMap(planTiers);
            if (tiers.some((t) => t.forbiddenPartnerIds.some((id) => usedPartnerIds.includes(id)))) await warm(usedPartnerIds).catch(() => null);
            const options = compareTiers({
                tiers, needFor, activeBundles, usedPartnerIds, current: currentRaw,
                partnerTitle: (id) => appTitle(id) ?? `приложение ${id}`,
            });
            const choice = pickBest(options);

            // Связки без истории и объём не назван — сценарии: какой тариф при N запусках в месяц на связку.
            const scenarios = forecast.unknown.length && !forecast.expected
                ? SCENARIO_RUNS.map((runs) => {
                    const at = forecast.at(runs);
                    const need = (trx) => Math.max(historyNeed(trx), at[unitOf(trx)]);
                    const best = pickBest(compareTiers({ tiers, needFor: need, activeBundles, usedPartnerIds, current: currentRaw }))?.best ?? null;
                    return {
                        runsPerBundle: runs,
                        need: need(n(currentRaw?.trx) ?? 1),
                        plan: best ? `${best.name}${best.packet !== undefined ? ` (${best.packet})` : ''}` : 'нет подходящего — индивидуальный тариф',
                        ...(best ? { totalMonthly: best.totalMonthly, ...(best.annualPerMonth !== undefined ? { annualPerMonth: best.annualTotalPerMonth ?? best.annualPerMonth } : {}) } : {}),
                    };
                })
                : null;
            const basis = forecast.expected ? 'история + прогноз по структуре и объёму от человека'
                : scenarios && !forecast.known.bundles ? 'мало данных: рабочей истории нет — смотри forecast.scenarios и спроси объём'
                    : 'история запусков';

            const currentCost = (() => {
                const own = options.filter((x) => String(x.planId) === String(o.plan.id));
                const byLimit = own.find((x) => x.limit === o.extensions.planTransactions) ?? own[0];
                return byLimit?.totalMonthly ?? o.plan.monthlyPrice;
            })();

            const avg = (key) => (full.length ? Math.round(full.reduce((a, m) => a + m[key], 0) / full.length) : null);
            const failedStats = stats.filter(({ res }) => !res.ok).map(({ s, res }) => ({ spaceId: s.spaceId, error: explain(res).errors[0] }));

            return ok({
                workspace: o.workspace,
                current: {
                    plan: o.plan.name,
                    planId: o.plan.id,
                    counts: currentMetric.name,
                    limit: o.usage.limit,
                    monthlyCost: currentCost,
                    paidUntil: o.plan.paidUntil,
                    ...(projection ? { period: projection } : {}),
                },
                usage: {
                    months: usage.map((m) => ({ month: m.month, transactions: m.trxCount, operations: m.operationCount, ...(m.month === thisMonth ? { partial: true } : {}) })),
                    average: { transactions: avg('trxCount'), operations: avg('operationCount') },
                    peak: { transactions: Math.max(0, ...full.map((m) => m.trxCount)), operations: Math.max(0, ...full.map((m) => m.operationCount)) },
                    activeBundles,
                    // Шаги всех активных читаются, только если тарифы что-то запрещают — иначе счёт был бы неполным.
                    ...(anyForbidden ? { appsInUse: usedPartnerIds.length } : {}),
                    sizing: `объём для подбора — пик полного месяца или прогноз текущего периода, что больше; «влезает» — с запасом ${HEADROOM * 100}%`,
                },
                basis,
                forecast: {
                    rule: 'транзакция — успешный шаг-действие (экшен или инструмент, ветвление тоже — 1 за запуск), триггер не в счёт; ' +
                        'из веток выполняется одна — в цену запуска берётся самая дорогая; массив — 1 на каждые 1000 элементов',
                    priority: 'рекомендация — по фактическому расходу; связки с рабочей историей берутся как есть; по структуре ' +
                        'считаются только новые и ещё не запущенные, и в рекомендацию они входят, только когда человек назвал объём (expectedRuns); ' +
                        'scenarios — «что если», рекомендацию не меняют',
                    withHistory: forecast.known,
                    ...(forecast.unknown.length
                        ? {
                            withoutHistory: forecast.unknown.slice(0, MAX_PROFILES).map((p) => ({
                                bundleId: p.bundleId, title: p.title, transactionsPerRun: p.actions, operationsPerRun: p.steps,
                                ...(p.planned ? { notRunningYet: true } : {}),
                                ...(p.transactionsSeen ? { transactionsSeen: p.transactionsSeen } : {}),
                            })),
                            ...(forecast.unknown.length > MAX_PROFILES ? { withoutHistoryMore: forecast.unknown.length - MAX_PROFILES } : {}),
                            perRunAll: { transactions: forecast.perRun.trx, operations: forecast.perRun.ops },
                        }
                        : {}),
                    ...(forecast.expected ? { expected: { transactions: forecast.expected.trx, operations: forecast.expected.ops } } : {}),
                    ...(forecast.missing.length ? { missingRuns: forecast.missing } : {}),
                    ...(scenarios ? {
                        scenarios,
                        ask: 'У связок без истории (withoutHistory) объём не виден: спроси человека, сколько раз в месяц сработает каждая ' +
                            '(заявок, сделок, строк, сообщений), и вызови recommend с expectedRuns — числом на все или {bundleId: запусков}. ' +
                            'Связки, которые собраны, но ещё не запущены, — в bundleIds.',
                    } : {}),
                },
                recommendation: choice
                    ? {
                        plan: choice.best.name,
                        planId: choice.best.planId,
                        ...(choice.best.packet !== undefined ? { packet: choice.best.packet } : {}),
                        totalMonthly: choice.best.totalMonthly,
                        ...(choice.best.annualPerMonth !== undefined
                            ? { annualPerMonth: choice.best.annualTotalPerMonth ?? choice.best.annualPerMonth } : {}),
                        why: choice.reason,
                        ...(currentCost !== null && choice.best.totalMonthly !== null
                            ? { vsCurrentPerMonth: round2(choice.best.totalMonthly - currentCost) } : {}),
                        same: String(choice.best.planId) === String(o.plan.id),
                        ...(choice.best.loses ? { loses: choice.best.loses } : {}),
                        ...(choice.alternative ? { alternative: { plan: choice.alternative.name, ...(choice.alternative.packet !== undefined ? { packet: choice.alternative.packet } : {}), totalMonthly: choice.alternative.totalMonthly } } : {}),
                    }
                    : { none: 'ни один тариф из каталога не подходит без блокеров — нужен индивидуальный тариф (менеджер)' },
                options,
                currency: o.workspace.currency,
                ...link,
                caveats: [
                    'Прогноз по структуре — верхняя оценка: все действия успешны, у ветвления — самая дорогая ветка, фильтры не учтены (они снижают расход); массивы (строки, товары) — 1 транзакция на 1000 элементов.',
                    'loses — что есть на текущем тарифе и пропадёт; спроси, пользуется ли человек этим, прежде чем советовать переход.',
                    ...(services_.some((s) => String(s.id) === String(o.plan.id)) ? [] : [
                        `Текущего тарифа «${o.plan.name}» нет в публичном каталоге (индивидуальный, тестовый или архивный) — сравнение цены с ним условное.`,
                    ]),
                    'Цены каталога — без купонов и индивидуальных скидок; оплата за год — annualPerMonth.',
                    ...(full.length < 2 ? ['Полных месяцев статистики меньше двух — прогноз грубый.'] : []),
                    ...(failedStats.length ? [`Статистика не прочиталась в спейсах: ${failedStats.map((f) => `${f.spaceId} (${f.error})`).join('; ')} — расход занижен.`] : []),
                    ...(stats.some(({ res }) => res.truncated) ? ['Статистика обрезана по числу страниц — расход может быть занижен.'] : []),
                    ...(bundlesTruncated ? ['Приложения собраны не со всех активных связок (их много) — запреты тарифов на приложения проверены частично.'] : []),
                    ...(thinTruncated ? [`Шаги прочитаны не у всех связок без истории (ещё ${thinTruncated}) — цена запуска у них не посчитана.`] : []),
                    ...(activeBundles === null ? ['Активные связки посчитать не удалось — лимит связок не проверен.'] : []),
                ],
            });
        },

        async usage(ws, { dateFrom, dateTo, top = 10 })
        {
            const today = now();
            const to = dateTo ?? day(today);
            const from = dateFrom ?? day(new Date(new Date(`${to}T00:00:00Z`).getTime() - 29 * 86_400_000));
            if (from > to) return fail(`dateFrom ${from} позже dateTo ${to}`);
            const length = Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86_400_000) + 1;
            const prevTo = day(new Date(new Date(`${from}T00:00:00Z`).getTime() - 86_400_000));
            const prevFrom = day(new Date(new Date(`${from}T00:00:00Z`).getTime() - length * 86_400_000));
            // Всплески ищем по дням; на длинном периоде — по неделям, иначе строк слишком много.
            const groupBy = length <= 92 ? 'day' : 'week';
            const n_ = Math.min(50, Math.max(1, Number(top) || 10));

            const spaces = (await client.spaces()).filter((x) => x.workspaceId === ws.id);
            const statsIn = (dFrom, dTo, g) => Promise.all(spaces.map(async (sp) => ({
                sp,
                res: await client.callAll({
                    verb: 'GET', path: '/bundle/stats/runs',
                    query: { dateFrom: dFrom, dateTo: dTo, groupBy: g },
                    scope: sp, perPage: 15, maxPages: STATS_MAX_PAGES,
                }),
            })));
            // Прошлый период — только суммы по связкам: месячная группировка даёт меньше всего строк.
            const [cur, prev, info] = await Promise.all([statsIn(from, to, groupBy), statsIn(prevFrom, prevTo, 'month'), workspaceData(ws)]);
            if (cur.every(({ res }) => !res.ok)) return explain(cur[0].res, { what: 'статистика запусков' });

            const offset = await client.timezoneOffset(ws.id);
            const rowsOf = (parts) => parts.flatMap(({ sp, res }) => (res.ok ? (res.data ?? []).map((r) => ({ ...r, spaceId: spaces.length > 1 ? sp.spaceId : null })) : []));
            const curMap = byBundle(rowsOf(cur), { offset, groupBy });
            const prevMap = byBundle(rowsOf(prev), { offset, groupBy: 'month' });

            // Действия на запуск — для «дорогих запусков»: шаги только у заметных по расходу связок.
            const candidates = [...curMap.values()].filter((b) => b.transactions >= ANOMALY.EXPENSIVE_MIN && b.triggerExecutions)
                .sort((a, b) => b.transactions - a.transactions).slice(0, 100)
                .map((b) => ({ id: b.bundleId, space: spaces.find((x) => x.spaceId === b.spaceId) ?? spaces[0] }));
            const steps = await stepsOf(candidates);
            const actions = new Map([...steps.entries()].map(([id, st]) => [id, runCost(st).actions]).filter(([, a]) => a > 0));

            const o = info.ok ? overviewOf(info.data) : null;
            const failed = [...cur, ...prev].filter(({ res }) => !res.ok);
            return ok({
                period: { dateFrom: from, dateTo: to, days: length, groupBy },
                previousPeriod: { dateFrom: prevFrom, dateTo: prevTo },
                ...(o ? { plan: { name: o.plan.name, counts: o.usage.metric, limit: o.usage.limit, limitsResetOn: o.plan.limitsResetOn } } : {}),
                ...usageReport({ cur: curMap, prev: prevMap, actions, top: n_, limit: o?.usage.limit ?? null, groupBy }),
                notes: [
                    'transactions — успешные действия (ветвление — 1 за запуск, триггер не в счёт); operations — все шаги; ' +
                        'triggerExecutions — выполнения триггера, включая пустые опросы (запусков с данными столько же или меньше).',
                    'Исторические выгрузки (historicTransactions) — разовые, в топ и сравнение не входят, но лимит тратят.',
                    ...(o && o.usage.metric !== 'транзакции' ? [`Тариф считает ${o.usage.metric}: для лимита важнее operations.`] : []),
                    ...(failed.length ? [`Статистика не прочиталась в спейсах: ${[...new Set(failed.map(({ sp }) => sp.spaceId))].join(', ')} — расход занижен.`] : []),
                    ...([...cur, ...prev].some(({ res }) => res.truncated) ? ['Статистика обрезана по числу страниц — сузь период.'] : []),
                ],
                ...link,
            });
        },
    };

    const definitions = [
        {
            name: 'billing',
            description:
                'Раздел «Финансы» воркспейса, только чтение. kind: "overview" — тариф, оплачен до, обновление лимитов, ' +
                'баланс, транзакции (потрачено/лимит/осталось), расширения, автоплатёж; "plans" — доступные тарифы и ' +
                'расширения: цены за месяц и при оплате за год, лимиты, возможности; "invoices" — счета на оплату (статус, ' +
                'сумма, состав, PDF); "payments" — история оплаты; "payments_report" — отчёт об оплатах за период (по месяцам, ' +
                'по видам, отказы банка; по умолчанию 12 месяцев); "recommend" — подбор тарифа по расходу транзакций за ' +
                'months месяцев, прогнозу периода, активным связкам и приложениям; у связок без истории (новые, только тесты) — по ' +
                'структуре: действий на запуск × expectedRuns; "usage" — отчёт о расходе за период (по умолчанию 30 дней, все спейсы): ' +
                'сколько потратила каждая связка, доля, топ, рост и падение к прошлому периоду, аномалии (всплески по дням, дорогие ' +
                'запуски с массивами, много ошибок, исторические выгрузки). Покупки и оплату не делает — даёт ссылку на тарифы в кабинете (tariffsUrl).',
            inputSchema: {
                type: 'object',
                properties: {
                    kind: { type: 'string', enum: KINDS },
                    workspaceId: num('Воркспейс (list_workspaces); по умолчанию — свой'),
                    dateFrom: str('payments, payments_report, usage: YYYY-MM-DD'),
                    dateTo: str('payments, payments_report, usage: YYYY-MM-DD'),
                    top: num('usage: сколько связок в топе (по умолчанию 10, до 50)'),
                    status: num('invoices: 1 новый, 2 обработан, 3 доставлен, 4 оплачен, 5 отклонён'),
                    months: num('recommend: сколько полных месяцев статистики брать (1–12, по умолчанию 6)'),
                    expectedRuns: {
                        description: 'recommend: запусков в месяц у связок без истории — со слов человека; число на каждую или {"<bundleId>": запусков}',
                        anyOf: [{ type: 'number' }, { type: 'object', additionalProperties: { type: 'number' } }],
                    },
                    bundleIds: { type: 'array', items: { type: 'number' }, description: 'recommend: ещё и эти связки (собраны, но не запущены) — в прогноз' },
                    page: num('invoices, payments: страница с 1'),
                    perPage: num('invoices, payments: до 50, по умолчанию 20'),
                },
                required: ['kind'],
            },
        },
    ];

    const handlers = {
        async billing({ kind, workspaceId, ...args } = {})
        {
            if (!kinds[kind]) return fail(`kind: ${KINDS.join(', ')}`);
            const bad = badDate(args.dateFrom, args.dateTo);
            if (bad) return fail(`${bad[0]}: нужен формат YYYY-MM-DD, пришло «${bad[1]}»`);

            const { ws, note, error } = await workspaceOf(workspaceId);
            if (error) return error;

            const res = await kinds[kind](ws, args);
            return res.ok && note ? ok({ ...res.data, workspaceNote: note }) : res;
        },
    };

    return { definitions, handlers };
};
