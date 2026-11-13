import { describe, it, expect } from 'vitest';
import { saveErrorKey } from './save-error-key.js';
import { ServiceApiError } from '../hooks/useServiceApi.js';

const refusal = (body: Record<string, unknown>, status = 400): ServiceApiError =>
  new ServiceApiError(JSON.stringify(body), status);

// Review 2026-11-12 #37: the service's reason for a refused save, as a text
// key; one mapping for the simple builder and the advanced editor.
describe('saveErrorKey', () => {
  it.each([
    [{ code: 'nested-sync-roots', overlap: 'same' }, 'simpleJob.error.sameAsSource'],
    [
      { code: 'nested-sync-roots', overlap: 'source-inside-dest' },
      'simpleJob.error.sourceInsideDest',
    ],
    [
      { code: 'nested-sync-roots', overlap: 'dest-inside-source' },
      'simpleJob.error.destInsideSource',
    ],
    [{ code: 'BACKUP_DEST_INSIDE_SOURCE' }, 'simpleJob.error.destInsideSource'],
    [{ code: 'COPY_DEST_INSIDE_SOURCE' }, 'simpleJob.error.copyDestInsideSource'],
    [{ code: 'WORKFLOW_CYCLE' }, 'pipeline.errorCycle'],
    [{ code: 'adapter-not-wired' }, 'pipeline.errorAdapterNotWired'],
    // Review 2026-11-12 #0: a folder on a drive that does not reply.
    [{ code: 'root-unreachable', field: 'destination' }, 'simpleJob.error.driveUnreachable'],
    [
      { error: 'Validation failed', details: [{ path: ['steps', 0, 'config', 'path'] }] },
      'simpleJob.error.pathRejected',
    ],
  ])('%j -> %s', (body, key) => {
    expect(saveErrorKey(refusal(body), 'fallback')).toBe(key);
  });

  it('falls back for anything else', () => {
    expect(saveErrorKey(new Error('network'), 'pipeline.errorSave')).toBe('pipeline.errorSave');
    expect(saveErrorKey(new ServiceApiError('boom', 500), 'pipeline.errorSave')).toBe(
      'pipeline.errorSave',
    );
    expect(saveErrorKey(refusal({ code: 'something-new' }), 'x')).toBe('x');
  });
});
