/**
 * What Zalo allows this account, from the settings the session already holds from sign-in: the general limits, and the
 * row of the account's zBusiness package in Zalo's own table. Nothing here asks Zalo anything.
 *
 * `marked.today` is no limit but what is used of one, counted in this copy (source `"cache"`).
 *
 * Every limit is `{value, source}`: `"zalo"` when the account's settings carry it, `"default"` when they do not and
 * Zalo assumes this number, and `{value: null, source: null}` when it depends on a plan that is not known. A 0 is
 * always Zalo's own (a free account has 0 auto-replies), never "not known".
 *
 * The checks before a request ({@link assertWithin}) use the same numbers, so a limit Zalo changes needs no release.
 */

import { photoLimit } from "../zalo/photo-limit.js";

/** The live settings' value, or the default. */
const from = (live, fallback) =>
    live === null ? { value: fallback, source: "default" } : { value: live, source: "zalo" };
const UNKNOWN = Object.freeze({ value: null, source: null });
/** A limit only the package's row carries. */
const fromRow = (live) => (live === null ? { ...UNKNOWN } : { value: live, source: "zalo" });

/** A number the settings carry, or null; `min` 1 where Zalo reads a 0 as "not set". */
function num(v, min = 1) {
    if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= min ? n : null;
}
const count = (v) => num(v, 0);
/** A switch of the settings, or unknown when they do not carry it. */
const flag = (v) => fromRow(typeof v === "boolean" ? v : count(v) === null ? null : Number(v) > 0);

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The auto-delete times Zalo offers when the settings name none; 0 is off. */
const AUTO_DELETE_MS = [HOUR_MS, DAY_MS, 7 * DAY_MS, 14 * DAY_MS, 0];

/** A list of auto-delete times from the settings, or null. */
const times = (v) => {
    const list = Array.isArray(v) ? v.map((x) => num(x, 0)).filter((x) => x !== null) : [];
    return list.length ? list : null;
};

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The `features` of the two answers as one, as Zalo merges them: a feature only one answer names keeps that answer's
 * value; for one both name, the later answer wins. A feature that is an object is merged one level deep, its values are
 * taken whole; what is not an object never replaces one.
 */
function mergeFeatures(earlier, later) {
    const merged = { ...earlier };
    for (const [name, value] of Object.entries(later)) {
        if (!isObject(merged[name])) merged[name] = value;
        else if (isObject(value)) merged[name] = { ...merged[name], ...value };
    }
    return merged;
}

/**
 * The session's settings: what the server sent after sign-in, over what the sign-in answer itself carried. Their
 * `features` are merged one by one ({@link mergeFeatures}), every other group is taken whole.
 *
 * @param {object|null|undefined} api - logged-in session
 * @returns {object} `{}` when the session has none
 */
export function sessionSettings(api) {
    try {
        const ctx = api?.getContext?.();
        const signIn = ctx?.loginInfo?.settings;
        const server = ctx?.settings;
        const settings = { ...signIn, ...server };
        if (isObject(signIn?.features)) {
            settings.features = isObject(server?.features)
                ? mergeFeatures(signIn.features, server.features)
                : signIn.features;
        }
        return settings;
    } catch {
        return {};
    }
}

/**
 * The limits of one zBusiness package, read from the server's table.
 *
 * @param {object|undefined} table - `features.ba_config.ba_pkg_config`
 * @param {number} pkgId
 * @returns {Record<string, Record<string, unknown>>} feature -> `{enabled, <limit>: value, ...}`
 */
export function resolveBizLimits(table, pkgId) {
    const out = {};
    if (!table || typeof table !== "object") return out;
    const at = (byPkg) => (byPkg && typeof byPkg === "object" ? byPkg[String(pkgId)] : undefined);
    for (const [feature, def] of Object.entries(table)) {
        if (!def || typeof def !== "object") continue;
        const row = {};
        const enabled = at(def.enable);
        if (enabled !== undefined) row.enabled = Boolean(Number(enabled));
        for (const [limit, byPkg] of Object.entries(def.config ?? {})) {
            const v = at(byPkg);
            if (v !== undefined) row[limit] = v;
        }
        if (Object.keys(row).length) out[feature] = row;
    }
    return out;
}

/**
 * The package id of a profile: 0 for no package, null when the profile does not say.
 *
 * @param {object|null|undefined} profile
 * @returns {number|null}
 */
export const packageIdOf = (profile) => num(profile?.bizPkg?.pkgId, 0);

/** The most any package may look up by phone in an hour, or null: a check that needs no package id. */
function phonesPerHour(table) {
    const byPkg = table?.search?.config?.limit_search_friend_by_phone_per_hour;
    const all = Object.values(byPkg && typeof byPkg === "object" ? byPkg : {})
        .map((v) => num(v))
        .filter((v) => v !== null);
    return all.length ? Math.max(...all) : null;
}

/** Quick messages: the larger of the general number and the package's, as Zalo counts it. */
function quickMessageCount(general, row, pkgId) {
    if (pkgId === null) return { ...UNKNOWN };
    const known = [num(general), count(row.qm?.limit_template_create)].filter((v) => v !== null);
    return known.length ? { value: Math.max(...known), source: "zalo" } : from(null, 50);
}

/** Auto-delete times: the general list, less what the package's row leaves out. No row: nothing is left out. */
function autoDeleteTimes(durations, row, pkgId) {
    if (pkgId === null) return { ...UNKNOWN };
    const general = times(durations);
    const allowed = times(row.chat?.chat_privacy_ttl_durations);
    if (!allowed) return from(general, [...AUTO_DELETE_MS]);
    return { value: (general ?? AUTO_DELETE_MS).filter((t) => allowed.includes(t)), source: "zalo" };
}

/** The largest photo that goes as one, in bytes. */
function photoBytes(share) {
    const { mb, known } = photoLimit(share);
    return { value: mb * 1024 * 1024, source: known ? "zalo" : "default" };
}

/** Original photos: a switch in the settings, and a paid zCloud plan. */
function originalPhotos(enabled, zcloudPaid) {
    const on = count(enabled);
    if (!on) return from(on === null ? null : false, false);
    return zcloudPaid === null ? { ...UNKNOWN } : { value: zcloudPaid, source: "zalo" };
}

/**
 * Every limit that is known for the account.
 *
 * @param {object} settings - {@link sessionSettings}
 * @param {object} [plan]
 * @param {number|null} [plan.pkgId] - the zBusiness package, 0 for none, null when not known
 * @param {boolean|null} [plan.zcloudPaid] - whether zCloud is on a paid plan (not in its grace time), null: not known
 * @param {{bytes: number, planAllowsBytes: number, fromSettings: boolean}|null} [plan.file] - `zaloFileLimit`'s answer
 * @param {number|null} [plan.markedToday] - messages sent today as important or urgent, null: not counted
 * @returns {Record<string, any>} each leaf `{value, source}`
 */
export function accountLimits(settings, { pkgId = null, zcloudPaid = null, file = null, markedToday = null } = {}) {
    const s = settings ?? {};
    const f = s.features ?? {};
    const table = f.ba_config?.ba_pkg_config;
    const row = pkgId === null ? {} : resolveBizLimits(table, pkgId);
    const quick = f.quick_message ?? {};
    const poll = { ...s.group_poll, ...f.groupPoll };
    const shop = f.product_catalog ?? {};
    const invite = s.multi_group_settings ?? f.multi_group_settings;
    const fileSource = file?.fromSettings ? "zalo" : "default";
    const privacy = s.group_privacy ?? f.group_privacy ?? {};
    const community = { ...privacy, ...privacy.community };
    const verify = s.profile?.verification ?? f.profile?.verification ?? {};
    return {
        recallSeconds: from(num(s.chat?.time_undomsg), 300),
        recall: { messages: from(num(f.max_msg_per_recall), 50) },
        select: { messages: from(num(f.limit_selected_item), 100) },
        autoDeleteMs: autoDeleteTimes(f.ttl?.durations, row, pkgId),
        // The largest group messages may disappear in; null: any. A community has none, whatever its size.
        autoDelete: { groupMembers: from(num(f.ttl?.support_group_size), null) },
        quickMessages: {
            max: quickMessageCount(quick.max_creation_quantity, row, pkgId),
            keyword: from(num(quick.max_keyword_length), 20),
            text: from(num(quick.max_msg_content_size), 2800),
            photoMb: from(num(quick.max_a_photo_size), 10),
        },
        poll: {
            question: from(num(poll.max_question_length), 200),
            option: from(num(poll.max_option_length), 120),
            minOptions: from(num(poll.min_options), 2),
            maxOptions: from(num(poll.max_options), 30),
        },
        forward: {
            conversations: from(num(f.forward_conv_limit), 100),
            groupMembers: from(num(f.common_settings?.forward_group_limit_mem), 100),
        },
        file: {
            bytes: file ? { value: file.bytes, source: fileSource } : { ...UNKNOWN },
            planBytes:
                file && zcloudPaid !== null
                    ? {
                          value: file.planAllowsBytes,
                          source: zcloudPaid
                              ? from(num(f.multi_site_upload?.zcloud_upload_file_max_size), 0).source
                              : fileSource,
                      }
                    : { ...UNKNOWN },
            count: from(num(f.sharefile?.max_file), 9),
        },
        photo: {
            // A photo over this goes as a file.
            bytes: photoBytes(f.sharefile),
            original: originalPhotos(f.file_photo_limit?.enable_upload_original, zcloudPaid),
        },
        pins: {
            main: from(num(s.common?.limit_pin_messages), 5),
            other: from(num(f.pin_setting?.maxPinOther), 5),
            board: from(num(f.group_topics?.pin_limit), 10),
        },
        invite: {
            people: from(num(s.group?.max_invited_users), 50),
            groups: from(num(invite?.max_invite), 10),
        },
        // Important and urgent messages: a day's most, for all conversations together, and the time between two to one
        // person (none in a group). A day's most of -1: no limit, and no time between either.
        marked: {
            day: from(num(f.important_msg_config?.limit_send_11, -1), 30),
            gapMs: from(num(f.important_msg_config?.gap_send_11, 0), 600_000),
            today: markedToday === null ? { ...UNKNOWN } : { value: markedToday, source: "cache" },
        },
        group: { members: from(num(s.group?.max_member), 100) },
        report: {
            messages: from(num(f.report_v2?.max_msg_attach), 10),
            pictures: from(num(f.report_v2?.max_img_attach), 5),
            pictureBytes: from(num(f.report_v2?.max_img_file_size), 1_048_576),
            pictureSide: from(num(f.report_v2?.max_img_dim), 2560),
        },
        friends: fromRow(count(row.contact?.limit_num_friend)),
        groupsJoined: fromRow(count(row.group?.limit_group_joined)),
        communitiesOwned: fromRow(count(row.group?.quota_community_owner)),
        // Making a community of a group (./community-upgrade.js). `enabled` and `members` are null when Zalo does not say.
        community: {
            enabled: flag(community.enable_upgrade),
            members: fromRow(num(community.max_expand_member)),
            from: from(num(community.grouptype_threshold), 100),
            warnFrom: from(num(community.minimum_warn_upgrade), 100),
            anySize: flag(row.group?.enable_create_community_any_size),
            messageDelayMs: from(num(verify.send_oa_delay), 120_000),
            messages: from(num(verify.send_oa_limit), 3),
            messagesInMs: from(num(verify.send_oa_reset), 900_000),
        },
        autoReplies: {
            max: fromRow(count(row.ar?.limit_template_create)),
            active: fromRow(count(row.ar?.limit_template_active)),
            people: from(null, 50),
        },
        catalog: {
            catalogs: fromRow(count(row.catalog?.limit_total_catalog_create)),
            products: fromRow(count(row.catalog?.limit_total_product_create)),
            photos: fromRow(count(row.catalog?.limit_photo_per_product)),
            name: from(num(shop.limit_length_name_catalog), 36),
            productName: from(num(shop.limit_length_name_prod), 120),
            priceDigits: from(num(shop.limit_price_num), 12),
            description: from(num(shop.limit_length_des), 3000),
        },
        phoneSearch: {
            perCall: from(phonesPerHour(table), 30),
            perHour: fromRow(count(row.search?.limit_search_friend_by_phone_per_hour)),
            perMonth: fromRow(count(row.profile?.limit_search_friend_by_phone_monthly)),
        },
    };
}

/** What each check measures, and how a refusal says it. */
const CHECKS = {
    quickKeyword: [(l) => l.quickMessages.keyword, "A quick message's shortcut", "characters"],
    quickText: [(l) => l.quickMessages.text, "A quick message's text", "characters"],
    catalogName: [(l) => l.catalog.name, "A catalog's name", "characters"],
    productName: [(l) => l.catalog.productName, "A product's name", "characters"],
    priceDigits: [(l) => l.catalog.priceDigits, "A product's price", "digits"],
    description: [(l) => l.catalog.description, "A product's description", "characters"],
    phones: [(l) => l.phoneSearch.perCall, "One phone search", "numbers"],
    addPeople: [(l) => l.invite.people, "One call to add people to a group", "people"],
    inviteGroups: [(l) => l.invite.groups, "One invitation", "groups"],
    autoReplyPeople: [(l) => l.autoReplies.people, "An auto-reply rule", "chosen people"],
    reportMessages: [(l) => l.report.messages, "A report", "messages"],
    reportPictures: [(l) => l.report.pictures, "A report", "pictures"],
};

const sizeOf = (check, v) => {
    if (check === "priceDigits") return String(v).replace(/\D/g, "").length;
    return Array.isArray(v) ? new Set(v.map(String)).size : String(v).length;
};

/**
 * Refuse what Zalo has no room for, before anything is sent. What is not given (undefined) is not checked.
 *
 * @param {object} api - logged-in session
 * @param {Partial<Record<keyof typeof CHECKS, string|string[]|undefined>>} given - a check's name and what to measure
 * @throws {Error} naming the limit; it never repeats the text
 */
export function assertWithin(api, given) {
    const limits = accountLimits(sessionSettings(api));
    for (const [check, v] of Object.entries(given)) {
        if (v === undefined || v === null) continue;
        const [limitOf, what, unit] = CHECKS[check];
        const max = limitOf(limits).value;
        const size = sizeOf(check, v);
        if (size > max) throw new Error(`${what} takes at most ${max} ${unit} (${size} given). Nothing was sent.`);
    }
}

/**
 * Refuse a recall Zalo would refuse: more messages at once than it takes, or one sent too long ago. The time is checked
 * only where the account's settings carry it.
 *
 * @param {object} api - logged-in session
 * @param {Array<number|null|undefined>} sentAt - when each message was sent (epoch ms), null when not known
 * @param {number} [now]
 * @throws {Error} starting with RECALL_TOO_MANY or RECALL_TOO_LATE
 */
export function assertRecall(api, sentAt, now = Date.now()) {
    const { recall, recallSeconds } = accountLimits(sessionSettings(api));
    const max = recall.messages.value;
    if (sentAt.length > max) {
        throw new Error(
            `RECALL_TOO_MANY: at most ${max} messages can be recalled at once (${sentAt.length} given). Nothing was recalled.`,
        );
    }
    if (recallSeconds.source !== "zalo") return;
    const late = sentAt.filter((t) => Number(t) > 0 && now - Number(t) > recallSeconds.value * 1000).length;
    if (late) {
        throw new Error(
            `RECALL_TOO_LATE: a message can be recalled for ${recallSeconds.value} s after it was sent; ` +
                `${late} of ${sentAt.length} is older. Nothing was recalled.`,
        );
    }
}

/**
 * Refuse the 1 hour auto-delete time when the account's package does not have it. The package is read from the own
 * profile; when it, or its row in Zalo's table, is not known, Zalo decides.
 *
 * @param {object} api - logged-in session
 * @param {number} ttl - ms, 0 off
 * @throws {Error} when the package's row leaves 1 hour out
 */
export async function assertAutoDeleteTime(api, ttl) {
    if (ttl !== HOUR_MS) return;
    const settings = sessionSettings(api);
    if (!settings.features?.ba_config?.ba_pkg_config) return;
    let account;
    try {
        account = await api.fetchAccountInfo();
    } catch {
        return;
    }
    const allowed = accountLimits(settings, { pkgId: packageIdOf(account?.profile ?? account) }).autoDeleteMs.value;
    if (allowed && !allowed.includes(ttl)) {
        throw new Error(
            "Auto-delete after 1 hour is not part of this account's zBusiness package. Nothing was changed.",
        );
    }
}
