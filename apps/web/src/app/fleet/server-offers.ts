import type { ServerOffer, ServerOffers } from './server-orders-api';
import type { Text } from './server-view';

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
export function suggestedModel(models: readonly ServerOffer[]): ServerOffer | undefined {
  const left = models.filter(({ available }) => available);
  return (
    left.find(({ architecture, memoryGb }) => architecture === 'x86' && memoryGb >= 4) ??
    left.find(({ memoryGb }) => memoryGb >= 4) ??
    left.at(0)
  );
}

/** Its processors and memory, which is what a person compares. */
export function modelPower({ processors, dedicated, memoryGb }: ServerOffer): Text {
  const values = { memory: memoryGb };
  return dedicated
    ? {
        t: '{n} dedicated processor, {memory} GB of memory',
        values,
        count: { n: processors, other: '{n} dedicated processors, {memory} GB of memory' },
      }
    : {
        t: '{n} processor, {memory} GB of memory',
        values,
        count: { n: processors, other: '{n} processors, {memory} GB of memory' },
      };
}

export function modelDetail({ type, architecture, diskGb }: ServerOffer): Text {
  return {
    t:
      architecture === 'arm'
        ? '{model}, ARM, {disk} GB disk'
        : '{model}, Intel or AMD, {disk} GB disk',
    values: { model: modelName(type), disk: diskGb },
  };
}

/** The first of web-1, web-2… that no server has. */
export function freeName(taken: readonly string[]): string {
  for (let n = 1; ; n++) {
    const name = `web-${String(n)}`;
    if (!taken.includes(name)) return name;
  }
}
