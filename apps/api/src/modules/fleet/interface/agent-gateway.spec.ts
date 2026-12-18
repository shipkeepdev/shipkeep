import { Code } from '@connectrpc/connect';
import { ConflictError, dpaAcceptanceRequired, InvalidInputError } from '@shipkeep/domain';

import { connectCode } from './agent-gateway';

describe('the codes of refusals the agent gateway answers', () => {
  it('says that an organization waits for its DPA as a state to change, not a duplicate (#711)', () => {
    const dpa = { document: 'dpa', url: 'https://legal.example.com/dpa/2', version: '2' } as const;
    expect(connectCode(dpaAcceptanceRequired(dpa))).toBe(Code.FailedPrecondition);
    // Other conflicts keep their code.
    expect(connectCode(new ConflictError('node_name_taken', 'taken'))).toBe(Code.AlreadyExists);
    expect(connectCode(new ConflictError('quota_exceeded', 'full'))).toBe(Code.ResourceExhausted);
    expect(connectCode(new InvalidInputError('csr_too_large', 'too large'))).toBe(
      Code.InvalidArgument,
    );
  });
});
