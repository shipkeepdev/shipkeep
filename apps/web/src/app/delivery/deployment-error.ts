import { type Text } from './deployment-view';

/** What an application with volumes was refused by the server that holds them (ADR 0038). */
const PINNED =
  /^The volumes of this application are on (\S+), so it runs only there, and that server cannot take it now: /;

/**
 * Why a deployment failed, as a text to translate: the name of the server goes into the values,
 * so that the sentence around it has its French copy. Any other message is its own text.
 */
export function deploymentError(message: string): Text {
  const server = PINNED.exec(message)?.[1];
  return server
    ? { t: message.replace(`are on ${server},`, 'are on {server},'), values: { server } }
    : { t: message };
}
