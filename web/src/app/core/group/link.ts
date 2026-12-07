// Link di un gruppo: /g#<token> e il link personale /g#<token>.<memberId>.<chiave>. Lettura del fragment,
// del link incollato a mano e del token della vecchia pagina segnaposto. Solo funzioni pure: nessuno stato.

/** Chiave usata dalla pagina segnaposto prima del frontend Angular: migrata e rimossa. */
export const LEGACY_TOKEN_KEY = 'pandacount.token';

/** Coda di un link personale: il membro e la chiave monouso che fa registrare la chiave di questo dispositivo. */
export interface PersonalLink {
  memberId: string;
  key: string;
}

/**
 * Fragment di un link di gruppo: token plausibile, oppure null se il fragment c'era ma non è un link valido.
 * Un link personale ha in coda membro e chiave: `<token>.<memberId>.<chiave>`.
 */
export interface LinkFragment {
  token: string | null;
  personal?: PersonalLink;
}

/**
 * Legge il fragment di un link: `<token>` (link del gruppo) oppure `<token>.<memberId>.<chiave>` (link
 * personale). Il punto non compare né nel token né nella chiave (base64url) né nell'id (UUID): il formato
 * non è ambiguo, e una versione vecchia dell'app rifiuta il link personale invece di leggerlo male.
 */
export function parseLinkFragment(fragment: string): LinkFragment {
  const parts = fragment.trim().split('.');
  if (parts.length === 1) return { token: isPlausibleToken(parts[0]) ? parts[0] : null };
  const [token, memberId, key] = parts;
  if (parts.length !== 3 || !isPlausibleToken(token) || !isMemberId(memberId) || !isMemberKey(key)) return { token: null };
  return { token, personal: { memberId: memberId.toLowerCase(), key } };
}

/** Link personale completo: il link del gruppo con in coda il membro e la chiave monouso. */
export function personalLinkUrl(origin: string, token: string, memberId: string, key: string): string {
  return `${origin}/g#${token}.${memberId}.${key}`;
}

/** Id di un membro (UUID). */
export function isMemberId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** Chiave di un membro: 32 byte casuali in base64url senza padding, 43 caratteri. */
export function isMemberKey(key: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(key);
}

/**
 * Legge il token dal fragment del link (/g#<token>, o il link personale /g#<token>.<membro>.<chiave>) e lo
 * toglie subito dalla barra degli indirizzi
 * con history.replaceState. Si chiama all'avvio (prima del router) e a ogni navigazione o hashchange
 * (link incollato nella stessa scheda). Migra anche il token della pagina segnaposto.
 * Restituisce null se l'URL non è un link di gruppo.
 */
export function consumeLinkToken(loc: Pick<Location, 'pathname' | 'hash'>, history: Pick<History, 'replaceState'>, storage: Storage): LinkFragment | null {
  const legacy = storage.getItem(LEGACY_TOKEN_KEY);
  if (legacy !== null) storage.removeItem(LEGACY_TOKEN_KEY);

  const isLinkPath = /^\/g\/?$/i.test(loc.pathname);
  if (isLinkPath && loc.hash.length > 1) {
    const fragment = loc.hash.slice(1);
    // Il fragment sparisce dalla cronologia: resta /g, la pagina che completa l'ingresso.
    history.replaceState(null, '', '/g');
    return parseLinkFragment(fragment);
  }
  if (legacy && isPlausibleToken(legacy)) {
    history.replaceState(null, '', '/g');
    return { token: legacy };
  }
  return null;
}

/**
 * Consuma il fragment a ogni hashchange (link /g#<token> incollato nella scheda già aperta su /g:
 * il browser non ricarica la pagina) e quando lo chiede il chiamante (fine di una navigazione).
 * Restituisce la funzione di controllo, da chiamare anche dopo ogni navigazione del router.
 */
export function watchLinkFragments(
  target: Pick<EventTarget, 'addEventListener'>,
  loc: Pick<Location, 'pathname' | 'hash'>,
  history: Pick<History, 'replaceState'>,
  storage: Storage,
  onLink: (link: LinkFragment) => void,
): () => void {
  const check = () => {
    const link = consumeLinkToken(loc, history, storage);
    if (link) onLink(link);
  };
  target.addEventListener('hashchange', check);
  return check;
}

/**
 * Link incollato a mano (pagina di benvenuto, utile nella PWA installata su iOS che non vede lo storage di
 * Safari): l'URL intero (https://host/g#<token>, anche senza schema) o il solo token. Vale anche per il
 * link personale (in coda al token: membro e chiave).
 * Restituisce null se il testo è vuoto, { token: null } se non è un link di gruppo valido.
 */
export function parsePastedLink(text: string): LinkFragment | null {
  const t = text.trim();
  if (!t) return null;
  const hash = t.lastIndexOf('#');
  if (hash < 0) return parseLinkFragment(t);
  const before = t.slice(0, hash);
  const fragment = t.slice(hash + 1);
  // Prima del # deve esserci il percorso /g (con o senza host): "…/g#<token>" o "/g/#<token>".
  const isLink = /(^|\/)g\/?$/i.test(before.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, ''));
  return isLink ? parseLinkFragment(fragment) : { token: null };
}

/** Token base64url (il server genera 43 caratteri); scarta valori evidentemente sbagliati. */
export function isPlausibleToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{16,256}$/.test(token);
}
