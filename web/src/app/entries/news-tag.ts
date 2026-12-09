import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { News } from '../core/audit/news';
import type { EntryNews } from '../core/audit/unseen';

/**
 * «nuovo» o «modificato» su un movimento dell'elenco aggiunto o cambiato da altri dall'ultima visita; con
 * «ti riguarda» se il membro scelto paga o ha una quota (prima o dopo la modifica).
 */
@Component({
  selector: 'app-news-tag',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (item(); as n) {
      <span class="badge news-tag" [class.news-tag--mine]="n.mine">{{ label(n) }}</span>
    }
  `,
})
export class NewsTag {
  readonly entryId = input.required<string>();
  private readonly news = inject(News);
  protected readonly item = computed(() => this.news.entries().get(this.entryId().toLowerCase()) ?? null);

  protected label(n: EntryNews): string {
    if (n.kind === 'new') return n.mine ? $localize`:@@entries.newsTag.newMine:nuovo · ti riguarda` : $localize`:@@entries.newsTag.new:nuovo`;
    return n.mine ? $localize`:@@entries.newsTag.changedMine:modificato · ti riguarda` : $localize`:@@entries.newsTag.changed:modificato`;
  }
}
