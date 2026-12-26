#!/usr/bin/env python3
"""Check local facts against two digest-pinned public data files, never user events."""
import argparse
import hashlib
import json
import re
import time
import urllib.error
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
        for attempt in range(3):
            try:
                with urllib.request.urlopen(url, timeout=45) as response:
                    raw = response.read(5_000_000)
                break
            except urllib.error.HTTPError as error:
                if error.code not in (408, 429, 500, 502, 503, 504) or attempt == 2:
                    raise
            except (TimeoutError, urllib.error.URLError):
                if attempt == 2:
                    raise
            time.sleep(1 + attempt)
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
    dep_d = sorted({r["rdf:value"] for r in rec if r.get("@type") == "uncefact:UNECERec20Code"
                    and r.get("uncefact:status") == "D"})
    dep_x = sorted({r["rdf:value"] for r in rec if r.get("@type") == "uncefact:UNECERec20Code"
                    and r.get("uncefact:status") == "X"})
    # Extract dimension vector, conversionMultiplier and conversionOffset from the
    # exact snapshot above. This is deliberately not a parser for arbitrary Turtle.
    ttl = read("VOCAB_QUDT-UNITS-ALL.ttl", folder)
    dimensions = {}
    qudt_factors = {}
    for block in re.split(r"(?m)^unit:", ttl)[1:]:
        uid = block.split()[0]
        vectors = re.findall(r"qudt:hasDimensionVector qkdv:([A-Za-z0-9_-]+)", block)
        mults = re.findall(r"qudt:conversionMultiplier\s+([0-9eE.+\-]+)", block)
        offs = re.findall(r"qudt:conversionOffset\s+([0-9eE.+\-]+)", block)
        dim = vectors[0] if vectors else None
        mult = mults[0] if mults else None
        off = offs[0] if offs else "0"
        for code in re.findall(r'qudt:uneceCommonCode "([^"]+)"', block):
            dimensions.setdefault(code, set()).update(vectors)
            qudt_factors.setdefault(code, []).append((uid, dim, mult, off))
    unique = set()
    by_code_measurements = {}
    pairs = 0
    for name, row in rows.items():
        units = row["codes"]
        if not units or len(set(units)) != len(units):
            raise ValueError(f"Empty or repeated codes in {name}")
        for code in units:
            if code not in codes or dimensions.get(code) != {row["dimension"]}:
                raise ValueError(f"Check the Rec 20 code and QUDT dimension of {name}/{code}")
            unique.add(code)
            by_code_measurements.setdefault(code, set()).add(name)
            pairs += 1

    # Verify companion unit-conversions.json (v0.14.0) against the same pinned files.
    conv_path = ROOT / "unit-conversions.json"
    if not conv_path.exists():
        raise ValueError("Missing required companion table: unit-conversions.json")
    conv_checked = 0
    conv = json.loads(conv_path.read_bytes())
    conv_units = conv.get("units", {})
    if set(conv_units) != unique:
        raise ValueError("unit-conversions.json must cover the exact same 112 reviewed codes as unit-table.json")
    for code, entry in conv_units.items():
        factors = qudt_factors.get(code, [])
        triples = {(d, m, o) for _, d, m, o in factors}
        if len(triples) != 1:
            raise ValueError(f"Ambiguous QUDT conversion factors for {code}")
        dim, mult, off = next(iter(triples))
        expected_units = sorted({u for u, _, _, _ in factors})
        expected_meas = sorted(by_code_measurements[code])
        if (entry.get("dimension") != dim or entry.get("multiplier") != mult or
                entry.get("offset") != off or entry.get("affine") != (off != "0") or
                entry.get("qudtUnits") != expected_units or entry.get("measurements") != expected_meas):
            raise ValueError(f"unit-conversions.json mismatch against pinned QUDT for {code}")
        conv_checked += 1
    dep_block = conv.get("deprecatedCodes", {})
    if dep_block.get("D") != dep_d or dep_block.get("X") != dep_x:
        raise ValueError("unit-conversions.json deprecatedCodes must match pinned rec20.jsonld status D and X")
    if (set(dep_d) | set(dep_x)) & unique:
        raise ValueError("Deprecated or deleted Rec 20 code overlaps with active unit-table.json")

    return dict(version=table["version"], measurements=len(rows), codes=len(unique), pairs=pairs,
                conversions=conv_checked, deprecatedD=len(dep_d), deprecatedX=len(dep_x),
                scope="Code existence, QUDT dimensions, conversion factors and Rec 20 status D/X. Semantic pair selection is local.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--download", action="store_true")
    mode.add_argument("--local", type=Path, help="Directory with both pinned files")
    print(json.dumps(verify(parser.parse_args().local)))
