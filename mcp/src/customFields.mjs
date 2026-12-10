/**
 * Статические кастом-поля шага — поля, которые человек заводит в шаге сам («+ Добавить поле»):
 * входы и выходы кода (fieldsIn, fieldsOut), параметры, заголовки и поля ответа кастомного запроса
 * (requestParameters, requestHeaders, responseParameters), поля разбора JSON (fields), колонки
 * строковых секций и т. п. Их НЕ путать с динамическими кастом-полями — полями из API приложения
 * (customFieldsSetName / customVariablesSets): те человек не заводит, это обычные поля маппинга.
 *
 * Как устроено (бэк common/models/customField, фронт src/components/custom-fields/utils.ts):
 *   - группы объявляет экшен: triggerAction.customFieldGroups [{name, label, isEditable}], у строковой
 *     секции — rowSection.customFieldGroups. isEditable: false — поля группы без значения (поля ответа,
 *     выходы): их только объявляют;
 *   - поле — {name, code, valueType, formatCfg, children}; name — подпись (ключ параметра, путь
 *     в ответе, имя переменной в коде); code — ключ cf__… (переменная шага: тег {%шаг:cf__…%},
 *     значение — data[cf__…]);
 *   - в ответе API статическое поле — переменная с isCustomized и field {…, group}; поле-массив объектов
 *     (valueType 99) — строковая секция с isCustomized и field, её дочерние поля — переменные секции;
 *     поля групп строковой секции — переменные этой секции;
 *   - запись — PUT /bundle/data/:id {customFields: {v: {группа: [поля]}, rs: {секция: {v: {группа: [поля]}}}},
 *     data: {cf__…: значение}}. customFields заменяется ЦЕЛИКОМ (v и rs) — шлём всё, и нетронутое.
 *     Новый формат бэк узнаёт, только если есть и v, и rs;
 *   - ключ cf__ даёт клиент (бэк его не генерирует), правило фронта: cf__ + md5("<группа>_<имя>"),
 *     в строковой секции — md5("<секция>_<группа>_<имя>"); дочерние поля массива — по той же группе.
 *     md5 фронта считает по charCodeAt, а не по UTF-8: для не-ASCII имён это не стандартный md5 —
 *     здесь повторён побайтно так же.
 *
 * Шаги с кодом (JavaScript 223004, старый 223002; Python 305000): код в data.code, входы — fieldsIn,
 * выходы — fieldsOut; входы и выходы — переменные кода с их именами.
 */

export const CODE_STEP = { 223002: 'javascript', 223004: 'javascript', 305000: 'python' };
/** У старого JS (223002) групп кастом-полей нет. */
const LEGACY_CODE = 223002;

/** Типы значений (common/models/builder/ValueType): имя ↔ код. */
export const VALUE_TYPE = {
    string: 1, int: 2, decimal: 3, datetime: 5, phone: 6, file: 7, date: 8, boolean: 9,
    arrayOfObjects: 99, stringArray: 101, intArray: 102, decimalArray: 103, booleanArray: 109,
};
const OBJECTS = 99;
const TYPE_NAME = Object.fromEntries(Object.entries(VALUE_TYPE).map(([k, v]) => [v, k]));
TYPE_NAME[4] = 'boolean';

const IDENT = { javascript: /^[A-Za-z_$][\w$]*$/, python: /^[A-Za-z_]\w*$/ };
const RESERVED = {
    javascript: new Set(['break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else',
        'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null',
        'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'await']),
    python: new Set(['False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def',
        'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
        'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield']),
};

/** Белый список модулей песочницы Python (справка Albato «Запуск Python кода»); других нет. */
export const PYTHON_MODULES = new Set(['string', 're', 'math', 'cmath', 'statistics', 'random', 'datetime', 'calendar', 'collections',
    'functools', 'itertools', 'operator', 'heapq', 'bisect', 'array', 'copy', 'json', 'numpy', 'csv', 'base64', 'binascii', 'hashlib',
    'hmac', 'pprint', 'textwrap', 'uuid', 'typing', 'dataclasses', 'traceback', 'decimal', 'fractions']);
const PYTHON_NETWORK = new Set(['requests', 'urllib', 'urllib3', 'socket', 'http', 'httpx', 'aiohttp']);

/** Алиасы групп шага с кодом в update_steps. */
export const CODE_ALIASES = { inputs: 'fieldsIn', outputs: 'fieldsOut' };
/** Ключи правки update_steps, которые ведёт этот модуль. */
export const CUSTOM_EDIT_KEYS = ['code', 'inputs', 'outputs', 'staticCustomFields', 'staticCustomFieldsInSections'];

export const languageOf = (step) => CODE_STEP[Number(step?.triggerActionId)] ?? null;
const typeName = (code) => TYPE_NAME[Number(code)] ?? `код ${code}`;

/** Статическое кастом-поле (переменная или секция-массив): isCustomized и field с группой. */
export const isStaticField = (v) => Boolean(v?.field?.group) && v.isCustomized !== false;

/* ---------- md5 как во фронте (src/utils/crypto.ts): блоки из charCodeAt, не UTF-8 ---------- */

const add = (x, y) => { const l = (x & 0xffff) + (y & 0xffff); return (((x >> 16) + (y >> 16) + (l >> 16)) << 16) | (l & 0xffff); };
const rol = (n, c) => (n << c) | (n >>> (32 - c));
const cmn = (q, a, b, x, s, t) => add(rol(add(add(a, q), add(x, t)), s), b);
const ff = (a, b, c, d, x, s, t) => cmn((b & c) | (~b & d), a, b, x, s, t);
const gg = (a, b, c, d, x, s, t) => cmn((b & d) | (c & ~d), a, b, x, s, t);
const hh = (a, b, c, d, x, s, t) => cmn(b ^ c ^ d, a, b, x, s, t);
const ii = (a, b, c, d, x, s, t) => cmn(c ^ (b | ~d), a, b, x, s, t);
const hex = (n) => { let s = ''; for (let j = 0; j <= 3; j++) s += '0123456789abcdef'.charAt((n >> (j * 8 + 4)) & 0x0f) + '0123456789abcdef'.charAt((n >> (j * 8)) & 0x0f); return s; };

export const frontMd5 = (input) => {
    const str = `${input}`;
    const nblk = ((str.length + 8) >> 6) + 1;
    const x = new Array(nblk * 16).fill(0);
    let i;
    for (i = 0; i < str.length; i++) x[i >> 2] |= str.charCodeAt(i) << ((i % 4) * 8);
    x[i >> 2] |= 0x80 << ((i % 4) * 8);
    x[nblk * 16 - 2] = str.length * 8;

    let a = 1732584193; let b = -271733879; let c = -1732584194; let d = 271733878;
    for (i = 0; i < x.length; i += 16)
    {
        const [oa, ob, oc, od] = [a, b, c, d];
        a = ff(a, b, c, d, x[i], 7, -680876936); d = ff(d, a, b, c, x[i + 1], 12, -389564586); c = ff(c, d, a, b, x[i + 2], 17, 606105819); b = ff(b, c, d, a, x[i + 3], 22, -1044525330);
        a = ff(a, b, c, d, x[i + 4], 7, -176418897); d = ff(d, a, b, c, x[i + 5], 12, 1200080426); c = ff(c, d, a, b, x[i + 6], 17, -1473231341); b = ff(b, c, d, a, x[i + 7], 22, -45705983);
        a = ff(a, b, c, d, x[i + 8], 7, 1770035416); d = ff(d, a, b, c, x[i + 9], 12, -1958414417); c = ff(c, d, a, b, x[i + 10], 17, -42063); b = ff(b, c, d, a, x[i + 11], 22, -1990404162);
        a = ff(a, b, c, d, x[i + 12], 7, 1804603682); d = ff(d, a, b, c, x[i + 13], 12, -40341101); c = ff(c, d, a, b, x[i + 14], 17, -1502002290); b = ff(b, c, d, a, x[i + 15], 22, 1236535329);
        a = gg(a, b, c, d, x[i + 1], 5, -165796510); d = gg(d, a, b, c, x[i + 6], 9, -1069501632); c = gg(c, d, a, b, x[i + 11], 14, 643717713); b = gg(b, c, d, a, x[i], 20, -373897302);
        a = gg(a, b, c, d, x[i + 5], 5, -701558691); d = gg(d, a, b, c, x[i + 10], 9, 38016083); c = gg(c, d, a, b, x[i + 15], 14, -660478335); b = gg(b, c, d, a, x[i + 4], 20, -405537848);
        a = gg(a, b, c, d, x[i + 9], 5, 568446438); d = gg(d, a, b, c, x[i + 14], 9, -1019803690); c = gg(c, d, a, b, x[i + 3], 14, -187363961); b = gg(b, c, d, a, x[i + 8], 20, 1163531501);
        a = gg(a, b, c, d, x[i + 13], 5, -1444681467); d = gg(d, a, b, c, x[i + 2], 9, -51403784); c = gg(c, d, a, b, x[i + 7], 14, 1735328473); b = gg(b, c, d, a, x[i + 12], 20, -1926607734);
        a = hh(a, b, c, d, x[i + 5], 4, -378558); d = hh(d, a, b, c, x[i + 8], 11, -2022574463); c = hh(c, d, a, b, x[i + 11], 16, 1839030562); b = hh(b, c, d, a, x[i + 14], 23, -35309556);
        a = hh(a, b, c, d, x[i + 1], 4, -1530992060); d = hh(d, a, b, c, x[i + 4], 11, 1272893353); c = hh(c, d, a, b, x[i + 7], 16, -155497632); b = hh(b, c, d, a, x[i + 10], 23, -1094730640);
        a = hh(a, b, c, d, x[i + 13], 4, 681279174); d = hh(d, a, b, c, x[i], 11, -358537222); c = hh(c, d, a, b, x[i + 3], 16, -722521979); b = hh(b, c, d, a, x[i + 6], 23, 76029189);
        a = hh(a, b, c, d, x[i + 9], 4, -640364487); d = hh(d, a, b, c, x[i + 12], 11, -421815835); c = hh(c, d, a, b, x[i + 15], 16, 530742520); b = hh(b, c, d, a, x[i + 2], 23, -995338651);
        a = ii(a, b, c, d, x[i], 6, -198630844); d = ii(d, a, b, c, x[i + 7], 10, 1126891415); c = ii(c, d, a, b, x[i + 14], 15, -1416354905); b = ii(b, c, d, a, x[i + 5], 21, -57434055);
        a = ii(a, b, c, d, x[i + 12], 6, 1700485571); d = ii(d, a, b, c, x[i + 3], 10, -1894986606); c = ii(c, d, a, b, x[i + 10], 15, -1051523); b = ii(b, c, d, a, x[i + 1], 21, -2054922799);
        a = ii(a, b, c, d, x[i + 8], 6, 1873313359); d = ii(d, a, b, c, x[i + 15], 10, -30611744); c = ii(c, d, a, b, x[i + 6], 15, -1560198380); b = ii(b, c, d, a, x[i + 13], 21, 1309151649);
        a = ii(a, b, c, d, x[i + 4], 6, -145523070); d = ii(d, a, b, c, x[i + 11], 10, -1120210379); c = ii(c, d, a, b, x[i + 2], 15, 718787259); b = ii(b, c, d, a, x[i + 9], 21, -343485551);
        a = add(a, oa); b = add(b, ob); c = add(c, oc); d = add(d, od);
    }
    return hex(a) + hex(b) + hex(c) + hex(d);
};

/** Ключ нового поля по правилу фронта (getFieldName). */
export const fieldKey = (name, group, section = null) => `cf__${frontMd5(`${section ? `${section}_${group}` : group}_${name}`)}`;

/* ---------- Чтение ---------- */

const rowSectionsOf = (step) => (Array.isArray(step.triggerAction?.rowSections) ? step.triggerAction.rowSections : []);

const scalarOf = (v) => ({
    name: v.field.name ?? v.label,
    key: v.field.code ?? v.name,
    valueType: Number(v.field.valueType ?? v.type ?? 1),
    formatCfg: v.field.formatCfg ?? {},
    value: v.value ?? null,
    children: [],
});

const declaredGroups = (list) => (Array.isArray(list) ? list : [])
    .map((g) => ({ name: g.name, label: g.label ?? g.name, mappable: g.isEditable !== false }));

/**
 * Модель статических кастом-полей шага:
 * {groups: [{name, label, mappable, fields}], sections: [{name, label, groups: [...]}]}.
 * Поле: {name, key, valueType, formatCfg, value, children: [поля]}.
 */
export const staticModel = (step) => {
    const ta = step.triggerAction ?? {};
    const groups = new Map(declaredGroups(ta.customFieldGroups).map((g) => [g.name, { ...g, fields: [] }]));
    const ensure = (map, name) => { if (!map.has(name)) map.set(name, { name, label: name, mappable: true, fields: [] }); return map.get(name); };

    for (const v of (ta.variables ?? []).filter(isStaticField)) ensure(groups, v.field.group).fields.push(scalarOf(v));

    const sections = [];
    for (const s of rowSectionsOf(step))
    {
        if (isStaticField(s))
        {
            // Поле-массив объектов: секция с field, дочерние поля — её статические переменные.
            const childrenByKey = new Map((s.variables ?? []).filter(isStaticField).map((v) => [v.field.code ?? v.name, scalarOf(v)]));
            const declared = Array.isArray(s.field.children) ? s.field.children : [];
            const children = declared.length
                ? declared.map((c) => ({ name: c.name, key: c.code, valueType: Number(c.valueType ?? 1), formatCfg: c.formatCfg ?? {}, value: childrenByKey.get(c.code)?.value ?? null, children: [] }))
                : [...childrenByKey.values()];
            ensure(groups, s.field.group).fields.push({
                name: s.field.name ?? s.label, key: s.field.code ?? s.name, valueType: OBJECTS,
                formatCfg: s.field.formatCfg ?? {}, value: null, children,
            });
        }
        else if (Array.isArray(s.customFieldGroups) && s.customFieldGroups.length)
        {
            const inner = new Map(declaredGroups(s.customFieldGroups).map((g) => [g.name, { ...g, fields: [] }]));
            for (const v of (s.variables ?? []).filter(isStaticField)) if (inner.has(v.field.group)) inner.get(v.field.group).fields.push(scalarOf(v));
            sections.push({ name: s.name, label: s.label ?? s.name, groups: [...inner.values()] });
        }
    }

    return { groups: [...groups.values()], sections };
};

/** Ключи статических полей шага (для исключения из общего списка полей). */
const staticVariableNames = (step) => new Set((step.triggerAction?.variables ?? []).filter(isStaticField).map((v) => v.name));

const fieldView = (stepId, f, mappable, prefix = '') => ({
    name: f.name,
    type: typeName(f.valueType),
    key: f.key,
    ...(f.valueType !== OBJECTS && mappable && f.value !== null && f.value !== '' ? { value: f.value } : {}),
    ...(f.valueType !== OBJECTS && !mappable ? { tag: `{%${stepId}:${prefix}${f.key}%}` } : {}),
    ...(f.valueType === OBJECTS ? { children: f.children.map((c) => fieldView(stepId, c, mappable, `${f.key}:`)) } : {}),
});

const groupsView = (stepId, groups, prefix = '') => Object.fromEntries(groups.map((g) => [g.name, {
    label: g.label, mappable: g.mappable, fields: g.fields.map((f) => fieldView(stepId, f, g.mappable, prefix)),
}]));

/**
 * Для get_steps. Шаг с кодом → {codeStep}; шаг со статическими кастом-полями → {staticCustomFields,
 * staticCustomFieldsInSections?}; иначе null. hide — имена переменных, которые убрать из общих полей.
 */
export const customFieldsView = (step) => {
    const language = languageOf(step);
    const model = staticModel(step);
    const hide = staticVariableNames(step);

    if (language)
    {
        const code = typeof step.data?.code === 'string' ? step.data.code : '';
        const group = (name) => model.groups.find((g) => g.name === name)?.fields ?? [];
        const inputs = group('fieldsIn').map((f) => fieldView(step.id, f, true));
        const outputs = group('fieldsOut').map((f) => fieldView(step.id, f, false));
        const unassigned = outputs.filter((o) => !assigns(language, code, o.name)).map((o) => o.name);
        return {
            hide,
            view: {
                codeStep: {
                    language, code, inputs, outputs,
                    ...(unassigned.length ? { outputsNotAssigned: unassigned } : {}),
                    ...(Number(step.triggerActionId) === LEGACY_CODE ? { legacy: 'старый шаг JavaScript: код читается, входы и выходы этим сервером не правятся' } : {}),
                    how: 'входы и выходы — статические кастом-поля fieldsIn/fieldsOut; правка — update_steps {code, inputs, outputs}; правила — describe {topic: "code"}',
                },
            },
        };
    }

    if (!model.groups.length && !model.sections.length) return null;
    return {
        hide,
        view: {
            ...(model.groups.length ? { staticCustomFields: groupsView(step.id, model.groups) } : {}),
            ...(model.sections.length
                ? { staticCustomFieldsInSections: Object.fromEntries(model.sections.map((s) => [s.name, { label: s.label, groups: groupsView(step.id, s.groups, `${s.name}:`) }])) }
                : {}),
            staticCustomFieldsHow: 'поля, которые человек заводит в шаге сам (не динамические из API приложения); правка — update_steps {staticCustomFields: {группа: [...]}, staticCustomFieldsInSections: {секция: {группа: [...]}}}; describe {topic: "customFields"}',
        },
    };
};

/** Присваивается ли переменная в коде (грубо, по тексту). */
export const assigns = (language, code, name) => {
    const n = name.replace(/[$]/g, '\\$');
    if (language === 'python')
    {
        return new RegExp(`(^|\\n)[ \\t]*[\\w, ]*\\b${n}\\b[\\w, ]*(:[^=\\n]*)?=(?!=)`).test(code) ||
            new RegExp(`(^|\\n)[ \\t]*(global[ \\t]+[^\\n]*\\b${n}\\b|(for|with)\\b[^\\n]*\\b${n}\\b)`).test(code);
    }
    return new RegExp(`(^|[^\\w$.])${n}\\s*([-+*/%&|^]|\\*\\*|<<|>>>?|\\?\\?|&&|\\|\\|)?=(?![=>])`).test(code) ||
        new RegExp(`\\b(let|const|var|function)\\s+${n}\\b`).test(code) ||
        new RegExp(`\\b(let|const|var)\\s*[{[][^;]*\\b${n}\\b[^;]*[}\\]]\\s*=`).test(code);
};

/* ---------- Правка ---------- */

const toPayload = (f) => ({
    name: f.name, code: f.key, valueType: f.valueType, formatCfg: f.formatCfg ?? {},
    children: f.valueType === OBJECTS ? f.children.map(toPayload) : [],
});

const groupsPayload = (groups) => Object.fromEntries(groups.map((g) => [g.name, g.fields.map(toPayload)]));
const payloadOf = (model) => ({
    v: groupsPayload(model.groups),
    rs: Object.fromEntries(model.sections.map((s) => [s.name, { v: groupsPayload(s.groups) }])),
});
const allValues = (model) => {
    const out = new Map();
    const walk = (f) => { if (f.valueType !== OBJECTS) out.set(f.key, f.value ?? ''); f.children.forEach(walk); };
    for (const g of model.groups) g.fields.forEach(walk);
    for (const s of model.sections) for (const g of s.groups) g.fields.forEach(walk);
    return out;
};
const allKeys = (model) => new Set(allValues(model).keys());

/**
 * Правка кода и статических кастом-полей шага.
 * edit: {code?, inputs?, outputs?, staticCustomFields?: {группа: [поля]}, staticCustomFieldsInSections?: {секция: {группа: [поля]}}}.
 * Список группы — ПОЛНЫЙ желаемый: [{name, type?, from?, value?, children?}] (или имя строкой); не названное удаляется.
 * from — прежнее имя: ключ cf__ и ссылки сохраняются. value — только у групп со значением (mappable).
 * resolve(raw, fakeVariable, what) → значение или null (ошибка записана). usage(key) → [id шагов со ссылкой].
 * Возвращает {body, before, changes} или null (ошибки — в errors).
 */
export const planCustomEdit = async (step, edit, { where, errors, warnings, resolve, usage }) => {
    const language = languageOf(step);
    const startErrors = errors.length;
    const model = staticModel(step);
    const sectionsByName = new Map(model.sections.map((s) => [s.name, s]));

    /** Что правим: [{section|null, group, list, what}]. */
    const targets = [];
    for (const [alias, group] of Object.entries(CODE_ALIASES))
    {
        if (edit[alias] === undefined) continue;
        if (!language) { errors.push(`${where}: ${alias} — только у шагов JavaScript и Python; у других шагов — staticCustomFields {группа: [...]}`); continue; }
        targets.push({ section: null, group, list: edit[alias], what: alias });
    }
    const isMap = (x) => x && typeof x === 'object' && !Array.isArray(x);
    if (edit.staticCustomFields !== undefined)
    {
        if (!isMap(edit.staticCustomFields)) errors.push(`${where}: staticCustomFields — {группа: [поля]}`);
        else for (const [group, list] of Object.entries(edit.staticCustomFields)) targets.push({ section: null, group, list, what: `staticCustomFields.${group}` });
    }
    if (edit.staticCustomFieldsInSections !== undefined)
    {
        if (!isMap(edit.staticCustomFieldsInSections)) errors.push(`${where}: staticCustomFieldsInSections — {секция: {группа: [поля]}}`);
        else for (const [section, groups] of Object.entries(edit.staticCustomFieldsInSections))
        {
            if (!isMap(groups)) { errors.push(`${where}: staticCustomFieldsInSections.${section} — {группа: [поля]}`); continue; }
            for (const [group, list] of Object.entries(groups)) targets.push({ section, group, list, what: `staticCustomFieldsInSections.${section}.${group}` });
        }
    }
    if (edit.code !== undefined && !language) errors.push(`${where}: code — только у шагов JavaScript и Python`);
    const seenTargets = new Set();
    for (const t of targets)
    {
        const id = `${t.section ?? ''}/${t.group}`;
        if (seenTargets.has(id)) errors.push(`${where}: группа ${t.group}${t.section ? ` секции ${t.section}` : ''} задана дважды`);
        seenTargets.add(id);
    }
    if (errors.length > startErrors) return null;

    if (targets.length && Number(step.triggerActionId) === LEGACY_CODE)
    {
        errors.push(`${where}: старый шаг JavaScript (223002) — входы и выходы не правятся; пересоздай шаг экшеном 223004`);
        return null;
    }

    const currentCode = typeof step.data?.code === 'string' ? step.data.code : '';
    const changes = [];
    const valueData = {};
    const oldValues = allValues(model);
    // Ключи, занятые полями, которые останутся (нетронутые группы) — новые ключи не должны с ними совпасть.
    const taken = new Set(allKeys(model));
    const next = structuredClone(model);

    if (edit.code !== undefined)
    {
        if (typeof edit.code !== 'string') errors.push(`${where}: code — строка`);
        else if (edit.code !== currentCode) changes.push({ code: `${currentCode.length} → ${edit.code.length} симв.` });
    }
    const code = typeof edit.code === 'string' ? edit.code : currentCode;

    const removedKeys = [];
    /** Переименованные поля: прежний ключ → новый. */
    const renamed = new Map();

    /** Новый ключ по правилу фронта; занят — ошибка (фронт в этом случае тоже столкнулся бы). */
    const keyFor = (name, group, section, at, own) => {
        const key = fieldKey(name, group, section);
        if (taken.has(key) && !own.has(key)) { errors.push(`${at}: ключ ${key} (правило фронта для «${name}») уже занят другим полем шага — выбери другое имя`); return null; }
        taken.add(key);
        return key;
    };

    /** Список полей (уровень группы или дети массива) → новые поля. */
    const buildList = async ({ wanted, existing, group, section, mappable, what, level, own }) => {
        if (!Array.isArray(wanted)) { errors.push(`${where}: ${what} — массив [{name, type, …}], полный список`); return null; }
        const byName = new Map(existing.map((f) => [f.name, f]));
        const seen = new Set();
        const used = new Set();
        const list = [];

        for (const item of wanted)
        {
            const name = typeof item === 'string' ? item : item?.name;
            const at = `${where}, ${what} «${name ?? '?'}»`;
            if (typeof name !== 'string' || !name.trim()) { errors.push(`${at}: нужно name`); continue; }
            if (language && level === 0 && (!IDENT[language].test(name) || RESERVED[language].has(name)))
            {
                errors.push(`${at}: имя — идентификатор ${language === 'python' ? 'Python' : 'JavaScript'} (латиница, цифры, _; не с цифры, не ключевое слово): по нему переменная в коде`);
                continue;
            }
            if (seen.has(name)) { errors.push(`${at}: имя повторяется — бэк хранит поля группы по имени`); continue; }
            seen.add(name);

            const hasFrom = typeof item === 'object' && item.from !== undefined;
            const old = byName.get(hasFrom ? item.from : name);
            if (hasFrom && !old) { errors.push(`${at}: from «${item.from}» — такого поля нет`); continue; }
            if (old && used.has(old.name)) { errors.push(`${at}: поле «${old.name}» уже использовано в списке`); continue; }
            if (old) used.add(old.name);

            const rawType = typeof item === 'object' ? item.type : undefined;
            let valueType = old?.valueType ?? (typeof item === 'object' && Array.isArray(item.children) ? OBJECTS : VALUE_TYPE.string);
            if (rawType !== undefined)
            {
                valueType = typeof rawType === 'number' ? rawType : VALUE_TYPE[rawType];
                if (!TYPE_NAME[valueType] || valueType === 4) { errors.push(`${at}: type — ${Object.keys(VALUE_TYPE).join(', ')}`); continue; }
            }
            if (valueType === OBJECTS && (level > 0 || section || language)) { errors.push(`${at}: массив объектов — только поле верхнего уровня обычного шага`); continue; }
            if (old && (old.valueType === OBJECTS) !== (valueType === OBJECTS)) { errors.push(`${at}: массив объектов и простое поле друг в друга не переводятся — удали и заведи заново`); continue; }

            // Ключ зависит от имени (правило фронта): то же имя — прежний ключ, новое (в т. ч. через from) — новый.
            // Ссылки других шагов на прежний ключ переписывает update_steps (renamed).
            const isRename = Boolean(old) && old.name !== name;
            const key = old && !isRename ? old.key : keyFor(name, group, section, at, own);
            if (!key) continue;
            if (isRename && key !== old.key) renamed.set(old.key, key);

            const field = { name, key, valueType, formatCfg: old && old.valueType === valueType ? old.formatCfg : {}, value: old?.value ?? null, children: [] };

            if (!old) changes.push({ [what]: `+ ${name} (${typeName(valueType)})` });
            else
            {
                if (isRename) changes.push({ [what]: `${old.name} → ${name} (ключ ${old.key} → ${key})` });
                if (old.valueType !== valueType) changes.push({ [what]: `${name}: ${typeName(old.valueType)} → ${typeName(valueType)}` });
            }

            if (valueType === OBJECTS)
            {
                const kids = typeof item === 'object' && item.children !== undefined ? item.children : old?.children.map((c) => ({ name: c.name }));
                if (!Array.isArray(kids) || !kids.length) { errors.push(`${at}: у массива объектов нужны children — поля элемента`); continue; }
                const built = await buildList({ wanted: kids, existing: old?.children ?? [], group, section, mappable, what: `${what}.${name}.children`, level: level + 1, own });
                if (!built) continue;
                field.children = built;
            }
            else if (typeof item === 'object' && item.value !== undefined)
            {
                if (!mappable) { errors.push(`${at}: у группы ${group} значений нет — поля только объявляются (поля ответа, выходы)`); continue; }
                const value = await resolve(item.value, { name, label: name, type: valueType }, 'кастом-поле');
                if (value !== null)
                {
                    valueData[key] = value;
                    if ((old?.value ?? '') !== value) changes.push({ [what]: `${name} = ${value === '' ? '(пусто)' : value}` });
                }
            }
            else if (isRename && mappable && old.value !== null && old.value !== '')
            {
                // Значение лежит под ключом поля: при смене ключа переносим его на новый.
                valueData[key] = old.value;
            }
            list.push(field);
        }

        for (const old of existing.filter((f) => !used.has(f.name)))
        {
            changes.push({ [what]: `− ${old.name}` });
            removedKeys.push({ old, what, section });
        }
        return list;
    };

    for (const t of targets)
    {
        const groups = t.section ? sectionsByName.get(t.section)?.groups : model.groups;
        if (!groups)
        {
            errors.push(`${where}: у шага нет строковой секции с кастом-полями «${t.section}». Есть: ${[...sectionsByName.keys()].join(', ') || 'нет'}`);
            continue;
        }
        const meta = groups.find((g) => g.name === t.group);
        if (!meta)
        {
            errors.push(`${where}: ${t.section ? `в секции ${t.section} ` : ''}нет группы статических кастом-полей «${t.group}». Есть: ${groups.map((g) => g.name).join(', ') || 'нет'}`);
            continue;
        }
        // Свои ключи группы можно переиспользовать (переименование туда-обратно, тот же name).
        const own = new Set();
        const collect = (f) => { own.add(f.key); f.children.forEach(collect); };
        meta.fields.forEach(collect);

        const list = await buildList({ wanted: t.list, existing: meta.fields, group: t.group, section: t.section, mappable: meta.mappable, what: t.what, level: 0, own });
        if (!list) continue;
        const target = t.section ? next.sections.find((s) => s.name === t.section).groups : next.groups;
        target.find((g) => g.name === t.group).fields = list;
    }

    // Ключи после правки уникальны: переименованное поле держит старый ключ, и новое поле с прежним
    // именем получило бы по правилу фронта тот же.
    const counts = new Map();
    const count = (f) => { counts.set(f.key, (counts.get(f.key) ?? 0) + 1); f.children.forEach(count); };
    next.groups.forEach((g) => g.fields.forEach(count));
    next.sections.forEach((s) => s.groups.forEach((g) => g.fields.forEach(count)));
    for (const [key, n] of counts) if (n > 1) errors.push(`${where}: ключ ${key} получили ${n} поля (ключ считается по группе и имени) — выбери другое имя`);

    // Удалённые поля, на которые ссылаются другие шаги, — блокер.
    const remaining = allKeys(next);
    for (const { old, what, section } of removedKeys)
    {
        const keys = [];
        const walk = (f, prefix) => { keys.push({ key: f.key, path: prefix }); f.children.forEach((c) => walk(c, `${f.key}:`)); };
        walk(old, section ? `${section}:` : '');
        for (const { key, path } of keys)
        {
            if (remaining.has(key)) continue;
            const refs = usage(key, path);
            if (refs.length) errors.push(`${where}: поле «${old.name}» (${what}) используется в шагах ${refs.join(', ')} — сначала перемапь их (или переименуй через from, тогда ссылки сохранятся)`);
        }
    }

    if (errors.length > startErrors) return null;

    if (language)
    {
        const outputs = (next.groups.find((g) => g.name === 'fieldsOut')?.fields ?? []).map((f) => f.name);
        const missing = outputs.filter((n) => !assigns(language, code, n));
        if (missing.length && (edit.code !== undefined || edit.outputs !== undefined))
        {
            warnings.push(`${where}: в коде не видно присваивания выходов ${missing.join(', ')} — выход берётся из одноимённой переменной` +
                (language === 'python' ? '; в Python неприсвоенный выход роняет шаг' : '; в JavaScript придёт null'));
        }
        if (edit.code !== undefined && !outputs.length) warnings.push(`${where}: у шага нет выходов — результат кода дальше не попадёт`);
        if (edit.code !== undefined && language === 'javascript' && /\bfetch\s*\(|XMLHttpRequest/.test(code)) warnings.push(`${where}: в коде сетевой запрос — в песочнице сеть отключена (fetch не работает)`);
        if (edit.code !== undefined && language === 'javascript' && /\brequire\s*\(|^\s*import\s|\bimport\s*\(/m.test(code))
        {
            warnings.push(`${where}: require/import в песочнице JavaScript недоступны (ванильная Node без модулей) — шаг упадёт; перепиши на встроенном в язык`);
        }
        if (edit.code !== undefined && language === 'python')
        {
            const modules = [...code.matchAll(/^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import|import[ \t]+([\w., \t]+))/gm)]
                .flatMap((m) => (m[1] ? [m[1]] : m[2].split(',').map((x) => x.trim().split(/\s+/)[0])))
                .map((m) => m.split('.')[0]).filter(Boolean);
            const unknown = [...new Set(modules)].filter((m) => !PYTHON_MODULES.has(m));
            if (unknown.some((m) => PYTHON_NETWORK.has(m))) warnings.push(`${where}: ${unknown.filter((m) => PYTHON_NETWORK.has(m)).join(', ')} — сеть в песочнице Python запрещена`);
            const other = unknown.filter((m) => !PYTHON_NETWORK.has(m));
            if (other.length) warnings.push(`${where}: модулей ${other.join(', ')} нет в белом списке песочницы Python — шаг упадёт; обойдись разрешёнными (describe {topic: "code"})`);
        }
        if (edit.code !== undefined && language === 'javascript' && /^return\b/m.test(code)) warnings.push(`${where}: return на верхнем уровне не нужен и сломает код — выход отдаётся присваиванием переменной`);
    }

    const body = {};
    const before = {};
    if (targets.length)
    {
        // Бэк заменяет customFields целиком: v и rs всегда, со всеми группами — и нетронутыми.
        body.customFields = payloadOf(next);
        before.customFields = payloadOf(model);
    }
    if (edit.code !== undefined && edit.code !== currentCode) { body.data = { code: edit.code }; before.data = { code: currentCode }; }
    if (Object.keys(valueData).length)
    {
        body.data = { ...(body.data ?? {}), ...valueData };
        before.data ??= {};
        for (const key of Object.keys(valueData)) if (oldValues.has(key)) before.data[key] = oldValues.get(key);
    }

    return { body, before, changes, renamed };
};

/**
 * Ссылка на поле шага в двух форматах бэка: тег значения {%stepId:[секция:]key[:подполе]%} и ключ поля
 * условия (ветки, фильтры — BaseFilterTrait::_splitKey) {stepId}:[секция:]key[:подполе].
 */
export const refPattern = (stepId, key) =>
    new RegExp(`\\{%${stepId}:([^%{}]*:)?${key}(%\\}|:)|\\{${stepId}\\}:([^\\s"{}%:]*:)?${key}(?![\\w])`);

/** Кто из шагов связки ссылается на поле шага. */
export const referencesTo = (steps, stepId, key) => {
    const tag = refPattern(stepId, key);
    const inValues = (vars) => (vars ?? []).some((v) => typeof v.value === 'string' && tag.test(v.value));
    return steps.filter((s) => Number(s.id) !== Number(stepId))
        .filter((s) => inValues(s.triggerAction?.variables) ||
            (Array.isArray(s.triggerAction?.rowSections) && s.triggerAction.rowSections.some((r) => inValues(r.variables))) ||
            tag.test(JSON.stringify(s.data ?? {})) || tag.test(JSON.stringify(s.triggerAction?.dupData ?? {})))
        .map((s) => Number(s.id));
};

/* ---------- Переименование: ссылки других шагов на прежний ключ → новый ---------- */

const TAG_RE = /\{%(\d+):([^%{}]+)%\}/g;
/** Ключ поля условия: {шаг}:путь (путь — сегменты через двоеточие, без пробелов и скобок). */
const COND_KEY_RE = /\{(\d+)\}:([^\s"{}%]+)/g;

const renamePath = (path, map) => {
    const parts = path.split(':');
    const next = parts.map((p) => map.get(p) ?? p);
    return next.some((p, i) => p !== parts[i]) ? next.join(':') : null;
};

/**
 * Переписать ссылки в строке: renames — Map(stepId → Map(прежний ключ → новый)). В теге {%шаг:a:b%}
 * и в ключе условия {шаг}:a:b заменяется любой сегмент пути — ключ поля, массива или дочернего поля
 * (ключи cf__ уникальны).
 */
export const rewriteTags = (text, renames) => {
    if (typeof text !== 'string') return text;
    const swap = (open, close) => (all, stepId, path) => {
        const map = renames.get(Number(stepId));
        const next = map ? renamePath(path, map) : null;
        return next ? `${open(stepId)}${next}${close}` : all;
    };
    return text
        .replace(TAG_RE, swap((id) => `{%${id}:`, '%}'))
        .replace(COND_KEY_RE, swap((id) => `{${id}}:`, ''));
};

/** Глубоко переписать теги во всех строках значения (объект, массив, строка). */
export const rewriteDeep = (value, renames) => {
    if (typeof value === 'string') return rewriteTags(value, renames);
    if (Array.isArray(value)) return value.map((x) => rewriteDeep(x, renames));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewriteDeep(v, renames)]));
    return value;
};

/**
 * Что переписать в связке после переименований. steps — шаги с triggerAction (rowSections развёрнуты),
 * branches — [{id, title, condition}]. Возвращает:
 *   steps: Map(id → {data?: {переменная: новое}, dataBefore, data3?, data3Before, fields: [{field, before, after}]}),
 *   branches: [{branchId, title, before, after}].
 * Инструменты (partnerId 1) переписываются целиком по data: их поля живут там.
 */
export const planRewires = ({ steps, branches = [], renames }) => {
    const out = new Map();
    if (!renames.size) return { steps: out, branches: [] };

    for (const s of steps)
    {
        const ta = s.triggerAction ?? {};
        const entry = { fields: [] };

        if (Number(s.partnerId) === 1 && s.data && typeof s.data === 'object' && !Array.isArray(s.data))
        {
            const next = rewriteDeep(s.data, renames);
            if (JSON.stringify(next) !== JSON.stringify(s.data))
            {
                entry.data = next;
                entry.dataBefore = s.data;
                for (const [k, v] of Object.entries(s.data)) if (JSON.stringify(next[k]) !== JSON.stringify(v)) entry.fields.push({ field: k, before: v, after: next[k] });
            }
        }
        else
        {
            const vars = [...(ta.variables ?? []), ...(Array.isArray(ta.rowSections) ? ta.rowSections.flatMap((r) => r.variables ?? []) : [])];
            for (const v of vars)
            {
                if (typeof v.value !== 'string') continue;
                const next = rewriteTags(v.value, renames);
                if (next === v.value) continue;
                entry.data ??= {};
                entry.dataBefore ??= {};
                entry.data[v.name] = next;
                entry.dataBefore[v.name] = v.value;
                entry.fields.push({ field: v.name, before: v.value, after: next });
            }
        }

        const dup = ta.dupData && typeof ta.dupData === 'object' && !Array.isArray(ta.dupData) ? ta.dupData : null;
        if (dup)
        {
            const next = rewriteDeep(dup, renames);
            if (JSON.stringify(next) !== JSON.stringify(dup))
            {
                entry.data3 = next;
                entry.data3Before = dup;
                entry.fields.push({ field: 'duplicateUpdate', before: dup, after: next });
            }
        }

        if (entry.fields.length) out.set(Number(s.id), entry);
    }

    const branchEdits = [];
    for (const b of branches)
    {
        if (!b.condition || (Array.isArray(b.condition) && !b.condition.length)) continue;
        const next = rewriteDeep(b.condition, renames);
        if (JSON.stringify(next) !== JSON.stringify(b.condition)) branchEdits.push({ branchId: Number(b.id), title: b.title, before: b.condition, after: next });
    }

    return { steps: out, branches: branchEdits };
};
