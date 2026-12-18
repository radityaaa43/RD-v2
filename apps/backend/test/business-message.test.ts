import { createPrivateKey } from 'node:crypto';
import vectors from '@rd-v2/business-messages/test-vectors.json' with { type: 'json' };
import { describe, expect, it } from 'vitest';
import { canonicalize, publicKeyFromBase64url, signEnvelope, verifyEnvelope } from '../src/business-message.ts';

// The RFC 8032 test 1 key as PKCS#8: a fixed prefix and the 32-byte seed.
const privateKey = createPrivateKey({
  key: Buffer.from(`302e020100300506032b657004220420${vectors.signature.privateKeySeedHex}`, 'hex'),
  format: 'der',
  type: 'pkcs8',
});
const publicKey = publicKeyFromBase64url(vectors.signature.publicKey);

describe('ed25519-jcs-v1 shared contract vectors (ADR-0019)', () => {
  it.each(vectors.jcs)('canonicalizes $name byte for byte', ({ input, canonical }) => {
    expect(canonicalize(JSON.parse(input))).toBe(canonical);
  });

  it('canonicalizes the envelope without its signature', () => {
    const { signature: _, ...unsigned } = vectors.signature.envelope;

    expect(canonicalize(unsigned)).toBe(vectors.signature.canonical);
  });

  it('signs the envelope to the expected signature', () => {
    const { signature, ...unsigned } = vectors.signature.envelope;

    expect(signEnvelope(unsigned, privateKey).signature).toBe(signature);
  });

  it('verifies the vector envelope and refuses its tampered copy', () => {
    expect(verifyEnvelope(vectors.signature.envelope, publicKey)).toBe(true);
    expect(verifyEnvelope(vectors.signature.tampered, publicKey)).toBe(false);
  });

  it('refuses a string with a lone surrogate, which has no canonical form', () => {
    expect(() => canonicalize({ note: '\ud800' })).toThrow();
  });
});
