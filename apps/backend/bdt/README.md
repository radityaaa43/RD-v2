# ICMA Bond Data Taxonomy XSDs

The three XSDs the BDT generator (`src/bdt.ts`) validates every Series document against (spec §2.5, AC-02.3), and that a
bank validates a fetched document against (AC-N02.1). The files are unmodified and keep ICMA's terms-of-use notice.

**These are BDT 2.0.0, not the 2.1 the specification names.** ICMA serves the 2.1 pack only after a registration form.
Until someone downloads it, the files here come from the public mirror
`MowCop/open-source-digital-bond-term-sheet` (`schema/`, commit `5051f941492c53ce1da0005d0ee0d8793f8dcdbe`):

| File | sha256 |
|---|---|
| `icma-bond-data-taxonomy.xsd` | `0f7c09a2e4b79b041686bb6d487f7c6a6bfa93684c074d4aafdcacb8784fc6ea` |
| `icma-bond-data-taxonomy-enums.xsd` | `1268353f4a86b005c5dfcdf95d05b2f544c7aff719d366cd3d0968a775bfd8c9` |
| `icma-bond-data-taxonomy-type-restrictions.xsd` | `0b3eba32436de95e54698c6ffea749f47156ea7b4ff3c9dfb28c84be5fbc7acf` |

To move to 2.1: download the pack from ICMA's
[Bond Data Taxonomy page](https://www.icmagroup.org/fintech-and-digitalisation/fintech-advisory-committee-and-related-groups/bond-data-taxonomy/),
replace the three files under the same names, update this table, and run `pnpm --filter @rd-v2/backend test`. The
generator writes `BDTVersion` from the main XSD's `version` attribute, so it then writes `2.1.0`. A changed enumeration
(spec §2.5 writes `FINANCIAL_INSTITUTION`; 2.0.0 has `FINANCIALINSTITUTION`) fails `test/bdt.test.ts`, which names the
element to fix.
