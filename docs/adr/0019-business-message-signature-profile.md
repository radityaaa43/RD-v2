# Business Message Signature Profile

Business Messages between Organizations are signed with Ed25519 over the RFC 8785 (JSON Canonicalization Scheme) form of the whole envelope except `signature`, and the signature is encoded base64url. The envelope names the signing key by `keyId` and the profile by a versioned `signatureProfile` (`ed25519-jcs-v1`), so a later profile can be introduced without breaking verification of the current one. Each Organization keeps its own directory of peer public keys, with key activation, rotation and revocation, and there is no shared CA. The signing key is separate from every ledger Signing Identity, notary key and Wallet key, and messages travel over mTLS with peer authentication.

Replay protection uses what the inbox already holds. A new message whose `timestamp` is more than five minutes from the receiver's clock is rejected. Deduplication is durable on `messageId` with a payload fingerprint: an identical duplicate has no new business effect, and the same `messageId` with different content is rejected and raises an alert. A retry sent after the window keeps its business and idempotency references. No separate nonce store exists at this layer.

## Considered Options

- **ECDSA (secp256k1 or P-256) with JWS**: rejected; it adds a JOSE dependency and signature malleability concerns for no gain, while Ed25519 is deterministic and built into `node:crypto`.
- **Signing the raw HTTP body instead of a canonical form**: rejected; any re-serialization by a proxy, library or the outbox would break verification.
- **A shared CA issuing message certificates**: rejected (ADR-0014); it adds a central component the sandbox does not need.
- **A nonce store for replay protection**: rejected; the inbox's durable `messageId` record already gives the same guarantee.

## Consequences

- Every backend needs a JCS implementation that produces identical bytes; cross-Organization test vectors are part of the envelope contract.
- Clock skew beyond five minutes makes new messages fail; backends keep their clocks synchronized.
- A compromised signing key is revoked in each peer's directory; messages signed with it after revocation are rejected.
- Decided in [Inter-Organization Data and Interface Contract Design](https://github.com/radityaaa43/RD-v2/issues/65) (ODQ-2). A sandbox design choice, not a validation of an implementation.
