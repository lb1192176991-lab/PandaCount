import { Component, type Type, computed, inject, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { IDBFactory } from 'fake-indexeddb';
import { ActivityPage } from '../../activity/activity';
import { NewsBanner } from '../../entries/news-banner';
import { NewsTag } from '../../entries/news-tag';
import { NewsBadge } from '../../shared/news-badge';
import { Connectivity } from '../http/connectivity';
import { type AuditEvent, GroupApi } from '../http/api';
import { GroupSession } from '../group/session';
import { OFFLINE_IDB } from '../offline/offline-store';
import { News, newsLinkLabel } from './news';
import type { EntryNews, SeenMarker } from './unseen';

// Componenti delle novità: badge della navigazione, avviso e segni nell'elenco, pagina Attività.

const ANNA = 'aaaaaaaa-0000-0000-0000-000000000001';

function fakeNews(init: { count?: number; partial?: boolean; actors?: string[]; mineCount?: number; entries?: Map<string, EntryNews>; marker?: SeenMarker | null } = {}) {
  const seen: (AuditEvent | null | undefined)[] = [];
  return {
    count: signal(init.count ?? 0),
    partial: signal(init.partial ?? false),
    actors: signal(init.actors ?? []),
    mineCount: signal(init.mineCount ?? 0),
    entries: signal(init.entries ?? new Map<string, EntryNews>()),
    markerFor: () => init.marker ?? null,
    markSeen: (latest?: AuditEvent | null) => seen.push(latest),
    seen,
  };
}

const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

@Component({
  selector: 'app-test-nav',
  imports: [NewsBadge],
  template: `<a href="/attivita" [attr.aria-label]="label()">Attività<app-news-badge /></a>`,
})
class TestNav {
  private readonly news = inject(News);
  protected readonly label = computed(() => newsLinkLabel('Attività', this.news.count(), this.news.partial()));
}

describe('novità: badge, avviso e segni', () => {
  beforeEach(() => TestBed.resetTestingModule());

  function render<T>(component: Type<T>, news: ReturnType<typeof fakeNews>) {
    TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: News, useValue: news }] });
    const fixture = TestBed.createComponent(component);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('il badge mostra il numero; il link ha il testo intero per i lettori di schermo', () => {
    const news = fakeNews({ count: 3 });
    const { fixture, el } = render(TestNav, news);
    const link = el.querySelector('a')!;
    expect(text(el.querySelector('.news-badge'))).toBe('3');
    expect(el.querySelector('.news-badge')?.getAttribute('aria-hidden')).toBe('true');
    expect(link.getAttribute('aria-label')).toBe('Attività, 3 novità');

    news.count.set(40);
    news.partial.set(true);
    fixture.detectChanges();
    expect(text(el.querySelector('.news-badge'))).toBe('40+');
    expect(link.getAttribute('aria-label')).toBe('Attività, almeno 40 novità');

    news.count.set(120);
    news.partial.set(false);
    fixture.detectChanges();
    expect(text(el.querySelector('.news-badge'))).toBe('99+');
    expect(link.getAttribute('aria-label')).toBe('Attività, 120 novità');

    news.count.set(0);
    fixture.detectChanges();
    expect(el.querySelector('.news-badge')).toBeNull();
    expect(link.hasAttribute('aria-label')).toBe(false);
  });

  it('l\'avviso dice quante novità e da chi; «Segna come viste» le segna', () => {
    const news = fakeNews({ count: 3, actors: ['Bruno', 'Elena'], mineCount: 2 });
    const { fixture, el } = render(NewsBanner, news);
    expect(text(el.querySelector('.news-banner__title'))).toBe('3 novità da Bruno e Elena');
    expect(text(el.querySelector('.news-banner__mine'))).toBe('2 movimenti ti riguardano');
    const see = el.querySelector<HTMLAnchorElement>('a.btn');
    expect(see?.getAttribute('href')).toBe('/attivita');
    expect(text(see)).toBe('Vedi le novità in Attività');

    el.querySelector<HTMLButtonElement>('button')!.click();
    expect(news.seen).toEqual([undefined]);
    news.count.set(0);
    fixture.detectChanges();
    expect(el.querySelector('.news-banner')).toBeNull();
  });

  it('nell\'elenco: «nuovo», «modificato» e «ti riguarda»', () => {
    const news = fakeNews({
      entries: new Map<string, EntryNews>([
        ['e1', { kind: 'new', mine: false, actors: ['Bruno'] }],
        ['e2', { kind: 'changed', mine: true, actors: ['Carla'] }],
      ]),
    });
    TestBed.configureTestingModule({ providers: [{ provide: News, useValue: news }] });
    const tag = (id: string) => {
      const fixture = TestBed.createComponent(NewsTag);
      fixture.componentRef.setInput('entryId', id);
      fixture.detectChanges();
      return (fixture.nativeElement as HTMLElement).querySelector('.news-tag');
    };
    expect(text(tag('E1'))).toBe('nuovo');
    expect(tag('E1')?.classList.contains('news-tag--mine')).toBe(false);
    expect(text(tag('e2'))).toBe('modificato · ti riguarda');
    expect(tag('e2')?.classList.contains('news-tag--mine')).toBe(true);
    expect(tag('e3')).toBeNull();
  });
});

describe('novità nella pagina Attività', () => {
  beforeEach(() => TestBed.resetTestingModule());

  const at = (id: number) => new Date(Date.UTC(2026, 11, 1, 10, id)).toISOString();
  const ev = (id: number, actor: string, actorMemberId: string | null): AuditEvent =>
    ({
      id,
      createdAt: at(id),
      actor,
      actorMemberId,
      action: 'created',
      entityType: 'member',
      entityId: `m${id}`,
      before: null,
      after: { name: `Membro ${id}` },
      actorVerified: false,
    }) as AuditEvent;
  // Dal più recente: 5 e 3 di altri dopo l'ultima visita, 4 di Anna, 2 e 1 già visti.
  const events = [ev(5, 'Bruno', 'b'), ev(4, 'Anna', ANNA), ev(3, 'Carla', 'c'), ev(2, 'Bruno', 'b'), ev(1, 'admin', null)];

  async function setup(marker: SeenMarker | null) {
    const news = fakeNews({ count: 2, marker });
    const api = { client: { GET: () => Promise.resolve({ data: { items: events, page: 1, pageSize: 50, totalCount: events.length }, response: new Response() }) } };
    const session = {
      group: signal({ groupId: 'g1' }),
      memberId: signal(ANNA),
      members: signal([]),
      currency: signal('EUR'),
      readOnly: signal(false),
      version: signal(0),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: News, useValue: news },
        { provide: GroupApi, useValue: api },
        { provide: GroupSession, useValue: session },
        { provide: Connectivity, useValue: { offline: signal(false) } },
        { provide: OFFLINE_IDB, useValue: new IDBFactory() },
      ],
    });
    const fixture = TestBed.createComponent(ActivityPage);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).querySelectorAll('.events > li')).toHaveLength(5);
    });
    return { el: fixture.nativeElement as HTMLElement, news };
  }

  it('segna «Nuovo» gli eventi degli altri dopo l\'ultima visita, con «Già visti» prima dei vecchi; poi segna tutto come visto', async () => {
    const { el, news } = await setup({ id: 2, at: at(2) });
    const rows = Array.from(el.querySelectorAll('.events > li'));
    expect(rows.map((r) => r.classList.contains('is-fresh'))).toEqual([true, false, true, false, false]);
    expect(rows.map((r) => text(r.querySelector('.news-new')))).toEqual(['Nuovo', '', 'Nuovo', '', '']);
    expect(rows.findIndex((r) => r.querySelector('.events__seen'))).toBe(3);
    expect(text(el.querySelector('.events__seen'))).toBe('Già visti');
    expect(text(el.querySelector('.news-note'))).toBe("Dall'ultima visita: 2 novità (con l'etichetta «Nuovo»).");
    // Segnato come visto fino all'evento più recente della pagina.
    expect(news.seen.some((e) => e?.id === 5)).toBe(true);
  });

  it('prima visita (nessun segno): niente «Nuovo» né divisore', async () => {
    const { el, news } = await setup(null);
    expect(el.querySelectorAll('.news-new')).toHaveLength(0);
    expect(el.querySelector('.events__seen')).toBeNull();
    expect(el.querySelector('.news-note')).toBeNull();
    expect(news.seen.length).toBeGreaterThan(0);
  });
});
