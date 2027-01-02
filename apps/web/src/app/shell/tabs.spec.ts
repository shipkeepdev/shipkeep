import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { type Tab, Tabs } from './tabs';

@Component({
  imports: [Tabs],
  template: `<sk-tabs label="Sections" [tabs]="tabs" [(active)]="active" />`,
})
class Host {
  readonly tabs: readonly Tab[] = [
    { id: 'one', label: 'One' },
    { id: 'two', label: 'Two' },
    { id: 'three', label: 'Three' },
  ];
  readonly active = signal('one');
}

describe('tabs', () => {
  function setup() {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const tab = (id: string) => element.querySelector<HTMLButtonElement>(`#tab-${id}`);
    return { fixture, tab };
  }

  it('selects on click and marks only the active tab', () => {
    const { fixture, tab } = setup();
    expect(tab('one')?.getAttribute('aria-selected')).toBe('true');
    tab('two')?.click();
    fixture.detectChanges();
    expect(fixture.componentInstance.active()).toBe('two');
    expect(tab('one')?.getAttribute('aria-selected')).toBe('false');
    expect(tab('two')?.getAttribute('tabindex')).toBe('0');
  });

  it('moves with the arrow keys and wraps around', () => {
    const { fixture, tab } = setup();
    tab('one')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    fixture.detectChanges();
    expect(fixture.componentInstance.active()).toBe('three');
    tab('three')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    fixture.detectChanges();
    expect(fixture.componentInstance.active()).toBe('one');
  });

  it('jumps to the first and last tab with Home and End', () => {
    const { fixture, tab } = setup();
    tab('two')?.click();
    fixture.detectChanges();

    const home = new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true });
    tab('two')?.dispatchEvent(home);
    fixture.detectChanges();
    expect(fixture.componentInstance.active()).toBe('one');
    expect(tab('one')?.getAttribute('aria-selected')).toBe('true');
    expect(tab('one')?.getAttribute('tabindex')).toBe('0');
    expect(tab('two')?.getAttribute('aria-selected')).toBe('false');
    expect(tab('two')?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(tab('one'));
    // the page would scroll on Home without this
    expect(home.defaultPrevented).toBe(true);

    const end = new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true });
    tab('one')?.dispatchEvent(end);
    fixture.detectChanges();
    expect(fixture.componentInstance.active()).toBe('three');
    expect(tab('three')?.getAttribute('aria-selected')).toBe('true');
    expect(tab('three')?.getAttribute('tabindex')).toBe('0');
    expect(document.activeElement).toBe(tab('three'));
    expect(end.defaultPrevented).toBe(true);
  });

  it('scrolls a narrow bar so that the active tab shows', async () => {
    const { fixture, tab } = setup();
    const list = tab('one')?.parentElement as HTMLElement;
    const box = (left: number, right: number) => () => ({ left, right }) as DOMRect;
    list.getBoundingClientRect = box(0, 100);
    (tab('one') as HTMLElement).getBoundingClientRect = box(0, 80);
    (tab('two') as HTMLElement).getBoundingClientRect = box(84, 170);
    fixture.componentInstance.active.set('two');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(list.scrollLeft).toBe(70);
  });

  it('keeps the open tab in view when the bar gets narrower', async () => {
    let resized: () => void = () => undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe(): void {
          return undefined;
        }
        disconnect(): void {
          return undefined;
        }
      },
    );
    try {
      const { fixture, tab } = setup();
      const list = tab('one')?.parentElement as HTMLElement;
      const box = (left: number, right: number) => () => ({ left, right }) as DOMRect;
      list.getBoundingClientRect = box(0, 200);
      (tab('one') as HTMLElement).getBoundingClientRect = box(0, 80);
      (tab('two') as HTMLElement).getBoundingClientRect = box(84, 170);
      fixture.componentInstance.active.set('two');
      fixture.detectChanges();
      await fixture.whenStable();
      // Wide enough: nothing scrolls.
      expect(list.scrollLeft).toBe(0);
      // The window narrows: the open tab now ends past the bar's edge, and comes back in view.
      list.getBoundingClientRect = box(0, 120);
      resized();
      expect(list.scrollLeft).toBe(50);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
