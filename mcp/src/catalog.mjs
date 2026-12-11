/**
 * Справочники каталога с кэшем на клиента: названия приложений (partnerId → title) и
 * триггеров/экшенов (triggerActionId → name). Связка и шаги отдают только id — без
 * названий модель не поймёт, что за связка перед ней.
 *
 * Добираются пачкой по фильтру {in: [...]}, только недостающие; инструменты (фильтр,
 * ветвление…) — из /instruments: у них partnerId 1, в /partners/trigger-actions/info их нет.
 */

const BATCH = 50;

export const createCatalog = (client) => {
    const partners = new Map();
    const triggerActions = new Map();
    let instruments = null;
    let instrumentsError = null;   // последний сбой /instruments: пустой Map из-за него — не «инструментов нет»

    const fill = async (ids, cache, path, idKey, fields, pick) => {
        const missing = [...new Set(ids.filter((id) => id !== null && id !== undefined).map(Number))]
            .filter((id) => !cache.has(id));

        for (let i = 0; i < missing.length; i += BATCH)
        {
            const chunk = missing.slice(i, i + BATCH);
            const res = await client.call({
                verb: 'GET',
                path,
                query: { filter: { [idKey]: { in: chunk } }, fields, 'per-page': BATCH },
            });
            if (!res.ok) continue;
            for (const item of res.data ?? []) cache.set(Number(item[idKey]), pick(item));
        }
    };

    const loadInstruments = async () => {
        if (instruments) return instruments;
        const res = await client.callAll({ verb: 'GET', path: '/instruments' });
        if (!res.ok)
        {
            instrumentsError = `${res.status ? `HTTP ${res.status}` : 'нет ответа'}: ${res.errors?.join('; ') || 'без текста'}`;
            return new Map();
        }
        instrumentsError = null;
        instruments = new Map((res.data ?? []).map((i) => [Number(i.id), i]));
        return instruments;
    };

    return {
        /** Подтянуть названия разом: partnerIds и triggerActionIds. */
        async warm({ partnerIds = [], triggerActionIds = [] })
        {
            const tools = await loadInstruments();
            const plain = triggerActionIds.filter((id) => !tools.has(Number(id)));

            await Promise.all([
                fill(partnerIds, partners, '/partners/info', 'partnerId', 'partnerId,title,shortName',
                    (p) => ({ title: p.title ?? null, alias: p.shortName ?? null })),
                fill(plain, triggerActions, '/partners/trigger-actions/info', 'triggerActionId',
                    'triggerActionId,name,isAction,partnerId,hasCredentialWizard,canBeTested',
                    (t) => ({ name: t.name ?? null, isAction: Boolean(t.isAction), partnerId: t.partnerId ?? null,
                        wizard: Boolean(t.hasCredentialWizard), canBeTested: Boolean(t.canBeTested) })),
            ]);
        },

        partner: (id) => partners.get(Number(id)) ?? null,

        /** Название триггера/экшена; инструмент помечен instrument: true. */
        triggerAction(id)
        {
            const tool = instruments?.get(Number(id));
            if (tool) return { name: tool.label ?? null, isAction: true, instrument: true };
            return triggerActions.get(Number(id)) ?? null;
        },

        instruments: loadInstruments,

        /** Почему список инструментов не загрузился (null — загрузился или ещё не запрашивали). */
        instrumentsError: () => instrumentsError,
    };
};

/**
 * Неоднозначный выбор приложения: search_catalog нашёл несколько похожих (два «Telegram»),
 * и выбирать должен человек. Варианты запоминаются на сессию; create_steps не создаёт шаг
 * такого приложения, пока его appId не пришёл в chosenApps — подсказки в ответе модель
 * пропускает, а отказ сервера — нет.
 */
export const createAppChoices = (state) => {
    const store = state ? (state.appChoices ??= new Map()) : new Map();

    return {
        /** Варианты из одной выдачи; уже выбранное человеком не сбрасывается. */
        offer(alternatives)
        {
            for (const alt of alternatives)
            {
                const id = Number(alt.appId);
                const prev = store.get(id);
                store.set(id, { alternatives, chosen: prev?.chosen ?? false });
            }
        },

        choose: (appIds = []) => { for (const id of appIds) { const e = store.get(Number(id)); if (e) e.chosen = true; } },

        /** null — можно; иначе варианты, из которых человек ещё не выбрал. */
        pending: (appId) => {
            const e = store.get(Number(appId));
            return e && !e.chosen ? e.alternatives : null;
        },
    };
};
