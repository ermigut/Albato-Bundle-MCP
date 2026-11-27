/**
 * Период журнала. История связок хранится ограниченное время (сервер режет по 2 месяцам;
 * по тарифу бывает и меньше). Более ранний dateFrom обрезаем и
 * говорим об этом, чтобы модель не решила, что связка тогда не работала.
 */

export const HISTORY_DAYS = 60;
const DEFAULT_DAYS = 7;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const day = (d) => d.toISOString().slice(0, 10);

export const clampPeriod = ({ dateFrom, dateTo, now = new Date() } = {}) => {
    for (const [name, value] of [['dateFrom', dateFrom], ['dateTo', dateTo]])
    {
        if (value !== undefined && !DATE.test(String(value))) return { ok: false, errors: [`${name}: нужен формат YYYY-MM-DD, пришло «${value}»`] };
    }

    const today = day(now);
    const limit = day(new Date(now.getTime() - HISTORY_DAYS * 86_400_000));
    const to = dateTo && dateTo < today ? dateTo : today;
    let from = dateFrom ?? day(new Date(now.getTime() - DEFAULT_DAYS * 86_400_000));
    let note = null;

    if (from < limit)
    {
        note = `журнал хранится не дольше ${HISTORY_DAYS} дней: начало периода сдвинуто с ${from} на ${limit}, ` +
            'более ранних данных нет (это не значит, что связка тогда не работала)';
        from = limit;
    }
    if (from > to) return { ok: false, errors: [`dateFrom ${from} позже dateTo ${to}`] };

    return { ok: true, dateFrom: from, dateTo: to, note };
};
