# Speed through the gateway (O1): the same ledgers read through the Worker (one streamed range request
# per thread) and from the SDF lake (one request per ledger, `threads` at a time); bytes must agree.
# usage: python3 -I scripts/speed.py https://archive.solixdb.com 4092 [threads 16] [ledgers 2000]
import struct, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor

W, CHUNK = sys.argv[1], int(sys.argv[2])
THREADS = int(sys.argv[3]) if len(sys.argv) > 3 else 16
N = int(sys.argv[4]) if len(sys.argv) > 4 else 2000
LAKE = "https://aws-public-blockchain.s3.us-east-2.amazonaws.com/v1.1/stellar/ledgers/pubnet"
UA = "archive-gateway-speed"  # a descriptive agent, as Cloudflare's docs ask of clients

def get(url, rng=None):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    if rng: req.add_header("Range", f"bytes={rng[0]}-{rng[1] - 1}")
    with urllib.request.urlopen(req, timeout=300) as r:
        n = 0
        while chunk := r.read(1 << 20):
            n += len(chunk)
        return n

def row(src, reqs, ledgers, nbytes, secs):
    print(f"| {src} | {reqs} | {ledgers} | {nbytes / 1e6:.0f} | {secs:.1f} | {ledgers / secs:.0f} | {nbytes / 1e6 / secs:.1f} |")

# 1. the .idx through the Worker; the test covers the chunk's first N ledgers
req = urllib.request.Request(f"{W}/pubnet/v1/chunks/{CHUNK:06}.idx", headers={"User-Agent": UA})
idx = urllib.request.urlopen(req, timeout=60).read()
H = struct.unpack_from("<I", idx, 8)[0]
ents = [struct.unpack_from("<QI", idx, H + 12 * i) for i in range(N)]
first = CHUNK * 16000
print(f"Chunk {CHUNK}, ledgers {first}–{first + N - 1}, {THREADS} threads\n")
print("| Source | Requests | Ledgers | MB | Seconds | Ledgers/s | MB/s |\n|---|---|---|---|---|---|---|")

# 2. Worker: THREADS contiguous pieces, one streamed range request each
size = -(-N // THREADS)
pieces = [ents[i:i + size] for i in range(0, N, size)]
spans = [(p[0][0], p[-1][0] + p[-1][1]) for p in pieces]
t = time.time()
with ThreadPoolExecutor(THREADS) as ex:
    got = list(ex.map(lambda s: get(f"{W}/pubnet/v1/chunks/{CHUNK:06}.lcm", s), spans))
want = sum(b - a for a, b in spans)
assert sum(got) == want, f"worker returned {sum(got)} bytes, expected {want}"
row("worker", len(spans), sum(1 for e in ents if e[1]), want, time.time() - t)

# 3. Lake: one request per ledger, THREADS at a time
def lake(led):
    p = led - led % 64000
    return get(f"{LAKE}/{0xFFFFFFFF - p:08X}--{p}-{p + 63999}/{0xFFFFFFFF - led:08X}--{led}.xdr.zst")
t = time.time()
with ThreadPoolExecutor(THREADS) as ex:
    lb = sum(ex.map(lake, range(first, first + N)))
assert lb == want, f"lake {lb} bytes, worker {want}"
row("lake", N, N, lb, time.time() - t)
