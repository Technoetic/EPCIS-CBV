#!/usr/bin/env python3
"""Check local facts against two digest-pinned public data files, never user events."""
import argparse
import hashlib
import json
import re
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "kits/full/epcis/cbv"
SOURCES = {
    "rec20.jsonld": (
        "https://raw.githubusercontent.com/mgh128/UnitUnity/"
        "63d7988bc6bb5ad6734680f5bda560865769929b/rec20.jsonld",
        "b359faa004c9f20e025a5b8f5d962c3fef5221ae98d5e38f8c28632e27357b45"),
    "VOCAB_QUDT-UNITS-ALL.ttl": (
        "https://raw.githubusercontent.com/qudt/qudt-public-repo/"
        "843d71a798ea18b13fbee69ce8d47da8363b6c8c/src/main/rdf/vocab/unit/VOCAB_QUDT-UNITS-ALL.ttl",
        "82a5cb994a72a06edd5f8990fa1e0fac20cce54c4b64c74a0dcf2e743bc0406d"),
}


def read(name, folder):
    url, digest = SOURCES[name]
    if folder:
        raw = (folder / name).read_bytes()
    else:
        with urllib.request.urlopen(url, timeout=45) as response:
            raw = response.read(5_000_000)
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError(f"Reference changed: {name}")
    return raw.decode("utf-8")


def verify(folder=None):
    table = json.loads((ROOT / "unit-table.json").read_bytes())
    terms = json.loads((ROOT / "terms.json").read_bytes())["MeasurementType"]
    rows = table["measurements"]
    if set(rows) != set(terms):
        raise ValueError("The table must account for every local CBV MeasurementType")
    rec = json.loads(read("rec20.jsonld", folder))["@graph"]
    codes = {r["rdf:value"] for r in rec if r.get("@type") == "uncefact:UNECERec20Code"
             and not r.get("uncefact:status")}
    # Extract only two properties from the exact snapshot above. This is
    # deliberately not a parser for arbitrary Turtle or a unit converter.
    dimensions = {}
    for block in re.split(r"(?m)^unit:", read("VOCAB_QUDT-UNITS-ALL.ttl", folder)):
        vectors = re.findall(r"qudt:hasDimensionVector qkdv:([A-Za-z0-9_-]+)", block)
        for code in re.findall(r'qudt:uneceCommonCode "([^"]+)"', block):
            dimensions.setdefault(code, set()).update(vectors)
    unique = set()
    pairs = 0
    for name, row in rows.items():
        units = row["codes"]
        if not units or len(set(units)) != len(units):
            raise ValueError(f"Empty or repeated codes in {name}")
        for code in units:
            if code not in codes or dimensions.get(code) != {row["dimension"]}:
                raise ValueError(f"Check the Rec 20 code and QUDT dimension of {name}/{code}")
            unique.add(code)
            pairs += 1
    return dict(version=table["version"], measurements=len(rows), codes=len(unique), pairs=pairs,
                scope="Code existence and dimensions only. Semantic pair selection is local.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--download", action="store_true")
    mode.add_argument("--local", type=Path, help="Directory with both pinned files")
    print(json.dumps(verify(parser.parse_args().local)))
