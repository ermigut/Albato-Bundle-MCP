# Шаги связки: создание, порядок, ветки

Ручная выжимка из кода бэка там, где apidoc не хватает: структура связки,
правка шага (`data`, `data2`, `data3`, дубли), списки и кастом-поля.

## Связка

`POST /bundle` (`DefaultController::actionCreate`): тело `{title, groupId, createByMCP}`; safe-атрибуты
сценария `apiCreate` — `title, groupId, solutionId, createByCopilot`. `createByMCP` бэк пока не знает
и молча игнорирует. Главная ветка (`mainBranch`, `parentBranchId = null`)
создаётся вместе со связкой. Новая связка — статус 3 «настройка не завершена».

## Шаг: `POST /bundle/data` (`DataController::actionCreate`, `:703`)

Тело: `bundleId`, `type` (ID триггера/экшена или инструмента), `branchId`, `prevDataId`,
`credentialId`, `title`. Работаем только через `branchId + prevDataId` (фичефлаг `branch-router`
открыт всем), устаревший `level` не шлём.

- `prevDataId` пустой/0 — шаг в **начало** ветки `branchId`. В главной ветке уровень =
  `isAction(type) ? 1 : 0`: триггер встаёт на 0, экшен — сразу после триггера. В дочерней ветке — 0.
- `prevDataId` задан — шаг **после** него, `level = prev.level + 1`; `branchId` бэк берёт из
  `prevData` (присланный не совпал — нормализует и пишет warning).
- Следующие шаги ветки сдвигаются (`shiftNextData`).
- Триггер в ветке один: второй — `Bundle already has a trigger`.
- Роутер с ветками (`type` **1068** «Branching», `ALBATO_BRANCH_ROUTER`) — только последним в ветке.
  1030 «Router» — **другой**, старый инструмент (`ALBATO_ROUTER`, поля `gotoSuccess`/`gotoFailure`):
  веток у него нет, ветку к нему бэк не добавит (`Branches can only be added to a router`). Шаг после роутера 1068 —
  `Only a router can be at the last position in a branch.` Если роутер вставили не в конец,
  бэк сам переносит хвост ветки в новую дочернюю ветку и заводит две ветки «Branch 1», «Branch 2»
  (`Data::_moveStepsToNewRouterBranch`).
- Подключение проверяется: того же приложения, в этом воркспейсе и доступно спейсу —
  иначе `Invalid credentials`.
- Ответ: `{id}`.

## Удаление: `POST /bundle/data/delete/:id`

`Bundle::deleteData($data, true)`: следующие шаги сдвигаются. Удаление **ветвления** (Branching) удаляет его
дочерние ветки; шаги первой непустой ветки переезжают в родительскую ветку на место ветвления,
остальные ветки удаляются вместе с шагами. Восстановления нет.

## Копия шага: `POST /bundle/data/copy/:id`

Только экшен (не триггер, не ветвление). Копия встаёт сразу после оригинала.

## Ветки ветвления Branching: `BranchController`

| Запрос | Тело | Заметки |
|---|---|---|
| `POST /bundle/:bundleId/branches` | `parentDataId` (роутер), `title`, `condition`, `prevBranchId` | ветку можно добавить только к роутеру; `prevBranchId` — после какой ветки встать |
| `PUT /bundle/:bundleId/branches/:id` | `title`, `condition` | |
| `DELETE /bundle/:bundleId/branches/:id` | — | главную ветку удалить нельзя; шаги ветки удаляются |
| `COPY /bundle/:bundleId/branches/:id` | `title`, `condition` | нестандартный глагол |

Права — `BUNDLE_EDIT`. Ветки читаются через `GET /bundle?expand=mainBranch.childBranches`.

## Условие ветки (формат фильтра, `common/models/trigger/Filter.php`)

```json
{ "type": "group", "op": 1, "fields": [
  { "type": "cond", "field": "{1324146}:email", "cond": 11, "value": "" },
  { "type": "group", "op": 0, "fields": [ … ] }
] }
```

- `type: "group"` в корне **обязателен**: без него `Filter::_validateFilterGroup` отвечает
  `Invalid field value "condition"` (проверено живьём). Исполнитель (`Filter::check`) читает тот же
  объект `{op, fields}`.
- `op`: 0 — ИЛИ, 1 — И (у корня и у `group`).
- `cond` (`ConditionOperator`): 1 равно, 2 не равно, 3 содержит, 4 не содержит, 5 начинается с,
  6 больше, 7 больше или равно, 8 меньше, 9 меньше или равно, 10 пусто, 11 не пусто,
  12 входит в, 13 не входит в.
- `field` у **ветки** — ключ `{<шаг>}:<поле>` (`BaseFilterTrait::_isStepKey/_splitKey`), **не** тег
  `{%<шаг>:<поле>%}`: тег бэк принимает при сохранении, но при запуске не узнаёт — условие молча
  не срабатывает. Поля строковых секций (`шаг:секция:поле`) `_splitKey`
  не разбирает.
- `field` у **фильтра триггера** (`data2`) — голое имя поля: `Trigger::filterData` проверяет сырую
  запись триггера по ключу `$item[field]`.
- MCP принимает в `field` тег, ключ или имя и переводит в нужный вид (`buildCondition`, `target`).
- `value` может содержать теги `{%<шаг>:<поле>%}` (`TransformHelper::transformValue`). Поле-список —
  ключ элемента (`NEW`), не название.
- Пустое условие — `[]` (ветка «иначе»).

## Правка шага: `PUT /bundle/data/:id` (`DataController::actionEdit`)

Только у **остановленной** связки (статус 0) — иначе `You can not edit a step in a running bundle`.
Ключи тела обрабатываются по алфавиту (`ksort`).

| Ключ | Триггер | Экшен |
|---|---|---|
| `data` | `{имя_поля: значение}` — **сливается** с текущими (`TriggerAction::setSourceData`: пишется только переданное); очистить — `""` | то же |
| `data2` | фильтр — формат условия ниже (`Filter`) | поля поиска дублей `{имя_поля: true}` |
| `data3` | поля ответа триггера | что записать в найденный дубль, `{имя_поля: значение}` |
| `dupAction` | — | 1 не искать, 2 нашёлся — ничего не делать, 3 обновить или создать, 4 только обновить (`Action::DUP_ACTION_*`); для 2–4 нужно хотя бы одно поле поиска со значением (`DupSearchValidator`) |
| `credentialId`, `isActive`, `title`, `errorHandlingType`, `errorGoToStepDataId`, `activeSampleId` | | |

Значения полей — строки; теги `{%<шаг>:<поле>%}`, у строковых секций `{%<шаг>:<секция>:<поле>%}`, системные
`{%_year_%}` и т. п. Поля визарда — `__cw__<имя>`, их пишет визард (`/bundle/credentials-wizard/save`), не `data`.
Поле-список: варианты в `data: [{key, label}]` (пусто — динамический, `GET /bundle/data/var-enum-items/:id?varName=`),
`dataReplace: false` — можно свой текст, `keyAppendComma` — мультивыбор через запятую.

Поиск дублей настраивается только у экшенов с `isDupActionApplicable`; экшены «создать или обновить»
решают сами. Текущие настройки — `triggerAction.dupSearch` / `dupData` и `dupAction` шага.

## Списки и кастом-поля («+» у поля)

| Запрос | Тело | Заметки |
|---|---|---|
| `POST /bundle/data/create-var-enum-item/:id` | `varName`, `rowSectionName`, `item: {…}` | поля `item` — `creator.variables` у поля; ответ `result`: 0 не создано, 1 создано, но список не обновился, 2 создано |
| `POST /bundle/data/update-var-enum/:id` | `varName` | если у поля `canBeUpdated` |
| `POST /bundle/data/create-custom-field/:id` | `name` (набор), `item: {…}` | наборы — `expand=triggerAction.customVariablesSets`: `{name, title, variables, creator}` |
| `POST /bundle/data/update-custom-vars/:id` | `name` | перечитать набор у приложения |
