import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { type AdminGroup, type ApiClient, ApiError, type Schemas, unwrap, unwrapWithResponse } from '../core/http/api';
import { fileNameFrom, saveBlob } from '../core/http/download';
import { plural } from '../core/domain/format';
import { Toasts, inputChecked, inputValue } from '../core/ui/ui';
import { CopyLink } from '../shared/copy-link';
import { Icon } from '../shared/icon';
import { adminErrorMessage } from './admin-action';

/** Limite del server per il file di ripristino (BackupService.MaxFileBytes). */
export const MAX_BACKUP_BYTES = 25 * 1024 * 1024;

/** `code` dei 409 del ripristino: il gruppo (o suoi elementi) esiste già in questa istanza. */
const ALREADY_HERE = ['backup_group_exists', 'backup_ids_in_use'];

type RestoreResult = Schemas['RestoreGroupResultDto'];

/**
 * Backup e ripristino completo di un gruppo, dentro /admin. Il client (con il token admin) arriva dal genitore,
 * dove il token resta in memoria; il file scaricato passa da fetch con Authorization (mai un link con il token).
 */
@Component({
  selector: 'app-admin-backup',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, CopyLink],
  template: `
    <section class="card stack admin-backup" aria-labelledby="admin-backup-title">
      <h2 class="card__title" id="admin-backup-title" i18n="@@admin.backup.title"><app-icon name="archive" /> Backup e ripristino</h2>
      <p class="muted small" i18n="@@admin.backup.intro">
        Il backup è un file JSON con tutto il gruppo: membri, movimenti (anche eliminati), storico e nomi protetti. Non contiene il
        link del gruppo, ma contiene tutti i suoi dati: custodiscilo con cura.
      </p>

      @if (groups().length) {
        <div class="inline-form">
          <label class="field field--grow">
            <span class="field__label" i18n="@@admin.backup.groupLabel">Gruppo da salvare</span>
            <select class="input" (change)="selected.set(value($event))">
              @for (g of groups(); track g.id) {
                <option [value]="g.id" [selected]="g.id === groupId()">{{ groupOption(g) }}</option>
              }
            </select>
          </label>
          <button type="button" class="btn btn--ghost" [disabled]="!!busy() || !groupId()" (click)="download()" i18n="@@admin.backup.download">
            <app-icon name="download" /> Scarica backup
          </button>
        </div>
      }

      <form class="stack" (submit)="restore($event)">
        <label class="field">
          <span class="field__label" i18n="@@admin.backup.restoreLabel">Ripristina da backup</span>
          <div class="row">
            <button type="button" class="btn btn--ghost" [disabled]="!!busy()" (click)="fileInput.click()" i18n="@@admin.backup.chooseFile">Scegli file</button>
            <input #fileInput type="file" class="visually-hidden admin-backup__file" accept=".json,application/json" [disabled]="!!busy()" (change)="pick($event)" />
            @if (file()) {
              <span class="muted small admin-backup__name">{{ file()!.name }}</span>
            } @else {
              <span class="muted small admin-backup__name" i18n="@@admin.backup.noFile">Nessun file scelto</span>
            }
          </div>
        </label>
        <label class="check">
          <input type="checkbox" [checked]="asCopy()" [disabled]="!!busy()" (change)="asCopy.set(checked($event))" />
          <span i18n="@@admin.backup.asCopy">Ripristina come copia (id nuovi)</span>
        </label>
        <p class="muted small" i18n="@@admin.backup.restoreHelp">
          Il ripristino crea sempre un gruppo nuovo con un link nuovo. Se il gruppo del backup esiste già qui, serve «come copia»:
          tutti gli id vengono rigenerati e i nomi protetti tornano liberi.
        </p>
        @if (error()) {
          <div class="banner banner--danger admin-backup__error" role="alert">
            <p>{{ error() }}</p>
            @if (details().length) {
              <ul class="errors">
                @for (d of details(); track $index) {
                  <li>{{ d }}</li>
                }
              </ul>
            }
          </div>
        }
        <div class="row">
          <button type="submit" class="btn btn--primary" [disabled]="!file() || !!busy()" i18n="@@admin.backup.restore">
            <app-icon name="upload" /> {busy(), select, restore {Ripristino…} other {Ripristina}}
          </button>
        </div>
      </form>

      @if (result(); as r) {
        <div class="stack admin-backup__result" role="status">
          <h3 class="card__title" i18n="@@admin.backup.restored.title"><app-icon name="check" /> Ripristinato «{{ r.group.name }}»</h3>
          <p>{{ summary(r) }}</p>
          <p i18n="@@admin.backup.restored.link">Questo è il suo link nuovo. Copialo adesso: <strong>non verrà più mostrato</strong>.</p>
          <app-copy-link [url]="url(r)" testId="restored-link">
            <span class="visually-hidden" i18n="@@admin.backup.restored.linkLabel">Link del gruppo ripristinato</span>
            <button type="button" class="btn btn--ghost" (click)="result.set(null)" i18n="@@common.close">Chiudi</button>
          </app-copy-link>
        </div>
      }
    </section>
  `,
})
export class AdminBackup {
  /** Client dell'amministrazione (con il token admin del genitore, solo in memoria). */
  readonly client = input.required<ApiClient>();
  readonly groups = input.required<AdminGroup[]>();
  /** Un gruppo è stato ripristinato: l'elenco del genitore va ricaricato. */
  readonly restored = output<void>();

  private readonly toasts = inject(Toasts);
  protected readonly value = inputValue;
  protected readonly checked = inputChecked;

  protected readonly selected = signal('');
  /** Gruppo scelto, se esiste ancora; altrimenti il primo dell'elenco. */
  protected readonly groupId = computed(() => {
    const groups = this.groups();
    return groups.some((g) => g.id === this.selected()) ? this.selected() : (groups[0]?.id ?? '');
  });
  protected readonly file = signal<File | null>(null);
  protected readonly asCopy = signal(false);
  protected readonly busy = signal<'download' | 'restore' | null>(null);
  protected readonly error = signal('');
  protected readonly details = signal<string[]>([]);
  protected readonly result = signal<RestoreResult | null>(null);

  protected pick(e: Event): void {
    this.file.set((e.target as HTMLInputElement).files?.[0] ?? null);
    this.fail('');
  }

  protected async download(): Promise<void> {
    const id = this.groupId();
    if (!id || this.busy()) return;
    this.busy.set('download');
    this.fail('');
    try {
      const { data: blob, response } = await unwrapWithResponse(
        this.client().GET('/api/admin/groups/{id}/backup', { params: { path: { id } }, parseAs: 'blob' }),
      );
      const name = fileNameFrom(response.headers.get('Content-Disposition'), 'pandacount-backup.json');
      saveBlob(blob, name);
      this.toasts.show($localize`:@@admin.backup.downloaded:Backup scaricato: ${name}:fileName:.`, 'success');
    } catch (e) {
      this.fail(adminErrorMessage(e));
    } finally {
      this.busy.set(null);
    }
  }

  protected async restore(e: Event): Promise<void> {
    e.preventDefault();
    const file = this.file();
    if (!file || this.busy()) return;
    this.result.set(null);
    if (file.size > MAX_BACKUP_BYTES) {
      this.fail($localize`:@@admin.backup.error.tooLarge:Il file è troppo grande: un backup può pesare al massimo 25 MB.`);
      return;
    }
    this.busy.set('restore');
    this.fail('');
    try {
      // Il file parte così com'è, come corpo JSON: lo valida il server, campo per campo.
      const restored = await unwrap(
        this.client().POST('/api/admin/groups/restore', {
          params: { query: { newIds: this.asCopy() } },
          body: file as unknown as Schemas['GroupBackupDto'],
          bodySerializer: (body) => body as unknown as Blob,
        }),
      );
      this.result.set(restored);
      this.toasts.show($localize`:@@admin.backup.restored.toast:Gruppo «${restored.group.name}:group:» ripristinato.`, 'success');
      this.restored.emit();
    } catch (err) {
      if (err instanceof ApiError && err.code && ALREADY_HERE.includes(err.code) && !this.asCopy())
        this.fail(
          $localize`:@@admin.backup.error.alreadyHere:Questo gruppo esiste già in questa istanza. Per averne una seconda copia spunta «Ripristina come copia (id nuovi)» e riprova.`,
        );
      else if (err instanceof ApiError && err.status === 400 && Object.keys(err.fieldErrors).length)
        this.fail(
          $localize`:@@admin.backup.error.invalid:Il file non è un backup valido: non è stato ripristinato nulla.`,
          Object.values(err.fieldErrors).flat(),
        );
      else this.fail(adminErrorMessage(err));
    } finally {
      this.busy.set(null);
    }
  }

  private fail(text: string, details: string[] = []): void {
    this.error.set(text);
    this.details.set(details);
  }

  /** Voce dell'elenco dei gruppi da salvare: il nome, con «(archiviato)» se il gruppo è archiviato. */
  protected groupOption(g: AdminGroup): string {
    return g.isArchived ? $localize`:@@admin.backup.groupOption.archived:${g.name}:name: (archiviato)` : g.name;
  }

  protected summary(r: RestoreResult): string {
    const { members, entries, auditEvents, memberKeys } = r;
    const parts = [
      plural(members, $localize`:@@common.count.members.one:${members}:count: membro`, $localize`:@@common.count.members.other:${members}:count: membri`),
      plural(entries, $localize`:@@common.count.entries.one:${entries}:count: movimento`, $localize`:@@common.count.entries.other:${entries}:count: movimenti`),
      plural(
        auditEvents,
        $localize`:@@admin.backup.summary.events.one:${auditEvents}:count: evento dello storico`,
        $localize`:@@admin.backup.summary.events.other:${auditEvents}:count: eventi dello storico`,
      ),
    ];
    const keys = r.newIds
      ? $localize`:@@admin.backup.summary.asCopy:Come copia: gli id sono nuovi e i nomi protetti sono tornati liberi.`
      : plural(
          memberKeys,
          $localize`:@@admin.backup.summary.keys.one:${memberKeys}:count: chiave di nome protetto ripristinata.`,
          $localize`:@@admin.backup.summary.keys.other:${memberKeys}:count: chiavi dei nomi protetti ripristinate.`,
        );
    return $localize`:@@admin.backup.summary:${parts.join(', ')}:counts:. ${keys}:keys:`;
  }

  protected url(r: RestoreResult): string {
    return `${location.origin}${r.link.linkPath}`;
  }
}
