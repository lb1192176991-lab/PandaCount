import { signal } from '@angular/core';
import { isNetworkError } from '../http/api';
import { messageOf } from '../ui/ui';

/** Una richiesta di `OfflineFirst.load`: dove prendere i dati e come mostrarli. */
export interface OfflineFirstLoad<K, R, S> {
  /** A cosa appartengono i dati richiesti (il gruppo, o il movimento): dice se quelli mostrati sono gli stessi. */
  key: K;
  /** La richiesta alla rete. */
  remote(): Promise<R>;
  /** I dati dell'ultima sincronizzazione salvati sul dispositivo; null o undefined se non ci sono. */
  saved(): Promise<S | null | undefined>;
  /** Mostra subito i dati salvati, in attesa della rete, se per questa chiave non si vede ancora niente. */
  preview?: boolean;
  showRemote(data: R): void;
  /** `fallback`: la rete non c'è; altrimenti è l'anteprima in attesa della risposta. */
  showSaved(data: S, fallback: boolean): void;
  /** Errore senza dati di riserva: toglie quelli mostrati (di un'altra chiave, o sempre con `keepOnError: false`). */
  clear(): void;
  /** Su un errore restano i dati già mostrati per la stessa chiave (default true). */
  keepOnError?: boolean;
  /** Messaggio quando manca la rete e sul dispositivo non c'è niente (default: quello dell'errore). */
  offlineMessage?: string;
}

/**
 * "Prima la rete, poi i dati salvati sul dispositivo", lo schema delle pagine che funzionano anche offline.
 * Ogni `load` è una richiesta nuova: vale solo la risposta dell'ultima (dopo un cambio di gruppo, di filtri o
 * di movimento una risposta vecchia non sovrascrive quella nuova). Con `preview` i dati salvati compaiono
 * subito e la rete li sostituisce; se la rete non c'è (errore di rete) restano quelli salvati, e `fromDevice`
 * lo dice. Gli altri errori finiscono in `error`.
 * Una istanza per pagina; i dati restano nei signal della pagina, che li riceve da `showRemote`/`showSaved`.
 */
export class OfflineFirst<K = string> {
  /** Messaggio dell'ultimo errore (vuoto se l'ultima richiesta non è fallita). */
  readonly error = signal('');
  /** Una richiesta è in corso. */
  readonly loading = signal(false);
  /** I dati mostrati vengono dal dispositivo perché la rete non c'è (non vale per l'anteprima). */
  readonly fromDevice = signal(false);

  private request = 0;
  /** Chiave dei dati mostrati, dalla rete o dal dispositivo. */
  private shownFor: K | null = null;

  /** Si vedono già dati di questa chiave. */
  isShowing(key: K): boolean {
    return this.shownFor === key;
  }

  async load<R, S>(o: OfflineFirstLoad<K, R, S>): Promise<void> {
    const request = ++this.request;
    this.loading.set(true);
    this.error.set('');
    if (o.preview && this.shownFor !== o.key) void this.showSaved(request, o, false);
    try {
      const data = await o.remote();
      if (request !== this.request) return;
      o.showRemote(data);
      this.fromDevice.set(false);
      this.shownFor = o.key;
    } catch (e) {
      if (request !== this.request) return;
      const offline = isNetworkError(e);
      if (offline && (await this.showSaved(request, o, true))) return;
      if (request !== this.request) return;
      if (o.keepOnError === false) {
        o.clear();
        this.shownFor = null;
      } else if (this.shownFor !== o.key) o.clear();
      this.error.set(offline && o.offlineMessage ? o.offlineMessage : messageOf(e));
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  /** Mostra i dati salvati. false se non ci sono o se non servono più (richiesta superata, rete già arrivata). */
  private async showSaved<R, S>(request: number, o: OfflineFirstLoad<K, R, S>, fallback: boolean): Promise<boolean> {
    const saved = await o.saved();
    if (!saved || request !== this.request) return false;
    // L'anteprima non sostituisce la risposta della rete, se è già arrivata.
    if (!fallback && this.shownFor === o.key) return false;
    o.showSaved(saved, fallback);
    this.fromDevice.set(fallback);
    this.shownFor = o.key;
    return true;
  }
}
