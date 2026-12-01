/**
 * Справка тулом describe: то, что иначе ехало бы абзацами в описании каждого тула
 * (и в контекст на каждом запросе). Модель запрашивает тему, когда она нужна.
 */

import { ERROR_HANDLING, STATUS_REFERENCE } from './statuses.mjs';
import { HISTORY_DAYS } from './period.mjs';
import { FIND_OR_CREATE_STEPS as FIND_OR_CREATE_TEXT, VAR_TYPE } from './mapping.mjs';
import { RUN_STATUS as RUN_STATUS_TEXT, STEP_RESULT as STEP_RESULT_TEXT } from './testing.mjs';

const VAR_TYPE_TEXT = VAR_TYPE;

const TEXTS = {
    statuses: () => STATUS_REFERENCE,

    tags: () => ({
        format: '{%<id шага>:<имя поля>%}',
        meaning: 'Значение поля шага — строка; теги в ней подставляют значения полей предыдущих шагов на момент запуска.',
        examples: {
            'одно поле': '{%1321580:email%}',
            'склейка': 'Имя: {%1321580:first_name%} {%1321580:last_name%}',
            'константа': 'Новый лид',
        },
        where: 'Готовые теги полей предыдущих шагов с примерами значений — get_steps с expand ["prevFields"].',
        wizard: 'Поля __cw__<имя> — ответы визарда подключения (аккаунт, воронка, таблица), а не поля маппинга; get_steps показывает их отдельно в wizard.',
    }),

    spaces: () => ({
        model: 'аккаунт → воркспейсы → спейсы → связки',
        rules: [
            'Один спейс — сервер выбирает его сам.',
            'Тулы с bundleId находят спейс связки сами.',
            'Без bundleId при нескольких спейсах нужен spaceId (list_workspaces); get_bundles без spaceId соберёт связки всех спейсов.',
            'Подключения (credentials list/test) живут в воркспейсе — spaceId им не обязателен.',
        ],
    }),

    logs: () => ({
        retention: `Журнал хранится не дольше ${HISTORY_DAYS} дней (на некоторых тарифах меньше). Ранний dateFrom обрезается, ответ говорит об этом.`,
        filterStatus: STATUS_REFERENCE.events.filterStatus,
        eventStatusMask: STATUS_REFERENCE.events.statusMask,
        order: 'get_logs (status 2 — ошибки) → withSteps → eventStepId (данные шага) → raw (сырой лог, если rawLogs включены).',
        reports: 'Сводки — logs_report: runs (операции/транзакции/ошибки по периодам), errors (ошибки по тексту и связкам), transactions; export — события в CSV/JSON (columns: id, date, bundleId, bundle, event, status, error, stepId, stepError, version), локально файлом.',
        rerun: 'rerun — перезапуск упавших запусков с упавшего шага (отработавшие экшены не повторяются): events [{id, version}] из get_logs или bundleIds + период. Шаг с rerunning: true уже перезапущен — повторно не надо. Только запуски с данными и ошибкой; всегда превью и согласие — тратит транзакции. Сначала почини причину (подключение, поле), потом перезапускай.',
        sideEffect: 'Журнал с bundleId запоминает у связки выбранный фильтр статуса (как в интерфейсе) — данные связки это не меняет.',
    }),

    actions: () => ({
        bundles_action: {
            play: 'Сначала /bundle/check: неготовые, уже запущенные и с незавершённой настройкой не запускаются — причина в skipped. После запуска связка тратит операции и транзакции по расписанию.',
            pause: 'Останавливает запущенные; остальные — в skipped.',
            delete: 'В корзину, restore возвращает. Связки решений (Solution) бэк не удаляет.',
            copy: 'Копия создаётся остановленной; title — только для одной связки.',
            move_to_group: 'groupId 0 — убрать из группы.',
            cancel_historic_run: 'Только приостановленный исторический запуск у остановленной связки.',
            groups: 'create_group {name}, rename_group {groupId, name}, delete_group {groupId, withBundles} — со связками только с согласия.',
        },
        update_bundle: {
            schedule: {
                mode: '0 свой график, 1 одноразово, 2 раз в день, 3 ежедневно, 4 по дням месяца, 5 по дням недели',
                frequency: 'минуты, только из доступных связке (dryRun покажет availableFrequency)',
                timeIntervalFrom: 'чч:мм:сс', timeIntervalTo: 'чч:мм:сс',
                daysOfWeek: '[1..7]', daysOfMonth: '[1..31]', startDate: 'гггг-мм-дд', endDate: 'гггг-мм-дд',
            },
            launchMode: '0 обычный, 1 исторический — разовая выгрузка истории, тратит транзакции; нужен historicRunType (1 все данные, 2 за период) и для периода historicRunConfig {timeFrom, timeTo, interval, includeToday}. Не каждый триггер умеет — сервер проверит.',
        },
        confirmation: 'Если хост умеет спрашивать человека сам (elicitation), сервер спросит его напрямую. Иначе первый вызов вернёт needsConfirmation и превью: покажи превью человеку, после его явного «да» повтори вызов с confirmed: true. Не подтверждай сам.',
        scope: 'Работай со связками, которые человек назвал или которые ты создал в этой сессии. Никогда не передавай ids, собранные выборкой «всё подряд».',
        dryRun: 'У записей связок, шагов, подключений и списков: превью без записи. Тесты и перезапуск вместо dryRun всегда спрашивают согласие с превью.',
    }),

    build: () => ({
        order: 'search_catalog → выбор человека, если вариантов несколько → create_bundle → create_steps (триггер, затем экшены и инструменты) → credentials (подключения, визард) → get_steps с expand prevFields → update_steps (маппинг).',
        choose: 'Подходит несколько приложений, триггеров или экшенов, а человек не назвал точно — покажи варианты с описанием и спроси до create_steps. Не выбирай ни первое попавшееся, ни «лучшее» по своей проверке; «любой аккаунт» — про подключение, не про приложение. Приложение из apps.choose create_steps примет только с chosenApps: [appId] — после ответа человека.',
        positions: {
            default: 'без after — в конец ветки (главной, если branchId не задан)',
            after: 'after: id шага или ref шага из этой же пачки — встать сразу после него, в его ветке',
            start: 'after: "start" — в начало ветки; в главной ветке экшен встаёт сразу после триггера',
            trigger: 'триггер один, только в главной ветке, всегда первым',
        },
        branching: 'Ветки — это инструмент «Branching» (id 1068). «Router» (1030) — старый инструмент переходов gotoSuccess/gotoFailure: веток у него нет, для разветвления не используй. Branching — только последним в ветке; вставленный не в конец, он сам заберёт хвост ветки в новую ветку и заведёт «Branch 1», «Branch 2». Ветки — manage_branches, шаги в ветку — create_steps с branchId.',
        conditions: {
            format: '[{field: "{%шаг:поле%}", cond, value}], match: "all" (И) | "any" (ИЛИ); вложенная группа — {match, fields: [...]}',
            stored: 'В бэк поле ветки уходит ключом {<шаг>}:<поле> (так его хранит и показывает интерфейс), фильтра триггера — именем поля; переводит сервер. В value теги {%шаг:поле%} — как есть. Поле-список сравнивается по ключу элемента (NEW), не по названию.',
            cond: 'equals, not_equals, contains, not_contains, begins_with, gt, gte, lt, lte, empty, not_empty, in, not_in',
            otherwise: 'conditions: [] — ветка «иначе»',
        },
        batches: 'create_steps до 100 шагов: вся пачка проверяется до записи; если запись упала посреди — созданное пачкой удаляется.',
        copy: 'create_steps {steps: [{copyOf: id}]} — копия экшена со всеми настройками, встаёт сразу после оригинала. Отдельной пачкой; триггер и ветвление не копируются.',
        consent: 'Связки, созданные тобой в этой сессии, меняются без вопросов. Чужие — только с согласия человека (превью → confirmed: true).',
        deletion: 'delete_steps и удаление веток — без восстановления; удаление ветвления (Branching) удаляет его ветки (шаги первой непустой переезжают на его место).',
    }),

    mapping: () => ({
        values: {
            constant: '"Новый лид", 42, true — как есть; null — очистить поле',
            reference: '"{123.email}" — поле email шага 123; по подписи тоже: "{123.Email}"; "{trigger.email}" — поле триггера',
            concat: '"Имя: {123.first_name} {123.last_name}" — склейка',
            literal: 'ссылка — только {<id шага>.поле} и {trigger.поле}; другой текст в скобках ({order.id}, JSON) остаётся как есть',
            rowSection: '"{123.rows.price}" — поле строковой секции (наличие не проверяется)',
            tags: 'готовые теги {%123:email%} и системные {%_year_%}, {%_month_%}… — как есть',
            list: 'поле-список: ключ или подпись элемента; мультивыбор — через запятую. Динамический список сервер подтянет сам',
        },
        checks: 'До записи: поле есть и не только для чтения; источник — предыдущий шаг и его поле; значение списка допустимое; константа подходит по типу (целое, дробное, да/нет). Не прошло — ничего не пишется.',
        where: 'Поля шага — get_steps (allFields); готовые ссылки на поля предыдущих шагов с примерами — get_steps expand ["prevFields"].',
        settings: 'title, isActive, credentialId (того же приложения), onError: stop | ignore | goto (+ onErrorGoTo), filter у триггера — [{field: имя поля триггера, cond, value}] + filterMatch.',
        state: 'Бэк правит шаги только у остановленной связки.',
        rollback: 'Упала запись посреди пачки — записанное возвращается. Удачную пачку откатывает update_steps {bundleId, revert: applyId} (30 минут).',
        duplicates: {
            builtIn: 'Встроенный поиск дублей есть далеко не у всех экшенов: в search_catalog у таких duplicateSearch: true, в get_steps — блок duplicates. Настройка: onDuplicate — none (не искать), skip (нашёлся — ничего не делать), update_or_create (обновить или создать), update_only (только обновить); duplicateSearch — поля поиска (должны быть замаплены); duplicateUpdate — что записать в найденную запись.',
            withoutBuiltIn: FIND_OR_CREATE_TEXT,
            upsertActions: 'Экшены «создать или обновить» решают это сами — им ничего настраивать не нужно.',
        },
        dryRun: 'dryRun показывает изменения и missingRequiredAfter — обязательные поля, которые останутся пустыми после записи.',
        lists: 'Варианты полей-списков и что можно создать («+») — get_steps {expand: ["options"]}; создать элемент (этап, тег) или кастом-поле в приложении — step_options, с согласия человека.',
        types: VAR_TYPE_TEXT,
    }),

    connections: () => ({
        order: 'Найти подключение (credentials list, appId) → нет или протухло (test) — link → человек проходит авторизацию по ссылке → link_status: появился credentialId → update_steps {credentialId} → визард шага (wizard, wizard_save).',
        link: {
            create: 'link {appId, title} — новое подключение; link {appId, credentialId} — обновить протухшее',
            url: 'url отдать человеку: он вводит ключи или проходит OAuth сам, без входа в Albato. Секреты через чат не идут — не проси их у человека в чате.',
            lifetime: 'одноразовая, 48 часов; повторный link для того же credentialId выдаёт новый токен',
            status: { 0: 'ждёт, пока откроют', 2: 'ждёт завершения OAuth', 1: 'доступ получен — есть credentialId', 3: 'отозвана' },
            cancel: 'link_cancel — ссылка перестаёт работать; созданное по ней подключение остаётся',
        },
        wizard: {
            what: 'Выбор аккаунта, воронки, таблицы и т. п. для шага. Шаг 0 обычно — само подключение.',
            read: 'wizard — шаги, выбранное (value, valueLabel), допустимое (values); wizard_items {index, search} — элементы длинного списка',
            save: 'wizard_save {bundleStepId, answers: {index: значение или подпись}} — ответы сливаются с текущими, бэк проверяет их до записи; не принял — notValid с допустимыми values',
            saveMany: 'wizard_save {bundleId, answers: общие, steps: [{bundleStepId, answers}]} — все шаги одним вызовом (например, одна таблица и свой лист в каждой ветке); сначала проверяются все, не прошёл один — не сохраняется ничего',
            refresh: 'wizard_refresh {index} — перечитать значения шага у приложения',
            create: 'wizard_create_item {index, item} или {index, items: [...]} — создать элемент или несколько (таблицу, листы, воронку), если шаг это умеет (creator). Созданное выбрано только в ответе (value) — в шаге его сохраняет wizard_save; элементы следующего шага по нему — wizard_items {answers: {index: value}}',
            prefer: 'Таблицы, листы, воронки, папки для шага создавай здесь (wizard_create_item, step_options create_item): тем же подключением Albato, что и шаг. Сторонние коннекторы хоста (другие MCP-серверы) могут смотреть в другой аккаунт — бери их, только если у шага нет creator',
            after: 'после wizard_save поля шага могут поменяться — перечитай get_steps',
        },
        noKeysInChat: 'Создавать подключение по ключам из чата сервер не умеет намеренно: ключ остался бы в контексте и логах. Только ссылка.',
    }),

    testing: () => ({
        priority: 'Сначала пошагово: test {mode: "step"} по порядку — триггер, затем каждый экшен. Экшен тестируется на активном сэмпле предыдущего шага, так что цепочка данных и маппинг проверяются целиком. Прогон всей связки — только если человек попросил.',
        step: {
            trigger: 'получает данные у приложения → сэмплы; 0 — данных нет (создай запись в приложении), 3 — вебхук подписан сам: попроси человека сделать событие, 4 — URL вебхука (webhookUrl) нужно прописать в приложении; затем samples с wait',
            action: 'выполняется по-настоящему (создаст контакт и т. п.) — только с согласия человека; транзакций не тратит',
            order: 'шаг, который берёт данные предыдущего, тестируется после него — иначе бэк откажет, сервер скажет, какие шаги сначала',
            untestable: 'некоторые триггеры (универсальный «Входящий webhook») бэк не тестирует: ответ testable: false + webhookUrl; проверка — запуск связки и get_logs',
        },
        samples: 'samples {stepId} — на каких данных идёт тест; select — сделать сэмпл активным; wait — подождать, пока придёт хук',
        run: 'run — один живой запуск на реальных данных триггера, сервер ждёт результат до wait секунд (40 по умолчанию); не успел — run_check, передумал — run_cancel. Только с согласия: экшены выполняются, отработавший запуск тратит транзакции. Связка — остановлена. Вебхучный триггер так не прогнать — тестируй шагами.',
        test_mode: 'только Facebook Lead Ads: в форме создаётся тестовый лид, связка идёт по нему (экшены — по-настоящему)',
        statuses: { step: STEP_RESULT_TEXT, run: RUN_STATUS_TEXT },
    }),

    errors: () => ({
        onError: {
            options: ERROR_HANDLING,
            how: 'update_steps {steps: [{id, onError: "stop" | "ignore" | "goto", onErrorGoTo}]}. stop — запуск останавливается с ошибкой (по умолчанию); ignore — шаг пропускается, связка идёт дальше; goto — переход к шагу onErrorGoTo.',
            when: 'ignore — для необязательных шагов (уведомление не должно ронять создание сделки); goto — свой путь для ошибки (например, сообщить в чат).',
        },
        causes: {
            connection: '401/403, «token», «unauthorized» — подключение протухло или без прав: credentials test → credentials link {appId, credentialId}',
            data: '422, «validation», «required», пустое значение — маппинг или данные: get_steps упавшего шага, get_logs {eventStepId}',
            app: 'таймаут, 5xx, «internal error» — сторона приложения: смотри, массово ли и как давно',
            limits: 'системные события (get_logs status 4): блокировки по лимитам тарифа, остановка из-за ошибок',
        },
        rerun: 'После исправления — rerun упавших запусков: продолжает с упавшего шага, с согласия (тратит транзакции).',
        scenario: 'Полный порядок разбора — сценарий debug-bundle.',
    }),

    limits: () => ({
        get_steps: 'до 50 шагов за вызов',
        search_catalog: 'appIds — до 10 за вызов',
        get_bundles: 'perPage до 50',
        bundles_action: 'до 50 ids за вызов; от 10 — с согласия человека',
        create_steps: 'до 100 шагов за вызов',
        update_steps: 'до 100 шагов за вызов',
        get_logs: 'perPage 10–100',
        trimming: 'Длинные строки и массивы в ответах обрезаются с пометкой «обрезано, N симв.» / {"…": "ещё N"}.',
        pick: 'pick: ["path.to.field"] — оставить в ответе только эти поля (id сохраняется всегда).',
    }),
};

export const TOPICS = Object.keys(TEXTS);

export const describeTopic = (topic) => (TEXTS[topic] ? TEXTS[topic]() : null);
