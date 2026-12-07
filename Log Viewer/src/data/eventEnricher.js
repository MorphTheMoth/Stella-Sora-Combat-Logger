// ─── data/eventEnricher.js ────────────────────────────────────────────────────
// Enriches raw NDJSON log events in place using the built datamine tables.

import {
    hitTable,
    effectTable,
    effectValueTable,
    onceAttrValueTable,
    skillTable,
    gemEffectIds,
    attrName,
    attrEffectLabel,
    resolveActorKey,
    buffIdToName,
    seedLevelMapFrom,
} from './tables.js';

import {
    getOriginRecord,
    setOriginRecord,
    snapshotRecordGems,
    attachRecordEffects,
} from './recordEffects.js';

let _nextRecordId = 1;
export function resetRecordIdSeq() { _nextRecordId = 1; }

// Packed Float64Array stat buffer: 98 slots × 4 floats [origin, base, pct, abs]
export const STAT_SLOTS = 98;
export const STAT_BUF_LEN = STAT_SLOTS * 4;

export function packStatsToFloat64(attrList) {
    const buf = new Float64Array(STAT_BUF_LEN);
    if (!attrList || !attrList.length) return buf;
    let s = 0;
    for (let i = 0; i < STAT_SLOTS; i++) {
        const cur = attrList[s];
        if (cur !== undefined && cur !== null && !(cur.id != null && cur.id > i)) {
            const off = i << 2;
            buf[off] = cur.origin || 0;
            buf[off + 1] = cur.base || 0;
            buf[off + 2] = cur.pct || 0;
            buf[off + 3] = cur.abs || 0;
            s++;
        }
    }
    return buf;
}

// Compact raw attrs array in-place to non-empty entries (preserving .id) to save RAM
function compactAttrs(attrList) {
    if (!Array.isArray(attrList) || !attrList.length) return;
    let kept = 0;
    for (let i = 0; i < attrList.length; i++) {
        const a = attrList[i];
        if (!a) continue;
        if (a.origin != null || a.base != null || a.pct != null || a.abs != null || a.limPct != null) {
            if (a.id == null) a.id = i;
            attrList[kept++] = a;
        }
    }
    attrList.length = kept;
}

export function padStats(attrList) {
    if (!attrList) return;
    const out = [];
    let s = 0;
    for (let i = 0; i <= 97; i++) {
        const cur = attrList[s];
        if (cur !== undefined && cur !== null && !(cur.id != null && cur.id > i)) {
            out.push(cur);
            s++;
        } else {
            out.push({ origin: 0, base: 0, pct: 0, abs: 0, limPct: 0 });
        }
    }
    for (; s < attrList.length; s++) out.push(attrList[s]);
    if (out.length !== attrList.length) {
        attrList.length = 0;
        for (const e of out) attrList.push(e);
    }
}

function enrichBuffList(buffList) {
    if (!buffList?.buffs) return;
    for (const b of buffList.buffs) {
        b.name = buffIdToName(b.configId);
    }
}

function enrichEffectList(effectList) {
    if (!effectList?.effects) return;
    const effects = effectList.effects;
    let kept = 0;
    for (let i = 0; i < effects.length; i++) {
        const e = effects[i];
        if (gemEffectIds.has(Number(e.configId))) continue;
        effects[kept++] = e;
        const ei = effectTable.get(e.configId);
        const ev = effectValueTable.get(e.valueConfigId);
        if (ei) {
            let label = ei.label;
            if (label === '?' && ev) label = attrEffectLabel(e.valueConfigId);
            e.name = (ei.charName && ei.charName !== '?')
                ? `${ei.charName} / ${label}`
                : label;
            e.source = ei.source ?? 'Unknown';
        } else {
            e.name = `configId=${e.configId} (unknown)`;
        }
        if (ev) {
            if (ev.effectType != null) e.effectType = ev.effectType;
            if (ev.attrType != null) e.attrType = ev.attrType;
            if (ev.subType != null) e.subType = ev.subType;
            if (ev.value != null) e.value = ev.value;
        }
        seedLevelMapFrom(e, e.configId);
    }
    effects.length = kept;
}

function enrichAttrList(attrs) {
    if (!Array.isArray(attrs)) return;
    for (let i = 0; i < attrs.length; i++) {
        if (attrs[i]) attrs[i].name = attrName(i);
    }
}

function enrichAttrDictList(attrDictList) {
    if (!Array.isArray(attrDictList)) return;
    const out = [];
    for (const entry of attrDictList) {
        if (entry._dictEnriched) { out.push(entry); continue; }
        if (entry.attrId != null) {
            entry.configId = entry.attrId;
            entry.name = buffIdToName(entry.attrId);
            const ei = effectTable.get(entry.attrId);
            if (ei) entry.source = ei.source ?? 'Unknown';
        }
        const vcId = entry.valueConfigId != null ? parseInt(entry.valueConfigId, 10) : null;
        if (vcId) {
            const slots = onceAttrValueTable.get(vcId);
            if (slots && slots.length > 0) {
                const s1 = slots[0];
                entry.attrType = s1.attrType;
                entry.subType = s1.subType;
                entry.value = s1.value;
                entry.slotNum = s1.slotNum;
                entry._dictEnriched = true;
                out.push(entry);

                for (let sn = 1; sn < slots.length; sn++) {
                    const sx = slots[sn];
                    const extra = Object.assign({}, entry);
                    extra.attrType = sx.attrType;
                    extra.subType = sx.subType;
                    extra.value = sx.value;
                    extra.slotNum = sx.slotNum;
                    extra.name = (entry.name || String(entry.attrId || '')) + ' #' + (sn + 1);
                    extra._dictEnriched = true;
                    out.push(extra);
                }
                seedLevelMapFrom(entry, entry.configId ?? entry.attrId);
                continue;
            }
        }
        entry._dictEnriched = true;
        seedLevelMapFrom(entry, entry.configId ?? entry.attrId);
        out.push(entry);
    }
    if (out.length !== attrDictList.length) {
        attrDictList.length = 0;
        for (const e of out) attrDictList.push(e);
    }
}

export function enrichHit(ev) {
    const rec = getOriginRecord();
    ev._recordRef = rec;
    ev._recordId = rec ? rec._recordId : 0;

    if (ev.Attacker) ev.AttackerDisplay = resolveActorKey(ev.Attacker);
    if (ev.Defender) ev.DefenderDisplay = resolveActorKey(ev.Defender);

    const hc = ev.HitConfig;
    if (hc) {
        const h = hitTable.get(hc.hitDamageId);
        if (h) {
            hc.charName = h.charName;
            hc.skillTitle = h.skillTitle;
            hc.hitNum = h.hitNum;
            ev.source = h.source;
        }
        if (hc.energyCharge != null) hc.energyCharge /= 10000;
    }

    enrichBuffList(ev.AttackerBuffs);
    enrichBuffList(ev.DefenderBuffs);
    enrichEffectList(ev.AttackerEffects);
    enrichEffectList(ev.DefenderEffects);
    enrichAttrDictList(ev.AttackerAttrDict);
    enrichAttrDictList(ev.DefenderAttrDict);

    attachRecordEffects(ev, rec);

    // Pack stats into flat Float64Arrays (392 floats each) and strip empty slots
    // instead of padding 98 JS objects per side per hit!
    ev._aPacked = packStatsToFloat64(ev.AttackerStats?.attrs);
    ev._dPacked = packStatsToFloat64(ev.DefenderStats?.attrs);
    compactAttrs(ev.AttackerStats?.attrs);
    compactAttrs(ev.DefenderStats?.attrs);
    compactAttrs(ev.AttackerSpecial?.specialAttrs);
    compactAttrs(ev.DefenderSpecial?.specialAttrs);
}

function enrichBuff(ev) {
    if (ev.Owner) ev.OwnerDisplay = resolveActorKey(ev.Owner);
    if (ev.Source) ev.SourceDisplay = resolveActorKey(ev.Source);
    const ei = effectTable.get(ev.ConfigId);
    if (ei) {
        ev.Name = ei.label;
        if (ei.charName && ei.charName !== '?') ev.CharName = ei.charName;
    } else {
        ev.Name = 'Unknown';
    }
}

function enrichSkillCast(ev) {
    const s = skillTable.get(ev.SkillId);
    if (s) {
        ev.Name = s.skillName || 'Unknown';
        ev.Owner = s.ownerName;
        ev.SkillType = s.skillType;
        ev.FCPath = s.fcPath;
    } else {
        ev.Name = 'Unknown';
    }
}

export function enrichEvent(ev) {
    switch (ev.Type) {
        case 'Hit':
            enrichHit(ev);
            break;
        case 'Buff':
            enrichBuff(ev);
            break;
        case 'Skill Cast':
            enrichSkillCast(ev);
            break;
        case 'Record':
        case 'Origin':
            ev._recordId = _nextRecordId++;
            setOriginRecord(ev);
            snapshotRecordGems(ev);
            ev._emblemRows = null;
            break;
    }
}
