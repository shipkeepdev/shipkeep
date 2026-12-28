import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { SessionStore } from '../identity/session-store';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';

import { Collection } from './collection';
import { WorkspaceApi } from './workspace-api';

/** Organizations of the signed-in account. */
@Component({
  selector: 'sk-organizations-page',
  imports: [Icon, RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-[18px]">
      <div class="page-head">
        <div class="min-w-0">
          <h1 class="page-title">{{ 'Organizations' | t }}</h1>
          <div class="page-sub">
            {{ 'Each organization owns its servers, projects and members.' | t }}
          </div>
        </div>
        @if (session.state() !== 'anonymous') {
          <a class="btn btn-primary" routerLink="/orgs/new"
            ><sk-icon name="plus" />{{ 'New organization' | t }}</a
          >
        }
      </div>
      @if (session.state() === 'anonymous') {
        <p class="text-[13.5px] text-fg3">{{ 'Sign in to see your organizations.' | t }}</p>
        <div>
          <a class="btn btn-primary" routerLink="/auth/login">{{ 'Sign in' | t }}</a>
        </div>
      } @else {
        @switch (list.state()) {
          @case ('loading') {
            <p role="status" class="text-[13px] text-mute2">{{ 'Loading…' | t }}</p>
          }
          @case ('failed') {
            <div class="alert" role="alert">{{ list.problem() | t }}</div>
            <div>
              <button class="btn btn-sm" type="button" (click)="list.refresh()">
                {{ 'Retry' | t }}
              </button>
            </div>
          }
          @default {
            @if (list.items().length) {
              <ul
                class="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,260px),1fr))] gap-3 p-0"
                [attr.aria-label]="'Your organizations' | t"
              >
                @for (organization of list.items(); track organization.id) {
                  <li>
                    <a
                      [routerLink]="['/orgs', organization.id]"
                      class="flex items-center gap-3 rounded-2xl border border-line bg-black p-4 transition-[border-color] duration-200 hover:border-[#3A3A40]"
                    >
                      <span
                        aria-hidden="true"
                        class="grid size-[38px] shrink-0 place-items-center rounded-[10px] bg-fg text-[13px] font-bold text-[#0b0b0d]"
                        >{{ initials(organization.name) }}</span
                      >
                      <span class="min-w-0">
                        <span class="block truncate text-[13.5px] font-medium">{{
                          organization.name
                        }}</span>
                        <span class="block font-mono text-[11.5px] text-dim" aria-hidden="true">{{
                          organization.slug
                        }}</span>
                      </span>
                    </a>
                  </li>
                }
              </ul>
            } @else {
              <p class="rounded-2xl border border-dashed border-ctl p-6 text-[13px] text-mute2">
                {{ 'You are not a member of any organization yet.' | t }}
              </p>
            }
          }
        }
      }
    </div>
  `,
})
export class OrganizationsPage {
  private readonly api = inject(WorkspaceApi);
  protected readonly session = inject(SessionStore);
  protected readonly list = new Collection(() => this.api.organizations());

  constructor() {
    void this.list.refresh();
  }

  protected initials(name: string): string {
    return name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((word) => word.at(0)?.toUpperCase() ?? '')
      .join('');
  }
}
