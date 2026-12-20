import { DOCUMENT } from '@angular/common';
import {
  type AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import { PrivateClipboard } from '../identity/private-clipboard';
import { Icon } from '../shell/icon';
import { I18n, T } from '../ui/i18n';

import { type BackupTargetCreated } from './backup-targets-api';

/** Its post-quantum key is newer than the age of many distributions, Ubuntu 24.04 among them. */
const TOOL = 'Opening a backup by hand takes age 1.3 or later.';

/**
 * A storage's recovery key, shown once (ADR 0038, section 6). It is in this component's input and in
 * the memory of `RecoveryKeys`, until the person says it is saved: not in the URL, nor in the
 * browser's storage. It leaves only by the copy or the file the person asks for.
 */
@Component({
  selector: 'sk-recovery-key',
  imports: [Icon, T],
  providers: [PrivateClipboard],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="flex max-w-[640px] flex-col gap-3.5 rounded-2xl border border-[oklch(0.8_0.12_80/0.35)] bg-black p-5"
      aria-labelledby="recovery-key-title"
    >
      <div>
        <h3 #heading id="recovery-key-title" tabindex="-1" class="text-[15px] font-medium">
          {{ 'Save the recovery key of {name}' | t: { name: created().target.name } }}
        </h3>
        <p class="mt-1.5 text-[13px] leading-[1.55] text-pretty text-fg3">
          {{
            'It is shown once. It opens every backup sent to this storage, without Shipkeep. If this control plane is lost, nothing else does. Keep it somewhere else, as you would a master password.'
              | t
          }}
          {{ tool | t }}
        </p>
      </div>
      <code
        class="code-box break-all whitespace-normal select-all"
        [attr.aria-label]="'Recovery key' | t"
        >{{ created().recoveryKey }}</code
      >
      <div class="flex flex-wrap items-center gap-2.5">
        <button class="btn btn-sm" type="button" (click)="copy()">
          <sk-icon name="copy" />{{ 'Copy' | t }}
        </button>
        <button class="btn btn-sm" type="button" (click)="download()">
          <sk-icon name="download" />{{ 'Download as a file' | t }}
        </button>
        @if (clipboard.message(); as message) {
          <span class="text-[12px] text-mute2" role="status">{{ message | t }}</span>
        }
      </div>
      <div class="flex flex-col gap-3 border-t border-line2 pt-3.5">
        <div class="flex items-start gap-2.5">
          <input
            id="recovery-key-saved"
            class="check"
            type="checkbox"
            [checked]="saved()"
            (change)="saved.set(!saved())"
          />
          <label for="recovery-key-saved" class="check-label">{{
            'I saved the recovery key outside this installation.' | t
          }}</label>
        </div>
        <div>
          <button
            class="btn btn-primary"
            type="button"
            [disabled]="!saved()"
            (click)="closed.emit()"
          >
            {{ 'Done' | t }}
          </button>
        </div>
      </div>
    </section>
  `,
})
export class RecoveryKey implements AfterViewInit {
  private readonly document = inject(DOCUMENT);
  private readonly i18n = inject(I18n);
  protected readonly tool = TOOL;
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  protected readonly clipboard = inject(PrivateClipboard);
  readonly created = input.required<BackupTargetCreated>();
  readonly closed = output();
  protected readonly saved = signal(false);

  ngAfterViewInit(): void {
    this.heading().nativeElement.focus();
  }

  protected copy(): void {
    void this.clipboard.copy(this.created().recoveryKey);
  }

  /** A file the `age` tool reads as it is: `age --decrypt --identity <file>`. */
  protected download(): void {
    const { target, recoveryKey } = this.created();
    const text = [
      `# Shipkeep recovery key of the backup storage ${target.name}`,
      `# ${target.endpoint}/${target.bucket}/${target.prefix}`,
      `# ${this.i18n.t(TOOL)}`,
      `# created: ${target.createdAt}`,
      `# public key: ${target.publicKey}`,
      recoveryKey,
      '',
    ].join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const link = this.document.createElement('a');
    link.href = url;
    link.download = `shipkeep-recovery-key-${target.bucket}-${target.id.slice(-12)}.txt`;
    link.click();
    URL.revokeObjectURL(url);
  }
}
