import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { CurrentInSight } from './current-in-sight';

@Component({
  imports: [CurrentInSight],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <nav [skCurrentInSight]="open()">
      @for (section of ['general', 'metrics', 'danger']; track section) {
        <a [id]="section" [attr.aria-current]="open() === section ? 'page' : null">{{ section }}</a>
      }
    </nav>
  `,
})
class Host {
  readonly open = signal('general');
}

describe('the open section of a row that scrolls', () => {
  it('comes into sight on either side', async () => {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const row = root.querySelector('nav') as HTMLElement;
    const place = (id: string, left: number, right: number) => {
      const link = root.querySelector(`#${id}`) as HTMLElement;
      link.getBoundingClientRect = () =>
        ({ left: left - row.scrollLeft, right: right - row.scrollLeft }) as DOMRect;
    };
    row.getBoundingClientRect = () => ({ left: 0, right: 100 }) as DOMRect;
    place('general', 0, 60);
    place('metrics', 60, 130);
    place('danger', 130, 210);
    const go = async (section: string) => {
      fixture.componentInstance.open.set(section);
      fixture.detectChanges();
      await fixture.whenStable();
      return row.scrollLeft;
    };
    expect(await go('metrics')).toBe(30);
    expect(await go('danger')).toBe(110);
    expect(await go('general')).toBe(0);
  });
});
