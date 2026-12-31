// Canonical Lightning data CDN (served from bitcoindatalabs/lightning-data via GitHub Pages with CORS *)
const DEFAULT_CDN_BASE = "https://bitcoindatalabs.org/lightning-data/data/";

function resolveBase() {
    if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        if (params.get("local") === "1") return "data/";
        if (window.LN_DATA_BASE) return window.LN_DATA_BASE;
    }
    return DEFAULT_CDN_BASE;
}

export const LN_DATA_BASE = resolveBase();

export function lnDataUrl(relPath) {
    const p = String(relPath || "");
    if (p.startsWith("http://") || p.startsWith("https://")) return p;
    const clean = p.replace(/^(\.?\/)?data\//, "");
    return LN_DATA_BASE + clean;
}
