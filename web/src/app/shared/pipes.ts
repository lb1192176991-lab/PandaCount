import { Pipe, type PipeTransform } from '@angular/core';
import { formatCents } from '../core/domain/money';
import { formatDateTime, formatDay, formatDayShort, formatMonth } from '../core/domain/format';

/** Centesimi → "12,50 €". Con `signed` mostra "+" sui positivi. */
@Pipe({ name: 'money' })
export class MoneyPipe implements PipeTransform {
  transform(cents: number | null | undefined, currency = 'EUR', signed = false): string {
    if (cents === null || cents === undefined) return '';
    const text = formatCents(cents, currency);
    return signed && cents > 0 ? `+${text}` : text;
  }
}

@Pipe({ name: 'day' })
export class DayPipe implements PipeTransform {
  transform(date: string, style: 'short' | 'medium' = 'medium'): string {
    return style === 'short' ? formatDayShort(date) : formatDay(date);
  }
}

@Pipe({ name: 'month' })
export class MonthPipe implements PipeTransform {
  transform(month: string): string {
    return formatMonth(month);
  }
}

@Pipe({ name: 'dateTime' })
export class DateTimePipe implements PipeTransform {
  transform(iso: string | null | undefined): string {
    return iso ? formatDateTime(iso) : '';
  }
}
