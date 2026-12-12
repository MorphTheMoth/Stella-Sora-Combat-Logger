// Character colors are parsed from the server's synchronized datamine.
export const CHAR_BG_COLORS = {};

export async function loadCharacterColors() {
    try {
        const response = await fetch('/api/character-colors', { cache: 'no-cache' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const colors = await response.json();
        if (!colors || typeof colors !== 'object' || Array.isArray(colors)) throw new Error('Invalid color data');
        for (const key of Object.keys(CHAR_BG_COLORS)) delete CHAR_BG_COLORS[key];
        Object.assign(CHAR_BG_COLORS, colors);
    } catch (error) {
        console.warn('[colors] Character colors unavailable:', error);
    }
}
