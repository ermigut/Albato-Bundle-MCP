/**
 * Ресурсы MCP: справка, которую хост может подтянуть в контекст сам, без вызова тула. Те же тексты,
 * что у describe — один источник, чтобы они не разъехались.
 */

import { TOPICS, describeTopic } from './describe.mjs';

export const STATUSES_URI = 'albato://docs/statuses';

const json = (value) => JSON.stringify(value, null, 2);

const TITLES = {
    statuses: 'Справочник статусов',
    tags: 'Теги полей: ссылки на данные предыдущих шагов',
    spaces: 'Воркспейсы и спейсы',
    logs: 'Журнал: статусы, период, порядок разбора',
    actions: 'Управление связками: действия, расписание, режим запуска',
    build: 'Сборка: позиции шагов, ветвление Branching, ветки, условия',
    mapping: 'Маппинг полей: форматы значений и проверки',
    connections: 'Подключения: ссылка, визард',
    testing: 'Тесты: пошагово, сэмплы, прогон связки',
    errors: 'Обработка ошибок шага и частые причины',
    limits: 'Лимиты тулов и обрезка ответов',
};

/** Каждая тема describe — ресурсом; плюс step-data-format и error-handling. */
export const RESOURCES = [
    ...TOPICS.map((topic) => ({
        uri: `albato://docs/${topic}`,
        name: TITLES[topic] ?? topic,
        description: `Тема describe «${topic}»`,
        mimeType: 'application/json',
        read: () => json(describeTopic(topic)),
    })),
    {
        uri: 'albato://docs/step-data-format',
        name: 'Формат шага: структура и значения полей',
        description: 'Темы build и mapping вместе',
        mimeType: 'application/json',
        read: () => json({ build: describeTopic('build'), mapping: describeTopic('mapping'), tags: describeTopic('tags') }),
    },
    {
        uri: 'albato://docs/error-handling',
        name: 'Обработка ошибок',
        description: 'Тема errors',
        mimeType: 'application/json',
        read: () => json(describeTopic('errors')),
    },
];
