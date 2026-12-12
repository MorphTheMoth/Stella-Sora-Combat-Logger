// Portable record edits. The log remains the source of the original values.
import { snapshotRecordGems, recomputeRecordEmblemDelta, invalidateRecordEmblemRows } from '../data/recordEffects.js';
import { dcEnsureLevelTables } from './levelTables.js';
import { invalidateRecordSig, bumpLevelState, bumpStateVersion } from './state.js';

const clone = value => JSON.parse(JSON.stringify(value));

export function captureRecordEdits(ctx, record, talentKeys, descriptions) {
    if (!record || !Array.isArray(record.chars)) throw new Error('No record is available to share.');
    const changes = map => [...map].filter(([, value]) => value.change).map(([key, value]) => [key, value.change]);
    return {
        version: 1,
        characters: record.chars.map(ch => ({
            id: ch.charId, gems: clone(ch.gems || []), pots: clone(ch.pots || []), skills: clone(ch.skills || []),
        })),
        potentials: changes(ctx.potLevels),
        skills: changes(ctx.skillLevels),
        charactersLevel: changes(ctx.charLevels),
        notes: changes(ctx.noteLevels),
        discs: [...ctx.discLevels].filter(([, s]) => s.levelChange || s.copiesChange || s.harmonies.some(h => h?.change))
            .map(([key, s]) => [key, s.levelChange || 0, s.copiesChange || 0, s.harmonies.map(h => h?.change || 0)]),
        build: ctx.recordBuildLevel?.change || 0,
        talentKeys: [...talentKeys],
        descriptions,
    };
}

export function applySharedRecord(ctx, record, snapshot, hits) {
    if (!record || snapshot?.version !== 1 || !Array.isArray(snapshot.characters)) throw new Error('Unsupported or invalid shared record edits.');
    if (!Array.isArray(snapshot.talentKeys) || snapshot.talentKeys.some(k => typeof k !== 'string' || k.length > 500)
        || !Number.isInteger(snapshot.build) || Math.abs(snapshot.build) > 200) throw new Error('Invalid shared record edits.');
    if (!record._gemsOrig) snapshotRecordGems(record);
    for (const data of snapshot.characters) {
        const ch = record.chars?.find(c => String(c.charId) === String(data.id));
        if (!ch || !Array.isArray(data.gems) || !Array.isArray(data.pots) || !Array.isArray(data.skills)) throw new Error('Shared record does not match this log.');
        ch.gems = clone(data.gems);
        ch.pots = clone(data.pots);
        ch.skills = clone(data.skills);
    }
    invalidateRecordEmblemRows(record);
    recomputeRecordEmblemDelta(record);
    ctx.originRecord = record;
    invalidateRecordSig(ctx, record);
    dcEnsureLevelTables(ctx, hits, true);
    for (const [field, entries] of [['potLevels', snapshot.potentials], ['skillLevels', snapshot.skills], ['charLevels', snapshot.charactersLevel], ['noteLevels', snapshot.notes]]) {
        if (!Array.isArray(entries)) throw new Error('Invalid shared record levels.');
        for (const [key, change] of entries) {
            const state = ctx[field].get(key);
            if (!state || !Number.isInteger(change) || Math.abs(change) > 200) throw new Error('Shared record level does not match this log.');
            state.change = change;
        }
    }
    if (!Array.isArray(snapshot.discs)) throw new Error('Invalid shared disc edits.');
    for (const [key, level, copies, harmonies] of snapshot.discs) {
        const s = ctx.discLevels.get(key);
        if (!s || !Array.isArray(harmonies) || harmonies.some(n => !Number.isInteger(n) || Math.abs(n) > 200)
            || !Number.isInteger(level) || Math.abs(level) > 200 || !Number.isInteger(copies) || Math.abs(copies) > 200) throw new Error('Invalid shared disc edits.');
        s.levelChange = level;
        s.copiesChange = copies;
        for (let i = 0; i < s.harmonies.length; i++) if (s.harmonies[i]) s.harmonies[i].change = harmonies[i] || 0;
    }
    if (ctx.recordBuildLevel) ctx.recordBuildLevel.change = snapshot.build || 0;
    // Rebuild derives disc levels and harmonies from the saved changes.
    dcEnsureLevelTables(ctx, hits, true);
    bumpLevelState(ctx);
    bumpStateVersion(ctx);
}
