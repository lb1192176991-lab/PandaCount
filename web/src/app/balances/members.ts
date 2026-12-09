import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { GroupApi, type Member, unwrap } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { GroupSession } from '../core/group/session';
import { offlineHintText, Toasts, inputValue } from '../core/ui/ui';
import { Avatar } from '../shared/avatar';
import { Icon } from '../shared/icon';
import { NameProtection } from '../shared/name-protection';
import { formatIban, type MemberPayment } from '../core/domain/payment';
import { PaymentForm } from './payment-form';

/** Gestione dei membri: aggiungi, rinomina, archivia/riattiva, dati di pagamento; protezione del proprio nome. */
@Component({
  selector: 'app-members',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Avatar, NameProtection, PaymentForm],
  template: `
    <a class="back" routerLink="/saldi" i18n="@@balances.members.back"><app-icon name="chevronLeft" /> Saldi</a>
    <h1 class="page__title" i18n="@@balances.members.title">Membri</h1>

    @if (!session.readOnly()) {
      <form class="card inline-form" (submit)="add($event)">
        <label class="field field--grow">
          <span class="field__label" i18n="@@balances.members.new.label">Nuovo membro</span>
          <input class="input" maxlength="100" [value]="newName()" (input)="newName.set(value($event))" />
        </label>
        <button type="submit" class="btn btn--primary" [disabled]="!newName().trim() || busy() || offline()" i18n="@@balances.members.add"><app-icon name="plus" /> Aggiungi</button>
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
                <span class="visually-hidden" i18n="@@balances.members.rename.label">Nuovo nome di {{ m.name }}</span>
                <input class="input" maxlength="100" [value]="editName()" (input)="editName.set(value($event))" />
              </label>
              <button type="submit" class="btn btn--small btn--primary" [disabled]="!editName().trim() || busy() || offline()" i18n="@@common.save">Salva</button>
              <button type="button" class="btn btn--small btn--ghost" (click)="editing.set(null)" i18n="@@common.cancel">Annulla</button>
            </form>
          } @else {
            <app-avatar [name]="m.name" [id]="m.id" size="sm" />
            <span class="list__main">
              {{ m.name }}
              @if (m.id === session.memberId()) {
                <span class="badge badge--primary" i18n="@@balances.members.badge.self">tu</span>
              }
              @if (m.isProtected) {
                <span class="badge badge--protected" i18n="@@balances.members.badge.protected"><app-icon name="lock" /> protetto</span>
              }
              @if (m.isArchived) {
                <span class="badge" i18n="@@balances.members.badge.archived">archiviato</span>
              }
            </span>
            @if (!session.readOnly() && canManage(m)) {
              <button type="button" class="btn btn--small btn--ghost" [attr.aria-label]="renameLabel(m.name)" [disabled]="offline()" (click)="startEdit(m)">
                <app-icon name="edit" />
              </button>
              <button
                type="button"
                class="btn btn--small btn--ghost"
                [attr.aria-label]="paymentLabel(m.name)"
                [attr.aria-expanded]="paying() === m.id"
                [disabled]="offline()"
                (click)="togglePayment(m)"
              >
                <app-icon name="wallet" />
              </button>
              <button
                type="button"
                class="btn btn--small btn--ghost"
                [attr.aria-label]="archiveLabel(m)"
                [disabled]="busy() || offline()"
                (click)="toggleArchive(m)"
              >
                <app-icon [name]="m.isArchived ? 'restore' : 'archive'" />
              </button>
            }
            @if (m.payment; as p) {
              <span class="member-row__payment" data-testid="member-payment">{{ paymentSummary(p) }}</span>
            }
          }
        </li>
        @if (paying() === m.id && !session.readOnly() && canManage(m)) {
          <li class="member-payment">
            <app-payment-form [member]="m" (closed)="paying.set(null)" />
          </li>
        }
      } @empty {
        <li class="list__item muted" i18n="@@balances.members.empty">Nessun membro.</li>
      }
    </ul>
    <p class="muted small" i18n="@@balances.members.archivedNote">Un membro archiviato resta nei movimenti passati ma non compare più nelle scelte per i nuovi.</p>
    @if (hasProtectedOthers()) {
      <p class="muted small" i18n="@@balances.members.protectedNote">Un nome protetto lo rinomina o lo archivia, e ne cambia i dati di pagamento, solo chi lo usa.</p>
    }

    <app-name-protection />
  `,
})
export class MembersPage {
  protected readonly session = inject(GroupSession);
  private readonly api = inject(GroupApi);
  private readonly toasts = inject(Toasts);
  protected readonly value = inputValue;
  protected readonly offlineHint = offlineHintText();
  protected readonly offline = inject(Connectivity).offline;
  protected readonly newName = signal('');
  protected readonly editName = signal('');
  protected readonly editing = signal<string | null>(null);
  /** Membro di cui è aperto il form dei dati di pagamento. */
  protected readonly paying = signal<string | null>(null);
  protected readonly busy = signal(false);

  /** Un membro protetto lo modifica solo chi lo usa da un dispositivo con la chiave (lo decide comunque il server). */
  protected canManage(m: Member): boolean {
    return !m.isProtected || (m.id === this.session.memberId() && this.session.selfProtected());
  }

  // i18n-aria-label con interpolazione non viene applicato (Angular 22): etichetta con $localize.
  protected renameLabel(name: string): string {
    return $localize`:@@balances.members.rename.ariaLabel:Rinomina ${name}:name:`;
  }

  protected paymentLabel(name: string): string {
    return $localize`:@@balances.members.payment.ariaLabel:Dati di pagamento di ${name}:name:`;
  }

  /** Riga sotto il nome: «IBAN IT60 X054 … · paypal.me/anna · Satispay: 333…». */
  protected paymentSummary(p: MemberPayment): string {
    const parts: string[] = [];
    if (p.iban) parts.push($localize`:@@balances.members.payment.iban:IBAN ${formatIban(p.iban)}:iban:`);
    if (p.paypalMe) parts.push(`paypal.me/${p.paypalMe}`);
    if (p.note) parts.push(p.note);
    return parts.join(' · ');
  }

  protected togglePayment(m: Member): void {
    this.editing.set(null);
    this.paying.update((id) => (id === m.id ? null : m.id));
  }

  protected archiveLabel(m: Member): string {
    return m.isArchived
      ? $localize`:@@balances.members.restore.ariaLabel:Riattiva ${m.name}:name:`
      : $localize`:@@balances.members.archive.ariaLabel:Archivia ${m.name}:name:`;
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
    if (name && (await this.run(() => unwrap(this.api.client.POST('/api/members', { body: { name } })), $localize`:@@balances.members.added:Membro aggiunto: ${name}:name:.`))) {
      this.newName.set('');
    }
  }

  protected startEdit(m: Member): void {
    this.paying.set(null);
    this.editName.set(m.name);
    this.editing.set(m.id);
  }

  protected async rename(e: Event, m: Member): Promise<void> {
    e.preventDefault();
    const name = this.editName().trim();
    if (!name) return;
    const done = await this.run(
      () => unwrap(this.api.client.PUT('/api/members/{id}', { params: { path: { id: m.id } }, body: { name } })),
      $localize`:@@balances.members.renamed:Nome aggiornato.`,
    );
    if (done) this.editing.set(null);
  }

  protected toggleArchive(m: Member): void {
    void this.run(
      () => unwrap(this.api.client.PUT('/api/members/{id}', { params: { path: { id: m.id } }, body: { isArchived: !m.isArchived } })),
      m.isArchived
        ? $localize`:@@balances.members.restored:Membro riattivato: ${m.name}:name:.`
        : $localize`:@@balances.members.archived:Membro archiviato: ${m.name}:name:.`,
    );
  }
}
