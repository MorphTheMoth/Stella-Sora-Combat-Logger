// Compare saved record data, not display descriptions or transient effect keys.
export function recordEditFingerprint(snapshot) {
    const sorted = rows => [...(rows || [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const canonical = value => {
        if (Array.isArray(value)) return value.map(canonical);
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
        }
        return value;
    };
    return JSON.stringify(canonical({
        characters: sorted(snapshot.characters),
        potentials: sorted(snapshot.potentials),
        skills: sorted(snapshot.skills),
        charactersLevel: sorted(snapshot.charactersLevel),
        notes: sorted(snapshot.notes),
        discs: sorted(snapshot.discs),
        build: snapshot.build || 0,
        talentGroups: sorted(snapshot.talentGroups),
    }));
}
