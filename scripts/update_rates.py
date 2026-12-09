#!/usr/bin/env python3
"""Fetch the Reserve Bank of Australia's daily exchange rates and write rates.json.
Tries the RBA's RSS feed first, then its F11.1 CSV table. Changes nothing unless a newer, believable table is found."""
import csv, datetime, io, json, re, sys, urllib.request

CODES = ["CAD","CHF","CNY","EUR","GBP","HKD","IDR","INR","JPY","KRW","MYR","NZD","PGK","PHP","SGD","THB","TWD","USD","VND"]
RSS = "https://www.rba.gov.au/rss/rss-cb-exchange-rates.xml"
CSV = "https://www.rba.gov.au/statistics/tables/csv/f11.1-data.csv"
PATH = sys.argv[1] if len(sys.argv) > 1 else "rates.json"

def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; splitzo-rates/1.0)", "Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=40) as r:
        return r.read().decode("utf-8", "replace")

def from_rss(text):
    rates, dates = {}, []
    for item in re.findall(r"<item\b.*?</item>", text, re.S):
        cur = re.search(r"<cb:targetCurrency>\s*([A-Z]{3})\s*</cb:targetCurrency>", item)
        val = re.search(r"<cb:value[^>]*>\s*([0-9.]+)\s*</cb:value>", item)
        day = re.search(r"<cb:period>\s*(\d{4}-\d{2}-\d{2})\s*</cb:period>", item) or re.search(r"<dc:date>\s*(\d{4}-\d{2}-\d{2})", item)
        if cur and val and day and cur.group(1) in CODES:
            rates[cur.group(1)] = float(val.group(1)); dates.append(day.group(1))
    return (max(dates) if dates else None), rates

def from_csv(text):
    rows = list(csv.reader(io.StringIO(text)))
    units = next((r for r in rows if r and r[0].strip().lower() == "units"), None)
    if not units: return None, {}
    last = None
    for r in rows:
        try: d = datetime.datetime.strptime(r[0].strip(), "%d-%b-%Y").date()
        except (ValueError, IndexError): continue
        if any(c.strip() for c in r[1:]): last = (d, r)
    if not last: return None, {}
    rates = {}
    for i, u in enumerate(units):
        u = u.strip().upper()
        if u in CODES and i < len(last[1]):
            try: rates[u] = float(last[1][i])
            except ValueError: pass
    return last[0].isoformat(), rates

old = json.load(open(PATH))
best = (None, {})
for name, url, parse in (("RSS", RSS, from_rss), ("CSV", CSV, from_csv)):
    try:
        text = get(url); day, rates = parse(text)
        print(f"{name}: date {day}, {len(rates)} currencies")
        if not rates: print("  first bytes:", text[:300].replace("\n", " "))
        if day and len(rates) >= 10 and (best[0] is None or day > best[0]): best = (day, rates)
    except Exception as e:
        print(f"{name}: failed: {e}")
day, rates = best
if not day: sys.exit("No usable table from the RBA; rates.json left as it is.")
if day <= old["asOf"]:
    print(f"Nothing newer than {old['asOf']}."); sys.exit(0)
new, kept = dict(old["rates"]), []
for c in CODES:
    v, o = rates.get(c), old["rates"].get(c)
    if v and v > 0 and (not o or abs(v - o) / o <= 0.10): new[c] = v
    else: kept.append(c)
if len(kept) > 3: sys.exit(f"Too many doubtful values ({kept}); rates.json left as it is.")
old.update({"asOf": day, "rates": new})
json.dump(old, open(PATH, "w"), indent=2); open(PATH, "a").write("\n")
print(f"Updated to {day}. USD {new['USD']}, IDR {new['IDR']}. Kept old values for: {kept or 'none'}")
