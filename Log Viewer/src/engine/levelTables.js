// ─── engine/levelTables.js ────────────────────────────────────────────────────
// Pure level-table resolution & rebuilds (Potentials, Skills, Characters,
// Notes, Discs), legacy row recovery, Wide Blade Arc conversion math, and
// per-effect level override resolution. Zero DOM dependencies.

import {
    GEM_SLOT_TO_ACTION,
    effectTable,
    effectValueTable,
    onceAttrValueTable,
    effectLevelMetaFallback,
    effectMainOrSupport,
    effectIdPot,
    potentialNameById,
    charStatLadder,
    skillRoleOwner,
    resolveLevelMap,
    resolveActorKey,
    dcPotLevelable,
    discBonusNotesFor,
    RECORD_SKEY_TO_ATTR,
    recordBuildLevelStats,
    dcDiscLadder,
    dcRecordBuildStats,
    dcInferRecordBuildLevel,
    dcDiscEditorMeta,
    dcDiscStarAtk,
    dcDiscInferBuild,
    dcDiscPartForEffect,
    dcDiscCompositeStat,
} from '../data/tables.js';

import { buildRecordDiscEffects, buildRecordBuildEffects } from '../data/recordEffects.js';
import { bumpLevelState, recordLevelSig, levelRecordMismatch } from './state.js';

// ─── Constants ────────────────────────────────────────────────────────────────
export const DC_SKILL_LEVEL_CAP = 13;
export const DC_CHAR_TIER_START = [0, 10, 21, 32, 43, 54, 65, 76, 87];
const DC_CHAR_TIER_SIZE = [10, 11, 11, 11, 11, 11, 11, 11, 12];

export const WBA_EFFECT_ID = 13908001;
export const WBA_SRC_ATTR = 56;  // NORMALDMG (Auto Attack DMG)
export const WBA_DST_ATTR = 64;  // MARKDMG
const WBA_FALLBACK_RATIO = 0.01;
const WBA_FALLBACK_STEP = 0.013;
const WBA_FALLBACK_THRESHOLD = 1;

const DC_TALENT_LABEL = /^Talent (?:\d+: )?/;

// ─── Helpers ──────────────────────────────────────────────────────────────────
export function dcIsTalentRow(e) {
    if (!e) return false;
    const src = e.source;
    if (typeof src === 'string' && src.includes('Talents')) return true;
    const nm = e.name;
    if (typeof nm === 'string' && (DC_TALENT_LABEL.test(nm) || / \/ Talent (?:\d+: )?/.test(nm))) return true;
    if (e.configId != null) {
        const ei = effectTable.get(Number(e.configId));
        if (ei && typeof ei.label === 'string' && DC_TALENT_LABEL.test(ei.label)) return true;
    }
    return false;
}

export function dcEventCharId(ev) {
    const m = String(ev?.Attacker || '').match(/^p:(\d+)/);
    return m ? Number(m[1]) : null;
}

export function dcEffectOwnerCharId(configId) {
    const n = parseInt(String(configId ?? '').slice(0, 3), 10);
    return n > 0 ? n : null;
}

export function dcSkillSlotFor(levelData, mainOrSupport, roleSlot) {
    if (levelData === 4) return 4;
    if (levelData === 2) {
        if (mainOrSupport != null) return mainOrSupport === 2 ? 3 : 2;
        return roleSlot ?? 2;
    }
    return 5;
}

export function dcAttackerRoleSlot(ctx, charId) {
    if (charId == null) return null;
    const rec = ctx.originRecord;
    if (!rec?.team?.length) return null;
    const idx = rec.team.map(Number).indexOf(Number(charId));
    if (idx === 0) return 2;
    if (idx > 0) return 3;
    return null;
}

export function dcSharedRoleSlot(ctx, charId) {
    return dcAttackerRoleSlot(ctx, charId) ?? (ctx.inferredRoles.get(Number(charId)) ?? null);
}

// Record role evidence from any Skill Cast or player Hit event (fixes old
// dcScanCharRoles which scanned dcFiltered where Skill Cast events didn't exist).
export function recordRoleEvidenceFromEvents(ctx, events) {
    if (!events || !skillRoleOwner.size) return;
    for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        let charId = null, skillId = null;
        if (ev.Type === 'Skill Cast') {
            skillId = ev.SkillId;
        } else if (ev.Type === 'Hit' && ev.HitConfig?.skillId) {
            const m = String(ev.Attacker || '').match(/^p:(\d+)/);
            if (m) { charId = Number(m[1]); skillId = ev.HitConfig.skillId; }
        }
        if (skillId == null) continue;
        const info = skillRoleOwner.get(Number(skillId));
        if (!info) continue;
        if (charId != null && info.charId !== charId) continue;
        ctx.inferredRoles.set(info.charId, info.role);
    }
}

export function dcEffectSkillSlot(ctx, configId, levelData, charId) {
    if (levelData === 2) {
        if (effectMainOrSupport.get(configId) === 2) return 3;
        return dcSharedRoleSlot(ctx, charId) ?? 2;
    }
    return dcSkillSlotFor(levelData, null, dcSharedRoleSlot(ctx, charId));
}

// ─── Potentials level table ───────────────────────────────────────────────────
export function dcRebuildPotLevels(ctx) {
    const prev = new Map(ctx.potLevels);
    ctx.potLevels.clear();
    for (const [eid, potId] of effectIdPot) ctx.effectPot.set(eid, potId);
    const rec = ctx.originRecord;
    for (const ch of (rec?.chars || [])) {
        for (const p of (ch.pots || [])) {
            const potId = Number(p[0]);
            if (!potId || ctx.potLevels.has(potId)) continue;
            const recordLv = Number(p[1]) || 0;
            const eff = Number(p[2]) || recordLv;
            const old = prev.get(potId);
            ctx.potLevels.set(potId, {
                potId,
                charId: Number(ch.charId) || null,
                recordLv,
                bonus: Math.max(eff - recordLv, 0),
                change: old ? (old.change || 0) : 0,
            });
        }
    }
    for (const [potId, old] of prev) {
        if (!ctx.potLevels.has(potId)) ctx.potLevels.set(potId, old);
    }
    ctx.levelTablesSig = recordLevelSig(ctx, rec);
    bumpLevelState(ctx);
}

export function dcPotEffectiveLevel(ctx, st, disabledSet) {
    const dis = disabledSet ?? ctx.effectsDisabled;
    const bonus = (st.potKey && dis && dis.has(st.potKey)) ? 0 : st.bonus;
    const cap = !dcPotLevelable(st.potId) ? 1 : 9;
    let lvl = Math.min(Math.max(st.recordLv + bonus + (st.change || 0), 0), cap);
    const ceil = dis && dis.potCeil;
    if (ceil > 0 && lvl > ceil) lvl = ceil;
    return lvl;
}

export function dcPotLevelInfo(ctx, potId) {
    const st = ctx.potLevels.get(Number(potId));
    return st ? {
        recordLv: st.recordLv,
        bonus: st.bonus,
        change: st.change || 0,
        eff: dcPotEffectiveLevel(ctx, st),
        levelable: dcPotLevelable(potId),
    } : null;
}

export function dcPotOffNames(ctx) {
    if (ctx._potOffNamesVersion === ctx.levelStateVersion) return ctx._potOffNamesSet;
    ctx._potOffNamesSet.clear();
    if (ctx.potLevels.size) {
        for (const st of ctx.potLevels.values()) {
            if (dcPotEffectiveLevel(ctx, st) > 0) continue;
            const nm = potentialNameById.get(st.potId);
            if (nm) ctx._potOffNamesSet.add(String(nm));
        }
    }
    ctx._potOffNamesVersion = ctx.levelStateVersion;
    return ctx._potOffNamesSet;
}

export function dcPotHitOff(ctx, skillTitle) {
    const off = dcPotOffNames(ctx);
    if (!off.size) return false;
    const t = String(skillTitle);
    if (off.has(t)) return true;
    for (const nm of off) if (t.startsWith(nm + ' (')) return true;
    return false;
}

export function dcEnsurePotLevel(ctx, potId, loggedL, charId) {
    if (potId == null) return null;
    const pid = Number(potId);
    let st = ctx.potLevels.get(pid);
    if (!st && loggedL > 0) {
        // Potential IDs encode their owning character as 500000 + charId * 100 + idx.
        // Deriving owner directly prevents team-buff potentials in logs without a Record
        // from landing under "Unknown" (charId 0) or the wrong teammate's column.
        const derived = (pid >= 500000 && pid < 600000) ? Math.floor((pid - 500000) / 100) : null;
        st = { potId: pid, charId: derived ?? charId ?? null, recordLv: loggedL, bonus: 0, change: 0 };
        ctx.potLevels.set(pid, st);
        bumpLevelState(ctx);
    }
    return st ?? null;
}

// ─── Skill level table ────────────────────────────────────────────────────────
export function dcEmblemSkillRowKey(origin, charId, gemIdx, gemSlot) {
    const ci = (origin.team || []).findIndex(id => String(id) === String(charId));
    if (ci < 0) return null;
    return `attacker:${950000000 + ci * 100000 + gemIdx * 100 + Number(gemSlot)}:0`;
}

export function dcRebuildSkillLevels(ctx) {
    const prev = new Map(ctx.skillLevels);
    ctx.skillLevels.clear();
    ctx.skillScaled.clear();
    for (const [id, fb] of effectLevelMetaFallback) {
        if (fb.lt === 3) ctx.skillScaled.set(id, fb.ld);
    }
    const rec = ctx.originRecord;
    for (const ch of (rec?.chars || [])) {
        const charId = Number(ch.charId) || null;
        if (charId == null) continue;
        const charName = resolveActorKey('p:' + charId);
        for (const s of (ch.skills || [])) {
            const slot = Number(s[0]);
            if (!slot) continue;
            const recordLv = Number(s[1]) || 0;
            const eff = Number(s[2]) || recordLv;
            const maxLv = Number(s[3]) || 0;
            const key = `${charId}:${slot}`;
            const bonusByRow = [];
            let gemSum = 0;
            (ch.gems || []).forEach((g, gi) => {
                for (const sk of (g.skills || [])) {
                    const gemSlot = Number(sk[0]);
                    if ((GEM_SLOT_TO_ACTION[gemSlot] ?? gemSlot) !== slot) continue;
                    const add = Number(sk[1]) || 0;
                    if (!add) continue;
                    const rowKey = rec && dcEmblemSkillRowKey(rec, charId, gi, gemSlot);
                    bonusByRow.push([rowKey, add]);
                    gemSum += add;
                }
            });
            const residual = (eff - recordLv) - gemSum;
            if (residual > 0) bonusByRow.push([null, residual]);
            const old = prev.get(key);
            ctx.skillLevels.set(key, {
                charId, slot, charName, recordLv, bonusByRow, maxLv,
                change: old ? (old.change || 0) : 0,
            });
        }
    }
    for (const [key, old] of prev) {
        if (!ctx.skillLevels.has(key)) ctx.skillLevels.set(key, old);
    }
    bumpLevelState(ctx);
}

export function dcEnsureSkillLevel(ctx, charId, slot, loggedL) {
    if (charId == null || slot == null) return null;
    const key = `${charId}:${slot}`;
    let st = ctx.skillLevels.get(key);
    if (!st && loggedL > 0) {
        st = {
            charId, slot,
            charName: resolveActorKey('p:' + charId),
            recordLv: loggedL,
            bonusByRow: [],
            maxLv: 0,
            change: 0,
        };
        ctx.skillLevels.set(key, st);
        bumpLevelState(ctx);
    }
    return st ?? null;
}

export function dcSkillRowBonus(ctx, st, disabledSet) {
    const dis = disabledSet ?? ctx.effectsDisabled;
    let bonus = 0;
    for (const [rowKey, lv] of (st.bonusByRow || [])) {
        if (rowKey != null && dis && dis.has(rowKey)) continue;
        bonus += lv;
    }
    return bonus;
}

export function dcSkillMaxLevel(ctx, st, disabledSet) {
    const base = st.maxLv > 0 ? st.maxLv : 99;
    return Math.max(base + dcSkillRowBonus(ctx, st, disabledSet), DC_SKILL_LEVEL_CAP);
}

export function dcSkillEffectiveLevel(ctx, st, disabledSet) {
    return Math.min(
        Math.max(st.recordLv + dcSkillRowBonus(ctx, st, disabledSet) + (st.change || 0), 0),
        dcSkillMaxLevel(ctx, st, disabledSet)
    );
}

export function dcSkillLevelInfo(ctx, charId, slot) {
    const st = ctx.skillLevels.get(`${Number(charId)}:${Number(slot)}`);
    if (!st) return null;
    let bonusTotal = 0;
    for (const [, lv] of (st.bonusByRow || [])) bonusTotal += lv;
    const recordMax = st.maxLv > 0 ? st.maxLv : 0;
    return {
        recordLv: st.recordLv,
        bonus: bonusTotal,
        change: st.change || 0,
        recordMax,
        eff: dcSkillEffectiveLevel(ctx, st),
        max: recordMax > 0 ? Math.max(recordMax + bonusTotal, DC_SKILL_LEVEL_CAP) : 99,
    };
}

// ─── Character level table ────────────────────────────────────────────────────
export function dcCharTierMin(adv) { return adv <= 0 ? 1 : adv * 10; }
export function dcCharTierMax(adv) { return adv >= 8 ? 91 : adv * 10 + 10; }

export function dcCharRecordIdx(ladder, adv, level) {
    if (!ladder || !ladder.length) return 0;
    if (ladder.length !== 99) return Math.min(Math.max((level || 1) - 1, 0), ladder.length - 1);
    const a = Math.min(Math.max(adv || 0, 0), 8);
    const lv = Math.min(Math.max(level || 1, dcCharTierMin(a)), dcCharTierMax(a));
    return DC_CHAR_TIER_START[a] + (lv - dcCharTierMin(a));
}

export function dcCharIdxToAdvLevel(ladder, idx) {
    if (!ladder || ladder.length !== 99) return { adv: 0, level: Math.min(Math.max(idx + 1, 1), 91) };
    const i = Math.min(Math.max(idx, 0), 98);
    for (let t = 0; t < 9; t++) {
        if (i < DC_CHAR_TIER_START[t] + DC_CHAR_TIER_SIZE[t]) {
            return { adv: t, level: dcCharTierMin(t) + (i - DC_CHAR_TIER_START[t]) };
        }
    }
    return { adv: 8, level: 91 };
}

export function dcCharLadder(charId) {
    return charStatLadder.get(Number(charId)) || null;
}

export function dcRebuildCharLevels(ctx) {
    const prev = new Map(ctx.charLevels);
    ctx.charLevels.clear();
    const rec = ctx.originRecord;
    for (const ch of (rec?.chars || [])) {
        const charId = Number(ch.charId);
        if (!charId || ctx.charLevels.has(charId)) continue;
        const ladder = dcCharLadder(charId);
        if (!ladder || ladder.length < 2) continue;
        const adv = Number(ch.advance) || 0;
        const lvl = Number(ch.level) || 1;
        const idx = dcCharRecordIdx(ladder, adv, lvl);
        const old = prev.get(charId);
        ctx.charLevels.set(charId, {
            charId,
            charName: resolveActorKey('p:' + charId),
            recordIdx: idx,
            recordLevel: lvl,
            recordAdv: Math.min(Math.max(adv, 0), 8),
            recordAtk: ladder[idx].atk,
            recordHp: Number.isFinite(ladder[idx].hp) ? ladder[idx].hp : null,
            change: old ? (old.change || 0) : 0,
        });
    }
    for (const [charId, old] of prev) {
        if (!ctx.charLevels.has(charId)) ctx.charLevels.set(charId, old);
    }
    bumpLevelState(ctx);
}

export function dcCharEffectiveIdx(st) {
    const ladder = dcCharLadder(st.charId);
    const max = ladder ? ladder.length - 1 : 98;
    return Math.min(Math.max(st.recordIdx + (st.change || 0), 0), max);
}

export function dcCharEffectiveAtk(st) {
    const ladder = dcCharLadder(st.charId);
    if (!ladder) return st.recordAtk;
    return ladder[dcCharEffectiveIdx(st)].atk;
}

export function dcCharEffectiveHp(st) {
    const ladder = dcCharLadder(st.charId);
    if (!ladder || !Number.isFinite(st.recordHp)) return null;
    const e = ladder[dcCharEffectiveIdx(st)];
    return (e && Number.isFinite(e.hp)) ? e.hp : null;
}

export function dcCharLevelInfo(ctx, charId) {
    const st = ctx.charLevels.get(Number(charId));
    if (!st) return null;
    const effIdx = dcCharEffectiveIdx(st);
    const eff = dcCharIdxToAdvLevel(dcCharLadder(st.charId), effIdx);
    return {
        recordLevel: st.recordLevel,
        recordAdv: st.recordAdv,
        recordAtk: st.recordAtk,
        effLevel: eff.level,
        effAdv: eff.adv,
        effAtk: dcCharEffectiveAtk(st),
        change: st.change || 0,
    };
}

// ─── Note level table ─────────────────────────────────────────────────────────
export function dcDiscNoteRowKey(di, noteIdx) {
    return `attacker:${960000000 + Number(di) * 1000 + Number(noteIdx)}:0`;
}

function dcNoteGrantRows(ctx) {
    const grants = new Map();
    const rec = ctx.originRecord;
    (rec?.discStats || []).forEach((d, di) => {
        if (di < 3) return;
        const info = dcDiscLevelInfo(ctx, di);
        const level = info?.level
            ?? dcDiscInferBuild(d.id, d.attrs || {}, null)?.level
            ?? 90;
        const list = discBonusNotesFor(d.id, level);
        list.forEach((n, ni) => {
            if (!n.count) return;
            if (!grants.has(n.noteId)) grants.set(n.noteId, []);
            grants.get(n.noteId).push([dcDiscNoteRowKey(di, ni), n.count]);
        });
    });
    return grants;
}

export function dcRebuildNoteLevels(ctx) {
    const prev = new Map(ctx.noteLevels);
    ctx.noteLevels.clear();
    const rec = ctx.originRecord;
    const grants = dcNoteGrantRows(ctx);
    for (const entry of (rec?.notes || [])) {
        const noteId = Number(Array.isArray(entry) ? entry[0] : entry?.noteId);
        const qty = Number(Array.isArray(entry) ? entry[1] : entry?.qty) || 0;
        if (!noteId || ctx.noteLevels.has(noteId)) continue;
        const bonusByRow = grants.get(noteId) || [];
        let total = 0;
        for (const [, lv] of bonusByRow) total += lv;
        const old = prev.get(noteId);
        ctx.noteLevels.set(noteId, {
            noteId,
            recordLv: Math.max(qty - total, 0),
            bonusByRow,
            change: old ? (old.change || 0) : 0,
        });
    }
    for (const [noteId, old] of prev) {
        if (!ctx.noteLevels.has(noteId)) ctx.noteLevels.set(noteId, old);
    }
    bumpLevelState(ctx);
}

export function dcEnsureNoteLevel(ctx, noteId, loggedL) {
    if (noteId == null) return null;
    noteId = Number(noteId);
    let st = ctx.noteLevels.get(noteId);
    if (!st) {
        const bonusByRow = dcNoteGrantRows(ctx).get(noteId) || [];
        let total = 0;
        for (const [, lv] of bonusByRow) total += lv;
        st = { noteId, recordLv: Math.max((loggedL || 0) - total, 0), bonusByRow, change: 0 };
        ctx.noteLevels.set(noteId, st);
        bumpLevelState(ctx);
    }
    return st;
}

export function dcNoteRowBonus(ctx, st, disabledSet) {
    const dis = disabledSet ?? ctx.effectsDisabled;
    let bonus = 0;
    for (const [rowKey, lv] of (st.bonusByRow || [])) {
        if (rowKey != null && dis && dis.has(rowKey)) continue;
        bonus += lv;
    }
    return bonus;
}

export function dcNoteEffectiveLevel(ctx, st, disabledSet) {
    return Math.max(st.recordLv + dcNoteRowBonus(ctx, st, disabledSet) + (st.change || 0), 0);
}

export function dcNoteLevelInfo(ctx, noteId) {
    const st = ctx.noteLevels.get(Number(noteId));
    if (!st) return null;
    const bonus = dcNoteRowBonus(ctx, st);
    return {
        recordLv: st.recordLv,
        bonus,
        change: st.change || 0,
        eff: dcNoteEffectiveLevel(ctx, st),
    };
}

// ─── Disc level table ─────────────────────────────────────────────────────────
function dcLoggedHarmonyLayer(rec, groupId) {
    for (const id of (rec?.secondarySkills || [])) {
        const n = Number(id);
        if (!n) continue;
        if (Math.floor(n / 100) === Number(groupId)) return n % 100;
    }
    return 0;
}

export function dcDiscCopiesMax(meta) {
    const starMax = Number(meta?.starMax);
    return (starMax > 0 ? starMax : 5) + 1;
}

function collectLoggedCompositeEffectIds(hits, rec) {
    if (!hits?.length || !rec?.discStats?.length) return null;
    let compDiscCount = 0;
    for (const d of rec.discStats) {
        const ladder = dcDiscLadder(d.id ?? d.discId ?? 0);
        if (ladder && ladder.some(r => r.compositeEffectId)) compDiscCount++;
    }
    if (!compDiscCount) return null;
    const found = new Set();
    for (let i = 0; i < hits.length; i++) {
        const effects = hits[i]?.AttackerEffects?.effects;
        if (!effects?.length) continue;
        for (let j = 0; j < effects.length; j++) {
            const cid = Number(effects[j]?.configId);
            if (!cid) continue;
            if (dcDiscPartForEffect(cid)?.part === 'stat') {
                found.add(cid);
                if (found.size >= compDiscCount) return found;
            }
        }
    }
    return found.size ? found : null;
}

export function dcRebuildDiscLevels(ctx, hits = null, compEffectIds = null) {
    const prev = new Map(ctx.discLevels);
    ctx.discLevels.clear();
    const rec = ctx.originRecord;
    const loggedCompIds = compEffectIds ?? collectLoggedCompositeEffectIds(hits, rec);
    const compIdSet = (loggedCompIds && loggedCompIds.size) ? loggedCompIds : null;
    (rec?.discStats || []).forEach((d, idx) => {
        const discId = Number(d.id ?? d.discId ?? 0);
        if (!discId) return;
        const meta = dcDiscEditorMeta(discId);
        const build = dcDiscInferBuild(discId, d.attrs || {}, compIdSet);
        const copiesRec = build
            ? Math.min(Math.max(build.star + 1, 1), dcDiscCopiesMax(meta))
            : 1;
        const isMain = idx < 3;
        const harmonies = isMain ? [0, 1].map(slot => {
            const grp = meta?.harmonyGroups?.[slot] || null;
            if (!grp) return null;
            const recL = Math.min(Math.max(dcLoggedHarmonyLayer(rec, grp.groupId), 0), grp.layers.length);
            return {
                slot: grp.slot,
                groupId: grp.groupId,
                layers: grp.layers,
                max: grp.layers.length,
                rec: recL,
                change: 0,
                editable: recL > 0,
            };
        }) : [null, null];
        const ladder = dcDiscLadder(discId);
        const recordIdx = (ladder && build)
            ? Math.max(0, ladder.findIndex(c => c.break === build.phase && c.lvl === build.level))
            : 0;
        const old = prev.get(idx);
        const same = old && old.discId === discId;
        if (same) {
            harmonies.forEach((h, i) => {
                if (h && h.editable && old.harmonies[i]) h.change = old.harmonies[i].change || 0;
            });
        }
        ctx.discLevels.set(idx, {
            idx, discId, meta, copiesRec, copies: copiesRec, isMain,
            copiesChange: same ? (old.copiesChange || 0) : 0,
            recordIdx,
            levelChange: same ? (old.levelChange || 0) : 0,
            effIdx: recordIdx,
            levelRec: ladder?.[recordIdx]?.lvl ?? 1,
            level: ladder?.[recordIdx]?.lvl ?? 1,
            levelMax: ladder?.[ladder.length - 1]?.lvl ?? 90,
            harmonies,
            baseAtk: build ? build.baseAtk : null,
            editable: !!meta && !!build,
        });
    });
    for (const st of ctx.discLevels.values()) {
        st.copies = Math.min(Math.max(st.copiesRec + st.copiesChange, 1), dcDiscCopiesMax(st.meta));
        const ladder = dcDiscLadder(st.discId);
        const maxIdx = ladder ? ladder.length - 1 : 0;
        st.effIdx = Math.min(Math.max((st.recordIdx || 0) + (st.levelChange || 0), 0), maxIdx);
        st.levelRec = ladder?.[st.recordIdx || 0]?.lvl ?? 1;
        st.level = ladder?.[st.effIdx]?.lvl ?? 1;
        st.levelMax = ladder?.[maxIdx]?.lvl ?? 90;
        for (const h of st.harmonies) {
            if (!h) continue;
            if (!h.editable) { h.change = 0; h.level = 0; continue; }
            h.level = Math.min(Math.max(h.rec + h.change, 0), h.max);
        }
    }
    ctx.discOverrideVersion = -1;
    bumpLevelState(ctx);
}

export function dcReconcileDiscCompositeLevels(ctx, compEffectIds) {
    if (!compEffectIds || !compEffectIds.size || !ctx.originRecord?.discStats?.length) return false;
    let needsRebuild = false;
    for (const st of ctx.discLevels.values()) {
        const ladder = dcDiscLadder(st.discId);
        if (!ladder || !ladder.some(r => r.compositeEffectId)) continue;
        const curComp = ladder[st.recordIdx]?.compositeEffectId;
        if (curComp && compEffectIds.has(curComp)) continue;
        const d = ctx.originRecord.discStats[st.idx];
        const nextBuild = d ? dcDiscInferBuild(st.discId, d.attrs || {}, compEffectIds) : null;
        if (nextBuild?.compositeEffectId && compEffectIds.has(nextBuild.compositeEffectId)) {
            needsRebuild = true;
            break;
        }
    }
    if (!needsRebuild) return false;
    dcRebuildDiscLevels(ctx, null, compEffectIds);
    return true;
}

export function dcDiscEffectiveCompositeStat(ctx, idx) {
    const st = ctx.discLevels.get(Number(idx));
    if (!st || !st.editable) return null;
    const ladder = dcDiscLadder(st.discId);
    const recRow = ladder?.[st.recordIdx];
    const curRow = ladder?.[st.effIdx ?? st.recordIdx];
    const effId = curRow?.compositeEffectId || recRow?.compositeEffectId;
    if (!effId) return null;
    const curStat = dcDiscCompositeStat(effId);
    if (!curStat) return null;
    const recStat = recRow?.compositeEffectId ? dcDiscCompositeStat(recRow.compositeEffectId) : null;
    return { ...curStat, changed: !!(recStat && curStat.value !== recStat.value) };
}

export function dcDiscLevelInfo(ctx, idx) {
    const st = ctx.discLevels.get(Number(idx));
    if (!st) return null;
    return {
        idx: st.idx,
        discId: st.discId,
        isMain: !!st.isMain,
        copies: st.copies,
        copiesRec: st.copiesRec,
        copiesChange: st.copiesChange,
        copiesMax: dcDiscCopiesMax(st.meta),
        level: st.level,
        levelRec: st.levelRec,
        levelChange: st.levelChange || 0,
        levelMax: st.levelMax || 90,
        effIdx: st.effIdx || 0,
        recordIdx: st.recordIdx || 0,
        baseAtk: st.baseAtk,
        melody: st.meta?.melody || null,
        harmony: st.harmonies.map(h => h ? {
            slot: h.slot, groupId: h.groupId, level: h.level, rec: h.rec,
            change: h.change, max: h.max, layers: h.layers, editable: !!h.editable,
        } : null),
        editable: st.editable,
    };
}

export function dcDiscEffectiveStatValue(ctx, idx, key, loggedVal) {
    const st = ctx.discLevels.get(Number(idx));
    if (!st || !st.editable) return { value: loggedVal, changed: false };
    const ladder = dcDiscLadder(st.discId);
    const recRow = ladder?.[st.recordIdx]?.row || {};
    const curRow = ladder?.[st.effIdx]?.row || {};
    let delta = 0;
    if (key === 'Atk') {
        const loggedAtk = (recRow.Atk || 0) + (dcDiscStarAtk(st.discId, st.copiesRec - 1) || 0);
        const nextAtk = (curRow.Atk || 0) + (dcDiscStarAtk(st.discId, st.copies - 1) || 0);
        delta = nextAtk - loggedAtk;
    } else if (st.effIdx !== st.recordIdx) {
        delta = (curRow[key] || 0) - (recRow[key] || 0);
    }
    return { value: Number(loggedVal) + delta, changed: delta !== 0 };
}

export function dcRebuildRecordBuildLevel(ctx) {
    const prev = ctx.recordBuildLevel;
    const rec = ctx.originRecord;
    const builds = (rec?.chars || []).map(c => c.build || {}).filter(b => Object.keys(b).length);
    const build = builds[0] || null;
    if (!build) {
        ctx.recordBuildLevel = null;
        bumpLevelState(ctx);
        return;
    }
    const recordLv = dcInferRecordBuildLevel(build);
    const max = recordBuildLevelStats.size ? Math.max(...recordBuildLevelStats.keys()) : 40;
    const same = prev && prev.recordLv === recordLv;
    const change = (same && recordLv != null) ? (prev.change || 0) : 0;
    ctx.recordBuildLevel = {
        recordLv,
        change,
        max,
        editable: recordLv != null,
    };
    ctx.discOverrideVersion = -1;
    bumpLevelState(ctx);
}

export function dcRecordBuildLevelInfo(ctx) {
    const st = ctx.recordBuildLevel;
    if (!st) return null;
    const level = st.recordLv != null ? Math.min(Math.max(st.recordLv + (st.change || 0), 1), st.max) : null;
    return {
        recordLv: st.recordLv,
        level,
        change: st.change || 0,
        max: st.max || 40,
        editable: !!st.editable,
        recStats: st.recordLv != null ? dcRecordBuildStats(st.recordLv) : null,
        effStats: level != null ? dcRecordBuildStats(level) : null,
    };
}

function dcDiscMelodyStats(st) {
    if (!st?.meta?.melody) return [];
    const level = Math.min(Math.max(st.copies, 1), st.meta.melody.levels.length);
    const row = st.meta.melody.levels[level - 1];
    if (!row) return [];
    return (row.stats && row.stats.length) ? row.stats : (row.stat ? [row.stat] : []);
}

export function dcDiscPartInfo(ctx, row) {
    const configId = Number(row?.configId);
    if (!configId) return null;
    if (configId >= 920000000 && configId < 930000000) {
        const idx = Math.floor((configId - 920000000) / 1000);
        const info = dcDiscLevelInfo(ctx, idx);
        if (!info) return null;
        return { idx, discId: info.discId, part: 'stat', level: info.copies, max: info.copiesMax, editable: false };
    }
    const hit = dcDiscPartForEffect(configId);
    if (!hit) return null;
    let idx = null;
    for (const st of ctx.discLevels.values()) if (st.discId === hit.discId) { idx = st.idx; break; }
    if (idx == null) return null;
    const info = dcDiscLevelInfo(ctx, idx);
    if (!info) return null;
    if (hit.part === 'copies') {
        const lvlRow = info.melody?.levels?.[Math.max(0, Math.min(info.copies, info.melody.levels.length) - 1)];
        const recRow = info.melody?.levels?.[Math.max(0, Math.min(info.copiesRec, info.melody.levels.length) - 1)];
        const leadId = recRow?.stats?.[0]?.id ?? lvlRow?.stats?.[0]?.id ?? null;
        return {
            idx, discId: hit.discId, part: 'copies',
            level: info.copies, rec: info.copiesRec, max: info.copiesMax,
            editable: !!info.editable, name: 'Copies',
            lead: leadId == null || Number(configId) === Number(leadId),
        };
    }
    if (hit.part === 'stat') {
        return {
            idx, discId: hit.discId, part: 'stat',
            level: info.level, max: info.levelMax, editable: false,
        };
    }
    const slot = hit.slot || 1;
    const h = info.harmony[slot - 1];
    if (!h) return null;
    const layer = h.level > 0 ? h.layers[h.level - 1] : h.layers[Math.max(0, h.rec - 1)];
    const recLayer = h.rec > 0 ? h.layers[h.rec - 1] : null;
    const leadId = recLayer?.stats?.[0]?.id ?? layer?.stats?.[0]?.id ?? null;
    return {
        idx, discId: hit.discId, part: 'harmony', slot,
        level: h.level, rec: h.rec, max: h.max,
        editable: !!h.editable, name: `Harmony ${slot}`,
        lead: leadId == null || Number(configId) === Number(leadId),
    };
}

export function dcRefreshDiscOverrides(ctx) {
    if (ctx.discOverrideVersion === ctx.levelStateVersion) return;
    ctx.discOverrideVersion = ctx.levelStateVersion;
    for (const k of ctx.discOverrideKeys) ctx.effectLevelOverrides.delete(k);
    ctx.discOverrideKeys.clear();

    const push = (rowId, next) => {
        if (rowId == null) return;
        const ov = (next && next.value != null)
            ? { newValueConfigId: next.id ?? rowId, newValue: next.value, newAttrType: next.attrType, newSubType: next.subType }
            : { newValueConfigId: rowId, newValue: 0 };
        for (const side of ['attacker', 'defender']) {
            const key = `${side}:${rowId}:${rowId}`;
            ctx.effectLevelOverrides.set(key, ov);
            ctx.discOverrideKeys.add(key);
        }
    };
    const pushLevelMapped = (curStats, nextStats, fromLevel, toLevel) => {
        const byId = new Map(nextStats.map(s => [s.id, s]));
        for (const cur of curStats) {
            const target = byId.get(cur.id - fromLevel + toLevel);
            if (target) push(cur.id, target);
        }
    };

    for (const st of ctx.discLevels.values()) {
        if (!st.editable) continue;
        if (st.isMain && st.copies !== st.copiesRec) {
            pushLevelMapped(dcDiscMelodyStats({ ...st, copies: st.copiesRec }), dcDiscMelodyStats(st),
                st.copiesRec, st.copies);
        }
        for (const h of st.harmonies) {
            if (!h || !h.editable || h.level === h.rec) continue;
            const curStats = h.layers[h.rec - 1]?.stats || [];
            if (h.level > 0) {
                pushLevelMapped(curStats, h.layers[h.level - 1]?.stats || [], h.rec, h.level);
            } else {
                curStats.forEach(cur => push(cur.id, null));
            }
        }
    }

    const rec = ctx.originRecord;
    if (rec) {
        const ifp = rec.ifp || 1e-4;
        const rows = buildRecordDiscEffects(rec);
        for (const st of ctx.discLevels.values()) {
            if (!st.editable || (st.copies === st.copiesRec && st.effIdx === st.recordIdx)) continue;
            const d = (rec.discStats || [])[st.idx];
            if (!d || !d.attrs) continue;
            const ladder = dcDiscLadder(st.discId);
            const recEntry = ladder?.[st.recordIdx];
            const curEntry = ladder?.[st.effIdx];
            const recRow = recEntry?.row || {};
            const curRow = curEntry?.row || {};
            const lo = 920000000 + st.idx * 1000;
            for (const k of Object.keys(d.attrs)) {
                const attrType = RECORD_SKEY_TO_ATTR[k];
                if (attrType == null) continue;
                let rawDelta;
                if (k === 'Atk') {
                    const loggedAtk = (recRow.Atk || 0) + (dcDiscStarAtk(st.discId, st.copiesRec - 1) || 0);
                    const nextAtk = (curRow.Atk || 0) + (dcDiscStarAtk(st.discId, st.copies - 1) || 0);
                    rawDelta = nextAtk - loggedAtk;
                } else {
                    rawDelta = (curRow[k] || 0) - (recRow[k] || 0);
                }
                if (!rawDelta) continue;
                const statRow = rows.find(r => r.configId >= lo && r.configId < lo + 1000 && r.attrType === attrType);
                if (!statRow || statRow.value == null) continue;
                const delta = rec.pct?.[k] ? rawDelta * ifp : rawDelta;
                const key = `attacker:${statRow.configId}:0`;
                ctx.effectLevelOverrides.set(key, {
                    newValueConfigId: statRow.configId,
                    newValue: statRow.value + delta,
                    newAttrType: statRow.attrType,
                    newSubType: statRow.subType,
                });
                ctx.discOverrideKeys.add(key);
            }
            if (recEntry?.compositeEffectId && curEntry?.compositeEffectId && recEntry.compositeEffectId !== curEntry.compositeEffectId) {
                const nextEv = effectValueTable.get(curEntry.compositeEffectId);
                if (nextEv && nextEv.value != null) {
                    push(recEntry.compositeEffectId, {
                        id: curEntry.compositeEffectId,
                        value: nextEv.value,
                        attrType: nextEv.attrType,
                        subType: nextEv.subType,
                    });
                }
            }
        }
        const rbl = ctx.recordBuildLevel;
        if (rbl && rbl.editable && rbl.change !== 0) {
            const level = Math.min(Math.max(rbl.recordLv + rbl.change, 1), rbl.max || 40);
            const recStats = dcRecordBuildStats(rbl.recordLv);
            const effStats = dcRecordBuildStats(level);
            if (recStats && effStats) {
                for (const r of buildRecordBuildEffects(rec)) {
                    if (r.value == null) continue;
                    const delta = r.attrType === 1 ? (effStats.atk - recStats.atk)
                        : r.attrType === 3 ? (effStats.hp - recStats.hp) : 0;
                    if (!delta) continue;
                    const key = `attacker:${r.configId}:0`;
                    ctx.effectLevelOverrides.set(key, {
                        newValueConfigId: r.configId,
                        newValue: r.value + delta,
                        newAttrType: r.attrType,
                        newSubType: r.subType,
                    });
                    ctx.discOverrideKeys.add(key);
                }
            }
        }
    }
}

// ─── Legacy effect recovery & hit-level lazy reconstruction ──────────────────
export function dcResolveLegacyEffectRow(ctx, e, charId, fromAttrDict) {
    if (e.valueConfigId != null) return e;
    if (e.configId == null) return null;
    const rawSlot = (e.levelTypeData === 3) ? e.levelData : ctx.skillScaled.get(e.configId);
    if (rawSlot == null) return null;
    const cid = fromAttrDict ? (charId ?? e._charId)
        : (dcEffectOwnerCharId(e.configId) ?? charId ?? e._charId);
    if (cid == null) return null;
    const slot = dcEffectSkillSlot(ctx, e.configId, rawSlot, cid);
    const st = ctx.skillLevels.get(`${cid}:${slot}`);
    if (!st || !(st.recordLv > 0)) return null;
    const vcId = e.configId + st.recordLv * 10;
    const sv = effectValueTable.get(vcId);
    if (!sv || sv.value == null) return null;
    return Object.assign({}, e, { valueConfigId: vcId, attrType: sv.attrType, subType: sv.subType, value: sv.value });
}

export function dcEnsureHitLevels(ctx, hits) {
    if (!hits) return;
    for (let i = 0; i < hits.length; i++) {
        const ev = hits[i];
        const hc = ev.HitConfig;
        if (!hc || (hc.levelTypeData !== 1 && hc.levelTypeData !== 3)) continue;
        const loggedL = ev.DamageParams?.skillLevel;
        if (!(loggedL > 0)) continue;
        const cid = dcEventCharId(ev);
        if (hc.levelTypeData === 3) {
            if (cid != null) dcEnsureSkillLevel(ctx, cid, dcSkillSlotFor(hc.levelData, hc.mainOrSupport), loggedL);
        } else if (hc.levelData != null) {
            dcEnsurePotLevel(ctx, hc.levelData, loggedL, cid);
        }
    }
}

export function dcHitScalingLevel(ctx, hc, charId, disabledSet) {
    if (!hc) return null;
    if (hc.levelTypeData === 3) {
        if (charId == null) return null;
        const slot = dcSkillSlotFor(hc.levelData, hc.mainOrSupport);
        const st = ctx.skillLevels.get(`${charId}:${slot}`);
        return st ? dcSkillEffectiveLevel(ctx, st, disabledSet) : null;
    }
    if (hc.levelTypeData === 1) {
        const st = ctx.potLevels.get(hc.levelData);
        return st ? dcPotEffectiveLevel(ctx, st, disabledSet) : null;
    }
    return null;
}

export function dcEnsureLevelTables(ctx, hits, force = false) {
    const rec = ctx.originRecord;
    const sig = recordLevelSig(ctx, rec);
    const st = ctx.levelTablesStamp;
    if (!force && st.sig === sig && st.ver === ctx.levelStateVersion) return;
    dcRebuildPotLevels(ctx);
    dcRebuildSkillLevels(ctx);
    dcRebuildNoteLevels(ctx);
    dcRebuildCharLevels(ctx);
    dcRebuildDiscLevels(ctx, hits);
    dcRebuildRecordBuildLevel(ctx);
    dcEnsureHitLevels(ctx, hits);
    ctx.levelTablesStamp = { sig, ver: ctx.levelStateVersion };
}

// ─── Level override resolver (memoized per disabledSet + version) ─────────────
export function dcGetLevelOverride(ctx, e, side, disabledSet, charId, fromAttrDict) {
    const memoSet = (disabledSet && typeof disabledSet === 'object') ? disabledSet : ctx.effectsDisabled;
    const verKey = (ctx.stateVersion * 4096 + (ctx.levelStateVersion & 4095)) * 16 + ((disabledSet && disabledSet.potCeil) || 0);
    let slot = ctx._gloMemo.get(memoSet);
    if (!slot || slot.ver !== verKey) {
        slot = { ver: verKey, map: new Map() };
        ctx._gloMemo.set(memoSet, slot);
    }
    const m = slot.map;
    const isAttrFlag = fromAttrDict ? 1 : (e.fromAttrDict ? 2 : 0);
    const mk = (side === 'attacker' ? 'a:' : 'd:') + (e.configId ?? '') + ':' + (e.valueConfigId ?? '')
        + ':' + (e.slotNum ?? 0) + ':' + (charId ?? '') + ':' + (e._charId ?? '')
        + ':' + isAttrFlag + ':' + (e.levelSource ?? '') + ':' + (e.levelTypeData ?? '') + ':' + (e.levelData ?? '');
    const hit = m.get(mk);
    if (hit !== undefined) return hit;
    const r = dcGetLevelOverrideImpl(ctx, e, side, disabledSet, charId, fromAttrDict);
    m.set(mk, r);
    return r;
}

function dcGetLevelOverrideImpl(ctx, e, side, disabledSet, charId, fromAttrDict) {
    if (dcIsTalentRow(e)) return null;
    const key = `${side}:${e.configId}:${e.valueConfigId ?? ''}`;
    const user = ctx.effectLevelOverrides.get(key);
    if (user) return user;
    if (e.configId == null) return null;

    const isAttr = fromAttrDict ?? e.fromAttrDict ?? false;
    const vtab = isAttr ? onceAttrValueTable : effectValueTable;
    const readVal = (vcId) => {
        const sv = vtab.get(vcId);
        if (!sv) return null;
        if (isAttr) {
            const slots = Array.isArray(sv) ? sv : [];
            const slot = slots.find(s => (s.slotNum ?? 1) === (e.slotNum ?? 0)) ?? slots[0];
            return slot && slot.value != null ? slot : null;
        }
        return sv.value != null ? sv : null;
    };

    // Skill-scaled rows (levelTypeData 3)
    const rawSlot = (e.levelTypeData === 3) ? e.levelData : ctx.skillScaled.get(e.configId);
    if (rawSlot != null) {
        let row = e;
        if (!isAttr && e.valueConfigId == null) {
            row = dcResolveLegacyEffectRow(ctx, e, charId, isAttr);
            if (!row) return null;
        }
        const cid = isAttr ? (charId ?? e._charId)
            : (dcEffectOwnerCharId(row.configId) ?? charId ?? e._charId);
        if (cid == null || row.valueConfigId == null || row.valueConfigId <= row.configId) return null;
        const skillSlot = dcEffectSkillSlot(ctx, row.configId, rawSlot, cid);
        const curL = Math.round((row.valueConfigId - row.configId) / 10);
        const st = dcEnsureSkillLevel(ctx, cid, skillSlot, curL);
        if (!st) return null;
        const L = dcSkillEffectiveLevel(ctx, st, disabledSet);
        if (L === curL || L <= 0) return null;
        const newVcId = row.configId + L * 10;
        const sv = readVal(newVcId);
        if (!sv) return null;
        const stCur = readVal(row.valueConfigId);
        return {
            newValueConfigId: newVcId,
            newValue: sv.value,
            newAttrType: stCur?.attrType ?? row.attrType,
            newSubType: stCur?.subType ?? row.subType,
        };
    }

    // Note rows (levelTypeData 5)
    const noteLm = resolveLevelMap(e.configId);
    if (noteLm.levelTypeData === 5 && noteLm.levelData != null) {
        const curL = (e.valueConfigId != null && e.valueConfigId > e.configId)
            ? Math.round((e.valueConfigId - e.configId) / 10) : 0;
        const st = dcEnsureNoteLevel(ctx, noteLm.levelData, curL);
        if (!st) return null;
        const L = dcNoteEffectiveLevel(ctx, st, disabledSet);
        if (L === curL || L <= 0) return null;
        const newVcId = e.configId + L * 10;
        const sv = readVal(newVcId);
        if (!sv || sv.value == null) return null;
        const stCur = readVal(e.valueConfigId);
        return {
            newValueConfigId: newVcId,
            newValue: sv.value,
            newAttrType: stCur?.attrType ?? e.attrType,
            newSubType: stCur?.subType ?? e.subType,
        };
    }

    // Potential-scaled rows
    const potId = e.levelSource != null ? e.levelSource : ctx.effectPot.get(e.configId);
    if (potId == null) return null;
    const lo = e.configId - (e.configId % 1000);
    if (e.valueConfigId == null || e.valueConfigId <= lo) return null;
    const rel = e.valueConfigId - lo;
    const curL = Math.floor((rel % 100) / 10), V = rel % 10, P = Math.floor(rel / 100);
    const st = dcEnsurePotLevel(ctx, potId, curL, e._charId);
    const L = st ? dcPotEffectiveLevel(ctx, st, disabledSet) : curL;
    if (L === curL) return null;
    let toV = 0, newVcId = 0;
    if (L > 0) {
        newVcId = lo + P * 100 + L * 10 + V;
        const sv = readVal(newVcId);
        if (!sv || sv.value == null) return null;
        toV = sv.value;
    }
    const stCur = readVal(e.valueConfigId);
    return {
        newValueConfigId: newVcId,
        newValue: toV,
        newAttrType: stCur?.attrType ?? e.attrType,
        newSubType: stCur?.subType ?? e.subType,
    };
}

// ─── Wide Blade Arc conversion (Allie potential 513908) ───────────────────────
export function dcWideBladeRow(ev) {
    if (ev._wbaRow !== undefined) return ev._wbaRow;
    const list = ev.AttackerEffects?.effects;
    let found = null;
    if (list && list.length) {
        for (let i = 0; i < list.length; i++) {
            if (list[i].configId === WBA_EFFECT_ID) { found = list[i]; break; }
        }
    }
    ev._wbaRow = found;
    return found;
}

export function dcWideBladeParams(vcId) {
    const sv = vcId != null ? effectValueTable.get(vcId) : null;
    return {
        ratio: (sv && sv.value != null) ? sv.value : WBA_FALLBACK_RATIO,
        step: (sv && sv.step != null && sv.step > 0) ? sv.step : WBA_FALLBACK_STEP,
        cap: (sv && sv.cap != null) ? sv.cap : null,
        threshold: (sv && sv.threshold != null) ? sv.threshold : WBA_FALLBACK_THRESHOLD,
    };
}

export function dcWideBladeConv(aaTotal, ratio, step, cap, threshold) {
    if (cap == null) return 0;
    const t = (threshold != null) ? threshold : WBA_FALLBACK_THRESHOLD;
    if (!(aaTotal > t)) return 0;
    const v = (aaTotal - t) / step * ratio;
    return v > cap ? cap : v;
}

export function dcWideBladeAA(statsArr) {
    if (!statsArr) return 0;
    if (statsArr instanceof Float64Array) {
        const off = WBA_SRC_ATTR << 2;
        return (statsArr[off] + statsArr[off + 1]) * (1 + statsArr[off + 2]) + statsArr[off + 3];
    }
    const s = statsArr[WBA_SRC_ATTR];
    if (!s) return 0;
    return ((s.origin || 0) + (s.base || 0)) * (1 + (s.pct || 0)) + (s.abs || 0);
}

export function dcWideBladeAAFromMap(statMap) {
    if (!statMap) return 0;
    if (statMap instanceof Float64Array) {
        const off = WBA_SRC_ATTR << 2;
        return (statMap[off] + statMap[off + 1]) * (1 + statMap[off + 2]) + statMap[off + 3];
    }
    const s = statMap.get(WBA_SRC_ATTR);
    if (!s) return 0;
    return ((s.origin || 0) + (s.base || 0)) * (1 + (s.pct || 0)) + (s.abs || 0);
}

export function dcWideBladeState(ctx, ev, disabledSet, skipLevel) {
    const row = dcWideBladeRow(ev);
    if (!row) return null;
    if (levelRecordMismatch(ctx, ev)) skipLevel = true;
    const charId = dcEventCharId(ev);
    const er = dcResolveLegacyEffectRow(ctx, row, charId, false) || row;
    const lp = dcWideBladeParams(er.valueConfigId);
    if (lp.cap == null) return null;
    const ov = skipLevel ? null : dcGetLevelOverride(ctx, er, 'attacker', disabledSet, charId);
    const vcEff = (ov && ov.newValueConfigId) ? ov.newValueConfigId : er.valueConfigId;
    const ep = (vcEff === er.valueConfigId) ? lp : dcWideBladeParams(vcEff);
    return {
        row, er,
        key: `attacker:${row.configId}:${er.valueConfigId ?? ''}`,
        vcLogged: er.valueConfigId,
        ratio: ep.ratio, step: ep.step, threshold: ep.threshold,
        capLogged: lp.cap, capEff: (ep.cap != null) ? ep.cap : lp.cap,
    };
}

export function dcWideBladeCoupledOp(statsArr, st, slotKind, aaDelta) {
    if (!st || slotKind == null || slotKind < 0 || slotKind > 3) return null;
    if (!(aaDelta > 0) && !(aaDelta < 0)) return null;
    if (!statsArr) return null;
    let o, b, p, a;
    if (statsArr instanceof Float64Array) {
        const off = WBA_SRC_ATTR << 2;
        o = statsArr[off]; b = statsArr[off + 1]; p = statsArr[off + 2]; a = statsArr[off + 3];
    } else {
        const s = statsArr[WBA_SRC_ATTR];
        if (!s) return null;
        o = s.origin || 0; b = s.base || 0; p = s.pct || 0; a = s.abs || 0;
    }
    const pre = (o + b) * (1 + p) + a;
    if (slotKind === 0) o += aaDelta;
    else if (slotKind === 1) b += aaDelta;
    else if (slotKind === 2) p += aaDelta;
    else a += aaDelta;
    const post = (o + b) * (1 + p) + a;
    const d = dcWideBladeConv(post, st.ratio, st.step, st.capEff, st.threshold)
        - dcWideBladeConv(pre, st.ratio, st.step, st.capEff, st.threshold);
    return d !== 0 ? [0, WBA_DST_ATTR, 1, d] : null;
}

// ─── Synthetic record (logs without an Origin/Record event) ───────────────────
export function dcSyntheticRecord(ctx, collectedEffects, hits) {
    if (collectedEffects) {
        for (const ef of collectedEffects) {
            if (ef.configId == null || dcIsTalentRow(ef)) continue;
            const lo0 = ef.configId - (ef.configId % 1000);
            if (ef.levelSource != null && ef.valueConfigId != null && ef.valueConfigId > lo0) {
                dcEnsurePotLevel(ctx, ef.levelSource, Math.floor(((ef.valueConfigId - lo0) % 100) / 10), ef._charId);
            }
            if (ef.levelTypeData === 3 && ef.valueConfigId != null && ef.valueConfigId > ef.configId) {
                const cid = ef.fromAttrDict ? (ef._charId ?? null) : (dcEffectOwnerCharId(ef.configId) ?? ef._charId);
                if (cid != null) {
                    dcEnsureSkillLevel(
                        ctx, cid,
                        dcEffectSkillSlot(ctx, ef.configId, ef.levelData, cid),
                        Math.round((ef.valueConfigId - ef.configId) / 10)
                    );
                }
            }
        }
    }
    if (hits) dcEnsureHitLevels(ctx, hits);
    if (!ctx.potLevels.size && !ctx.skillLevels.size) return null;
    const chars = new Map();
    const charFor = (cid) => {
        const key = String(cid == null ? 0 : cid);
        let ch = chars.get(key);
        if (!ch) { ch = { charId: cid == null ? 0 : Number(cid), pots: [], skills: [] }; chars.set(key, ch); }
        return ch;
    };
    for (const st of ctx.potLevels.values()) {
        charFor(st.charId).pots.push([st.potId, st.recordLv, st.recordLv + (st.bonus || 0), 9]);
    }
    for (const st of ctx.skillLevels.values()) {
        charFor(st.charId).skills.push([st.slot, st.recordLv, st.recordLv, 0]);
    }
    return { synthetic: true, team: [...chars.keys()].map(Number), chars: [...chars.values()] };
}
