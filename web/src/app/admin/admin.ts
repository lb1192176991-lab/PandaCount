import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import createClient from 'openapi-fetch';
import type { paths } from '../api/schema';
import { type AdminGroup, type AdminMember, API_BASE_URL, ApiError, ApiStatus, adminAuthMiddleware, unwrap } from '../core/http/api';
import { Confirm, Toasts, copyText, inputValue } from '../core/ui/ui';
import { Icon } from '../shared/icon';
import { Logo } from '../shared/logo';
import { plural } from '../core/domain/format';
import { DateTimePipe } from '../shared/pipes';
import { ThemePicker } from '../shared/theme-picker';
import { GroupCurrency } from './group-currency';
import { AdminBackup } from './admin-backup';
import { AdminHistory } from './admin-history';

/**
 * Amministrazione dell'istanza. Il token admin vive SOLO in questo componente (memoria della scheda):
 * niente localStorage/sessionStorage; ricaricando la pagina va reinserito.
 */
@Component({
  selector: 'app-admin',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Logo, DateTimePipe, ThemePicker, GroupCurrency, AdminBackup, AdminHistory],
  template: `
    <main class="admin">
      <header class="admin__head">
        <app-logo />
        <h1 class="page__title">Amministrazione</h1>
        @if (token()) {
          <button type="button" class="btn btn--ghost btn--small" (click)="logout()"><app-icon name="lock" /> Esci</button>
        }
      </header>

      @if (!token()) {
        <form class="card stack" (submit)="login($event)">
          <p class="muted">Inserisci il token di amministrazione dell'istanza (<code>Admin__Token</code>). Resta solo in questa scheda.</p>
          <label class="field">
            <span class="field__label">Token di amministrazione</span>
            <!-- type="text" mascherato via CSS: con type="password" Chromium propone di salvare il token. -->
            <input
              class="input input--mono input--secret"
              type="text"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              data-1p-ignore
              data-lpignore="true"
              data-bwignore
              [value]="tokenInput()"
              (input)="tokenInput.set(value($event))"
            />
          </label>
          @if (error()) {
            <p class="banner banner--danger" role="alert">{{ error() }}</p>
          }
          <button type="submit" class="btn btn--primary" [disabled]="!tokenInput().trim() || busy()">Entra</button>
        </form>
      } @else {
        @if (link(); as l) {
          <section class="card stack card--highlight" role="status">
            <h2 class="card__title"><app-icon name="link" /> Link di «{{ l.name }}»</h2>
            <p>Copialo adesso: <strong>non verrà più mostrato</strong>. Se lo perdi, rigeneralo (il vecchio smette di funzionare).</p>
            <label class="field">
              <span class="visually-hidden">Link del gruppo</span>
              <input class="input input--mono" readonly [value]="l.url" (focus)="select($event)" data-testid="group-link" />
            </label>
            <div class="row">
              <button type="button" class="btn btn--primary" (click)="copy(l.url)"><app-icon name="copy" /> Copia</button>
              <a class="btn btn--ghost" [href]="l.url">Apri su questo dispositivo</a>
              <button type="button" class="btn btn--ghost" (click)="link.set(null)">Chiudi</button>
            </div>
          </section>
        }

        <form class="card inline-form" (submit)="create($event)">
          <label class="field field--grow">
            <span class="field__label">Nuovo gruppo</span>
            <input class="input" maxlength="100" placeholder="Es. Vacanze 2027" [value]="newName()" (input)="newName.set(value($event))" />
          </label>
          <label class="field field--currency">
            <span class="field__label">Valuta</span>
            <input class="input" maxlength="3" [value]="newCurrency()" (input)="newCurrency.set(value($event).toUpperCase())" />
          </label>
          <button type="submit" class="btn btn--primary" [disabled]="!newName().trim() || busy()"><app-icon name="plus" /> Crea</button>
        </form>

        @if (error()) {
          <p class="banner banner--danger" role="alert">{{ error() }}</p>
        }

        <ul class="admin-groups">
          @for (g of groups(); track g.id) {
            <li class="card admin-group" [class.is-archived]="g.isArchived">
              @if (renaming() === g.id) {
                <form class="inline-form inline-form--tight" (submit)="rename($event, g)">
                  <label class="field field--grow">
                    <span class="visually-hidden">Nuovo nome</span>
                    <input class="input" maxlength="100" [value]="renameText()" (input)="renameText.set(value($event))" />
                  </label>
                  <button type="submit" class="btn btn--small btn--primary" [disabled]="!renameText().trim()">Salva</button>
                  <button type="button" class="btn btn--small btn--ghost" (click)="renaming.set(null)">Annulla</button>
                </form>
              } @else {
                <h2 class="admin-group__name">
                  {{ g.name }}
                  @if (g.isArchived) {
                    <span class="badge">archiviato</span>
                  }
                </h2>
              }
              <p class="muted small">
                {{ counts(g) }} · {{ g.currency }} · creato il {{ g.createdAt | dateTime }}
                @if (g.lastActivityAt) {
                  · ultima attività il {{ g.lastActivityAt | dateTime }}
                }
              </p>
              <div class="admin-group__actions">
                <button type="button" class="btn btn--small btn--ghost" [disabled]="busy()" (click)="startRename(g)"><app-icon name="edit" /> Rinomina</button>
                <app-group-currency [group]="g" [client]="client" [disabled]="busy()" [changed]="reloadGroups" />
                <button type="button" class="btn btn--small btn--ghost" [disabled]="busy()" (click)="toggleArchive(g)">
                  <app-icon [name]="g.isArchived ? 'restore' : 'archive'" /> {{ g.isArchived ? 'Riattiva' : 'Archivia' }}
                </button>
                <button type="button" class="btn btn--small btn--ghost" [disabled]="busy()" (click)="rotate(g)"><app-icon name="refresh" /> Nuovo link</button>
                <button
                  type="button"
                  class="btn btn--small btn--ghost"
                  [attr.aria-expanded]="members()?.groupId === g.id"
                  [disabled]="busy()"
                  (click)="toggleMembers(g)"
                >
                  <app-icon name="lock" /> Nomi protetti
                </button>
                <button type="button" class="btn btn--small btn--danger-ghost" [disabled]="busy()" (click)="remove(g)"><app-icon name="trash" /> Elimina</button>
              </div>
              @if (members(); as open) {
                @if (open.groupId === g.id) {
                  <div class="admin-members stack">
                    <h3 class="card__title">Nomi protetti di «{{ g.name }}»</h3>
                    <ul class="list">
                      @for (m of open.list; track m.id) {
                        <li class="list__item">
                          <span class="list__main">
                            {{ m.name }}
                            @if (m.keyCount) {
                              <span class="badge badge--protected"><app-icon name="lock" /> {{ deviceCount(m) }}</span>
                            } @else {
                              <span class="badge">non protetto</span>
                            }
                          </span>
                          @if (m.keyCount) {
                            <button type="button" class="btn btn--small btn--danger-ghost" [disabled]="busy()" (click)="resetKeys(g, m)">
                              Azzera la protezione<span class="visually-hidden"> di {{ m.name }}</span>
                            </button>
                          }
                        </li>
                      } @empty {
                        <li class="list__item muted">Nessun membro.</li>
                      }
                    </ul>
                    <p class="muted small">
                      Azzerare serve quando un dispositivo è perso o un nome è stato protetto dalla persona sbagliata: il nome torna
                      libero e si può proteggere di nuovo. Il nuovo link del gruppo, invece, non tocca le protezioni.
                    </p>
                  </div>
                }
              }
              <app-admin-history [group]="g" [client]="client" (changed)="refresh()" />
            </li>
          } @empty {
            <li class="card muted">Nessun gruppo. Creane uno qui sopra.</li>
          }
        </ul>
        <app-admin-backup [token]="token()" [groups]="groups()" (restored)="reload()" />
      }
      <div class="center-page__footer">
        <app-theme-picker />
        <a class="link-muted" routerLink="/">Torna all'app</a>
      </div>
    </main>
  `,
})
export class AdminPage {
  private readonly toasts = inject(Toasts);
  private readonly confirm = inject(Confirm);
  private readonly status = inject(ApiStatus);
  protected readonly value = inputValue;

  /** Token admin: solo qui, in memoria. */
  protected readonly token = signal<string | null>(null);
  protected readonly client = createClient<paths>({ baseUrl: inject(API_BASE_URL) });

  protected readonly tokenInput = signal('');
  protected readonly groups = signal<AdminGroup[]>([]);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly newName = signal('');
  protected readonly newCurrency = signal('EUR');
  protected readonly renaming = signal<string | null>(null);
  protected readonly renameText = signal('');
  protected readonly link = signal<{ name: string; url: string } | null>(null);
  /** Membri (con il numero di dispositivi che ne proteggono il nome) del gruppo aperto con "Nomi protetti". */
  protected readonly members = signal<{ groupId: string; list: AdminMember[] } | null>(null);

  constructor() {
    this.client.use(adminAuthMiddleware(() => this.token() ?? (this.tokenInput().trim() || null), { rateLimited: (s) => this.status.rateLimited(s) }));
  }

  protected counts(g: AdminGroup, separator = ' · '): string {
    return [plural(g.memberCount, 'membro', 'membri'), plural(g.entryCount, 'movimento', 'movimenti')].join(separator);
  }

  private async act<T>(fn: () => Promise<T>): Promise<T | undefined> {
    this.busy.set(true);
    this.error.set('');
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        this.token.set(null);
        this.error.set('Token di amministrazione non valido.');
      } else if (e instanceof ApiError && e.status === 503) {
        this.error.set('Amministrazione non configurata sul server (Admin__Token).');
      } else this.error.set(e instanceof Error ? e.message : 'Errore.');
      return undefined;
    } finally {
      this.busy.set(false);
    }
  }

  protected async login(e: Event): Promise<void> {
    e.preventDefault();
    const list = await this.act(() => unwrap(this.client.GET('/api/admin/groups')));
    if (list) {
      this.token.set(this.tokenInput().trim());
      this.tokenInput.set('');
      this.groups.set(list);
    }
  }

  protected logout(): void {
    this.token.set(null);
    this.groups.set([]);
    this.link.set(null);
    this.members.set(null);
  }

  protected deviceCount(m: AdminMember): string {
    return plural(m.keyCount, 'dispositivo', 'dispositivi');
  }

  private async loadMembers(g: AdminGroup): Promise<void> {
    const list = await this.act(() => unwrap(this.client.GET('/api/admin/groups/{id}/members', { params: { path: { id: g.id } } })));
    this.members.set(list ? { groupId: g.id, list } : null);
  }

  protected async toggleMembers(g: AdminGroup): Promise<void> {
    if (this.members()?.groupId === g.id) this.members.set(null);
    else await this.loadMembers(g);
  }

  protected async resetKeys(g: AdminGroup, m: AdminMember): Promise<void> {
    const ok = await this.confirm.ask({
      title: `Azzerare la protezione di «${m.name}»?`,
      message: `Nel gruppo «${g.name}» il nome «${m.name}» tornerà libero: chiunque abbia il link potrà sceglierlo, finché non viene protetto di nuovo. I dispositivi che lo usavano dovranno scegliere di nuovo chi sono.`,
      confirmLabel: 'Azzera la protezione',
      danger: true,
    });
    if (!ok) return;
    const done = await this.act(async () => {
      await unwrap(this.client.DELETE('/api/admin/groups/{id}/members/{memberId}/keys', { params: { path: { id: g.id, memberId: m.id } } }));
      return true;
    });
    if (done) {
      this.toasts.show(`Protezione di «${m.name}» azzerata.`, 'success');
      await this.loadMembers(g);
    }
  }

  /** Per i componenti figli (es. la valuta del gruppo): ricarica l'elenco dopo una loro modifica. */
  protected readonly reloadGroups = (): void => void this.reload();

  /** Un componente figlio ha cambiato qualcosa nel gruppo (es. annullamento dallo storico). */
  protected refresh(): void {
    void this.reload();
  }

  protected async reload(): Promise<void> {
    const list = await this.act(() => unwrap(this.client.GET('/api/admin/groups')));
    if (list) this.groups.set(list);
  }

  private showLink(name: string, linkPath: string): void {
    this.link.set({ name, url: `${location.origin}${linkPath}` });
  }

  protected async create(e: Event): Promise<void> {
    e.preventDefault();
    const name = this.newName().trim();
    const currency = this.newCurrency().trim() || undefined;
    const created = await this.act(() => unwrap(this.client.POST('/api/admin/groups', { body: { name, currency } })));
    if (created) {
      this.newName.set('');
      this.showLink(created.group.name, created.link.linkPath);
      await this.reload();
    }
  }

  protected startRename(g: AdminGroup): void {
    this.renameText.set(g.name);
    this.renaming.set(g.id);
  }

  protected async rename(e: Event, g: AdminGroup): Promise<void> {
    e.preventDefault();
    const name = this.renameText().trim();
    const done = await this.act(() => unwrap(this.client.PUT('/api/admin/groups/{id}', { params: { path: { id: g.id } }, body: { name } })));
    if (done) {
      this.renaming.set(null);
      await this.reload();
    }
  }

  protected async toggleArchive(g: AdminGroup): Promise<void> {
    if (!g.isArchived) {
      const ok = await this.confirm.ask({
        title: `Archiviare «${g.name}»?`,
        message: 'Il gruppo resterà consultabile ma in sola lettura. Puoi riattivarlo quando vuoi.',
        confirmLabel: 'Archivia',
      });
      if (!ok) return;
    }
    const done = await this.act(() =>
      unwrap(this.client.PUT('/api/admin/groups/{id}', { params: { path: { id: g.id } }, body: { isArchived: !g.isArchived } })),
    );
    if (done) await this.reload();
  }

  protected async rotate(g: AdminGroup): Promise<void> {
    const ok = await this.confirm.ask({
      title: `Nuovo link per «${g.name}»?`,
      message:
        'Il link attuale smetterà subito di funzionare per tutti: dovrai mandare quello nuovo ai membri. I nomi protetti restano protetti: se qualcuno ha protetto un nome non suo, azzeralo da «Nomi protetti».',
      confirmLabel: 'Rigenera il link',
      danger: true,
    });
    if (!ok) return;
    const link = await this.act(() => unwrap(this.client.POST('/api/admin/groups/{id}/rotate-token', { params: { path: { id: g.id } } })));
    if (link) {
      this.showLink(g.name, link.linkPath);
      await this.reload();
    }
  }

  protected async remove(g: AdminGroup): Promise<void> {
    const ok = await this.confirm.ask({
      title: `Eliminare «${g.name}» per sempre?`,
      message: `Verranno eliminati il gruppo, ${this.counts(g, ', ')} e tutto lo storico. L'operazione non si può annullare.`,
      confirmLabel: 'Elimina definitivamente',
      danger: true,
      requireText: g.name,
    });
    if (!ok) return;
    const done = await this.act(async () => {
      await unwrap(this.client.DELETE('/api/admin/groups/{id}', { params: { path: { id: g.id } }, body: { confirmName: g.name } }));
      return true;
    });
    if (done) {
      this.toasts.show(`Gruppo «${g.name}» eliminato.`, 'success');
      await this.reload();
    }
  }

  protected async copy(text: string): Promise<void> {
    if (await copyText(text)) this.toasts.show('Link copiato.', 'success');
    else this.toasts.show('Copia non riuscita: seleziona il link e copialo a mano.', 'error');
  }

  protected select(e: Event): void {
    (e.target as HTMLInputElement).select();
  }
}
