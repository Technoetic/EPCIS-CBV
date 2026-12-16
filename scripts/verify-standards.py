#!/usr/bin/env python3
"""Compare public synthetic fixtures to pinned GS1 standards. Uploads no input."""
import argparse
import hashlib
import json
import re
import subprocess
import urllib.request
from pathlib import Path

import jsonschema

ROOT = Path(__file__).resolve().parents[1]
GS1 = "https://ref.gs1.org/standards/epcis/2.0.1/"
GIT = "https://raw.githubusercontent.com/gs1/"
REFERENCES = {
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
    url, digest = REFERENCES[name]
    if local:
        data = (local / name).read_bytes()
    else:
        with urllib.request.urlopen(url, timeout=25) as response:
            data = response.read(1_000_000)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Digest mismatch for {name}")
    return data.decode("utf8")


def check_terms(context):
    expected = {
        "BizStep": context["bizStep"]["@context"],
        "Disp": context["disposition"]["@context"],
        "SDT": context["sourceList"]["@context"]["type"]["@context"],
        "BTT": context["bizTransactionList"]["@context"]["type"]["@context"],
        "ER": context["errorDeclaration"]["@context"]["reason"]["@context"],
    }
    stored = json.loads(subprocess.check_output([
        "node", "-e", "console.log(JSON.stringify(require('./kits/full/epcis/profile.cjs').TERMS))"
    ], cwd=ROOT))
    sql = (ROOT / "kits/full/sql/03_epcis_capture.sql").read_text("utf8")
    for kind, mapping in expected.items():
        terms = {name for name, urn in mapping.items() if urn == f"cbv:{kind}-{name}"}
        if sorted(terms) != sorted(stored[kind]) or f"WHEN '{kind}' THEN '{' '.join(stored[kind])}'" not in sql:
            raise AssertionError(f"Review compact {kind} vocabulary in the profile and SQL")


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--download", action="store_true", help="Fetch five digest-pinned GS1 files into memory")
    mode.add_argument("--local", type=Path, help="Directory of the same five reference files")
    args = parser.parse_args()
    schema = json.loads(read_reference("epcis-json-schema.json", args.local))
    validator = jsonschema.validators.validator_for(schema)(schema, format_checker=jsonschema.FormatChecker())
    queries = json.loads(read_reference("query-schema.json", args.local))
    q_validator = jsonschema.validators.validator_for(queries)(queries, format_checker=jsonschema.FormatChecker())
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
    q_validator.validate(json.loads((fixtures / "r7-query.json").read_bytes()))
    for where in ([], ["--where", "r7-query.json"]):
        result = subprocess.check_output([
            "node", str(ROOT / "scripts/pg-trace.cjs"), "epcis", "query", "--file", "r7.json",
            "--file", "r7-correction.json", "--file", "links.json", "--file", "cold-chain.json", *where
        ], cwd=fixtures)
        validator.validate(json.loads(result))
    check_terms(json.loads(read_reference("epcis-context.jsonld", args.local))["@context"])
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
    print("GS1 2.0.1 checks passed for six documents, five types, query and results, "
          "negative controls, compact CBV terms, eight AIs and CSET 82")


if __name__ == "__main__":
    main()
