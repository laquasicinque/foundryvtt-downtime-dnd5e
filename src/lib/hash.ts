/** Hashing for ids. Not cryptographic. */

/** cyrb53: a fast 53-bit string hash (public domain, by bryc). */
function cyrb53(text: string, seed: number): number {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
    h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
    h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** `length` lowercase letters and digits that depend on all of `text`. */
export function hashChars(text: string, length: number): string {
    let out = "";
    // Each round adds the 8 lowest base-36 digits of a differently seeded hash.
    for (let seed = 0; out.length < length; seed++)
        out += cyrb53(text, seed).toString(36).padStart(8, "0").slice(-8);
    return out.slice(0, length);
}
