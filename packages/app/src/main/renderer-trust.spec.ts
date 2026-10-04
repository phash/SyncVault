// ---------------------------------------------------------------------------
// SyncVault — renderer trust tests (SEC-16)
// ---------------------------------------------------------------------------

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it, expect } from 'vitest';
import { isTrustedRendererUrl, isTrustedSender, rendererTrustFor } from './renderer-trust.js';

const INDEX = path.resolve('/opt/SyncVault/resources/app.asar/dist/renderer/index.html');
const INDEX_URL = pathToFileURL(INDEX).href;

describe('isTrustedRendererUrl — production (file)', () => {
  const trust = rendererTrustFor(false, INDEX);

  it('accepts the exact renderer index.html, with or without a hash/query', () => {
    expect(isTrustedRendererUrl(INDEX_URL, trust)).toBe(true);
    expect(isTrustedRendererUrl(`${INDEX_URL}#/jobs`, trust)).toBe(true);
    expect(isTrustedRendererUrl(`${INDEX_URL}?x=1`, trust)).toBe(true);
  });

  it('refuses any other local file', () => {
    const other = pathToFileURL(path.resolve('/tmp/evil.html')).href;
    expect(isTrustedRendererUrl(other, trust)).toBe(false);
  });

  it('refuses a UNC / remote-host file URL even with the same path', () => {
    const unc = INDEX_URL.replace('file:///', 'file://attacker.example/');
    expect(isTrustedRendererUrl(unc, trust)).toBe(false);
  });

  it('refuses http(s), garbage and empty URLs', () => {
    expect(isTrustedRendererUrl('https://example.com/index.html', trust)).toBe(false);
    expect(isTrustedRendererUrl('not a url', trust)).toBe(false);
    expect(isTrustedRendererUrl('', trust)).toBe(false);
    expect(isTrustedRendererUrl(undefined, trust)).toBe(false);
  });
});

describe('isTrustedRendererUrl — development (vite)', () => {
  const trust = rendererTrustFor(true, INDEX);

  it('accepts the vite dev origin only', () => {
    expect(isTrustedRendererUrl('http://localhost:5173/', trust)).toBe(true);
    expect(isTrustedRendererUrl('http://localhost:5173/src/x.tsx', trust)).toBe(true);
    expect(isTrustedRendererUrl('http://localhost:5174/', trust)).toBe(false);
    expect(isTrustedRendererUrl('http://localhost:5173.evil.com/', trust)).toBe(false);
    expect(isTrustedRendererUrl(INDEX_URL, trust)).toBe(false);
  });
});

describe('isTrustedSender', () => {
  const trust = rendererTrustFor(false, INDEX);

  it('checks senderFrame.url', () => {
    expect(isTrustedSender({ senderFrame: { url: INDEX_URL } }, trust)).toBe(true);
    expect(isTrustedSender({ senderFrame: { url: 'https://evil.example/' } }, trust)).toBe(false);
  });

  it('refuses a missing / destroyed frame', () => {
    expect(isTrustedSender({ senderFrame: null }, trust)).toBe(false);
    expect(isTrustedSender({}, trust)).toBe(false);
    expect(isTrustedSender(undefined, trust)).toBe(false);
  });
});
