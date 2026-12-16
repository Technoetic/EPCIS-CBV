#!/usr/bin/env python3
"""Compare public synthetic fixtures to pinned GS1 standards. Uploads no input."""
import argparse
import hashlib
import json
import re
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

import jsonschema

ROOT = Path(__file__).resolve().parents[1]
GS1 = "https://ref.gs1.org/standards/epcis/2.0.1/"
GIT = "https://raw.githubusercontent.com/gs1/"
EXAMPLES = {
    "example_9.6.1-object_event.jsonld":
        "c3e786237ba16e02c6a7696edbfe4a5468e3a9f67d3baff90e27a48356be2d7f",
    "example_9.6.1-object_event_with_gs1_digital_link.jsonld":
        "a685017a818969736a9b94b19940b9d13b98c4fcb0ce29fc08add8ce7040e3a8",
    "error_declaration_and_corrective_event.jsonld":
        "166bf70311572ecb4f4896d76e948664b40a7fb2f3267dbf3166b31fedd549fb",
    "sensor_data_example1.jsonld":
        "66bc8bb6af922aff24ebae3aa6ecdb5416ea1bbf16eb961b67f48233114decf1",
}
REFERENCES = {
    "cbv-ontology.ttl": (GS1 + "cbv-ontology.ttl",
        "9d41ff84c2b298ca0247ac72a26dc4ad92ca30efc5d34e3f67c65a13a72ca289"),
    "epcis-json-schema.json": (GS1 + "epcis-json-schema.json",
        "0f46ff694efffd8d8ce840a33dfde84228add11b516b8b258f3200740ae210af"),
    "query-schema.json": (GS1 + "query-schema.json",
        "4b5583c9a0a715324594617f3cf6744f4f930568484f7df8fb7aa81819355341"),
    "epcis-context.jsonld": (GS1 + "epcis-context.jsonld",
        "5056c65f991425b1d3a35e35edf4f7d0c7ff56cf688c2912b930f93494713737"),
    "gs1-syntax-dictionary.txt": (
        GIT + "gs1-syntax-dictionary/19a3288d0a882f69217095d184dbf49f1f4c0b49/gs1-syntax-dictionary.txt",
        "1ea02f4e3b81d3092e095987600e01c7fd55310f4da5181f5a070262ff6ffc94",
    ),
    "lint_cset82.c": (
        GIT + "gs1-syntax-engine/557b967ff464bfbd602f2eff5fc945bff4a363d9/src/c-lib/syntax/lint_cset82.c",
        "baabe753e097129a9597798de9b0b117f4ccde21e6cb38db35b2288432803740",
    ),
}


def read_reference(name, local):
    if name in EXAMPLES:
        url = "https://ref.gs1.org/docs/epcis/2.0.1/examples/" + name
        digest = EXAMPLES[name]
    else:
        url, digest = REFERENCES[name]
    if local:
        data = (local / name).read_bytes()
    else:
        for attempt in range(3):
            try:
                with urllib.request.urlopen(url, timeout=25) as response:
                    data = response.read(1_000_000)
                break
            except urllib.error.HTTPError as error:
                if error.code not in (408, 429, 500, 502, 503, 504) or attempt == 2:
                    raise
            except (TimeoutError, urllib.error.URLError):
                if attempt == 2:
                    raise
            time.sleep(1 + attempt)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Digest mismatch for {name}")
    return data.decode("utf8")


def check_terms(context, ontology):
    report = context["sensorElementList"]["@context"]["sensorReport"]["@context"]
    expected = {
        "BizStep": context["bizStep"]["@context"],
        "Disp": context["disposition"]["@context"],
        "SDT": context["sourceList"]["@context"]["type"]["@context"],
        "BTT": context["bizTransactionList"]["@context"]["type"]["@context"],
        "ER": context["errorDeclaration"]["@context"]["reason"]["@context"],
        "MeasurementType": report["type"]["@context"],
        "SensorAlertType": report["exception"]["@context"],
        "Comp": report["component"]["@context"],
    }
    entries = json.loads(subprocess.check_output([
        "node", "-e", "console.log(JSON.stringify(require('./kits/full/epcis/cbv/catalog.cjs').entries))"
    ], cwd=ROOT))
    sql = (ROOT / "kits/full/sql/03_epcis_capture.sql").read_text("utf8")
    if set(expected) != {row["group"] for row in entries} or len(entries) != 180:
        raise AssertionError("Unexpected local vocabulary groups or size")
    pairs = set()
    for kind, mapping in expected.items():
        voc = kind in ("MeasurementType", "SensorAlertType")
        prefix = "gs1:" if voc else f"cbv:{kind}-"
        terms = {key for key, iri in mapping.items() if iri == prefix + key}
        rows = [r for r in entries if r["group"] == kind]
        stored = [r["term"] for r in rows]
        if sorted(terms) != sorted(stored):
            raise AssertionError(f"Check the {kind} terms against the GS1 context")
        if not voc and kind != "Comp" and f"WHEN '{kind}' THEN '{' '.join(stored)}'" not in sql:
            raise AssertionError(f"Review the SQL {kind} vocabulary")
        for row in rows:
            name = row["term"]
            namespace, local = mapping[name].split(":")
            if row["web"] != context[namespace] + local or not row["labelKo"].strip():
                raise AssertionError(f"Review the web IRI or label of {kind} {name}")
            if voc:
                if row["urn"] is not None:
                    raise AssertionError(f"Unexpected CBV URN for {name}")
                continue
            block = re.search(r"(?ms)^cbv:" + re.escape(local) + r"\s+.*?(?=\n\n|\Z)", ontology)
            if not block or re.findall(r"owl:sameAs\s+<([^>]+)>", block.group()) != [row["urn"]]:
                raise AssertionError(f"Review the typed URN for {kind} {name}")
            pairs.add(row["urn"])
    if len(pairs) != 106:
        raise AssertionError("Expected 106 distinct CBV URN pairs")


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--download", action="store_true", help="Fetch six digest-pinned GS1 files into memory")
    mode.add_argument("--local", type=Path, help="Directory of the same six reference files")
    parser.add_argument("--examples", action="store_true", help="Check four additional pinned public GS1 examples")
    args = parser.parse_args()
    formats = jsonschema.FormatChecker()
    if formats.conforms("x_partner:unloading", "uri") or formats.conforms("bad-date", "date-time"):
        raise RuntimeError("URI and date-time checks are required. Install test/requirements.txt.")
    schema = json.loads(read_reference("epcis-json-schema.json", args.local))
    validator = jsonschema.validators.validator_for(schema)(schema, format_checker=formats)
    queries = json.loads(read_reference("query-schema.json", args.local))
    q_validator = jsonschema.validators.validator_for(queries)(queries, format_checker=formats)
    fixtures = ROOT / "kits/full/examples/epcis"
    names = ("transformation", "correction", "cold-chain", "links", "r7", "r7-correction")
    types = set()
    for name in names:
        doc = json.loads((fixtures / (name + ".json")).read_bytes())
        validator.validate(doc)
        types.update(e["type"] for e in doc["epcisBody"]["eventList"])
        del doc["epcisBody"]["eventList"][0]["eventTimeZoneOffset"]
        if validator.is_valid(doc):
            raise AssertionError("Expected a missing event offset to fail the reference schema")
    if len(types) != 5:
        raise AssertionError("Missing event type in capture examples")
    cbv = fixtures.parent / "cbv"
    for name in ("base", "route", "check", "temp", "xyz", "fix"):
        file = cbv / (name + ".json")
        validator.validate(json.loads(file.read_bytes()))
        web = subprocess.check_output([
            "node", str(ROOT / "scripts/epcis.cjs"), "cbv", "normalize", "--file", str(file), "--to", "web"
        ], cwd=cbv)
        validator.validate(json.loads(web))
    q_validator.validate(json.loads((fixtures / "r7-query.json").read_bytes()))
    for where in ([], ["--where", "r7-query.json"]):
        result = subprocess.check_output([
            "node", str(ROOT / "scripts/epcis.cjs"), "query", "--file", "r7.json",
            "--file", "r7-correction.json", "--file", "links.json", "--file", "cold-chain.json", *where
        ], cwd=fixtures)
        validator.validate(json.loads(result))
    check_terms(json.loads(read_reference("epcis-context.jsonld", args.local))["@context"],
                read_reference("cbv-ontology.ttl", args.local))
    if args.examples:
        examples = [json.loads(read_reference(name, args.local)) for name in EXAMPLES]
        for doc in examples:
            validator.validate(doc)
        result = json.loads(subprocess.check_output([
            "node", "scripts/verify-cbv.cjs", "--stdin-examples"
        ], input=json.dumps(examples).encode("utf8"), cwd=ROOT))
        if (result["cases"], result["compliant"], result["compatible"]) != (44, 15, 20):
            raise AssertionError("Unexpected CBV scenario totals")
        print("44 expected decisions verified. 15 accepted for sending, 20 for receiving. "
              "Four schema-valid GS1 examples use contexts outside this profile.")
    dictionary = read_reference("gs1-syntax-dictionary.txt", args.local)
    for ai, spec in {"00": "N18,csum", "01": "N14,csum", "10": "X..20", "11": "N6,yymmd0",
                     "17": "N6,yymmd0", "21": "X..20", "414": "N13,csum", "417": "N13,csum"}.items():
        if not any(line.startswith(ai + " ") and spec in line for line in dictionary.splitlines()):
            raise AssertionError(f"Review the supported GS1 rule for AI {ai}")
    engine = read_reference("lint_cset82.c", args.local)
    alphabet = re.search(r"CSET 82 characters: (\S+)", engine).group(1)
    sql = (ROOT / "kits/full/sql/03_functions.sql").read_text("utf8")
    if len(set(alphabet)) != 82 or "$chars$" + alphabet + "$chars$" not in sql:
        raise AssertionError("GS1 CSET 82 differs from the supported SQL alphabet")
    print("GS1 2.0.1 checks passed for 12 capture documents and six web variants, five types, query and results, "
          "negative controls, 180 terms, 106 typed URNs, eight AIs and CSET 82")


if __name__ == "__main__":
    main()
