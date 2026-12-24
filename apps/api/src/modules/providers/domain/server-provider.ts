/** The providers Shipkeep can order a server from (ADR 0044). */
export const SERVER_PROVIDERS = ['hetzner'] as const;
export type ServerProviderName = (typeof SERVER_PROVIDERS)[number];

/** A provider that an organization connected. Its key is never part of it. */
export interface ConnectedProvider {
  readonly id: string;
  readonly provider: ServerProviderName;
  /** The last four characters of the key, to tell which one is stored. */
  readonly keyHint: string;
  /** Of the key: another key is another version. */
  readonly version: number;
  /** When this key was tried, and could write. */
  readonly triedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}
