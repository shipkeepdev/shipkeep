import {
  afterNextRender,
  DestroyRef,
  Directive,
  ElementRef,
  inject,
  input,
  signal,
} from '@angular/core';

/**
 * Content that scrolls when its place is too small, such as a table on a phone. While it does, the
 * keyboard can reach it, and it has a name that says what it is; while it fits, it is no tab stop.
 */
@Directive({
  selector: '[skScrollRegion]',
  host: {
    '[attr.tabindex]': 'overflows() ? 0 : null',
    '[attr.role]': "overflows() ? 'region' : null",
    '[attr.aria-label]': 'overflows() ? name() : null',
  },
})
export class ScrollRegion {
  /** Its name, already in the language of the page. */
  readonly name = input.required<string>({ alias: 'skScrollRegion' });
  protected readonly overflows = signal(false);

  constructor() {
    const element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => {
        this.overflows.set(
          element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight,
        );
      });
      observer.observe(element);
      // The content and its place change size apart: other rows, zoom, a phone turned.
      if (element.firstElementChild) observer.observe(element.firstElementChild);
      destroyRef.onDestroy(() => {
        observer.disconnect();
      });
    });
  }
}
