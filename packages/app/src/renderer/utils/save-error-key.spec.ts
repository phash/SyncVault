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
      'simpleJob.error.syncDestInsideSource',
    ],
    [{ code: 'BACKUP_DEST_INSIDE_SOURCE' }, 'simpleJob.error.destInsideSource'],
    [{ code: 'COPY_DEST_INSIDE_SOURCE' }, 'simpleJob.error.copyDestInsideSource'],
    [{ code: 'WORKFLOW_CYCLE' }, 'pipeline.errorCycle'],
    // Review 2026-11-12 #11 / #69.
    [{ code: 'STEP_NO_DESTINATION' }, 'pipeline.validation.needsDestination'],
    [{ code: 'DELETE_STEP_OUTPUT' }, 'pipeline.validation.deletesOutput'],
    [{ code: 'adapter-not-wired' }, 'pipeline.errorAdapterNotWired'],
    // Review 2026-11-12 #0: a folder on a drive that does not reply.
    [{ code: 'root-unreachable', field: 'destination' }, 'simpleJob.error.driveUnreachable'],
    // Review C1/D1: a file-change trigger on a share folder.
    [{ code: 'watch-on-network-share' }, 'simpleJob.error.watchOnNetworkShare'],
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

// Review 2026-11-12 (3) #80: a step value the schema refuses (a name
// template, a regex over 100 characters, a number out of range) can never
// succeed on a retry.
describe('saveErrorKey — a refused step value (#80)', () => {
  it('names a refused value in a step instead of "try again"', () => {
    const err = refusal({
      error: 'x',
      details: [{ path: ['steps', 2, 'config', 'keepCount'], message: 'Too big' }],
    });
    expect(saveErrorKey(err, 'pipeline.errorSave')).toBe('pipeline.errorInvalidStepValue');
  });

  it('still names a refused folder path first', () => {
    const err = refusal({
      error: 'x',
      details: [{ path: ['steps', 0, 'config', 'path'], message: 'UNC' }],
    });
    expect(saveErrorKey(err, 'pipeline.errorSave')).toBe('simpleJob.error.pathRejected');
  });
});

// Security review 2026-11-13 #5: a pack step's archive name with a folder,
// drive or `..` in it is refused by the schema — say what to change.
describe('saveErrorKey — a refused archive name (#5)', () => {
  it.each(['outputName', 'archiveName'])('names the archive name for %s', (field) => {
    const err = refusal({
      error: 'x',
      details: [{ path: ['steps', 1, 'config', field], message: 'must be a plain file name' }],
    });
    expect(saveErrorKey(err, 'pipeline.errorSave')).toBe('pipeline.errorArchiveName');
  });
});
