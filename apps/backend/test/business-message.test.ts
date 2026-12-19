import { createPrivateKey } from 'node:crypto';
import vectors from '@rd-v2/business-messages/test-vectors.json' with { type: 'json' };
import { describe, expect, it } from 'vitest';
import { canonicalize, publicKeyFromBase64url, signEnvelope, verifyEnvelope, type Envelope } from '../src/business-message.ts';

// The RFC 8032 test 1 key as PKCS#8: a fixed prefix and the 32-byte seed.
const privateKey = createPrivateKey({
  key: Buffer.from(`302e020100300506032b657004220420${vectors.signature.privateKeySeedHex}`, 'hex'),
  format: 'der',
  type: 'pkcs8',
});
const publicKey = publicKeyFromBase64url(vectors.signature.publicKey);
const envelope = vectors.signature.envelope as Envelope;
const tampered = vectors.signature.tampered as Envelope;

describe('ed25519-jcs-v1 shared contract vectors (ADR-0019)', () => {
  it.each(vectors.jcs)('canonicalizes $name byte for byte', ({ input, canonical }) => {
    expect(canonicalize(JSON.parse(input))).toBe(canonical);
  });

  it('signs the JCS form of the envelope without its signature to the expected signature', () => {
    const { signature, ...unsigned } = envelope;

    expect(canonicalize(unsigned)).toBe(vectors.signature.canonical);
    expect(signEnvelope(unsigned, privateKey).signature).toBe(signature);
  });

  it('verifies the vector envelope and refuses its tampered copy', () => {
    expect(verifyEnvelope(envelope, publicKey)).toBe(true);
    expect(verifyEnvelope(tampered, publicKey)).toBe(false);
  });

  it('refuses a string with a lone surrogate, which has no canonical form', () => {
    expect(() => canonicalize({ note: '\ud800' })).toThrow();
  });
});
