#!/usr/bin/env python3
"""Read-only Hiro API scan of Bitflow DLMM router contract calls.

Fetches recent txs involving each router contract via
GET /extended/v1/address/{contract}/transactions (limit=50 pages),
keeps only contract_calls to that router, and extracts outcome fields.
Gentle: 1.5s between requests, retry on 504 (3 tries, backoff), stop on 429.
"""
import json, re, sys, time, urllib.request, urllib.error

BASE = "https://api.mainnet.hiro.so"
ROUTERS = {
    "liquidity": "SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-liquidity-router-v-1-2",
    "swap": "SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-swap-router-v-1-2",
}
PAGES = {"liquidity": 40, "swap": 20}  # 50/page -> 2000 + 1000 txs

def fetch(url):
    for attempt in range(8):
        try:
            req = urllib.request.Request(url, headers={"accept": "application/json"})
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            if e.code == 429:
                print("429 rate limited -- stopping", file=sys.stderr)
                sys.exit(2)
            if e.code in (502, 503, 504) and attempt < 7:
                print(f"  {e.code} retry {attempt+1}", file=sys.stderr)
                time.sleep(5 * (attempt + 1))
                continue
            raise
        except Exception as e:
            if attempt < 7:
                print(f"  err {e} retry {attempt+1}", file=sys.stderr)
                time.sleep(5 * (attempt + 1))
                continue
            raise

ERR_RE = re.compile(r"\(err u(\d+)\)")
DEADLINE_RE = re.compile(r"\(some u(\d+)\)")

def extract(router_name, contract_id, tx):
    cc = tx.get("contract_call") or {}
    if tx.get("tx_type") != "contract_call" or cc.get("contract_id") != contract_id:
        return None
    repr_ = (tx.get("tx_result") or {}).get("repr", "")
    m = ERR_RE.search(repr_)
    args = cc.get("function_args") or []
    bins = None
    deadline = None
    if args:
        # withdraw/add first arg is a list of tuples; count tuples for bin count
        bins = args[0].get("repr", "").count("(tuple")
        dm = DEADLINE_RE.search(args[-1].get("repr", ""))
        deadline = int(dm.group(1)) if dm else None
    return {
        "router": router_name,
        "tx_id": tx.get("tx_id"),
        "function": cc.get("function_name"),
        "status": tx.get("tx_status"),
        "err_code": int(m.group(1)) if m else None,
        "fee_rate": tx.get("fee_rate"),
        "burn_block_time": tx.get("burn_block_time"),
        "block_time": tx.get("block_time"),
        "block_height": tx.get("block_height"),
        "sender": tx.get("sender_address"),
        "nonce": tx.get("nonce"),
        "bins": bins,
        "deadline_arg": deadline,
    }

records = []
meta = {}
for name, cid in ROUTERS.items():
    total = None
    fetched = 0
    for page in range(PAGES[name]):
        offset = page * 50
        url = f"{BASE}/extended/v1/address/{cid}/transactions?limit=50&offset={offset}"
        data = fetch(url)
        total = data.get("total")
        results = data.get("results", [])
        fetched += len(results)
        for tx in results:
            rec = extract(name, cid, tx)
            if rec:
                records.append(rec)
        print(f"{name} page {page+1}/{PAGES[name]} fetched={fetched} kept={len(records)}", file=sys.stderr)
        if len(results) < 50:
            break
        time.sleep(1.5)
    meta[name] = {"contract": cid, "total_txs_for_address": total, "pages_fetched": PAGES[name]}

out = {"meta": meta, "records": records}
with open("test-evidence/mainnet-scan-records.json", "w") as f:
    json.dump(out, f)
print(f"done: {len(records)} router calls kept")
