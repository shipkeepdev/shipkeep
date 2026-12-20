import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { I18n } from '../ui/i18n';

import { BlockView } from './block-view';
import { type Block } from './screen-model';

const TABLE: Block = {
  type: 'table',
  cols: '1fr 1fr 1fr',
  heads: ['Volume', 'Path', ''],
  rows: [['uploads', '/srv/uploads', '']],
};

describe('a block that does not fit its place', () => {
  let resized: () => void;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    resized = () => undefined;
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
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    // The language is kept in localStorage: put it back, or later files read French.
    localStorage.removeItem('shipkeep-lang');
  });

  async function show(block: Block) {
    const fixture = TestBed.createComponent(BlockView);
    fixture.componentRef.setInput('block', block);
    fixture.componentRef.setInput('organizationId', 'org');
    await fixture.whenStable();
    const card = (fixture.nativeElement as HTMLElement).querySelector('[class*=overflow-]');
    if (!card) throw new Error('nothing scrolls');
    const measure = async (axis: 'Width' | 'Height', content: number, place: number) => {
      vi.spyOn(card, `scroll${axis}`, 'get').mockReturnValue(content);
      vi.spyOn(card, `client${axis}`, 'get').mockReturnValue(place);
      resized();
      await fixture.whenStable();
    };
    const width = (content: number, place: number) => measure('Width', content, place);
    const height = (content: number, place: number) => measure('Height', content, place);
    const attributes = () =>
      ['tabindex', 'role', 'aria-label'].map((name) => card.getAttribute(name));
    return { width, height, attributes };
  }

  it('can be reached and scrolled with the keyboard, and only then is a tab stop', async () => {
    const { width, attributes } = await show(TABLE);
    await width(560, 560);
    expect(attributes()).toEqual([null, null, null]);
    await width(560, 358);
    expect(attributes()).toEqual(['0', 'region', 'Volume, Path']);
    // The window gets wider again.
    await width(900, 900);
    expect(attributes()).toEqual([null, null, null]);
  });

  it('does the same for lines taller than their place', async () => {
    const { height, attributes } = await show({ type: 'code', mh: '300px', lines: ['one', 'two'] });
    await height(300, 300);
    expect(attributes()).toEqual([null, null, null]);
    await height(900, 300);
    expect(attributes()).toEqual(['0', 'region', 'Text']);
  });

  it('is named after its title when it has one, in the language of the page', async () => {
    TestBed.inject(I18n).use('fr');
    const { width, attributes } = await show({ ...TABLE, title: 'Resources' });
    await width(560, 358);
    expect(attributes()[2]).toBe('Ressources');
  });
});
