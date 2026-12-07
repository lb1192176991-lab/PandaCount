import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { GroupApi, type Member, unwrap } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { GroupSession } from '../core/group/session';
import { OFFLINE_HINT, Toasts, inputValue } from '../core/ui/ui';
import { Avatar } from '../shared/avatar';
import { Icon } from '../shared/icon';
import { NameProtection } from '../shared/name-protection';

/** Gestione dei membri: aggiungi, rinomina, archivia/riattiva; protezione del proprio nome. */
@Component({
  selector: 'app-members',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Avatar, NameProtection],
  template: `
    <a class="back" routerLink="/saldi"><app-icon name="chevronLeft" /> Saldi</a>
    <h1 class="page__title">Membri</h1>

    @if (!session.readOnly()) {
      <form class="card inline-form" (submit)="add($event)">
        <label class="field field--grow">
          <span class="field__label">Nuovo membro</span>
          <input class="input" maxlength="100" [value]="newName()" (input)="newName.set(value($event))" />
        </label>
        <button type="submit" class="btn btn--primary" [disabled]="!newName().trim() || busy() || offline()"><app-icon name="plus" /> Aggiungi</button>
      </form>
      @if (offline()) {
        <p class="muted small" role="note">{{ offlineHint }}</p>
      }
    }

    <ul class="card list">
      @for (m of session.members(); track m.id) {
        <li class="list__item member-row" [class.is-archived]="m.isArchived">
          @if (editing() === m.id) {
            <form class="inline-form inline-form--tight" (submit)="rename($event, m)">
              <label class="field field--grow">
                <span class="visually-hidden">Nuovo nome di {{ m.name }}</span>
                <input class="input" maxlength="100" [value]="editName()" (input)="editName.set(value($event))" />
              </label>
              <button type="submit" class="btn btn--small btn--primary" [disabled]="!editName().trim() || busy() || offline()">Salva</button>
              <button type="button" class="btn btn--small btn--ghost" (click)="editing.set(null)">Annulla</button>
            </form>
          } @else {
            <app-avatar [name]="m.name" [id]="m.id" size="sm" />
            <span class="list__main">
              {{ m.name }}
              @if (m.id === session.memberId()) {
                <span class="badge badge--primary">tu</span>
              }
              @if (m.isProtected) {
                <span class="badge badge--protected"><app-icon name="lock" /> protetto</span>
              }
              @if (m.isArchived) {
                <span class="badge">archiviato</span>
              }
            </span>
            @if (!session.readOnly() && canManage(m)) {
              <button type="button" class="btn btn--small btn--ghost" [attr.aria-label]="'Rinomina ' + m.name" [disabled]="offline()" (click)="startEdit(m)">
                <app-icon name="edit" />
              </button>
              <button
                type="button"
                class="btn btn--small btn--ghost"
                [attr.aria-label]="(m.isArchived ? 'Riattiva ' : 'Archivia ') + m.name"
                [disabled]="busy() || offline()"
                (click)="toggleArchive(m)"
              >
                <app-icon [name]="m.isArchived ? 'restore' : 'archive'" />
              </button>
            }
          }
        </li>
      } @empty {
        <li class="list__item muted">Nessun membro.</li>
      }
    </ul>
    <p class="muted small">Un membro archiviato resta nei movimenti passati ma non compare più nelle scelte per i nuovi.</p>
    @if (hasProtectedOthers()) {
      <p class="muted small">Un nome protetto lo rinomina o lo archivia solo chi lo usa.</p>
    }

    <app-name-protection />
  `,
})
export class MembersPage {
  protected readonly session = inject(GroupSession);
  private readonly api = inject(GroupApi);
  private readonly toasts = inject(Toasts);
  protected readonly value = inputValue;
  protected readonly offlineHint = OFFLINE_HINT;
  protected readonly offline = inject(Connectivity).offline;
  protected readonly newName = signal('');
  protected readonly editName = signal('');
  protected readonly editing = signal<string | null>(null);
  protected readonly busy = signal(false);

  /** Un membro protetto lo modifica solo chi lo usa da un dispositivo con la chiave (lo decide comunque il server). */
  protected canManage(m: Member): boolean {
    return !m.isProtected || (m.id === this.session.memberId() && this.session.selfProtected());
  }

  protected hasProtectedOthers(): boolean {
    return this.session.members().some((m) => !this.canManage(m));
  }

  private async run(action: () => Promise<unknown>, ok: string): Promise<boolean> {
    this.busy.set(true);
    try {
      await action();
      await this.session.reloadMembers();
      this.session.changed();
      this.toasts.show(ok, 'success');
      return true;
    } catch (e) {
      this.toasts.error(e);
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  protected async add(e: Event): Promise<void> {
    e.preventDefault();
    const name = this.newName().trim();
    if (name && (await this.run(() => unwrap(this.api.client.POST('/api/members', { body: { name } })), `Membro aggiunto: ${name}.`))) {
      this.newName.set('');
    }
  }

  protected startEdit(m: Member): void {
    this.editName.set(m.name);
    this.editing.set(m.id);
  }

  protected async rename(e: Event, m: Member): Promise<void> {
    e.preventDefault();
    const name = this.editName().trim();
    if (!name) return;
    const done = await this.run(
      () => unwrap(this.api.client.PUT('/api/members/{id}', { params: { path: { id: m.id } }, body: { name } })),
      'Nome aggiornato.',
    );
    if (done) this.editing.set(null);
  }

  protected toggleArchive(m: Member): void {
    void this.run(
      () => unwrap(this.api.client.PUT('/api/members/{id}', { params: { path: { id: m.id } }, body: { isArchived: !m.isArchived } })),
      m.isArchived ? `Membro riattivato: ${m.name}.` : `Membro archiviato: ${m.name}.`,
    );
  }
}
