import type { ServerOffer, ServerOffers } from './server-orders-api';
import type { PlanCard } from './server-plans';

export type ServerPlace = ServerOffers['places'][number];

/** How many models show before the link to the others: enough to compare, short on a phone. */
export const SHOWN_MODELS = 6;

/** The places where something is sold, left or not. */
export function placesOf({ places, offers }: ServerOffers): readonly ServerPlace[] {
  return places.filter(({ id }) => offers.some(({ place }) => place === id));
}

/** What a place sells, the cheapest first. */
export function modelsIn({ offers }: ServerOffers, place: string): readonly ServerOffer[] {
  return offers.filter((offer) => offer.place === place);
}

/** What a model is called: as the provider writes it. */
export function modelName(type: string): string {
  return type.toUpperCase();
}

export function placeName(offers: Pick<ServerOffers, 'places'> | null, id: string): string {
  return offers?.places.find((place) => place.id === id)?.city ?? id;
}

/**
 * The model chosen before the person chooses: the cheapest left that has 4 GB, so that a server
 * builds applications too, and runs images made for Intel and AMD, which not all are for ARM.
 */
export function suggestedModel<
  M extends Pick<ServerOffer, 'architecture' | 'memoryGb'> & { readonly available?: boolean },
>(models: readonly M[]): M | undefined {
  const left = models.filter(({ available }) => available !== false);
  return (
    left.find(({ architecture, memoryGb }) => architecture === 'x86' && memoryGb >= 4) ??
    left.find(({ memoryGb }) => memoryGb >= 4) ??
    left.at(0)
  );
}

/** What a model is made of. ARM is said: not every image runs on it. */
export function modelParts({
  processors,
  dedicated,
  architecture,
  memoryGb,
  diskGb,
}: Pick<ServerOffer, 'processors' | 'architecture' | 'memoryGb' | 'diskGb'> & {
  readonly dedicated?: boolean;
}): Pick<PlanCard, 'processors' | 'memory' | 'disk'> {
  const [one, other] = dedicated
    ? ['{n} dedicated processor', '{n} dedicated processors']
    : architecture === 'arm'
      ? ['{n} ARM processor', '{n} ARM processors']
      : ['{n} processor', '{n} processors'];
  return {
    processors: { t: one, count: { n: processors, other } },
    memory: { t: '{memory} GB of memory', values: { memory: memoryGb } },
    disk: { t: '{disk} GB disk', values: { disk: diskGb } },
  };
}

/** The first of web-1, web-2… that no server has. */
export function freeName(taken: readonly string[]): string {
  for (let n = 1; ; n++) {
    const name = `web-${String(n)}`;
    if (!taken.includes(name)) return name;
  }
}
