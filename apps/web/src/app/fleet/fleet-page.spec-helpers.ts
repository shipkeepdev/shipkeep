import type { ComponentFixture } from '@angular/core/testing';

export interface SentRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}
export type FakeRoutes = Partial<Record<string, () => Response>>;

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** An API of `METHOD /path` handlers that keeps what it was sent. Anything else answers 404. */
export function fakeApi(routes: FakeRoutes, requests: SentRequest[]) {
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    const text = request.method === 'GET' ? '' : await request.clone().text();
    const body = text ? (JSON.parse(text) as unknown) : undefined;
    requests.push({ method: request.method, path, body });
    return routes[`${request.method} ${path}`]?.() ?? json({}, 404);
  };
}

/** What a person does with a rendered component, and reads in it. */
export class Screen {
  constructor(private readonly fixture: ComponentFixture<unknown>) {}

  get element(): HTMLElement {
    return this.fixture.nativeElement as HTMLElement;
  }
  words(): string {
    return this.element.textContent.replace(/\s+/g, ' ');
  }
  async settle(): Promise<void> {
    for (let i = 0; i < 8; i++) {
      await this.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    this.fixture.detectChanges();
  }
  button(name: string): HTMLButtonElement | HTMLAnchorElement | undefined {
    return [
      ...this.element.querySelectorAll<HTMLButtonElement | HTMLAnchorElement>('button, a'),
    ].find((one) => one.textContent.trim() === name);
  }
  buttons(): string[] {
    return [...this.element.querySelectorAll('button, a')].map((one) => one.textContent.trim());
  }
  async press(name: string): Promise<void> {
    const found = this.button(name);
    if (!found) throw new Error(`missing ${name}`);
    found.click();
    await this.settle();
  }
  input(id: string): HTMLInputElement {
    const input = this.element.querySelector<HTMLInputElement>(`#${id}`);
    if (!input) throw new Error(`missing ${id}`);
    return input;
  }
  fill(id: string, value: string): void {
    const input = this.input(id);
    input.value = value;
    input.dispatchEvent(new Event('input'));
    this.fixture.detectChanges();
  }
  /** A radio or a checkbox, by a word of its label. */
  choice(word: string): HTMLInputElement {
    const label = [...this.element.querySelectorAll('label')].find((one) =>
      one.textContent.includes(word),
    );
    const input = label?.querySelector<HTMLInputElement>('input');
    if (!input) throw new Error(`missing ${word}`);
    return input;
  }
  choose(word: string): void {
    this.choice(word).click();
    this.fixture.detectChanges();
  }
}
