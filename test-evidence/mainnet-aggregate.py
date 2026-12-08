#!/usr/bin/env python3
"""Aggregate test-evidence/mainnet-scan-records.json (with block_time) into a summary."""
import json, collections, statistics
from datetime import datetime, timezone

d = json.load(open("test-evidence/mainnet-scan-records.json"))
recs = d["records"]
meta = d["meta"]

def ts(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%d %H:%M UTC") if t else "?"

def pct(sorted_vals, p):
    if not sorted_vals:
        return None
    return sorted_vals[min(len(sorted_vals) - 1, int(p * len(sorted_vals)))]

summary = {"meta": meta, "total_records": len(recs), "routers": {}}
for router in ["liquidity", "swap"]:
    rs = [r for r in recs if r["router"] == router]
    times = [r["block_time"] for r in rs if r.get("block_time")]
    heights = [r["block_height"] for r in rs if r["block_height"]]
    by_fn = {}
    for fn in sorted({r["function"] for r in rs}):
        group = [r for r in rs if r["function"] == fn]
        status = collections.Counter(r["status"] for r in group)
        errs = collections.Counter(r["err_code"] for r in group if r["err_code"] is not None)
        fees = [int(r["fee_rate"]) for r in group if r["fee_rate"]]
        by_fn[fn] = {
            "count": len(group),
            "status": dict(status),
            "err_codes": {f"u{k}": v for k, v in sorted(errs.items())},
            "fee_median": int(statistics.median(fees)) if fees else None,
            "fee_min": min(fees) if fees else None,
            "fee_max": max(fees) if fees else None,
        }
    summary["routers"][router] = {
        "count": len(rs),
        "window_block_time": [ts(min(times)), ts(max(times))] if times else None,
        "block_height_range": [min(heights), max(heights)] if heights else None,
        "by_function": by_fn,
    }

# Deadline margins vs Stacks block_time (what the router compares against)
def margin(r):
    if r.get("deadline_arg") and r.get("block_time"):
        return r["deadline_arg"] - r["block_time"]
    return None

succ_margins = sorted(m for r in recs if r["status"] == "success" and (m := margin(r)) is not None)
summary["success_deadline_margin_seconds"] = {
    "n": len(succ_margins),
    "min": succ_margins[0] if succ_margins else None,
    "p10": pct(succ_margins, 0.10),
    "median": pct(succ_margins, 0.50),
    "p90": pct(succ_margins, 0.90),
    "max": succ_margins[-1] if succ_margins else None,
    "negative_count": sum(1 for m in succ_margins if m < 0),
    "under_120s_count": sum(1 for m in succ_margins if m < 120),
}

u5009 = [r for r in recs if r["err_code"] == 5009]
summary["u5009"] = {
    "count": len(u5009),
    "by_status": dict(collections.Counter(r["status"] for r in u5009)),
    "by_function": dict(collections.Counter(r["function"] for r in u5009)),
    "distinct_senders": len({r["sender"] for r in u5009}),
    "records": [
        {
            "tx_id": r["tx_id"],
            "router": r["router"],
            "function": r["function"],
            "bins": r["bins"],
            "fee_rate": r["fee_rate"],
            "block_time": ts(r.get("block_time")),
            "deadline_arg": r["deadline_arg"],
            "margin_seconds": margin(r),
            "status": r["status"],
        }
        for r in u5009
    ],
}

u5001 = [r for r in recs if r["err_code"] == 5001]
summary["u5001"] = {
    "count": len(u5001),
    "by_function": dict(collections.Counter(r["function"] for r in u5001)),
}

# Withdraw deep-dive (the kit's entrypoint): bin buckets vs outcome
wd = [r for r in recs if r["function"] == "withdraw-liquidity-same-multi"]
def bucket(b):
    if b is None: return "unknown"
    if b == 1: return "1"
    if b <= 8: return "2-8"
    if b <= 32: return "9-32"
    return "33+"
wd_buckets = {}
for b in ["1", "2-8", "9-32", "33+", "unknown"]:
    g = [r for r in wd if bucket(r["bins"]) == b]
    if not g:
        continue
    wd_buckets[b] = {
        "count": len(g),
        "success": sum(1 for r in g if r["status"] == "success"),
        "abort_by_response": sum(1 for r in g if r["status"] == "abort_by_response"),
        "abort_by_post_condition": sum(1 for r in g if r["status"] == "abort_by_post_condition"),
        "err_codes": {f"u{k}": v for k, v in sorted(collections.Counter(r["err_code"] for r in g if r["err_code"] is not None).items())},
    }
summary["withdraw_same_multi_by_bins"] = wd_buckets
summary["withdraw_same_multi_bins_max"] = max((r["bins"] or 0) for r in wd) if wd else None
summary["deadline_arg_present"] = sum(1 for r in recs if r["deadline_arg"] is not None)

json.dump(summary, open("test-evidence/mainnet-scan-summary.json", "w"), indent=2)
print(json.dumps({k: v for k, v in summary.items() if k != "routers"}, indent=2))
for router, info in summary["routers"].items():
    print(f"\n== {router}: n={info['count']} window={info['window_block_time']} heights={info['block_height_range']}")
    for fn, f in info["by_function"].items():
        print(f"  {fn}: n={f['count']} status={f['status']} errs={f['err_codes']} fee_med={f['fee_median']}")
