import type { Member } from '../http/api';
import { formatIban, ibanError, isValidIban, normalizeIban, normalizePaypalMe, paymentOf, paypalMeError, paypalMeUrl } from './payment';

describe('IBAN', () => {
  it('controllo modulo 97 sugli IBAN normalizzati (stessi casi dei test C#)', () => {
    for (const iban of ['IT60X0542811101000000123456', 'GB82WEST12345698765432', 'DE89370400440532013000', 'NO9386011117947', 'LC55HEMM000100010012001200023015']) {
      expect(isValidIban(iban)).toBe(true);
    }
    for (const iban of [
      'IT60X0542811101000000123457',
      'IT06X0542811101000000123456',
      '1T60X0542811101000000123456',
      'ITX0X0542811101000000123456',
      'IT60X05428111010000001234-6',
      'NO938601111794',
      'it60x0542811101000000123456',
    ]) {
      expect(isValidIban(iban)).toBe(false);
    }
  });

  it('spazi tolti e maiuscole; in lettura a gruppi di quattro', () => {
    expect(normalizeIban(' it60 x054 2811\t1010 0000 0123 456 ')).toBe('IT60X0542811101000000123456');
    expect(formatIban('IT60X0542811101000000123456')).toBe('IT60 X054 2811 1010 0000 0123 456');
    expect(formatIban('DE89370400440532013000')).toBe('DE89 3704 0044 0532 0130 00');
  });

  it('messaggi: vuoto va bene, lunghezza sbagliata e cifre di controllo sbagliate no', () => {
    expect(ibanError('')).toBeNull();
    expect(ibanError('it60 x054 2811 1010 0000 0123 456')).toBeNull();
    expect(ibanError('IT60')).toBe("L'IBAN deve avere da 15 a 34 caratteri (spazi esclusi).");
    expect(ibanError('IT60X0542811101000000123457')).toContain('non è valido');
  });
});

describe('PayPal.me', () => {
  it('accetta il nome, @nome o il link intero e tiene solo il nome', () => {
    expect(normalizePaypalMe('mariorossi')).toBe('mariorossi');
    expect(normalizePaypalMe(' @MarioRossi ')).toBe('MarioRossi');
    expect(normalizePaypalMe('paypal.me/mariorossi')).toBe('mariorossi');
    expect(normalizePaypalMe('https://www.paypal.me/Mario82/')).toBe('Mario82');
    expect(normalizePaypalMe('   ')).toBe('');
    expect(paypalMeError('')).toBeNull();
  });

  it('rifiuta tutto quello che non è lettere e cifre (al massimo 20)', () => {
    for (const text of ['mario rossi', 'mario.rossi', 'https://paypal.me/mario/10EUR', 'https://example.com/mario', 'a'.repeat(21), 'paypal.me/', 'javascript:alert(1)']) {
      expect(normalizePaypalMe(text)).toBeNull();
    }
    expect(paypalMeError('mario rossi')).toContain('solo lettere e cifre, al massimo 20');
  });

  it("link con l'importo solo per l'euro; mai un URL con un nome non valido", () => {
    expect(paypalMeUrl('mariorossi', 1230, 'EUR')).toBe('https://paypal.me/mariorossi/12.30EUR');
    expect(paypalMeUrl('mariorossi', 5, 'EUR')).toBe('https://paypal.me/mariorossi/0.05EUR');
    expect(paypalMeUrl('mariorossi', 123456, 'EUR')).toBe('https://paypal.me/mariorossi/1234.56EUR');
    expect(paypalMeUrl('mariorossi', 1230, 'USD')).toBe('https://paypal.me/mariorossi');
    expect(paypalMeUrl('mario/../x', 1230, 'EUR')).toBeNull();
    expect(paypalMeUrl('', 1230, 'EUR')).toBeNull();
  });
});

describe('paymentOf', () => {
  const members = [
    { id: 'a', name: 'Anna', payment: { iban: 'IT60X0542811101000000123456', paypalMe: null, note: null } },
    { id: 'b', name: 'Bruno', payment: null },
    { id: 'c', name: 'Carla', payment: { iban: null, paypalMe: null, note: null } },
    { id: 'd', name: 'Dario' },
  ] as unknown as Member[];

  it('dati di pagamento del membro, null se non ne ha (anche nei dati salvati prima di questa funzione)', () => {
    expect(paymentOf(members, 'a')?.iban).toBe('IT60X0542811101000000123456');
    expect(paymentOf(members, 'b')).toBeNull();
    expect(paymentOf(members, 'c')).toBeNull();
    expect(paymentOf(members, 'd')).toBeNull();
    expect(paymentOf(members, 'x')).toBeNull();
  });
});
