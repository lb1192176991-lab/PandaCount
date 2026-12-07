import { LEGACY_TOKEN_KEY, consumeLinkToken, parsePastedLink, watchLinkFragments } from './link';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd';

function fakeHistory() {
  const calls: string[] = [];
  return { calls, replaceState: (_: unknown, __: string, url?: string | URL | null) => calls.push(String(url)) };
}

describe('consumeLinkToken', () => {
  beforeEach(() => localStorage.clear());

  it('legge il token dal fragment e lo toglie dalla barra', () => {
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/g', hash: `#${TOKEN}` }, h, localStorage)).toEqual({ token: TOKEN });
    expect(h.calls).toEqual(['/g']);
    expect(h.calls.join()).not.toContain(TOKEN);
  });

  it('accetta /g/ e ignora gli altri percorsi', () => {
    expect(consumeLinkToken({ pathname: '/g/', hash: `#${TOKEN}` }, fakeHistory(), localStorage)).toEqual({ token: TOKEN });
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/movimenti', hash: `#${TOKEN}` }, h, localStorage)).toBeNull();
    expect(h.calls).toEqual([]);
  });

  it('un fragment non plausibile viene comunque tolto e segnalato come link rifiutato', () => {
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/g', hash: '#<script>' }, h, localStorage)).toEqual({ token: null });
    expect(h.calls).toEqual(['/g']);
  });

  it('migra il token della pagina segnaposto', () => {
    localStorage.setItem(LEGACY_TOKEN_KEY, TOKEN);
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/', hash: '' }, h, localStorage)).toEqual({ token: TOKEN });
    expect(localStorage.getItem(LEGACY_TOKEN_KEY)).toBeNull();
    expect(h.calls).toEqual(['/g']);
  });
});

describe('watchLinkFragments', () => {
  beforeEach(() => localStorage.clear());

  it('consuma il fragment incollato nella scheda già aperta su /g (hashchange)', () => {
    const target = new EventTarget();
    const loc = { pathname: '/g', hash: '' };
    const h = fakeHistory();
    const links: unknown[] = [];
    const check = watchLinkFragments(target, loc, h, localStorage, (l) => links.push(l));
    check();
    expect(links).toEqual([]);
    loc.hash = `#${TOKEN}`;
    target.dispatchEvent(new Event('hashchange'));
    expect(links).toEqual([{ token: TOKEN }]);
    expect(h.calls).toEqual(['/g']);
  });

  it('dopo una navigazione verso /g con fragment il controllo consuma il token', () => {
    const loc = { pathname: '/g', hash: '#corto' };
    const h = fakeHistory();
    const links: unknown[] = [];
    watchLinkFragments(new EventTarget(), loc, h, localStorage, (l) => links.push(l))();
    expect(links).toEqual([{ token: null }]);
    expect(h.calls).toEqual(['/g']);
  });
});

describe('parsePastedLink', () => {
  it("accetta l'URL intero o il solo token", () => {
    expect(parsePastedLink(` https://conti.example.org/g#${TOKEN} `)).toEqual({ token: TOKEN });
    expect(parsePastedLink(`conti.example.org/g/#${TOKEN}`)).toEqual({ token: TOKEN });
    expect(parsePastedLink(`/g#${TOKEN}`)).toEqual({ token: TOKEN });
    expect(parsePastedLink(TOKEN)).toEqual({ token: TOKEN });
  });

  it('rifiuta testi che non sono un link di gruppo', () => {
    expect(parsePastedLink('   ')).toBeNull();
    expect(parsePastedLink('ciao')).toEqual({ token: null });
    expect(parsePastedLink(`https://conti.example.org/movimenti#${TOKEN}`)).toEqual({ token: null });
    expect(parsePastedLink('https://conti.example.org/g#<script>')).toEqual({ token: null });
  });
});
