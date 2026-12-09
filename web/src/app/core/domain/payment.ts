import type { Member } from '../http/api';
import { centsToDecimalString } from './money';

// Dati di pagamento di un membro (IBAN, PayPal.me, nota). Stesse regole di PandaCount.Shared/Contracts.Payment.cs:
// il server valida comunque; qui servono per avvisare subito nel form e per comporre il link di PayPal.

export const MIN_IBAN_LENGTH = 15;
export const MAX_IBAN_LENGTH = 34;
export const MAX_PAYPAL_ME_LENGTH = 20;
export const MAX_PAYMENT_NOTE_LENGTH = 200;

/** Dati di pagamento di un membro, null se non ne ha (come `MemberDto.payment`). */
export type MemberPayment = NonNullable<Member['payment']>;

/** IBAN senza spazi e in maiuscolo. */
export function normalizeIban(text: string): string {
  return text.replace(/\s+/g, '').toUpperCase();
}

/** Controllo modulo 97 (ISO 13616) di un IBAN già normalizzato. */
export function isValidIban(iban: string): boolean {
  if (iban.length < MIN_IBAN_LENGTH || iban.length > MAX_IBAN_LENGTH) return false;
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]+$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const c of rearranged) {
    const code = c.charCodeAt(0);
    const value = code <= 57 ? code - 48 : code - 55; // '0'..'9' → 0..9, 'A'..'Z' → 10..35
    remainder = (remainder * (value < 10 ? 10 : 100) + value) % 97;
  }
  return remainder === 1;
}

/** IBAN in gruppi di quattro caratteri, più facile da leggere e confrontare ("IT60 X054 2811 …"). */
export function formatIban(iban: string): string {
  return iban.replace(/(.{4})(?=.)/g, '$1 ');
}

/** Errore da mostrare sotto il campo IBAN, null se va bene (anche vuoto). */
export function ibanError(text: string): string | null {
  const iban = normalizeIban(text);
  if (!iban) return null;
  if (iban.length < MIN_IBAN_LENGTH || iban.length > MAX_IBAN_LENGTH) {
    return $localize`:@@core.payment.ibanLength:L'IBAN deve avere da ${MIN_IBAN_LENGTH}:min: a ${MAX_IBAN_LENGTH}:max: caratteri (spazi esclusi).`;
  }
  return isValidIban(iban) ? null : $localize`:@@core.payment.ibanInvalid:L'IBAN non è valido: controlla di averlo copiato per intero e senza errori.`;
}

/**
 * Nome del link PayPal.me: accetta anche il link intero (`https://paypal.me/nome`, `paypal.me/nome`) o `@nome`.
 * Null se non è un nome valido (lettere e cifre, al massimo 20); stringa vuota se il campo è vuoto.
 */
export function normalizePaypalMe(text: string): string | null {
  let name = text.trim();
  if (!name) return '';
  for (const prefix of ['https://', 'http://', 'www.', 'paypal.me/', '@']) {
    if (name.toLowerCase().startsWith(prefix)) name = name.slice(prefix.length);
  }
  name = name.replace(/\/+$/, '');
  return new RegExp(`^[A-Za-z0-9]{1,${MAX_PAYPAL_ME_LENGTH}}$`).test(name) ? name : null;
}

export function paypalMeError(text: string): string | null {
  return normalizePaypalMe(text) === null
    ? $localize`:@@core.payment.paypalInvalid:Il nome PayPal.me può avere solo lettere e cifre, al massimo ${MAX_PAYPAL_ME_LENGTH}:max: (es. «mariorossi» per paypal.me/mariorossi).`
    : null;
}

/**
 * Link di pagamento PayPal.me. Con l'euro come valuta del gruppo porta anche l'importo
 * (`https://paypal.me/nome/12.50EUR`); con altre valute solo il nome, e l'importo lo scrive chi paga.
 * Il nome è già validato dal server (solo lettere e cifre): l'URL non può puntare altrove.
 */
export function paypalMeUrl(name: string, cents: number, currency: string): string | null {
  if (!/^[A-Za-z0-9]{1,20}$/.test(name)) return null;
  const base = `https://paypal.me/${name}`;
  return currency === 'EUR' && cents > 0 ? `${base}/${centsToDecimalString(cents)}EUR` : base;
}

/** Dati di pagamento da mostrare per un membro; null se non ne ha. */
export function paymentOf(members: readonly Member[], memberId: string): MemberPayment | null {
  const p = members.find((m) => m.id === memberId)?.payment;
  return p && (p.iban || p.paypalMe || p.note) ? p : null;
}
