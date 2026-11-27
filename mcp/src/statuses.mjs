/**
 * Человекочитаемые статусы вместо чисел. Источник — константы бэка:
 *   связка        common/models/Bundle.php           STATUS_*, LAUNCH_MODE_*, SOURCE_*
 *   шаг связки    common/models/bundle/Data.php      STATUS_*, ERROR_HANDLING_TYPE_*
 *   истор. запуск common/models/bundle/HistoricRun.php STATUS_*, TYPE_*
 */

export const BUNDLE_STATUS = {
    0: 'остановлена',
    1: 'запущена (опрашивает)',
    2: 'запущена (ждёт событий извне)',
    3: 'настройка не завершена',
    4: 'исторический запуск',
    6: 'тестовый режим',
};

/** Запущена ли связка — для сводок «сколько работает». */
export const RUNNING_STATUSES = new Set([1, 2, 4, 6]);

export const LAUNCH_MODE = { 0: 'обычный', 1: 'исторический' };

export const BUNDLE_SOURCE = {
    0: 'вручную',
    1: 'лайт-интерфейс',
    3: 'по API (Solution)',
    4: 'запуск триггера/экшена по API',
    5: 'AI Copilot',
    6: 'MCP',
};

export const STEP_STATUS = { 0: 'ок', 1: 'запускается', 2: 'останавливается' };

/** Тип шага в связке (Data.type): триггер или действие. */
export const STEP_TYPE = { 1: 'триггер', 2: 'экшен' };

export const ERROR_HANDLING = {
    0: 'остановить связку с ошибкой',
    1: 'игнорировать ошибку и идти дальше',
    2: 'перейти к шагу',
};

export const HISTORIC_RUN_STATUS = { 0: 'ждёт', 1: 'идёт', 2: 'завершён', 3: 'отменён', 4: 'на паузе' };
export const HISTORIC_RUN_TYPE = { 1: 'все данные', 2: 'за период' };

/** Фильтр журнала событий (filter[status], HistorySearch.php:49-54). */
export const HISTORY_STATUS = {
    0: 'всё непустое (данные, ошибки, системные)',
    1: 'с данными',
    2: 'с ошибками',
    3: 'данные или ошибки',
    4: 'системные (старт, стоп, блокировки)',
    5: 'успешные (данные без ошибок)',
};

/** Что произошло (EventLog.event, common/models/EventLog.php:44-57). */
export const EVENT_KIND = {
    1: 'связка запущена',
    2: 'связка остановлена',
    3: 'блокировка: не может стартовать',
    4: 'блокировка: лимит данных',
    5: 'блокировка: лимит связок',
    6: 'запуск связки',
    7: 'переключена в исторический режим',
    8: 'переключена в обычный режим',
    9: 'интервал опроса увеличен',
    10: 'интервал опроса уменьшен',
    11: 'остановлена из-за ошибок',
    12: 'исторический запуск завершён',
    13: 'исторический запуск завершён с ошибками',
    14: 'блокировка: лимит подключений',
};

/** Статус события — битовая маска (EventLog.php:60-70). */
export const eventStatus = (mask) => {
    const m = Number(mask) || 0;
    if (!m) return 'пусто';
    return [m & 1 ? 'данные' : null, m & 2 ? 'ошибка' : null, m & 4 ? 'данные отклонены' : null]
        .filter(Boolean).join(' + ');
};

export const label = (table, code) => {
    if (code === undefined || code === null) return null;
    return table[code] ?? `код ${code}`;
};

/** Справочник целиком — ресурс albato://docs/statuses. */
export const STATUS_REFERENCE = {
    bundle: { status: BUNDLE_STATUS, launchMode: LAUNCH_MODE, source: BUNDLE_SOURCE },
    step: { status: STEP_STATUS, type: STEP_TYPE, errorHandlingType: ERROR_HANDLING },
    historicRun: { status: HISTORIC_RUN_STATUS, type: HISTORIC_RUN_TYPE },
    events: { filterStatus: HISTORY_STATUS, event: EVENT_KIND, statusMask: { 1: 'данные', 2: 'ошибка', 4: 'данные отклонены' } },
};
