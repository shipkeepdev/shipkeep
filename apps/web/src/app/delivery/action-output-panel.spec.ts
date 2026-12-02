import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FR } from '../ui/fr';
import { I18n } from '../ui/i18n';

import { ActionOutputPanel, OUTPUT_TEXT } from './action-output-panel';
import { type ActionOutput, DeliveryApi } from './delivery-api';

const environment = {
  organizationId: '0190f5a8-7b1c-7e2d-8f3a-0000000000aa',
  projectId: '0190f5a8-7b1c-7e2d-8f3a-0000000000bb',
  environmentId: '0190f5a8-7b1c-7e2d-8f3a-0000000000cc',
};
const EMPTY: ActionOutput = { kept: true, lines: [] };

/** Lets the reads under way land, then renders. */
async function settle(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  fixture.detectChanges();
}

describe('action output panel (#265)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a last read for after a read still under way once the deployment has finished', async () => {
    vi.useFakeTimers();
    let reads = 0;
    let release: () => void = () => undefined;
    const api = {
      actionOutput: () => {
        reads++;
        // The first read after the end is slow: it is still under way at the next tick.
        if (reads === 2)
          return new Promise<ActionOutput>((resolve) => {
            release = () => {
              resolve(EMPTY);
            };
          });
        return Promise.resolve(EMPTY);
      },
    };
    TestBed.configureTestingModule({ providers: [{ provide: DeliveryApi, useValue: api }] });
    TestBed.inject(I18n).use('en');
    const fixture = TestBed.createComponent(ActionOutputPanel);
    fixture.componentRef.setInput('environment', environment);
    fixture.componentRef.setInput('applicationId', '0190f5a8-7b1c-7e2d-8f3a-0000000000dd');
    fixture.componentRef.setInput('deploymentId', '0190f5a8-7b1c-7e2d-8f3a-0000000000ee');
    fixture.componentRef.setInput('output', 'build');
    fixture.componentRef.setInput('running', true);
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);

    fixture.componentRef.setInput('running', false);
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(3000);
    expect(reads).toBe(2);
    // This tick finds the read under way: it reads nothing and keeps its slot.
    await vi.advanceTimersByTimeAsync(3000);
    expect(reads).toBe(2);
    release();
    await vi.advanceTimersByTimeAsync(3000);
    expect(reads).toBe(3);
    // Two reads after the end, then none.
    await vi.advanceTimersByTimeAsync(9000);
    expect(reads).toBe(3);
    fixture.destroy();
  });
  it('reads a deployment that finished before it was shown a few more times, and the next one too', async () => {
    vi.useFakeTimers();
    const asked: string[] = [];
    const api = {
      actionOutput: (_e: unknown, _a: string, deploymentId: string) => {
        asked.push(deploymentId.slice(-2));
        return Promise.resolve(EMPTY);
      },
    };
    TestBed.configureTestingModule({ providers: [{ provide: DeliveryApi, useValue: api }] });
    TestBed.inject(I18n).use('en');
    const fixture = TestBed.createComponent(ActionOutputPanel);
    fixture.componentRef.setInput('environment', environment);
    fixture.componentRef.setInput('applicationId', '0190f5a8-7b1c-7e2d-8f3a-0000000000dd');
    fixture.componentRef.setInput('deploymentId', '0190f5a8-7b1c-7e2d-8f3a-0000000000ee');
    fixture.componentRef.setInput('output', 'release');
    fixture.componentRef.setInput('running', false);
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual(['ee']);
    // Its last lines may still be on their way: two more reads, then none.
    await vi.advanceTimersByTimeAsync(12_000);
    expect(asked).toEqual(['ee', 'ee', 'ee']);
    // Another deployment that had finished as well, shown in the same panel.
    fixture.componentRef.setInput('deploymentId', '0190f5a8-7b1c-7e2d-8f3a-0000000000ff');
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(asked).toEqual(['ee', 'ee', 'ee', 'ff', 'ff', 'ff']);
    fixture.destroy();
  });

  it('reads the output it is given, and reads again when it is given another', async () => {
    const asked: string[] = [];
    const api = {
      actionOutput: (_e: unknown, _a: string, _d: string, output: string) => {
        asked.push(output);
        return Promise.resolve(EMPTY);
      },
    };
    TestBed.configureTestingModule({ providers: [{ provide: DeliveryApi, useValue: api }] });
    TestBed.inject(I18n).use('en');
    const fixture = TestBed.createComponent(ActionOutputPanel);
    fixture.componentRef.setInput('environment', environment);
    fixture.componentRef.setInput('applicationId', '0190f5a8-7b1c-7e2d-8f3a-0000000000dd');
    fixture.componentRef.setInput('deploymentId', '0190f5a8-7b1c-7e2d-8f3a-0000000000ee');
    fixture.componentRef.setInput('output', 'release');
    fixture.detectChanges();
    await settle(fixture);
    const element = fixture.nativeElement as HTMLElement;
    expect(asked).toEqual(['release']);
    expect(element.querySelector('h2')?.textContent).toBe('Release command output');
    expect(element.textContent).toContain('No release command output was kept.');
    fixture.componentRef.setInput('output', 'build');
    fixture.detectChanges();
    await settle(fixture);
    expect(asked).toEqual(['release', 'build']);
    expect(element.querySelector('h2')?.textContent).toBe('Build output');
    fixture.destroy();
  });

  it('says everything in French too', () => {
    for (const text of Object.values(OUTPUT_TEXT))
      for (const sentence of Object.values(text)) expect(FR[sentence], sentence).toBeTruthy();
  });
});
