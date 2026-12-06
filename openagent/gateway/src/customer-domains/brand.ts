/**
 * Brand-name impersonation: a caller-supplied name or text that contains the
 * platform's brand as a word ("Visca Security", "VISCA-billing",
 * "ViscaSupport", "Vіsca" with a Cyrillic і) is refused, unless the owner is
 * one of the platform's own organizations. Letters that only contain the
 * brand ("Viscacha", "Viscardi") are not the word.
 */

// Latin look-alikes (Cyrillic, Greek) and digit substitutions for brand letters.
const LOOKALIKES: Readonly<Record<string, string>> = {
  'а': 'a', 'α': 'a', 'А': 'A', 'Α': 'A', '4': 'a', '@': 'a',
  'с': 'c', 'ϲ': 'c', 'С': 'C', 'Ϲ': 'C',
  'і': 'i', 'ι': 'i', 'І': 'I', 'Ι': 'I', '1': 'i', '|': 'i', '!': 'i',
  'ѕ': 's', 'Ѕ': 'S', '5': 's', '$': 's',
  'ν': 'v', 'ѵ': 'v', 'Ѵ': 'V',
  'о': 'o', 'ο': 'o', 'О': 'O', 'Ο': 'O', '0': 'o',
  'е': 'e', 'Е': 'E', 'р': 'p', 'Р': 'P', 'х': 'x', 'Х': 'X',
};

/** Splits into words after folding width, accents and look-alikes; a case change (`ViscaSupport`) starts a word. */
export function brandWords(value: string): string[] {
  const folded = [...value.normalize('NFKD').replace(/\p{M}+/gu, '')]
    .map((character) => LOOKALIKES[character] ?? character)
    .join('');
  const split = (text: string) => text.toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
  // Both readings: `V1SCA` folds to `ViSCA` (one word), `ViscaSupport` is two.
  return [...new Set([...split(folded), ...split(folded.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2'))])];
}

export function containsBrandWord(value: string, brands: readonly string[]): boolean {
  if (brands.length === 0) return false;
  return brandWords(value).some((word) => brands.includes(word));
}

/** Every caller-written text in a request: names, titles, notes, summaries (not URLs, codes or addresses). */
export function callerTexts(variables: unknown, path = ''): Array<{ field: string; value: string }> {
  if (typeof variables === 'string') {
    const key = path.split('.').at(-1)?.replace(/\[\d+\]$/u, '') ?? '';
    if (key.endsWith('url') || key === 'code' || key.endsWith('email')) return [];
    return [{ field: path, value: variables }];
  }
  if (Array.isArray(variables)) return variables.flatMap((item, index) => callerTexts(item, `${path}[${index}]`));
  if (variables && typeof variables === 'object') {
    return Object.entries(variables).flatMap(([key, value]) => callerTexts(value, path ? `${path}.${key}` : key));
  }
  return [];
}
