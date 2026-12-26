# Outside test vectors

Expected values in this folder were not computed by the code in this repository.
Used by `test/event-hash.test.cjs` and `test/outside-vectors.test.cjs`. The npm
package does not contain them.

## event-hash/

Source: <https://github.com/RalphTro/epcis-event-hash-generator>, commit
`1ec22c7769c67b145c1ba67058f85d846a5714a7`, MIT licence, Copyright (c) 2019
RalphTro. The licence text is in `event-hash/LICENSE`.

| File | What it is |
|---|---|
| `documents/*.jsonld` | 26 files copied from `tests/examples/documents`, only line ends normalised |
| `expected.json` | the hashes published for them in `tests/examples/expected/CBV2.0/*.hashes`, 47 events |
| `equal.json` | copied from `tests/expected_equal/ReferenceEventHashAlgorithm.json`: two events that must have one hash |
| `generated.json` | 60 random synthetic events; the hash was computed by running the reference implementation |
| `findings.json` | 16 synthetic events, one per kind of mistake that was fixed here; pre-hash string and hash come from running the reference implementation |

Not copied: examples for which this repository gives no hash. They use a private
prefix as a sensor type, a term of CBV 2.1, undeclared names inside an extension,
a company prefix of 12 digits in a `pgln` URN, or several sensor reports whose
extensions the reference orders by raw input.

Where the text of CBV 2.0 is explicit and the reference implementation does
something else, the expected value is written out in `test/event-hash.test.cjs`
with the number of the rule.

## w3c-eddsa-jcs-2022.json

Source: W3C Recommendation "Data Integrity EdDSA Cryptosuites v1.0", 15 May 2025,
<https://www.w3.org/TR/2025/REC-vc-di-eddsa-20250515/>, section B.3, copied value by
value. Copyright World Wide Web Consortium, permissive document licence. The secret
key is the published example key and protects nothing.

Covered: canonical text, both hashes, the signature, and the proof value, for
signing and for verifying. Not covered: other cryptosuites, `did:key` resolution,
and proof sets or chains.

## rfc8785.json

Source: RFC 8785, <https://www.rfc-editor.org/rfc/rfc8785>, the sample object of
section 3.2.2 with its bytes from section 3.2.4, and the number table of appendix B
without its two error rows. Copyright (c) 2020 IETF Trust and the persons identified
as the document authors, see <https://trustee.ietf.org/license-info>.

## merkle-rfc9162.json

Made by `python -I test/vectors/merkle-rfc9162.py`. The script is written from the
text of RFC 9162 sections 2.1.1, 2.1.3.1 and 2.1.4.1
(<https://www.rfc-editor.org/rfc/rfc9162>) and not from the JavaScript. It stops
unless it reproduces the eight tree heads used in the Merkle tree tests of the
Certificate Transparency project. RFC 6962 defines the same tree. The test also
checks the seven-leaf proofs that RFC 9162 section 2.1.5 writes out with letters.

Covered: tree heads, inclusion proofs and consistency proofs for 1 to 8 leaves.
Not covered: signed tree heads and the log entry formats of RFC 9162. This
repository hashes the canonical JSON of an entry as the leaf, which is its own
format, so only the leaf rule itself (`SHA-256(0x00 || bytes)`) can be compared.
