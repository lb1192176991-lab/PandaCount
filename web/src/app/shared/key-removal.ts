import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import type { MemberKey } from '../core/http/api';
import { DeviceGroups, type SavedGroup } from '../core/group/device-groups';
import { MemberKeys } from '../core/group/member-keys';
import { GroupSession } from '../core/group/session';
import type { ConfirmRequest } from '../core/ui/ui';

/**
 * Conferma prima di togliere un dispositivo o un link personale dalla protezione di «name». `last`: è l'ultimo
 * dispositivo, toglierlo libera il nome.
 */
export function removeKeyPrompt(k: MemberKey, name: string, last: boolean): ConfirmRequest {
  if (k.kind === 'link') {
    return { title: 'Eliminare il link personale?', message: 'Chi lo ha ricevuto non potrà più usarlo.', confirmLabel: 'Elimina', danger: true };
  }
  if (last) {
    return {
      title: `Togliere la protezione da «${name}»?`,
      message: 'È l\'ultimo dispositivo: chiunque abbia il link del gruppo potrà di nuovo scegliere questo nome.',
      confirmLabel: 'Togli la protezione',
      danger: true,
    };
  }
  if (k.isCurrent) {
    return {
      title: 'Togliere questo dispositivo?',
      message: `Da qui non si potrà più usare «${name}»: per riprenderlo servirà un link personale creato da un altro dispositivo.`,
      confirmLabel: 'Togli questo dispositivo',
      danger: true,
    };
  }
  return {
    title: `Togliere ${k.label ? `«${k.label}»` : 'il dispositivo'}?`,
    message: `Da quel dispositivo non si potrà più usare «${name}».`,
    confirmLabel: 'Togli',
    danger: true,
  };
}

/**
 * Esito di removeKey: questo dispositivo ha lasciato il nome (e la pagina è passata a «Chi sei?»), la protezione
 * è stata tolta del tutto, oppure è stato tolto un altro dispositivo o un link.
 */
export type KeyRemoval = 'left' | 'unprotected' | 'removed';

/** Toglie dispositivi e link personali dalla protezione del proprio nome, con quello che ne segue sul dispositivo. */
@Injectable({ providedIn: 'root' })
export class KeyRemover {
  private readonly session = inject(GroupSession);
  private readonly memberKeys = inject(MemberKeys);
  private readonly devices = inject(DeviceGroups);
  private readonly router = inject(Router);

  /** `last`: secondo l'elenco appena riletto, `k` è l'ultimo dispositivo. */
  async removeKey(group: SavedGroup, memberId: string, k: MemberKey, name: string, last: boolean): Promise<KeyRemoval> {
    await this.memberKeys.remove(memberId, k);
    if (!k.isCurrent) {
      await this.session.reloadMembers();
      this.session.changed();
      return 'removed';
    }
    // Questo dispositivo non ha più la chiave. Se il nome resta protetto non lo può più dichiarare: lo si
    // lascia subito (nessuna richiesta deve partire con il nome e senza chiave), poi decide il server,
    // non l'elenco di prima: nel frattempo un altro dispositivo può essere stato aggiunto o tolto.
    if (!last) this.devices.update(group.groupId, { memberId: null, whoChosen: false });
    const members = await this.memberKeys.membersAsGuest(group).catch(() => null);
    const stillProtected = members ? !!members.find((m) => m.id === memberId)?.isProtected : !last;
    if (members) this.session.members.set(members);
    if (stillProtected) {
      this.devices.update(group.groupId, { memberId: null, whoChosen: false });
      this.session.whoNotice.set(`Questo dispositivo non usa più il nome «${name}». Scegli chi sei.`);
      await this.session.refresh().catch(() => undefined);
      void this.router.navigateByUrl('/chi-sei');
      return 'left';
    }
    this.devices.update(group.groupId, { memberId, whoChosen: true });
    this.session.changed();
    return 'unprotected';
  }
}
