import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { News, newsBadgeText } from '../core/audit/news';

/**
 * Numero delle novità accanto alla voce «Attività» della navigazione. Solo visivo: il testo intero per i lettori
 * di schermo («Attività, 3 novità») è il nome del link, vedi `newsLinkLabel`.
 */
@Component({
  selector: 'app-news-badge',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (news.count()) {
      <span class="news-badge" aria-hidden="true">{{ badge() }}</span>
    }
  `,
})
export class NewsBadge {
  protected readonly news = inject(News);
  protected readonly badge = computed(() => newsBadgeText(this.news.count(), this.news.partial()));
}
