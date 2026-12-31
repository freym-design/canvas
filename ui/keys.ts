// Letter keys in any keyboard layout. A key with a Latin
// letter keeps its letter (QWERTY, AZERTY and Dvorak work by the letter printed on the key, as in
// Figma); a key with another letter (Russian "м", Ukrainian, Greek …) counts as the Latin letter of
// the same button on a US keyboard: e.code "KeyV" → "v". Other keys give e.key in lower case: a
// sign stays a sign (Dvorak's "." sits on the E button and must not pick the Edit tool).
export function keyLetter(e: { key: string; code?: string }): string {
  const k = e.key.toLowerCase();
  if (/^[a-z]$/.test(k)) return k;
  const m = /^Key([A-Z])$/.exec(e.code ?? "");
  return m && /^\p{L}$/u.test(k) ? m[1].toLowerCase() : k;
}

/** The key belongs to an input method (Japanese, Chinese …): its Enter or Esc picks or drops a word and
 *  must not close the field. 229 = Safari, which ends the composition before the key comes. */
export const composing = (e: { isComposing: boolean; keyCode: number }): boolean => e.isComposing || e.keyCode === 229;
