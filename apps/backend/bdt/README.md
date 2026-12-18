# ICMA Bond Data Taxonomy XSDs

The three XSDs the BDT generator (`src/bdt.ts`) validates every Series document against (spec §2.5, AC-02.3), and that a
bank validates a fetched document against (AC-N02.1). The files are unmodified and keep ICMA's terms-of-use notice.

They are BDT 2.1.0, from ICMA's official pack
`https://www.icmagroup.org/assets/documents/Regulatory/FinTech/Bond-data-taxonomy/ICMA-Bond-Data-Taxonomy-v2.1-2026-08-12.zip`
(zip sha256 `1d0b0aff33497ed8648baa5516e5fbc5c22c8b466d7b143ac6910565763616a6`), folder `xsd/`. The test fixture
`icma-bond-data-taxonomy-v2-dlt-example2.xml` is ICMA's own example from the same pack's `xml-examples/`, an outside check
that the XSD wiring accepts a document ICMA wrote.

| File | sha256 |
|---|---|
| `icma-bond-data-taxonomy.xsd` | `845f34f91bd38232040338b914de841faf491a796cd6cc6337603cf97465ad01` |
| `icma-bond-data-taxonomy-enums.xsd` | `c3f52811feaa6c730b52ab3979b42c490471bc2a3b780edd81de574d4ec1be34` |
| `icma-bond-data-taxonomy-type-restrictions.xsd` | `660b296fca8c2687ec65dfc45e7af0b0438fa7855a3a4c2e32e76e0ea7ffd3c8` |
| `icma-bond-data-taxonomy-v2-dlt-example2.xml` | `4e72cb221e28756d5105940f61acfac16b62de10edb12fc744d7bc78502e2c47` |

To move to a later version: download the new pack from ICMA's
[Bond Data Taxonomy page](https://www.icmagroup.org/fintech-and-digitalisation/fintech-advisory-committee-and-related-groups/bond-data-taxonomy/)
(the 2.1 pack is the zip above), check its sha256, replace the three files under the same names, update this table, and
run `pnpm --filter @rd-v2/backend test`. The generator writes `BDTVersion` from the main XSD's `version` attribute. A
changed enumeration fails `test/bdt.test.ts`, which names the element to fix.
