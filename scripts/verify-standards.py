#!/usr/bin/env python3
"""Optional, digest-pinned comparison with public GS1 reference files. No user input is sent."""
import argparse
import hashlib
import json
import re
import urllib.request
from pathlib import Path

import jsonschema

ROOT = Path(__file__).resolve().parents[1]
REFERENCES = {
    "gs1-epcis.json": (
        "EPCIS/6f71468231838e424bb5dfa836e006e8dc69615c/EPCIS-JSON-Schema.json",
        "ed3228d7867198b4a5be9748fe77f473457c6ed98224fab28a950b4ce634a041",
    ),
    "gs1-syntax-dictionary.txt": (
        "gs1-syntax-dictionary/19a3288d0a882f69217095d184dbf49f1f4c0b49/gs1-syntax-dictionary.txt",
        "1ea02f4e3b81d3092e095987600e01c7fd55310f4da5181f5a070262ff6ffc94",
    ),
    "lint_cset82.c": (
        "gs1-syntax-engine/557b967ff464bfbd602f2eff5fc945bff4a363d9/src/c-lib/syntax/lint_cset82.c",
        "baabe753e097129a9597798de9b0b117f4ccde21e6cb38db35b2288432803740",
    ),
}


def read_reference(name, local):
    path, digest = REFERENCES[name]
    if local:
        data = (local / name).read_bytes()
    else:
        with urllib.request.urlopen("https://raw.githubusercontent.com/gs1/" + path, timeout=25) as response:
            data = response.read(1_000_000)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Digest mismatch for {name}")
    return data.decode("utf8")


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--download", action="store_true", help="Fetch three fixed GS1 public files into memory")
    mode.add_argument("--local", type=Path, help="Directory containing the same three pinned reference files")
    args = parser.parse_args()
    schema = json.loads(read_reference("gs1-epcis.json", args.local))
    validator = jsonschema.validators.validator_for(schema)(schema, format_checker=jsonschema.FormatChecker())
    for name in ("transformation", "correction"):
        doc = json.loads((ROOT / "kits/full/examples/epcis" / (name + ".json")).read_bytes())
        validator.validate(doc)
        del doc["epcisBody"]["eventList"][0]["eventTimeZoneOffset"]
        if validator.is_valid(doc):
            raise AssertionError("Expected a missing event offset to fail the reference schema")
    dictionary = read_reference("gs1-syntax-dictionary.txt", args.local)
    for ai, spec in {"01": "N14,csum", "10": "X..20", "11": "N6,yymmd0", "17": "N6,yymmd0", "21": "X..20"}.items():
        if not any(line.startswith(ai + " ") and spec in line for line in dictionary.splitlines()):
            raise AssertionError(f"Review the supported GS1 rule for AI {ai}")
    engine = read_reference("lint_cset82.c", args.local)
    alphabet = re.search(r"CSET 82 characters: (\S+)", engine).group(1)
    sql = (ROOT / "kits/full/sql/03_functions.sql").read_text("utf8")
    if len(set(alphabet)) != 82 or "$chars$" + alphabet + "$chars$" not in sql:
        raise AssertionError("GS1 CSET 82 differs from the supported SQL alphabet")
    print("GS1 reference checks passed: two EPCIS documents, negative controls, five AIs, CSET 82")


if __name__ == "__main__":
    main()
