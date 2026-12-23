/** What names an API token to the people who read what it did: never its scopes, never its hash. */
export interface ApiTokenLabel {
  readonly name: string;
  /** The account that made it, and in whose name it acts. */
  readonly userId: string;
}
export const API_TOKEN_LABELS = Symbol('ApiTokenLabels');
export interface ApiTokenLabels {
  /** By token id. A token that went with its account has none. */
  of(ids: readonly string[]): Promise<ReadonlyMap<string, ApiTokenLabel>>;
}
