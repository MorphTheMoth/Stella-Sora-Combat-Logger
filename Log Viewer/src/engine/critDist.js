// ─── engine/critDist.js ───────────────────────────────────────────────────────
// Pure Monte Carlo Crit Distribution computation. Runs synchronously inside
// the Web Worker (zero main-thread blocking, dead _normalCdf branch removed).

const PCTS = [99, 95, 90, 75, 50, 25, 10, 5, 1];

// hitSamples: [{ finalDamage, critRate, critDmg, isCrit }]
export function computeCritDist(hitSamples) {
    if (!hitSamples || !hitSamples.length) return { empty: 'no-hits' };

    let totalBaseDmg = 0;
    let actualExtra = 0;
    let actualTotal = 0;
    const entries = [];

    for (let i = 0; i < hitSamples.length; i++) {
        const h = hitSamples[i];
        const cr = h.critRate;
        const cd = h.critDmg != null ? h.critDmg : 1;
        const fd = Number(h.finalDamage) || 0;
        actualTotal += fd;
        const base = (h.isCrit && cd !== 0 && cd !== 1) ? fd / cd : fd;
        totalBaseDmg += base;
        const s = base * (cd - 1);
        if (h.isCrit) actualExtra += s;
        if (cr && s) {
            const varI = cr * (1 - cr) * s * s;
            entries.push({ cr, s, varI, mean: s * cr });
        }
    }

    if (!entries.length) return { empty: 'no-crit-var' };

    let expectedExtra = 0, varianceSum = 0, varianceSqSum = 0;
    for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        expectedExtra += e.mean;
        varianceSum += e.varI;
        varianceSqSum += e.varI * e.varI;
    }
    const nEff = varianceSum > 0 && varianceSqSum > 0 ? varianceSum * varianceSum / varianceSqSum : 0;
    const expectedTotal = totalBaseDmg + expectedExtra;

    entries.sort((a, b) => b.varI - a.varI);
    const keep = [];
    let cumVar = 0, remMean = 0, remVar = 0;
    for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const wouldKeep = keep.length < 400 && (cumVar / varianceSum < 0.995 || e.varI / varianceSum > 2e-4);
        if (wouldKeep) { keep.push(e); cumVar += e.varI; }
        else { remMean += e.mean; remVar += e.varI; }
    }
    const simEntries = keep.length ? keep : entries;

    let trials = 30000;
    if (simEntries.length > 300) trials = 20000;
    if (simEntries.length > 800) trials = 12000;
    if (simEntries.length > 1500) trials = 8000;

    let spare = null;
    const randn = () => {
        if (spare !== null) { const v = spare; spare = null; return v; }
        let u = 0, v = 0;
        while (u === 0) u = Math.random();
        while (v === 0) v = Math.random();
        const mag = Math.sqrt(-2 * Math.log(u));
        spare = mag * Math.sin(2 * Math.PI * v);
        return mag * Math.cos(2 * Math.PI * v);
    };

    const remStd = Math.sqrt(Math.max(0, remVar));
    const remIsNormal = remVar > 0 && (entries.length - simEntries.length) > 30;
    const totalsMC = new Float64Array(trials);

    for (let t = 0; t < trials; t++) {
        let extra = 0;
        for (let i = 0; i < simEntries.length; i++) {
            if (Math.random() < simEntries[i].cr) extra += simEntries[i].s;
        }
        if (remIsNormal) extra += remMean + randn() * remStd;
        else if (remVar) extra += remMean;
        totalsMC[t] = totalBaseDmg + extra;
    }

    totalsMC.sort();

    const percentileTotals = {};
    for (const p of PCTS) {
        const rank = (p / 100) * (trials - 1);
        const lo = Math.floor(rank), hi = Math.ceil(rank);
        percentileTotals[p] = lo === hi
            ? totalsMC[lo]
            : totalsMC[lo] * (hi - rank) + totalsMC[hi] * (rank - lo);
    }

    let less = 0, equal = 0;
    for (let t = 0; t < trials; t++) {
        const v = totalsMC[t];
        if (v < actualTotal) less++;
        else if (v === actualTotal) equal++;
    }
    const myPct = (less + equal * 0.5) / trials * 100;
    const se = Math.sqrt(myPct * (100 - myPct) / trials);
    const pracErrPct = 1.96 * se;

    return {
        empty: null,
        actualTotal,
        expectedTotal,
        myPct,
        pracErrPct,
        pctLower: Math.max(0, myPct - pracErrPct),
        pctUpper: Math.min(100, myPct + pracErrPct),
        nEff,
        percentileTotals,
        pcts: PCTS,
    };
}
