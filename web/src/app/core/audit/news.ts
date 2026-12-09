import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import type { AuditEvent } from '../http/api';
import { plural } from '../domain/format';
import { DeviceGroups } from '../group/device-groups';
import { GroupSession } from '../group/session';
import { OfflineStore } from '../offline/offline-store';
import { OfflineSync } from '../offline/offline-sync';
import { type SeenMarker, countNews, entryNews, isPartial, markerOf, newsActors, unseenEvents } from './unseen';

/** Ultimo evento visto per gruppo, su questo dispositivo: `{ [groupId]: { id, at } }`. */
export const SEEN_KEY = 'pandacount.seen';

function isMarker(v: unknown): v is SeenMarker {
  if (typeof v !== 'object' || v === null) return false;
  const m = v as Record<string, unknown>;
  return typeof m['id'] === 'number' && Number.isSafeInteger(m['id']) && typeof m['at'] === 'string';
}

export function readMarkers(storage: Storage): Record<string, SeenMarker> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(SEEN_KEY) ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const markers: Record<string, SeenMarker> = {};
    for (const [groupId, marker] of Object.entries(parsed)) if (isMarker(marker)) markers[groupId] = { id: marker.id, at: marker.at };
    return markers;
  } catch {
    return {};
  }
}

/** Oltre questo numero il badge mostra «99+». */
const BADGE_MAX = 99;

/** Numero breve per il badge: «3», «99+»; con un conteggio per difetto «500+». */
export function newsBadgeText(count: number, partial: boolean): string {
  if (count > BADGE_MAX) return `${BADGE_MAX}+`;
  return partial ? `${count}+` : String(count);
}

/** «1 novità», «3 novità»; con un conteggio per difetto «almeno 500 novità». */
export function newsCountText(count: number, partial: boolean): string {
  if (partial) return $localize`:@@audit.news.countAtLeast:almeno ${count}:count: novità`;
  return plural(count, $localize`:@@audit.news.count.one:${count}:count: novità`, $localize`:@@audit.news.count.other:${count}:count: novità`);
}

/** Nome del link «Attività» con le novità, per i lettori di schermo: «Attività, 3 novità» (null senza novità). */
export function newsLinkLabel(label: string, count: number, partial: boolean): string | null {
  if (!count) return null;
  const text = newsCountText(count, partial);
  return $localize`:Nome della voce di navigazione con il numero delle novità («Attività, 3 novità»)@@audit.news.linkLabel:${label}:section:, ${text}:count:`;
}

const listFmt = typeof Intl.ListFormat === 'function' ? new Intl.ListFormat('it-IT', { type: 'conjunction' }) : null;

/** Nomi in una frase: «Bruno», «Bruno e Elena», «Bruno, Elena e altre 2 persone» (al massimo tre voci). */
export function namesText(names: readonly string[]): string {
  const shown = names.length > 3 ? names.slice(0, 2) : [...names];
  if (names.length > 3) {
    const others = names.length - 2;
    shown.push($localize`:@@audit.news.otherPeople:altre ${others}:count: persone`);
  }
  return listFmt ? listFmt.format(shown) : shown.join(', ');
}

/**
 * «Novità dall'ultima visita» del gruppo attivo: le modifiche fatte da altri dopo l'ultimo evento visto su
 * questo dispositivo (segno salvato in localStorage, per gruppo). Gli eventi sono le ultime attività salvate
 * per l'uso offline: si rileggono a ogni sincronizzazione (OfflineSync, dopo ogni caricamento e ogni modifica),
 * quindi nessuna richiesta in più al server, e senza rete si vede quello che c'è sul dispositivo.
 * La prima volta che si apre un gruppo il segno parte dall'ultimo evento: niente valanga di novità.
 * Il segno avanza quando si apre la pagina Attività (`markSeen`) o con «Segna come viste».
 */
@Injectable({ providedIn: 'root' })
export class News {
  private readonly storage: Storage = localStorage;
  private readonly session = inject(GroupSession);
  private readonly devices = inject(DeviceGroups);
  private readonly store = inject(OfflineStore);
  private readonly sync = inject(OfflineSync);

  private readonly markers = signal<Record<string, SeenMarker>>(readMarkers(this.storage));
  /** Ultime attività salvate del gruppo attivo (dalla più recente). */
  private readonly saved = signal<{ groupId: string; events: AuditEvent[] } | null>(null);
  private readonly events = computed(() => {
    const saved = this.saved();
    return saved && saved.groupId === this.session.group()?.groupId ? saved.events : [];
  });

  /** Ultimo evento visto nel gruppo attivo (null: mai aperto su questo dispositivo). */
  readonly marker = computed(() => {
    const groupId = this.session.group()?.groupId;
    return (groupId && this.markers()[groupId]) || null;
  });
  /** Eventi non ancora visti fatti da altri. */
  readonly unseen = computed(() => unseenEvents(this.events(), this.marker(), this.session.memberId()));
  /** Numero di novità (un'operazione, per esempio un'importazione, conta una volta). */
  readonly count = computed(() => countNews(this.unseen()));
  /** Il numero è per difetto: sul dispositivo non ci sono tutte le attività dopo l'ultima visita. */
  readonly partial = computed(() => this.count() > 0 && isPartial(this.events(), this.marker()));
  /** Chi ha fatto le modifiche, dal più recente. */
  readonly actors = computed(() => newsActors(this.unseen()));
  /** Movimenti aggiunti o modificati da altri, per id (minuscolo). */
  readonly entries = computed(() => entryNews(this.unseen(), this.session.memberId()));
  /** Movimenti nuovi o modificati che riguardano il membro scelto. */
  readonly mineCount = computed(() => [...this.entries().values()].filter((e) => e.mine).length);

  private reading = 0;

  constructor() {
    // Gruppo cambiato o sincronizzazione finita: si rileggono le attività salvate.
    effect(() => {
      const groupId = this.session.group()?.groupId ?? null;
      this.sync.syncedAt();
      untracked(() => void this.read(groupId));
    });
    // Prima visita del gruppo su questo dispositivo: il segno parte dall'ultimo evento.
    effect(() => {
      const saved = this.saved();
      if (!saved) return;
      untracked(() => {
        if (!this.markers()[saved.groupId]) this.setMarker(saved.groupId, saved.events[0] ? markerOf(saved.events[0]) : { id: 0, at: '' });
      });
    });
    // Via i segni dei gruppi tolti dal dispositivo (anche da un'altra scheda).
    effect(() => {
      const keep = new Set(this.devices.groups().map((g) => g.groupId));
      untracked(() => {
        const markers = readMarkers(this.storage);
        if (Object.keys(markers).every((id) => keep.has(id))) return;
        this.write(Object.fromEntries(Object.entries(markers).filter(([id]) => keep.has(id))));
      });
    });
    // Le altre schede dello stesso browser aggiornano il segno (es. Attività aperta in un'altra scheda).
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (e) => {
        if (e.storageArea === this.storage && (e.key === SEEN_KEY || e.key === null)) this.markers.set(readMarkers(this.storage));
      });
    }
  }

  /** Il segno del gruppo indicato, così com'è adesso. */
  markerFor(groupId: string): SeenMarker | null {
    return this.markers()[groupId] ?? null;
  }

  /**
   * Segna come visto tutto fino all'ultimo evento conosciuto del gruppo attivo, o fino a `latest` se è più
   * recente (per esempio la prima pagina di Attività appena arrivata dalla rete). Il segno non torna mai indietro.
   */
  markSeen(latest?: AuditEvent | null): void {
    const groupId = this.session.group()?.groupId;
    if (!groupId) return;
    let next = this.events()[0] ? markerOf(this.events()[0]) : null;
    if (latest && (!next || latest.id > next.id)) next = markerOf(latest);
    const current = readMarkers(this.storage)[groupId] ?? null;
    if (next && (!current || next.id > current.id)) this.setMarker(groupId, next);
  }

  private async read(groupId: string | null): Promise<void> {
    const request = ++this.reading;
    if (!groupId) {
      this.saved.set(null);
      return;
    }
    const saved = await this.store.group(groupId);
    if (request !== this.reading || this.session.group()?.groupId !== groupId) return;
    // Niente dati sul dispositivo (mai sincronizzato, IndexedDB non disponibile): si aspetta la sincronizzazione.
    if (saved) this.saved.set({ groupId, events: saved.audit ?? [] });
  }

  private setMarker(groupId: string, marker: SeenMarker): void {
    // Si parte da quanto c'è in localStorage: un'altra scheda può aver scritto nel frattempo.
    this.write({ ...readMarkers(this.storage), [groupId]: marker });
  }

  private write(markers: Record<string, SeenMarker>): void {
    try {
      this.storage.setItem(SEEN_KEY, JSON.stringify(markers));
    } catch {
      // Spazio finito o storage non disponibile: il segno vale fino alla chiusura dell'app.
    }
    this.markers.set(markers);
  }
}
