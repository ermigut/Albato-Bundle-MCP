/**
 * Ссылки в кабинет Albato — чтобы человек кликом попадал из чата в связку или раздел.
 *
 * Стенд выбирается по адресу API: .com — albato.com/app/…, остальное (ru и песочница) — new.albato.ru/….
 * Воркспейс и спейс в ссылке не нужны: кабинет берёт их из сессии человека.
 *
 * withBundleLinks дописывает url связкам в ответе тула одним проходом, а не в каждом туле:
 *  - объект с bundleId и названием (title / bundleTitle) — строки отчётов, топы;
 *  - объект {id, title} под ключом bundle или в списке bundles;
 *  - корень ответа с bundleId (create_bundle, create_steps…) или сам корень-связка (get_bundle_tree);
 *  - copyId (копия связки) → copyUrl.
 * Журнал (события без названия связки) не трогаем: там сотни строк одной связки — ссылка раздула бы ответ.
 */

const isCom = (baseUrl) => /albato\.com/i.test(String(baseUrl ?? ''));
const site = (baseUrl) => (isCom(baseUrl) ? 'https://albato.com/app' : 'https://new.albato.ru');

const validId = (id) => id !== null && id !== undefined && id !== '' && Number.isFinite(Number(id));

export const bundleUrl = (baseUrl, id) => (validId(id) ? `${site(baseUrl)}/bundle/edit/${Number(id)}` : null);

export const tariffsUrl = (baseUrl) => `${site(baseUrl)}/balance/tariffs`;

/** Тулы, в ответах которых есть связки. */
export const LINKED_TOOLS = new Set([
    'get_bundles', 'get_bundle_tree', 'create_bundle', 'update_bundle', 'bundles_action',
    'create_steps', 'delete_steps', 'update_steps', 'manage_branches', 'test', 'logs_report', 'billing',
]);

export const withBundleLinks = (data, baseUrl, { rootIsBundle = false } = {}) => {
    const visit = (node, parentKey, isRoot) => {
        if (Array.isArray(node)) return node.map((x) => visit(x, parentKey, false));
        if (!node || typeof node !== 'object') return node;

        const out = {};
        for (const [k, v] of Object.entries(node)) out[k] = visit(v, k, false);

        const named = 'title' in node || 'bundleTitle' in node;
        let id = null;
        if (validId(node.bundleId) && (named || isRoot)) id = node.bundleId;
        else if (validId(node.id) && named && (parentKey === 'bundle' || parentKey === 'bundles' || (isRoot && rootIsBundle))) id = node.id;

        if (id !== null && out.url === undefined) out.url = bundleUrl(baseUrl, id);
        if (validId(node.copyId) && out.copyUrl === undefined) out.copyUrl = bundleUrl(baseUrl, node.copyId);
        return out;
    };

    return visit(data, null, true);
};
