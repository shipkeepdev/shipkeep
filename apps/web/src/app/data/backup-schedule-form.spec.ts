import { TestBed } from '@angular/core/testing';

import { I18n } from '../ui/i18n';
import { choose, shown } from '../ui/select-testing';

import { BackupScheduleForm } from './backup-schedule-form';

describe('choosing when a database is backed up', () => {
  function open(current: { cron: string; keep: number } | null) {
    TestBed.inject(I18n).use('en');
    const fixture = TestBed.createComponent(BackupScheduleForm);
    fixture.componentRef.setInput('current', current);
    const saved: { cron: string; keep: number }[] = [];
    fixture.componentInstance.saved.subscribe((value) => saved.push(value));
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    return {
      saved,
      field: (id: string) => root.querySelector<HTMLInputElement>(`#${id}`),
      give: (id: string, value: string, event = 'input') => {
        const field = root.querySelector<HTMLInputElement>(`#${id}`);
        if (!field) throw new Error(`missing ${id}`);
        field.value = value;
        field.dispatchEvent(new Event(event));
        fixture.detectChanges();
      },
      read: (value: { cron: string; keep: number }) => {
        fixture.componentRef.setInput('current', value);
        fixture.detectChanges();
      },
      submit: () => {
        root.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));
        fixture.detectChanges();
      },
      blocked: () => root.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled,
    };
  }
  afterEach(() => {
    localStorage.removeItem('shipkeep-lang');
  });

  it('keeps what was chosen while the page reads the same schedule again', () => {
    const form = open({ cron: '0 2 * * *', keep: 14 });
    form.give('schedule-time', '05:45');
    form.give('schedule-keep', '30');
    form.read({ cron: '0 2 * * *', keep: 14 });
    expect(form.field('schedule-time')?.value).toBe('05:45');
    form.submit();
    expect(form.saved).toEqual([{ cron: '45 5 * * *', keep: 30, restoreTests: false }]);
    // Somebody else changed it meanwhile: that one is shown.
    form.read({ cron: '0 4 * * 1', keep: 7 });
    expect(shown('schedule-every')).toBe('Every week');
    expect(form.field('schedule-time')?.value).toBe('04:00');
  });

  it('goes from a choice to its five fields, and sends nothing incomplete', async () => {
    const form = open(null);
    await choose('schedule-every', 'Another rhythm');
    expect(form.field('schedule-cron')?.value).toBe('0 2 * * *');
    form.give('schedule-cron', '  ');
    expect(form.blocked()).toBe(true);
    form.submit();
    form.give('schedule-cron', '0 */6 * * *');
    for (const keep of ['0', '366', '2.5', '']) {
      form.give('schedule-keep', keep);
      expect(form.blocked(), keep).toBe(true);
    }
    form.give('schedule-keep', '365');
    form.submit();
    expect(form.saved).toEqual([{ cron: '0 */6 * * *', keep: 365, restoreTests: false }]);
  });
});
