import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { avatarIndex, initials } from '../core/domain/format';

/** Cerchio con le iniziali; il colore viene da --avatar-N del tema. */
@Component({
  selector: 'app-avatar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    'aria-hidden': 'true',
    '[class]': '"avatar avatar--" + color() + (size() === "lg" ? " avatar--lg" : size() === "sm" ? " avatar--sm" : "")',
  },
  template: `{{ text() }}`,
})
export class Avatar {
  readonly name = input.required<string>();
  readonly id = input<string>('');
  readonly size = input<'sm' | 'md' | 'lg'>('md');
  protected readonly text = computed(() => initials(this.name()));
  protected readonly color = computed(() => avatarIndex(this.id() || this.name()));
}
