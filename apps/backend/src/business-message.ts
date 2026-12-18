import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import envelopeSchema from '@rd-v2/business-messages/envelope.schema.json' with { type: 'json' };
import messageTypes from '@rd-v2/business-messages/message-types.json' with { type: 'json' };
import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';

/** A Business Message as it travels between Organizations (spec §7.2, packages/business-messages/envelope.schema.json). */
export interface Envelope {
  messageId: string;
  messageType: string;
  senderOrganizationId: string;
  recipientOrganizationId: string;
  correlationId: string;
  timestamp: string;
  schemaVersion: number;
  payload: Record<string, unknown>;
  keyId: string;
  signatureProfile: 'ed25519-jcs-v1';
  signature: string;
}

export type UnsignedEnvelope = Omit<Envelope, 'signature'>;

/** RFC 8785 JSON Canonicalization Scheme, for values that came from JSON. */
export function canonicalize(value: unknown): string {
  if (typeof value === 'string') {
    if (/\p{Cs}/u.test(value)) throw new TypeError('a lone surrogate has no canonical form');
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('only finite numbers have a canonical form');
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (typeof value === 'object') {
    // String comparison is by UTF-16 code units, as RFC 8785 requires.
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${canonicalize(k)}:${canonicalize(v)}`).join(',')}}`;
  }
  throw new TypeError(`${typeof value} has no JSON form`);
}

const signedBytes = (unsigned: UnsignedEnvelope) => Buffer.from(canonicalize(unsigned), 'utf8');

/** Signature profile ed25519-jcs-v1 (ADR-0019): Ed25519 over the JCS form of the envelope without signature. */
export function signEnvelope(unsigned: UnsignedEnvelope, privateKey: KeyObject): Envelope {
  return { ...unsigned, signature: sign(null, signedBytes(unsigned), privateKey).toString('base64url') };
}

export function verifyEnvelope(envelope: Envelope, publicKey: KeyObject): boolean {
  const { signature, ...unsigned } = envelope;
  if (unsigned.signatureProfile !== 'ed25519-jcs-v1') return false;
  return verify(null, signedBytes(unsigned), publicKey, Buffer.from(signature, 'base64url'));
}

/** A peer's Ed25519 public key from its raw 32 bytes in base64url, as the peer key directory holds it. */
export const publicKeyFromBase64url = (x: string) => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });

/**
 * What a messageId binds (spec §7.3): everything but the timestamp and the signature fields, so a retry re-signed after the
 * timestamp window, or with a rotated key, keeps its fingerprint.
 */
export function fingerprint(e: Pick<Envelope, 'messageId' | 'messageType' | 'senderOrganizationId' | 'recipientOrganizationId' | 'correlationId' | 'schemaVersion' | 'payload'>) {
  const { messageId, messageType, senderOrganizationId, recipientOrganizationId, correlationId, schemaVersion, payload } = e;
  const bound = { messageId, messageType, senderOrganizationId, recipientOrganizationId, correlationId, schemaVersion, payload };
  return createHash('sha256').update(canonicalize(bound)).digest('hex');
}

// Strict: no coercion, no defaults, nothing removed. Validation must never change what was signed.
export const ajv = new Ajv({ strict: true, coerceTypes: false, useDefaults: false, removeAdditional: false });
addFormats.default(ajv);

export const isEnvelope = ajv.compile<Envelope>(envelopeSchema);

const payloadValidators = new Map(
  Object.entries(messageTypes).flatMap(([type, versions]) =>
    Object.entries(versions).map(([version, schema]) => [`${type}@${version}`, ajv.compile(schema)] as const),
  ),
);

/** Checks a payload against the versioned JSON Schema of its message type: 'unknown-type', 'invalid' or null when valid. */
export function payloadProblem(messageType: string, schemaVersion: number, payload: unknown): 'unknown-type' | 'invalid' | null {
  const validate = payloadValidators.get(`${messageType}@${schemaVersion}`);
  if (!validate) return 'unknown-type';
  return validate(payload) ? null : 'invalid';
}
