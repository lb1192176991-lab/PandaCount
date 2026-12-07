import { ChangeDetectionStrategy, Component, effect, inject, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { PENDING_LINK } from '../app.config';
import { ApiError, GroupApi, unwrap } from '../core/http/api';
import { DeviceGroups, memberKeyOf } from '../core/group/device-groups';
import type { LinkFragment } from '../core/group/link';
import { MemberKeys } from '../core/group/member-keys';
import { GroupSession } from '../core/group/session';
import { Toasts, messageOf } from '../core/ui/ui';
import { Icon } from '../shared/icon';
import { Logo } from '../shared/logo';

/**
 * Ingresso da /g#<token>. Il token è già stato tolto dalla barra (main.ts all'avvio, linkWatcher dopo) e
 * tenuto in memoria: qui si verifica con /api/me e solo se è valido si salva (con il nome del gruppo) in
 * localStorage. Un link incollato mentre questa pagina è aperta arriva da PendingLink.arrivals.
 * Un link personale (/g#<token>.<membro>.<chiave>) fa anche entrare come quel membro: con la chiave monouso
 * del link il dispositivo registra una chiave tutta sua.
 */
@Component({
  selector: 'app-link-entry',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Logo, Icon, RouterLink],
  template: `
    <main class="center-page">
      <div class="hero">
        <app-logo />
      </div>
      @switch (state()) {
        @case ('loading') {
          <p class="card center" role="status" i18n="@@linkEntry.loading">Apertura del gruppo…</p>
        }
        @case ('missing') {
          <section class="card stack" role="alert">
            <h1 class="card__title" i18n="@@linkEntry.missing.title"><app-icon name="alert" /> Manca il link del gruppo</h1>
            <p i18n="@@linkEntry.missing.text">Questa pagina si apre dal link completo del gruppo (quello che finisce con # e una lunga sequenza di caratteri).</p>
            <a class="btn btn--primary" routerLink="/" i18n="@@linkEntry.backHome">Torna all'inizio</a>
          </section>
        }
        @case ('rejected') {
          <section class="card stack" role="alert">
            <h1 class="card__title" i18n="@@linkEntry.rejected.title"><app-icon name="alert" /> Link non valido o revocato</h1>
            <p i18n="@@linkEntry.rejected.text">Questo link non apre nessun gruppo. Forse è stato rigenerato: chiedi il link nuovo a chi gestisce il gruppo.</p>
            <a class="btn btn--primary" routerLink="/" i18n="@@linkEntry.backHome">Torna all'inizio</a>
          </section>
        }
        @case ('error') {
          <section class="card stack" role="alert">
            <h1 class="card__title" i18n="@@linkEntry.error.title"><app-icon name="alert" /> Impossibile aprire il gruppo</h1>
            <p>{{ message() }}</p>
            <button type="button" class="btn btn--primary" (click)="open()" i18n="@@linkEntry.error.retry">Riprova</button>
          </section>
        }
      }
    </main>
  `,
})
export class LinkEntryPage {
  private readonly pending = inject(PENDING_LINK);
  private readonly api = inject(GroupApi);
  private readonly devices = inject(DeviceGroups);
  private readonly session = inject(GroupSession);
  private readonly router = inject(Router);
  private readonly memberKeys = inject(MemberKeys);
  private readonly toasts = inject(Toasts);
  private link: LinkFragment | null = null;
  private token: string | null = null;
  private first = true;

  protected readonly state = signal<'loading' | 'missing' | 'rejected' | 'error'>('loading');
  protected readonly message = signal('');

  constructor() {
    // A ogni link nuovo (anche incollato con questa pagina già aperta) si rilegge PendingLink.
    effect(() => {
      this.pending.arrivals();
      untracked(() => this.receive());
    });
  }

  private receive(): void {
    // Il token non resta nella memoria condivisa: lo tiene solo questa pagina.
    const link = this.pending.take();
    const first = this.first;
    this.first = false;
    if (link) {
      this.link = link;
      this.token = link.token;
      if (link.token) void this.open();
      else this.state.set('rejected');
      return;
    }
    if (!first) return;
    if (this.devices.groups().length) void this.router.navigateByUrl('/', { replaceUrl: true });
    else this.state.set('missing');
  }

  protected async open(): Promise<void> {
    const token = this.token;
    if (!token) return;
    this.state.set('loading');
    try {
      const me = await unwrap(this.api.client.GET('/api/me', { headers: { Authorization: `Bearer ${token}` } }));
      if (this.token !== token) return; // nel frattempo è arrivato un altro link
      const saved = this.devices.save({ groupId: me.group.id, token, name: me.group.name, isArchived: me.group.isArchived });
      const personal = this.link?.token === token ? this.link.personal : undefined;
      if (personal) {
        await this.enterAs(saved.groupId, token, personal);
        return;
      }
      this.session.switchTo(saved.groupId);
      await this.router.navigateByUrl(saved.whoChosen ? '/movimenti' : '/chi-sei', { replaceUrl: true });
    } catch (e) {
      if (this.token !== token) return;
      // Solo un 401 vuol dire link rifiutato; rete assente o server giù: errore con "Riprova".
      if (e instanceof ApiError && e.status === 401) this.state.set('rejected');
      else {
        this.message.set(messageOf(e, $localize`:@@linkEntry.error.unknown:Errore sconosciuto.`));
        this.state.set('error');
      }
    }
  }

  /**
   * Link personale: il dispositivo entra nel gruppo già come quel membro. Se la chiave monouso non vale più
   * (link già usato o scaduto) il gruppo resta aperto e si va a "Chi sei?" con la spiegazione.
   */
  private async enterAs(groupId: string, token: string, personal: NonNullable<LinkFragment['personal']>): Promise<void> {
    const group = { groupId, token };
    const existing = memberKeyOf(this.devices.groups().find((g) => g.groupId === groupId), personal.memberId);
    let notice = '';
    // Con la chiave di quel nome già su questo dispositivo (link riaperto) non serve registrarne un'altra, e
    // il link resta buono per un altro dispositivo. Ma solo se il server la accetta ancora: una chiave
    // azzerata o rimossa si elimina e si passa al link.
    let usable = false;
    if (existing) {
      usable = await this.memberKeys.accepts(group, personal.memberId, existing);
      if (!usable) this.devices.setMemberKey(groupId, personal.memberId, null);
    }
    if (!usable) {
      try {
        await this.memberKeys.redeem(group, personal);
      } catch (e) {
        if (!(e instanceof ApiError) || e.status === 0 || e.status === 429 || e.status >= 500) throw e;
        notice =
          e.status === 404
            ? $localize`:@@linkEntry.personal.memberGone:Il link personale non vale più: quel nome non esiste più nel gruppo. Scegli chi sei.`
            : $localize`:@@linkEntry.personal.failed:${e.message}:message: Intanto il gruppo è aperto: scegli chi sei.`;
      }
    }
    if (!notice) this.devices.update(groupId, { memberId: personal.memberId, whoChosen: true });
    this.session.switchTo(groupId);
    if (notice) {
      this.session.whoNotice.set(notice);
      await this.router.navigateByUrl('/chi-sei', { replaceUrl: true });
      return;
    }
    await this.session.refresh().catch(() => undefined);
    // Il server può aver rifiutato il nome proprio adesso: in quel caso "Chi sei?" spiega perché.
    const entered = this.session.memberId() === personal.memberId;
    await this.router.navigateByUrl(entered ? '/movimenti' : '/chi-sei', { replaceUrl: true });
    if (!entered) return;
    const name = this.session.self()?.name;
    this.toasts.show(
      name
        ? $localize`:@@linkEntry.personal.entered:Su questo dispositivo adesso sei «${name}:name:».`
        : $localize`:@@linkEntry.personal.opened:Link personale aperto.`,
      'success',
    );
  }
}
