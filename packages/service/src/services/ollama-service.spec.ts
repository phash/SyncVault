// ---------------------------------------------------------------------------
// isModelInstalled — review 2026-11-12 #177, review of fix run 4
// ---------------------------------------------------------------------------
// Ollama lists an untagged model as `<name>:latest`. The tag is looked for in
// the LAST path segment only: a registry host with a port
// (`localhost:5000/team/model`) has a ':' that is not a tag.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { isModelInstalled } from './ollama-service.js';

describe('isModelInstalled', () => {
  it('treats an untagged name as :latest', () => {
    expect(isModelInstalled('llama3', ['llama3:latest'])).toBe(true);
    expect(isModelInstalled('llama3:latest', ['llama3'])).toBe(true);
    expect(isModelInstalled('llama3:8b', ['llama3:latest'])).toBe(false);
  });

  it('finds a model from a private registry with a port', () => {
    expect(
      isModelInstalled('localhost:5000/team/model', ['localhost:5000/team/model:latest']),
    ).toBe(true);
    expect(
      isModelInstalled('localhost:5000/team/model:v2', ['localhost:5000/team/model:latest']),
    ).toBe(false);
  });
});
