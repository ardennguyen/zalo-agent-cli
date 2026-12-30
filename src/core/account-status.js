/**
 * The account's plans in one read-only report: which zBusiness package it holds, which zCloud plan, how much of the
 * quota is used, what each plan allows, and what this machine's zCloud index holds.
 *
 * Every field comes from a call Zalo itself makes, none of it from a guess:
 *
 *  - `me-v2` (`fetchAccountInfo`): `bizPkg` (the zBusiness package: id, names, expiry) and `isEnterpriseAccount`.
 *  - the login settings already in memory: `features.ba_config.ba_pkg_config`, the server's table of limits per package
 *    (`<feature>.config.<limit>.{<package id>: value}`, `<feature>.enable.{<package id>: 0|1}`). It is read, never copied
 *    here: the numbers belong to the server and change.
 *  - zCloud `v2/usage` and `cloud-settings` (every account answers them) and, on a paid plan only, `cloudinfopcweb`
 *    (the subscription: gateway, status, size, dates).
 *
 * The plan numbers are the client's own (`usage.plan`): -1 free, 0 paid, 100 grace period (30 days after expiry, the
 * data is deleted when it ends), 69 free after the grace period. A number the client does not know counts as paid
 * there, and is reported as `unknown` here with the number.
 *
 * `limits` (./account-limits.js) says what the account may do, from those settings and the two plans: no further call.
 *
 * What it never prints: the cloud viewer key and its cipher key, the key-backup details (only the provider names), the
 * transaction and product ids of the subscription, the price. Read-only on Zalo, no socket; the plan number is noted for
 * the media purges (./cloud-proof.js).
 */
import {
    getCloudSettings,
    getCloudSubscription,
    getCloudUsage,
    getFamilyProfile,
    getFamilyUsage,
    summarizeCloudQuota,
    summarizeFamily,
} from "../zalo/zcloud.js";
import { accountLimits, packageIdOf, resolveBizLimits, sessionSettings } from "./account-limits.js";
import { countMarkedSince, isDbOpen } from "./db.js";
import { noteCloudPlan } from "./cloud-proof.js";
import { describeStorageAsync } from "./storage-quota.js";
import { translateSetting } from "./translate.js";
import { voiceToTextSetting } from "./voice-text.js";
import { zaloFileLimit } from "./zalo-file-limit.js";

const DAY_MS = 86_400_000;
const GIB = 1024 ** 3;

/** The zCloud plan states: usage.plan -> state. */
const STATE = { [-1]: "free", 0: "paid", 69: "after-grace", 100: "grace" };

/** The billing gateways seen: only Zalo's own is known by number. */
const GATEWAY = { 3: "Zalo" };

/**
 * What a zCloud plan number means.
 *
 * @param {number|null} planCode - `usage.plan`
 * @returns {"free"|"paid"|"grace"|"after-grace"|"unknown"}
 */
export function zcloudState(planCode) {
    if (planCode === null || planCode === undefined) return "unknown";
    return STATE[planCode] ?? "unknown";
}

/**
 * The tier name of a paid zCloud plan, from its size. The sizes and names are Zalo's
 * (Mini 10 GB, Standard 100 GB, Family 500 GB, Advanced 1 TB); the pairing of an account's size with a name is ours.
 *
 * @param {number|null} totalBytes
 * @returns {string|null}
 */
export function zcloudTierName(totalBytes) {
    if (!Number.isFinite(totalBytes)) return null;
    const gib = Math.round(totalBytes / GIB);
    return { 10: "zCloud Mini", 100: "zCloud Standard", 500: "zCloud Family", 1024: "zCloud Advanced" }[gib] ?? null;
}

/**
 * Whole days from `now` to a time in epoch milliseconds; negative once it has passed. Null for no time.
 *
 * @param {number|null|undefined} ms
 * @param {number} now
 * @returns {number|null}
 */
export function daysUntil(ms, now) {
    const t = Number(ms);
    return Number.isFinite(t) && t > 0 ? Math.floor((t - now) / DAY_MS) : null;
}

const isoOrNull = (ms) => {
    const t = Number(ms);
    return Number.isFinite(t) && t > 0 ? new Date(t).toISOString() : null;
};

/**
 * The subscription, reduced: no transaction ids, no product ids, no price.
 *
 * @param {object|null|undefined} reply - `cloudinfopcweb` answer
 * @param {number} now
 * @returns {object|null}
 */
export function summarizeSubscription(reply, now) {
    const s = reply?.subscription_info;
    if (!s || typeof s !== "object") return null;
    const total = Number.isFinite(Number(s.total_cloud)) ? Number(s.total_cloud) : null;
    const gw = Number.isFinite(Number(s.subscription_gw)) ? Number(s.subscription_gw) : null;
    return {
        tier: zcloudTierName(total),
        tierInferred: true,
        totalBytes: total,
        durationMonths: Number.isFinite(Number(s.duration_months)) ? Number(s.duration_months) : null,
        gateway: gw === null ? null : (GATEWAY[gw] ?? `unknown(${gw})`),
        status: Number.isFinite(Number(s.status)) ? Number(s.status) : null,
        autoRenew: s.cancelled_renew === undefined ? null : !s.cancelled_renew,
        subscribedAt: isoOrNull(s.subscription_time),
        expiresAt: isoOrNull(s.expire_time),
        daysLeft: daysUntil(s.expire_time, now),
    };
}

/** What an error says, for the report's problem list: a message, never key material. */
const reasonOf = (e) =>
    `${e?.code !== undefined && e?.code !== null ? `[${e.code}] ` : ""}${String(e?.message ?? e).slice(0, 160)}`;

/**
 * Read the account's plans.
 *
 * @param {object} api - the logged-in api (`fetchAccountInfo`, `getContext`)
 * @param {object} [opts]
 * @param {string} [opts.ownId]
 * @param {number} [opts.now]
 * @param {() => ({items: number, bytes: number}|null)} [opts.localIndex] - what this machine's zCloud index holds
 * @param {object} [opts.read] - replaces the network calls (tests): `profile`, `usage`, `settings`, `subscription`,
 *   `familyProfile`, `familyUsage`
 * @returns {Promise<object>} the report; a call that failed is named in `problems` and its part is null
 */
export async function readAccountStatus(
    api,
    { ownId = null, now = Date.now(), localIndex = () => null, read = {}, storage = null } = {},
) {
    const rd = {
        profile: () => api.fetchAccountInfo(),
        usage: () => getCloudUsage(api),
        settings: () => getCloudSettings(api),
        subscription: () => getCloudSubscription(api),
        familyProfile: () => getFamilyProfile(api),
        familyUsage: () => getFamilyUsage(api),
        ...read,
    };
    const problems = [];
    const sources = [];
    const attempt = async (source, fn) => {
        try {
            const v = await fn();
            sources.push(source);
            return v ?? null;
        } catch (e) {
            problems.push({ source, reason: reasonOf(e) });
            return null;
        }
    };

    const account = await attempt("me-v2", rd.profile);
    const profile = account?.profile ?? account ?? {};
    const held = sessionSettings(api);
    const features = held.features ?? {};

    // ---- zBusiness: the package on the profile, the limits from the server's table
    const biz = profile.bizPkg ?? null;
    const pkgId = packageIdOf(profile);
    const zbusiness =
        pkgId === null
            ? null
            : {
                  pkgId,
                  active: pkgId !== 0,
                  name: biz.pkgName?.EN ?? biz.pkgName?.VI ?? null,
                  label: biz.label?.EN ?? biz.label?.VI ?? null,
                  expiresAt: isoOrNull(biz.expired),
                  daysLeft: daysUntil(biz.expired, now),
                  expired: Number(biz.expired) > 0 ? Number(biz.expired) < now : null,
                  limits: resolveBizLimits(features.ba_config?.ba_pkg_config, pkgId),
              };

    // ---- zCloud: usage and settings answer for every account; the subscription only for a paid plan
    const usage = await attempt("zcld.v2/usage", rd.usage);
    const settings = await attempt("zcld.cloud-settings", rd.settings);
    let zcloud = null;
    if (usage) {
        const q = summarizeCloudQuota(usage, settings ?? {});
        const state = zcloudState(q.planCode);
        noteCloudPlan(q.planCode);
        const paid = state === "paid" || state === "grace" || state === "unknown";
        const subscription = paid
            ? summarizeSubscription(await attempt("zcld.cloudinfopcweb", rd.subscription), now)
            : null;
        const familyProfile = paid ? await attempt("zfamily.family-profile", rd.familyProfile) : null;
        // Who else uses the plan is only asked where there is somebody else.
        const shared = (familyProfile?.members?.length ?? 0) > 1;
        const services = Object.values(usage.service_usage ?? {})
            .map(Number)
            .filter(Number.isFinite);
        const family = shared
            ? summarizeFamily(familyProfile, await attempt("zcld.family-usage", rd.familyUsage), {
                  ownId,
                  usedBytes: services.length ? services.reduce((n, v) => n + v, 0) : q.usageBytes,
                  totalBytes: q.quotaBytes,
              })
            : null;
        const keyBackup = Object.entries(settings?.key_export ?? {})
            .filter(([, v]) => v && typeof v === "object" && Object.keys(v).length)
            .map(([provider]) => provider);
        const local = localIndex();
        const cloudMedia = Number(usage.service_usage?.cloud_media);
        zcloud = {
            state,
            plan: { code: q.planCode, name: q.plan },
            subscription,
            usage: {
                usedBytes: q.usageBytes,
                quotaBytes: q.quotaBytes,
                freeBytes: q.freeBytes,
                percent: q.quotaBytes ? Math.round((q.usageBytes / q.quotaBytes) * 1000) / 10 : null,
                overQuota: q.overQuota,
                byService: {
                    cloudMedia: usage.service_usage?.cloud_media ?? null,
                    myCloud: usage.service_usage?.my_cloud ?? null,
                    messageBackup: usage.service_usage?.message_backup ?? null,
                },
            },
            // The people the plan is shared with, and the space each one uses; null when it is not shared.
            family,
            limits: {
                // The largest file or video zCloud takes, in bytes; 0 is no limit, null not read. Photos and voice
                // messages have none.
                perFileBytes: q.perFileLimitBytes,
                perFileRaw: { cloudMedia: q.perFileLimitRaw, myCloud: q.myCloudPerFileLimitRaw, unit: "MB" },
                offloadEnabled: settings ? Boolean(Number(settings.enable_offload)) : null,
                communityStored: settings ? Boolean(Number(settings.enable_community)) : null,
            },
            optIn: q.optIn,
            keyBackup,
            localIndex: local
                ? {
                      items: local.items,
                      bytes: local.bytes,
                      deltaVsServerBytes: Number.isFinite(cloudMedia) ? cloudMedia - local.bytes : null,
                  }
                : null,
        };
    }

    // ---- what the account may do, each value with where it comes from. A plan number Zalo does not name counts as
    // paid there.
    const planCode = zcloud?.plan.code ?? null;
    const zcloudPaid = planCode === null ? null : !["free", "grace", "after-grace"].includes(zcloud.state);
    const limits = accountLimits(held, {
        pkgId,
        zcloudPaid,
        file: zaloFileLimit(features, { plan: planCode }),
        markedToday: markedToday(ownId, now),
    });

    return {
        ownId,
        name: profile.displayName ?? profile.zaloName ?? null,
        checkedAt: new Date(now).toISOString(),
        sources,
        problems,
        zbusiness,
        enterprise:
            profile.isEnterpriseAccount === undefined
                ? null
                : { isEnterprise: Boolean(Number(profile.isEnterpriseAccount)) },
        zcloud,
        limits,
        // Whether Zalo offers voice to text here (its own per-account switch, sent at login).
        voiceToText: voiceToTextSetting(features),
        // Whether Zalo translates a message here (`translate`), and between which languages.
        translate: translateSetting(features),
        // This machine's own storage of the account (src/core/storage-quota.js): usage, quota and retention.
        storage: await localStorage(ownId, storage),
    };
}

/** Zalo's day is Vietnam's, 7 hours ahead of UTC all year. */
const ZALO_OFFSET_MS = 7 * 3_600_000;

/** Important and urgent messages sent since midnight, or null when no copy is open. */
function markedToday(ownId, now) {
    if (!ownId || !isDbOpen()) return null;
    const midnight = Math.floor((now + ZALO_OFFSET_MS) / DAY_MS) * DAY_MS - ZALO_OFFSET_MS;
    try {
        return countMarkedSince(ownId, midnight);
    } catch {
        return null;
    }
}

/**
 * The account's local storage, or null when it has no folder here or it cannot be read. In a daemon it comes from the
 * daemon's usage cache (./storage-quota.js), so no folder is walked on its event loop.
 */
async function localStorage(ownId, given) {
    if (given) return given;
    if (!ownId) return null;
    try {
        return await describeStorageAsync(String(ownId));
    } catch {
        return null;
    }
}

const fmtBytes = (n) => {
    if (n === null || n === undefined) return "?";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let v = Number(n);
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
};
const fmtDay = (iso) => (iso ? iso.slice(0, 10) : "?");

/** The limits a person asks about, on one line; one that is not known is left out. */
function limitsLine(l) {
    const hours = Math.round((l.recallSeconds.value / 3600) * 10) / 10;
    const time = (ms) => (ms === 0 ? "off" : ms < DAY_MS ? `${ms / 3_600_000} h` : `${ms / DAY_MS} d`);
    const parts = [`recall within ${hours} h`];
    if (l.autoDeleteMs.value) {
        const times = [...l.autoDeleteMs.value].sort((a, b) => a - b).map(time);
        parts.push(`auto-delete ${times.join(", ")}`);
    }
    if (l.quickMessages.max.value !== null) parts.push(`${l.quickMessages.max.value} quick message(s)`);
    if (l.autoReplies.max.value !== null) parts.push(`${l.autoReplies.max.value} auto-reply rule(s)`);
    parts.push(`files up to ${fmtBytes(l.file.bytes.value)}, ${l.file.count.value} per send`);
    return `Limits: ${parts.join("; ")}.`;
}

/**
 * The report as lines for a person.
 *
 * @param {Awaited<ReturnType<typeof readAccountStatus>>} s
 * @returns {string[]}
 */
export function describeAccountStatus(s) {
    const out = [];
    const b = s.zbusiness;
    if (!b) out.push("zBusiness: not read.");
    else if (!b.active) out.push("zBusiness: no package (package 0).");
    else {
        const when = b.expired
            ? `expired ${fmtDay(b.expiresAt)}`
            : `expires ${fmtDay(b.expiresAt)}${b.daysLeft !== null ? ` (${b.daysLeft} days)` : ""}`;
        out.push(`zBusiness: ${b.name ?? `package ${b.pkgId}`} (package ${b.pkgId}), ${when}.`);
    }
    if (s.enterprise?.isEnterprise) out.push("Enterprise account: yes.");
    const v2t = s.voiceToText?.enabled ?? null;
    if (v2t !== null) out.push(`Voice to text: ${v2t ? "on" : "off"} for this account.`);
    const translate = s.translate?.enabled ?? null;
    if (translate !== null) out.push(`Translation of a message: ${translate ? "on" : "off"} for this account.`);
    const z = s.zcloud;
    if (!z) out.push("zCloud: not read.");
    else {
        const u = z.usage;
        if (z.state === "free") {
            out.push("zCloud: free plan (no subscription).");
        } else {
            const tier = z.subscription?.tier ?? null;
            const label = {
                paid: "paid plan",
                grace: "grace period (the data is deleted 30 days after the plan ended)",
                "after-grace": "free, after the grace period",
                unknown: `plan ${z.plan.code}`,
            }[z.state];
            out.push(`zCloud: ${tier ? `${tier}, ` : ""}${label}.`);
            if (z.subscription) {
                const sub = z.subscription;
                out.push(
                    `  Subscription: ${sub.durationMonths ?? "?"} months through ${sub.gateway ?? "?"}, ` +
                        `${sub.autoRenew === null ? "" : sub.autoRenew ? "renews automatically, " : "will not renew, "}` +
                        `expires ${fmtDay(sub.expiresAt)}${sub.daysLeft !== null ? ` (${sub.daysLeft} days)` : ""}.`,
                );
            }
        }
        out.push(
            `  Used ${fmtBytes(u.usedBytes)} of ${fmtBytes(u.quotaBytes)}${u.percent !== null ? ` (${u.percent}%)` : ""}` +
                `${u.overQuota ? ", OVER the quota" : ""}: media ${fmtBytes(u.byService.cloudMedia)}, My Cloud ${fmtBytes(u.byService.myCloud)}, text message backup ${fmtBytes(u.byService.messageBackup)}.`,
        );
        if (z.family) {
            const f = z.family;
            const waiting = f.members.filter((m) => !m.accepted).length;
            out.push(
                `  Shared by ${f.members.length} people${waiting ? ` (${waiting} not accepted yet)` : ""}, who use ` +
                    `${fmtBytes(f.usedBytes)} together.`,
            );
        }
        const on = Object.entries(z.optIn ?? {})
            .filter(([, v]) => v)
            .map(([k]) => k);
        out.push(
            `  Backs up: ${on.length ? on.join(", ") : "nothing"}. Key backup: ${z.keyBackup.length ? z.keyBackup.join(", ") : "none"}.`,
        );
        if (z.localIndex) {
            out.push(
                `  This machine's index: ${z.localIndex.items} item(s), ${fmtBytes(z.localIndex.bytes)}` +
                    `${z.localIndex.deltaVsServerBytes === null ? "" : ` (the server counts ${fmtBytes(Math.abs(z.localIndex.deltaVsServerBytes))} ${z.localIndex.deltaVsServerBytes >= 0 ? "more" : "less"} in media)`}.`,
            );
        }
    }
    if (s.limits) out.push(limitsLine(s.limits));
    const st = s.storage;
    if (st) {
        const q = st.quota;
        out.push(
            `This machine: ${fmtBytes(st.usage.total)} (database ${fmtBytes(st.usage.db)}, media ${fmtBytes(st.usage.media)}, ` +
                `outbox ${fmtBytes(st.usage.outbox)})` +
                (q.accountLimit
                    ? ` of ${fmtBytes(q.accountLimit)}${q.level ? `, ${q.level}` : ""}${q.purgeAt ? `, purge at ${fmtDay(q.purgeAt)}` : ""}`
                    : ", no limit") +
                `; retention: messages ${st.retention.messages}, media ${st.retention.media}.`,
        );
    }
    for (const p of s.problems) out.push(`Could not read ${p.source}: ${p.reason}`);
    return out;
}
