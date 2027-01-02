import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { RED } from '../dashboard/format';
import { I18n } from '../ui/i18n';

import { type EnvironmentMap } from './map-api';
import { MapCanvas } from './map-canvas';
import { WIDTH } from './map-layout';
import { services } from './map-model';
import { MapPositions } from './map-positions';
import { FSN, NOW, PAR, REF, shop } from './map.spec-helpers';
import { type Measure } from './measures';

describe('the map of an environment', () => {
  let fixture: ComponentFixture<MapCanvas>;

  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({ imports: [MapCanvas], providers: [provideRouter([])] });
    TestBed.inject(I18n).use('en');
  });
  afterEach(() => {
    localStorage.clear();
  });

  const show = (map: EnvironmentMap, measures: ReadonlyMap<string, Measure> = new Map()) => {
    fixture = TestBed.createComponent(MapCanvas);
    fixture.componentRef.setInput('environmentId', REF.environmentId);
    fixture.componentRef.setInput('services', services(map, REF, NOW));
    fixture.componentRef.setInput('servers', map.servers);
    fixture.componentRef.setInput('measures', measures);
    fixture.componentRef.setInput('room', WIDTH.full + 60);
    fixture.detectChanges();
  };
  const root = () => fixture.nativeElement as HTMLElement;
  const buttons = () => [...root().querySelectorAll('button')];
  const click = (element: Element | undefined) => {
    if (!element) throw new Error('nothing to click');
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    fixture.detectChanges();
  };
  const button = (label: string) =>
    buttons().find(
      (one) =>
        !one.closest('[hidden]') && (one.ariaLabel ?? one.textContent).trim().startsWith(label),
    );
  const card = (name: string) => {
    const found = [...root().querySelectorAll<HTMLElement>('sk-service-card')].find(
      (one) => one.querySelector('button')?.textContent.trim() === name,
    );
    if (!found) throw new Error(`no card ${name}`);
    return found;
  };
  const place = (name: string) => [card(name).style.left, card(name).style.top];
  const dimmed = () =>
    [...root().querySelectorAll('sk-service-card.dim button')].map((one) => one.textContent.trim());
  const pointer = (type: string, target: EventTarget, x: number, y: number, kind = 'mouse') => {
    // jsdom knows no pointer: a mouse event with the same name and its kind stands for it.
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
    Object.defineProperty(event, 'pointerType', { value: kind });
    target.dispatchEvent(event);
    fixture.detectChanges();
  };

  it('lights what a service uses and what uses it, and says so in words', () => {
    show(shop());
    click(button('api'));
    expect(button('api')?.ariaPressed).toBe('true');
    expect(dimmed()).toEqual(['admin', 'search', 'worker', 'catalog']);
    const panel = root().querySelector('sk-service-panel')?.textContent.replace(/\s+/g, ' ');
    expect(panel).toContain('Uses orders cache REDIS_URL');
    expect(panel).toContain('Used by web API_URL');
    // The name again, Escape or a click beside the cards: nothing is chosen any more.
    click(button('api'));
    expect(dimmed()).toEqual([]);
    click(button('api'));
    root().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(dimmed()).toEqual([]);
    click(button('api'));
    click(root().querySelector('.canvas') ?? undefined);
    expect(root().querySelector('sk-service-panel')).toBeNull();
  });

  it('shows what a server holds', () => {
    show(shop());
    click(button(PAR.name));
    expect(dimmed()).toEqual(['api', 'worker', 'cache', 'orders']);
    click(button(PAR.name));
    expect(dimmed()).toEqual([]);
  });

  it('draws the requests that were measured, and cuts the links of what does not run', () => {
    const measure = { cpu: 0.1, memory: 1, rate: 42, seconds: 0.038, chart: null };
    const map = shop();
    const down = map.applications.map((one) =>
      one.name === 'api' ? { ...one, state: 'down' as const } : one,
    );
    show({ ...map, applications: down }, new Map([['a-web', measure]]));
    expect(root().querySelectorAll('.flow')).toHaveLength(1);
    expect(root().textContent).toContain('42 req/s · 38 ms');
    const cut = [...root().querySelectorAll('g[stroke]')].filter(
      (one) => one.getAttribute('stroke') === RED,
    );
    // Its address, web that calls it, and its two databases.
    expect(cut).toHaveLength(4);
    expect(cut.every((one) => one.querySelector('path[stroke-dasharray]'))).toBe(true);
  });

  it('says it in the legend only when it is on the map', () => {
    const said = ['link stated in a configuration', 'measured requests', 'Your visitors'];
    const measure = { cpu: 0.1, memory: 1, rate: 42, seconds: 0.038, chart: null };
    show(shop(), new Map([['a-web', measure]]));
    for (const words of said) expect(root().textContent).toContain(words);
    fixture.destroy();
    show({ ...shop(), applications: [], links: [] });
    for (const words of said) expect(root().textContent).not.toContain(words);
  });

  it('moves a card with the arrows, and keeps it there', () => {
    show(shop());
    const before = place('cache');
    click(button('cache'));
    click(button('Move'));
    click(button('Move down'));
    expect(place('cache')).not.toEqual(before);
    const after = place('cache');
    fixture.destroy();
    show(shop());
    expect(place('cache')).toEqual(after);
    click(button('Tidy up'));
    expect(place('cache')).toEqual(before);
    expect(TestBed.inject(MapPositions).of(REF.environmentId).size).toBe(0);
    expect(button('Tidy up')).toBeUndefined();
  });

  it('keeps nothing of a press that moves nothing', () => {
    show(shop());
    click(button('web'));
    click(button('Move'));
    // It is the first of its column: nothing is above it.
    const before = place('web');
    click(button('Move up'));
    expect(place('web')).toEqual(before);
    expect(TestBed.inject(MapPositions).of(REF.environmentId).size).toBe(0);
    expect(button('Tidy up')).toBeUndefined();
  });

  it('moves a card with the mouse, without picking it', () => {
    vi.useFakeTimers();
    try {
      show(shop());
      const before = place('worker');
      pointer('pointerdown', card('worker'), 500, 700);
      pointer('pointermove', window, 502, 701);
      expect(place('worker')).toEqual(before);
      pointer('pointermove', window, 200, 900);
      expect(card('worker').classList).toContain('lifted');
      pointer('pointerup', window, 200, 900);
      click(button('worker'));
      expect(button('worker')?.ariaPressed).toBe('false');
      expect(place('worker')).not.toEqual(before);
      // The next click is one.
      vi.advanceTimersByTime(1);
      click(button('worker'));
      expect(button('worker')?.ariaPressed).toBe('true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a finger scroll, and puts a card back when the gesture is interrupted', () => {
    show(shop());
    const before = place('worker');
    pointer('pointerdown', card('worker'), 500, 700, 'touch');
    pointer('pointermove', window, 200, 900, 'touch');
    expect(place('worker')).toEqual(before);
    pointer('pointerdown', card('worker'), 500, 700);
    pointer('pointermove', window, 200, 900);
    expect(place('worker')).not.toEqual(before);
    pointer('pointercancel', window, 200, 900);
    expect(place('worker')).toEqual(before);
  });

  it('forgets what was chosen once it is gone', () => {
    show(shop());
    click(button('worker'));
    const map = shop();
    const left = map.applications.filter(({ name }) => name !== 'worker');
    const links = map.links.filter(({ from }) => from !== 'a-worker');
    const after = services({ ...map, applications: left, links }, REF, NOW);
    fixture.componentRef.setInput('services', after);
    fixture.detectChanges();
    expect(root().querySelector('sk-service-panel')).toBeNull();
    expect(dimmed()).toEqual([]);
    expect(button(FSN.name)?.textContent).toContain('4 services');
  });
});
