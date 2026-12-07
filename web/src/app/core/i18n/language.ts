/**
 * Lingua dell'interfaccia. I testi sono marcati con i18n (template) e $localize (TypeScript), con ID
 * stabili; il catalogo è src/locale/messages.json (`npm run extract-i18n`). L'italiano è la lingua
 * sorgente: i testi sono già nel codice e non si scarica nulla.
 *
 * Per un'altra lingua: un file /i18n/<lingua>.json (formato "simple JSON" di extract-i18n, in public/i18n/)
 * caricato con loadTranslations() PRIMA di bootstrapApplication (main.ts). $localize traduce ogni testo
 * la prima volta che lo valuta: per questo niente $localize a livello di modulo (regola ESLint), solo
 * dentro funzioni, getter o campi delle classi.
 */
export const SOURCE_LANGUAGE = 'it';

/** Lingue con una traduzione in public/i18n/<lingua>.json. Per ora nessuna: solo italiano. */
export const TRANSLATED_LANGUAGES: readonly string[] = [];

/** Prima lingua preferita (es. navigator.languages) tra quelle tradotte; altrimenti la lingua sorgente. */
export function pickLanguage(preferred: readonly string[], available: readonly string[] = TRANSLATED_LANGUAGES): string {
  for (const tag of preferred) {
    const lang = tag.toLowerCase().split('-')[0];
    if (lang === SOURCE_LANGUAGE) return SOURCE_LANGUAGE;
    if (available.includes(lang)) return lang;
  }
  return SOURCE_LANGUAGE;
}

/** Formato "simple JSON" di `ng extract-i18n --format=json`: ID → testo tradotto. */
export interface TranslationFile {
  locale: string;
  translations: Record<string, string>;
}

/**
 * Scarica /i18n/<lingua>.json e lo passa a loadTranslations(). Per la lingua sorgente non fa nulla
 * (nessuna richiesta). @angular/localize è importato solo qui, quindi fuori dal bundle principale.
 */
export async function loadLanguage(lang: string, doc: Document = document, fetchFn: typeof fetch = fetch): Promise<void> {
  if (lang === SOURCE_LANGUAGE) return;
  const res = await fetchFn(`/i18n/${encodeURIComponent(lang)}.json`);
  if (!res.ok) throw new Error(`Traduzione ${lang} non disponibile (${res.status})`);
  const file = (await res.json()) as TranslationFile;
  const { loadTranslations } = await import('@angular/localize');
  loadTranslations(file.translations);
  doc.documentElement.lang = lang;
}
