import {
  afterNextRender,
  afterRenderEffect,
  DestroyRef,
  Directive,
  ElementRef,
  inject,
  input,
} from '@angular/core';

/**
 * A row that scrolls sideways when its place is too small, such as the tabs or the sections of a
 * page on a phone. The one that is open may sit past an edge: it comes into sight when it changes,
 * and when the row gets narrower. Only the row scrolls, never the page.
 */
@Directive({ selector: '[skCurrentInSight]' })
export class CurrentInSight {
  /** What is open: the row follows it. */
  readonly current = input.required<string>({ alias: 'skCurrentInSight' });
  private readonly row = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  constructor() {
    afterRenderEffect(() => {
      this.current();
      this.reveal();
    });
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => {
        this.reveal();
      });
      observer.observe(this.row);
      destroyRef.onDestroy(() => {
        observer.disconnect();
      });
    });
  }

  private reveal(): void {
    const open = this.row.querySelector('[aria-current="page"], [aria-selected="true"]');
    if (!open) return;
    const row = this.row.getBoundingClientRect();
    const box = open.getBoundingClientRect();
    if (box.right > row.right) this.row.scrollLeft += box.right - row.right;
    else if (box.left < row.left) this.row.scrollLeft -= row.left - box.left;
  }
}
