# Makes merkle-rfc9162.json. Run: python -I test/vectors/merkle-rfc9162.py
# Written from the text of RFC 9162 sections 2.1.1, 2.1.3.1 and 2.1.4.1 only,
# without looking at the JavaScript, so that both cannot share a mistake.
import hashlib
import json
import pathlib

LEAVES = ["", "00", "10", "2021", "3031", "40414243", "5051525354555657", "606162636465666768696a6b6c6d6e6f"]
# Roots of the first 1 to 8 leaves as the certificate-transparency project
# publishes them in its Merkle tree tests. This script has to reproduce them.
PUBLISHED = [
    "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
    "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
    "aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77",
    "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
    "4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4",
    "76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef",
    "ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c",
    "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
]


def sha(data):
    return hashlib.sha256(data).digest()


def split(n):  # the largest power of two smaller than n
    k = 1
    while 2 * k < n:
        k = 2 * k
    return k


def mth(d):
    if not d:
        return sha(b"")
    if len(d) == 1:
        return sha(b"\x00" + d[0])
    k = split(len(d))
    return sha(b"\x01" + mth(d[:k]) + mth(d[k:]))


def path(m, d):
    if len(d) == 1:
        return []
    k = split(len(d))
    return path(m, d[:k]) + [mth(d[k:])] if m < k else path(m - k, d[k:]) + [mth(d[:k])]


def subproof(m, d, known):
    if m == len(d):
        return [] if known else [mth(d)]
    k = split(len(d))
    return subproof(m, d[:k], known) + [mth(d[k:])] if m <= k else subproof(m - k, d[k:], False) + [mth(d[:k])]


data = [bytes.fromhex(x) for x in LEAVES]
roots = [mth(data[:n]).hex() for n in range(1, 9)]
assert roots == PUBLISHED, "does not reproduce the published roots"
empty = mth([]).hex()
result = {
    "emptyRoot": empty,
    "leaves": [{"data": x, "leafHash": mth([d]).hex()} for x, d in zip(LEAVES, data)],
    "roots": roots,
    "inclusion": [{"index": m, "size": n, "path": [h.hex() for h in path(m, data[:n])]} for n in range(1, 9) for m in range(n)],
    "consistency": [{"from": m, "to": n, "path": [h.hex() for h in subproof(m, data[:n], True)]} for n in range(1, 9) for m in range(1, n + 1)],
    # The product hashes canonical JSON. These are the same leaf rule on the bytes of two JSON texts.
    "jsonLeaves": [{"text": t, "leafHash": mth([t.encode()]).hex()} for t in ['{}', '{"a":1,"b":[true,null]}']],
}
pathlib.Path(__file__).with_suffix(".json").write_text(json.dumps(result, indent=1) + "\n", encoding="utf-8", newline="\n")
