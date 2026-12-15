// ─── core/art.js ──────────────────────────────────────────────────────────────
// Remote art URLs, element tints, and portrait/disc fallback helpers shared by
// Record, Effect Impact, and Emblems Comparison.

export const REC_NEBULA = 'https://raw.githubusercontent.com/MorphTheMoth/Nebula-Record-Builder/main/data/';
export const REC_ASSETS = 'https://raw.githubusercontent.com/AutumnVN/ssassets/main/';
const HUB_ICONS_FALLBACK = 'https://raw.githubusercontent.com/MorphTheMoth/Stella-Sora-Combat-Logger/main/Log%20Viewer/src/icons/';
export const HUB_POT_ICON_URL = '/src/icons/pot.webp';
export const HUB_POT_ICON_FALLBACK_URL = `${HUB_ICONS_FALLBACK}pot.webp`;
export const HUB_EMBLEM_ICON_URL = '/src/icons/emblem.webp';
export const HUB_EMBLEM_ICON_FALLBACK_URL = `${HUB_ICONS_FALLBACK}emblem.webp`;
export const TOUGHNESS_BROKEN_ICON_URL = '/src/icons/break.webp';
export const TOUGHNESS_BROKEN_ICON_FALLBACK_URL = `${HUB_ICONS_FALLBACK}break.webp`;
const REC_HEAD_VARIANT = '02';

export function recHeadUrl(charId) {
    return `${REC_ASSETS}export/assets/assetbundles/icon/head/head_${charId}${REC_HEAD_VARIANT}_XXL.webp`;
}

export function recHeadFallbackUrl(charId) {
    return `${REC_NEBULA}heads/head_${charId}${REC_HEAD_VARIANT}_XL.webp`;
}

export function recPotUrl(potId) {
    return `${REC_ASSETS}potential/${potId}.webp`;
}

export function recNoteUrl(noteId) {
    return `${REC_NEBULA}notes/note_${noteId}_S.webp`;
}

export function recElemBadgeUrl(elem) {
    const key = elem && elem !== 'All' && elem !== '__all' ? elem : 'None';
    return `${REC_NEBULA}disc%20badges/${encodeURIComponent(key)}.avif`;
}

export function recDiscUrl(discId) {
    const s = String(discId);
    const tid = s.length === 6 && s.startsWith('21') ? s.slice(2) : s;
    return `${REC_ASSETS}export/assets/assetbundles/icon/outfit/outfit_${tid}_a.webp`;
}

export function recMonsterUrl(iconPath) {
    if (!iconPath || typeof iconPath !== 'string') return '';
    const filename = iconPath.replace(/^\/+/, '').split('/').pop();
    if (!filename) return '';
    return `${REC_NEBULA}monsters/${filename}.webp`;
}

export function recMonsterFallbackUrl(iconPath) {
    if (!iconPath || typeof iconPath !== 'string') return '';
    const parts = iconPath.replace(/^\/+/, '').split('/');
    const filename = parts.pop();
    if (!filename) return '';
    const dir = parts.map(p => p.toLowerCase()).join('/');
    return `${REC_ASSETS}export/assets/assetbundles/${dir ? dir + '/' : ''}${filename}.webp`;
}

export function recDiscTag(discId) {
    const s = String(discId);
    const tid = s.length === 6 && s.startsWith('21') ? s.slice(2) : s;
    return tid.slice(-3);
}

export const REC_ELEM_TINT = {
    Aqua: 'rgba(0, 255, 255, 0.22)',
    Ignis: 'rgba(255, 80, 40, 0.22)',
    Ventus: 'rgba(100, 200, 100, 0.22)',
    Terra: 'rgba(146, 83, 44, 0.32)',
    Lux: 'rgba(255, 230, 70, 0.28)',
    Umbra: 'rgba(120, 80, 160, 0.22)',
};

export const ELEM_ACCENT = {
    Ignis: '#ff6a45',
    Aqua: '#38d9f5',
    Terra: '#d48b4b',
    Ventus: '#5cd67d',
    Lux: '#f5d442',
    Umbra: '#a97ef5',
    Other: '#8a94a6',
};

export const ELEM_ORDER = ['Ignis', 'Aqua', 'Terra', 'Ventus', 'Lux', 'Umbra', 'Other'];

export function recInitials(name) {
    const parts = String(name).replace(/[^\p{L}\p{N} ]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
}
