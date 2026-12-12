// Classify a compact log without changing its contents.
function timeSeconds(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string' || !value.trim()) return null;
    const text = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
    const parts = text.split(':');
    if ((parts.length !== 2 && parts.length !== 3) ||
        parts.some(part => !/^\d+(?:\.\d+)?$/.test(part))) return null;
    const numbers = parts.map(Number);
    return numbers.reduce((total, part) => total * 60 + part, 0);
}

// Records may be emitted twice with different event times. Compare their
// contents, including nested values and array order, independent of key order.
function stableJson(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
}

function recordContents(ev) {
    if (ev.Record && typeof ev.Record === 'object' && !Array.isArray(ev.Record)) return ev.Record;
    const { Type, Time, ...contents } = ev;
    return contents;
}

export function auditCompactLog(doc) {
    const events = Array.isArray(doc?.events) ? doc.events : [];
    const reasons = [];
    let firstRecord = null;
    let differentRecords = false;
    let hits = 0;
    let previous = null;
    let backwards = false;
    let missingTime = false;
    for (const ev of events) {
        if (ev?.Type === 'Record' || ev?.Type === 'Origin') {
            const record = stableJson(recordContents(ev));
            if (firstRecord === null) firstRecord = record;
            else if (record !== firstRecord) differentRecords = true;
        }
        if (ev?.Type !== 'Hit') continue;
        hits++;
        const time = timeSeconds(ev.Time);
        if (time == null) { missingTime = true; continue; }
        // Hits logged from different threads can arrive a few frames out of
        // order; small reversals are not a separate run.
        if (previous != null && time < previous - 0.1) backwards = true;
        previous = previous == null ? time : Math.max(previous, time);
    }
    if (firstRecord === null) reasons.push('No record was found.');
    else if (differentRecords) reasons.push('The log contains different records.');
    if (!hits) reasons.push('No hit events were found.');
    if (missingTime) reasons.push('Some hits have missing or invalid timestamps.');
    if (backwards) reasons.push('Hit timestamps go backwards.');
    return { testing: reasons.length > 0, reasons };
}
