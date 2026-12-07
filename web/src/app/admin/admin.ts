import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import createClient from 'openapi-fetch';
import type { paths } from '../api/schema';
import { type AdminGroup, type AdminMember, API_BASE_URL, ApiError, ApiStatus, adminAuthMiddleware, unwrap } from '../core/http/api';
import { Confirm, Toasts, inputValue, messageOf } from '../core/ui/ui';
import { CopyLink } from '../shared/copy-link';
import { adminAction } from './admin-action';
import { Icon } from '../shared/icon';
import { Logo } from '../shared/logo';
import { formatDateTime, plural } from '../core/domain/format';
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
  imports: [RouterLink, Icon, Logo, ThemePicker, GroupCurrency, AdminBackup, AdminHistory, CopyLink],
  templateUrl: './admin.html',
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
    const members = g.memberCount;
    const entries = g.entryCount;
    return [
      plural(members, $localize`:@@common.count.members.one:${members}:count: membro`, $localize`:@@common.count.members.other:${members}:count: membri`),
      plural(entries, $localize`:@@common.count.entries.one:${entries}:count: movimento`, $localize`:@@common.count.entries.other:${entries}:count: movimenti`),
    ].join(separator);
  }

  /** Riga sotto il nome del gruppo: conteggi, valuta, creazione e ultima attività. */
  protected groupMeta(g: AdminGroup): string {
    const created = formatDateTime(g.createdAt);
    const base = $localize`:@@admin.group.meta:${this.counts(g)}:counts: · ${g.currency}:currency: · creato il ${created}:created:`;
    if (!g.lastActivityAt) return base;
    const last = formatDateTime(g.lastActivityAt);
    return $localize`:@@admin.group.metaWithActivity:${base}:meta: · ultima attività il ${last}:lastActivity:`;
  }

  /** Qui il 401 fa anche uscire: il token in memoria non vale più e va reinserito. */
  private act<T>(fn: () => Promise<T>): Promise<T | undefined> {
    return adminAction({ busy: this.busy, error: this.error }, fn, (e) => {
      if (e instanceof ApiError && e.status === 401) {
        this.token.set(null);
        return $localize`:@@admin.error.invalidToken:Token di amministrazione non valido.`;
      }
      if (e instanceof ApiError && e.status === 503) return $localize`:@@admin.error.notConfigured:Amministrazione non configurata sul server (Admin__Token).`;
      return messageOf(e);
    });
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
    const n = m.keyCount;
    return plural(n, $localize`:@@common.count.devices.one:${n}:count: dispositivo`, $localize`:@@common.count.devices.other:${n}:count: dispositivi`);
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
      title: $localize`:@@admin.resetKeys.title:Azzerare la protezione di «${m.name}:name:»?`,
      message: $localize`:@@admin.resetKeys.message:Nel gruppo «${g.name}:group:» il nome «${m.name}:name:» tornerà libero: chiunque abbia il link potrà sceglierlo, finché non viene protetto di nuovo. I dispositivi che lo usavano dovranno scegliere di nuovo chi sono.`,
      confirmLabel: $localize`:@@admin.resetKeys.confirm:Azzera la protezione`,
      danger: true,
    });
    if (!ok) return;
    const done = await this.act(async () => {
      await unwrap(this.client.DELETE('/api/admin/groups/{id}/members/{memberId}/keys', { params: { path: { id: g.id, memberId: m.id } } }));
      return true;
    });
    if (done) {
      this.toasts.show($localize`:@@admin.resetKeys.done:Protezione di «${m.name}:name:» azzerata.`, 'success');
      await this.loadMembers(g);
    }
  }

  /** Ricarica l'elenco dei gruppi; anche dopo le modifiche dei componenti figli (valuta, storico, ripristino). */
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
        title: $localize`:@@admin.archive.title:Archiviare «${g.name}:group:»?`,
        message: $localize`:@@admin.archive.message:Il gruppo resterà consultabile ma in sola lettura. Puoi riattivarlo quando vuoi.`,
        confirmLabel: $localize`:@@admin.archive.confirm:Archivia`,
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
      title: $localize`:@@admin.rotate.title:Nuovo link per «${g.name}:group:»?`,
      message: $localize`:@@admin.rotate.message:Il link attuale smetterà subito di funzionare per tutti: dovrai mandare quello nuovo ai membri. I nomi protetti restano protetti: se qualcuno ha protetto un nome non suo, azzeralo da «Nomi protetti».`,
      confirmLabel: $localize`:@@admin.rotate.confirm:Rigenera il link`,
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
      title: $localize`:@@admin.remove.title:Eliminare «${g.name}:group:» per sempre?`,
      message: $localize`:@@admin.remove.message:Verranno eliminati il gruppo, ${this.counts(g, ', ')}:counts: e tutto lo storico. L'operazione non si può annullare.`,
      confirmLabel: $localize`:@@admin.remove.confirm:Elimina definitivamente`,
      danger: true,
      requireText: g.name,
    });
    if (!ok) return;
    const done = await this.act(async () => {
      await unwrap(this.client.DELETE('/api/admin/groups/{id}', { params: { path: { id: g.id } }, body: { confirmName: g.name } }));
      return true;
    });
    if (done) {
      this.toasts.show($localize`:@@admin.remove.done:Gruppo «${g.name}:group:» eliminato.`, 'success');
      await this.reload();
    }
  }
}
