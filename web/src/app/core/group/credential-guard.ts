import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import { ApiStatus, type RejectedRequest } from '../http/api';
import { DeviceGroups, memberKeyOf } from './device-groups';
import { OfflineStore } from '../offline/offline-store';

/**
 * Esito di un nome protetto rifiutato, per il gruppo attivo: `dropped` = la chiave locale è stata eliminata
 * e il nome scelto azzerato (si torna a "Chi sei?"); `stale` = la richiesta era vecchia, non si è scartato
 * nulla ma le pagine devono rifare le loro richieste. null: nulla da fare sul gruppo attivo.
 */
export type MemberRejection = 'dropped' | 'stale' | null;

/**
 * Credenziali che il server rifiuta: cosa resta sul dispositivo. Un 401 rende "link non valido" il gruppo
 * del token (qui, ascoltando ApiStatus); un 403 "nome protetto" fa decidere se eliminare la chiave locale
 * (`dropRejectedMember`, chiamato da GroupSession, che poi aggiorna pagine e "Chi sei?").
 */
@Injectable({ providedIn: 'root' })
export class CredentialGuard {
  private readonly devices = inject(DeviceGroups);
  private readonly store = inject(OfflineStore);
  private readonly router = inject(Router);

  constructor() {
    inject(ApiStatus).tokenRejected.subscribe((token) => this.revokeToken(token));
  }

  /** 401 da un token salvato: il gruppo diventa "link non valido" (resta finché l'utente non lo rimuove). */
  revokeToken(token: string): void {
    const g = this.devices.groups().find((x) => x.token === token);
    if (!g) return;
    this.devices.update(g.groupId, { invalid: true });
    // Link revocato: i dati salvati per l'uso offline non devono restare sul dispositivo.
    void this.store.clear(g.groupId);
    if (this.devices.active()?.groupId === g.groupId) void this.router.navigateByUrl('/link-non-valido');
  }

  /**
   * Il server ha rifiutato il nome scelto (403 "nome protetto"): la chiave di questo dispositivo non vale più
   * (protezione azzerata dall'amministrazione, dispositivo rimosso), oppure il nome è stato protetto da un
   * altro dispositivo. Si elimina la chiave locale e il nome scelto.
   * Vale solo se la richiesta rifiutata rispecchia quello che c'è adesso sul dispositivo: una richiesta
   * partita prima che il nome venisse protetto da qui (o da un'altra scheda) non fa eliminare la chiave.
   */
  dropRejectedMember(rejected: RejectedRequest): MemberRejection {
    // Un'altra scheda può aver appena salvato la chiave: si decide su quello che c'è in localStorage.
    this.devices.reload();
    const g = this.devices.groups().find((x) => x.token === rejected.token);
    if (!g || g.memberId !== rejected.memberId) return null;
    // Una chiave è in attesa della risposta del server e la richiesta è partita senza chiave, o con quella:
    // decide chi la sta registrando (o load, alla prossima apertura).
    const pending = g.pendingKeys?.[rejected.memberId];
    if (pending && (!rejected.key || rejected.key === pending)) return null;
    // Richiesta vecchia (la chiave sul dispositivo è cambiata): non si scarta nulla, le pagine rifanno le loro richieste.
    const stale = (rejected.key ?? null) !== memberKeyOf(g);
    if (!stale) {
      this.devices.setMemberKey(g.groupId, rejected.memberId, null);
      this.devices.update(g.groupId, { memberId: null, whoChosen: false });
    }
    if (this.devices.active()?.groupId !== g.groupId) return null;
    return stale ? 'stale' : 'dropped';
  }
}
