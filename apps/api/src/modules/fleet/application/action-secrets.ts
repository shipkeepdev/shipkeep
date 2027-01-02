import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { reflect, type ReflectMessage } from '@bufbuild/protobuf/reflect';
import { type ActionRequest, ActionRequestSchema } from '@shipkeep/proto-ts';

/**
 * The secrets of an action are the fields that the contract marks `debug_redact` (`actions.proto`),
 * at any depth. One added there is covered here without being named, as it is by the agent for what
 * it writes to its disk.
 */

/** Whether an action holds a secret. */
export function holdsSecrets(request: ActionRequest): boolean {
  for (const message of messages(reflect(ActionRequestSchema, request)))
    if (secrets(message).length) return true;
  return false;
}

/**
 * The payload of an action that has ended, without its secrets: the queue keeps its history, and
 * nothing that opens anything. With `gitToken: 'keep'`, a build keeps its Git token, which the
 * deployment still has to revoke at GitHub (ADR 0030). `held` tells whether a secret is left.
 */
export function withoutSecrets(
  payload: Uint8Array,
  { gitToken }: { gitToken: 'keep' | 'forget' },
): { payload: Uint8Array; held: boolean } {
  const request = fromBinary(ActionRequestSchema, payload);
  const { action } = request;
  const token = action.case === 'buildImage' && gitToken === 'keep' ? action.value.gitToken : '';
  for (const message of [...messages(reflect(ActionRequestSchema, request))]) {
    for (const field of secrets(message)) message.clear(field);
    // What another release wrote and this one cannot read may be a secret too.
    message.setUnknown([]);
  }
  if (action.case === 'buildImage') action.value.gitToken = token;
  return { payload: toBinary(ActionRequestSchema, request), held: token !== '' };
}

/** The secret fields of this message alone that hold something. */
function secrets(message: ReflectMessage): ReflectMessage['fields'] {
  return message.fields.filter(
    (field) => field.proto.options?.debugRedact === true && message.isSet(field),
  );
}

/** This message, then every one inside it. */
function* messages(message: ReflectMessage): Generator<ReflectMessage> {
  yield message;
  for (const field of message.fields) {
    if (!message.isSet(field)) continue;
    if (field.fieldKind === 'message') yield* messages(message.get(field));
    else if (field.fieldKind === 'list' && field.listKind === 'message')
      for (const item of message.get(field)) yield* messages(item as ReflectMessage);
    else if (field.fieldKind === 'map' && field.mapKind === 'message')
      for (const [, value] of message.get(field)) yield* messages(value as ReflectMessage);
  }
}
