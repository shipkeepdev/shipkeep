import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';

import { Icon } from '../shell/icon';
import { type IconName } from '../shell/icons';
import { I18n, T } from '../ui/i18n';
import { instanceIds } from '../ui/instance-ids';

interface Place {
  readonly icon: IconName;
  /** A name typed by a user, or a text to translate. */
  readonly name: string;
  readonly raw?: boolean;
  readonly text: string;
}

/** Where a secret goes from the browser to the container, and who can read it on the way (SPEC 9). */
@Component({
  selector: 'sk-secret-journey',
  imports: [Icon, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card px-5 py-4">
      <h3 class="m-0">
        <button
          type="button"
          class="flex min-h-6 w-full cursor-pointer items-center gap-2.5 text-left text-[13px] font-normal"
          [attr.aria-expanded]="open()"
          [attr.aria-controls]="id"
          (click)="open.set(!open())"
        >
          <sk-icon name="shield-lock" class="text-[15px]" />
          <span class="flex-1">{{ 'Where do these values go, and who can read them?' | t }}</span>
          <sk-icon [name]="open() ? 'minus' : 'plus'" class="text-[15px] text-mute" />
        </button>
      </h3>
      <div [id]="id" [hidden]="!open()">
        <ol
          class="m-0 mt-[18px] grid list-none gap-4 p-0 @[700px]:grid-cols-4 @[700px]:gap-0"
          role="list"
        >
          @for (place of places(); track place.icon; let last = $last) {
            <li class="relative min-h-10 pl-12 @[700px]:min-h-0 @[700px]:pr-[18px] @[700px]:pl-0">
              @if (!last) {
                <span
                  class="absolute top-[34px] -bottom-4 left-[17px] border-l border-dashed border-ctl2 @[700px]:top-[17px] @[700px]:right-0 @[700px]:bottom-auto @[700px]:left-[34px] @[700px]:border-t @[700px]:border-l-0"
                  aria-hidden="true"
                ></span>
              }
              <span
                class="absolute top-0 left-0 grid size-[34px] place-items-center rounded-[10px] border bg-black text-[17px] @[700px]:relative"
                [class]="
                  place.icon === 'lock'
                    ? 'border-[oklch(0.78_0.13_155/0.35)] text-green'
                    : 'border-ctl2 text-fg2'
                "
              >
                <sk-icon [name]="place.icon" />
              </span>
              <span class="block text-[12.5px] font-medium @[700px]:mt-2.5">{{
                place.raw ? place.name : (place.name | t)
              }}</span>
              <span class="mt-[3px] block text-[12px] leading-normal text-mute">{{
                place.text | t
              }}</span>
            </li>
          }
        </ol>
        <p
          class="m-0 mt-4 flex gap-2.5 border-t border-line2 pt-3.5 text-[12.5px] leading-[1.55] text-fg2"
        >
          <sk-icon name="eye-off" class="mt-0.5 text-[15px] text-mute" />
          <span>{{
            'In Shipkeep, nobody can read a secret again, not even an owner. Two others can: the administrator (root) of the server of Shipkeep or of {server}, and whoever may open a terminal in {application}.'
              | t: { server: server(), application: application() }
          }}</span>
        </p>
      </div>
    </section>
  `,
})
export class SecretJourney {
  private readonly i18n = inject(I18n);
  readonly application = input.required<string>();
  /** The servers that run it now. */
  readonly servers = input.required<readonly string[]>();
  protected readonly id = instanceIds('secret-journey');
  protected readonly open = signal(false);
  protected readonly server = computed(() => {
    const servers = this.servers();
    return servers.length
      ? new Intl.ListFormat(this.i18n.language(), { type: 'conjunction' }).format(servers)
      : this.i18n.t('the one that runs it');
  });
  protected readonly places = computed((): readonly Place[] => [
    {
      icon: 'world',
      name: 'Your browser',
      text: 'Sends the value over HTTPS. It never comes back here.',
    },
    {
      icon: 'lock',
      name: 'Shipkeep',
      raw: true,
      text: 'Keeps it encrypted in its database. The key is a separate file.',
    },
    {
      icon: 'server-2',
      ...(this.servers().length
        ? { name: this.server(), raw: true }
        : { name: 'The server that runs it' }),
      text: 'Gets it over an encrypted connection, when the application is deployed.',
    },
    {
      icon: 'box',
      name: this.i18n.t('Container of {application}', { application: this.application() }),
      raw: true,
      text: 'Reads it as an environment variable. Its logs hide it, from 8 characters.',
    },
  ]);
}
