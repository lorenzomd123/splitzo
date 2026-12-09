/* Splitzo's on-phone receipt reader.

   The photo never leaves the phone. Here it is:
     1. cleaned up: the receipt is found in the photo, turned straight and the right way up, the table around it is cut
        away, shadows and uneven light are evened out, and faded print is given back its contrast;
     2. read by the open-source Tesseract engine (the files in ocr/tess7/, running inside this page);
     3. sorted: the lines of text become items, extra charges and a total. A receipt says most things twice (items and
        subtotal, a charge and its percentage, the total and the amount paid), so one misread number can often be put
        right from the others.

   Reading on a phone is less exact than a person, so the app always asks people to check each line, and a photo that
   cannot be read with any certainty is refused rather than guessed at.

   Used by the page as:   SplitzoScan.read(file, { onProgress, signal })  ->  Promise of
     { items: [{name, qty, total}], charges: [{label, amount}], total, currency, venue, confidence }
   It rejects with { code }: cancelled, timeout, image_rejected, offline, reader_failed or unclear.
*/
(function (root) {
'use strict';

/* ====================================================================== *
 *  PART 1.  From lines of text to items, charges and a total (no browser needed)
 * ====================================================================== */

const median = list => { if (!list.length) return 0; const s = list.slice().sort((a, b) => a - b); return s[s.length >> 1]; };

/* A number that the reader has spelled with letters: "1O.5O" -> "10.50", "l2.50" -> "12.50". */
function fixDigits(word) {
  if (!/\d/.test(word) || !/^[(\-−–]?(?:rm|rp|a?\$|s)?[0-9OoIl|SBD]{1,7}(?:[.,][0-9OoIl|SBD]{2,3}){1,2}[)\-]?$/i.test(word)) return word;
  const lead = /^[(\-−–]?(?:rm|rp|a?\$|s(?=[0-9OoIl|]))/i.exec(word);
  const head = lead ? lead[0] : '', rest = word.slice(head.length);
  return head + rest.replace(/[OoD]/g, '0').replace(/[Il|]/g, '1').replace(/B/g, '8').replace(/S/g, '5');
}

/* A word the reader has spelled with digits: "T0TAL" -> "total", "tota1" -> "total". Used only for recognising key words. */
function fixLetters(word) {
  const letters = (word.match(/[a-z]/gi) || []).length;
  if (letters < 2 || letters < word.length * 0.6) return word;
  return word.replace(/0/g, 'o').replace(/1/g, 'l').replace(/5/g, 's').replace(/8/g, 'b').replace(/\|/g, 'l');
}

/* Key words the reader got one or two letters wrong: "totzl" -> "total", "rouncling" -> "rounding". */
const KEYWORDS = [['total', 1], ['subtotal', 2], ['rounding', 2], ['service', 1], ['discount', 2], ['surcharge', 2], ['amount', 1], ['change', 1], ['payment', 1], ['balance', 1], ['included', 2], ['inclusive', 2], ['excluding', 2]];
function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = []; for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) { const cur = [i]; let low = i;
    for (let j = 1; j <= b.length; j++) { cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); if (cur[j] < low) low = cur[j]; }
    if (low > max) return max + 1; prev = cur; }
  return prev[b.length];
}
const REAL_WORDS = /^(hotel|tonal|totals|chance|charge|changed|amounts|services|served|server|serve|payments|balanced|includes|include|discounts|counted|bounding|founding|sounding|pounding|grounding)$/;
function fixKeyword(word) {
  const core = word.replace(/^[^a-z]+|[^a-z]+$/g, '');
  if (core.length < 4 || REAL_WORDS.test(core)) return word;
  for (let k = 0; k < KEYWORDS.length; k++) { const key = KEYWORDS[k][0]; if (core !== key && distance(core, key, KEYWORDS[k][1]) <= KEYWORDS[k][1]) return word.replace(core, key); }
  return word;
}

const NOT_AFTER = '(?!\\d|[.,/:\\-]\\d|\\s?%|\\s?(?:kg|kgs|g|gm|ml|l|lb|oz|pcs?|ea|each|x|@)\\b)';
const MONEY = '(?:rm|rp|idr|aud|sgd|usd|nzd|a\\$|s\\$|us\\$|nz\\$|\\$|€|£|[a-z]{1,2}(?=\\d))';
const DECIMAL = new RegExp('(^|[^0-9a-z.,\\-−–])([\\-−–])?(' + MONEY + '\\.?\\s?)?(\\d{1,3}(?:[,.]\\d{3})+|\\d{1,6})\\s?[.,]\\s?(\\d{2})' + NOT_AFTER + '(\\)|\\s?-(?!\\S)|\\s?cr\\b)?', 'gi');
const THOUSANDS = new RegExp('(^|[^0-9a-z.,\\-−–])([\\-−–])?(' + MONEY + '\\.?\\s?)?(\\d{1,3}(?:[.,]\\d{3})+)(?!\\d|[.,]\\d|\\s?%)(\\)|\\s?-(?!\\S)|\\s?cr\\b)?', 'gi');

/* Every amount of money in a line, with where it sits. `thousands` is for receipts printed without cents (25.000). */
function amountsIn(text, thousands) {
  const out = [], re = thousands ? THOUSANDS : DECIMAL;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text))) {
    const start = m.index + m[1].length, whole = m[4].replace(/[.,]/g, '');
    let cents = thousands ? parseInt(whole, 10) * 100 : parseInt(whole, 10) * 100 + parseInt(m[5], 10);
    const tail = thousands ? m[5] : m[6];
    const negative = !!m[2] || !!tail || (m[1] === '(' && /\)/.test(tail || ''));
    if (negative) cents = -cents;
    if (isFinite(cents) && Math.abs(cents) <= 999999900) out.push({ cents: cents, start: start, end: m.index + m[0].length, money: !!m[3] });
    re.lastIndex = m.index + m[0].length;
  }
  return out;
}

const RX = {
  sub: /\bsub ?tota?l?\b|\bsub ?ttl\b|total ?\(?excl|total ex\b|excl(uding|usive|\.)? ?(of )?(gst|tax|sst|vat)|before (tax|gst|vat)|taxable|\bnet (amount|sales)|amount excl|food total|beverage total|bar total|drinks? total/,
  totalOf: /total ?(qty|quantity|items?|no\b|pcs|pieces|lines|savings?|saved|discounts?|disc\b|gst|tax|sst|vat|points|units|covers)|(qty|items?|item count|quantity|gst|tax|vat) ?total|no\.? ?of ?items|\bitems? ?(sold|count|purchased)|\bitem ?\(s\)/,
  totalWord: /\btota[l1i]\b|\bttl\b/,
  total: /\btota[l1i]\b|\bttl\b|amount ?(due|payable|to pay)|balance ?due|\bto ?pay\b|\bpayable\b|\bnett?\b(?! ?(weight|wt))|\bgrand\b/,
  tax: /\b(gst|vat|tax|pb1|ppn|sst|hst|pst)[\dl]?\b/,
  taxInfo: /incl|summary|\breg\b|registration|\bid\b|invoice|\bcode\b|number|\bno\b|\babn\b|\binfo\b|\bamt\b/,
  service: /service ?(charge|chg|chrg|fee)|\bsvc\b|\bserv\.? ?(ch|chg)\b|\bs c\b/,
  surcharge: /surcharge|sur ?chg|\bs\/c\b|public holiday|\b(holiday|weekend|sunday|saturday)\b.{0,14}(fee|charge|levy|loading|\d ?%)|\d ?% ?(holiday|weekend|sunday|saturday)|\b(card|cc|eftpos|merchant|processing|transaction|txn|booking|admin|handling|payment|bank|amex|visa|venue|kitchen|takeaway|take away|container|packaging|cover) ?(fee|charge|levy)\b|corkage|cakeage|packaging|\blevy\b/,
  tip: /\btips?\b|gratuity/,
  delivery: /\bdelivery\b|\bshipping\b/,
  rounding: /\bround(ing|ed|off)?\b|\brnd\b|\badj(ustment)?\b/,
  discount: /\bdisc(ount)?s?\b|\bpromo(tion)?\b|\bvoucher\b|\bcoupon\b|\bless\b|\bsavings?\b|\brebate\b|% ?off\b/,
  pay: /\bcash\b|\bchange\b|\btender(ed)?\b|\beftpos\b|\bvisa\b|master ?card|\bamex\b|american express|\bcredit\b|\bdebit\b|\bcard\b|\bpaid\b|\bpayment\b|pay ?wave|\breceived\b|\bbalance\b(?! ?due)|\bdeposit\b|\brefund|\bapproved\b|\bapproval\b|\bauth\b|\bterminal\b|\bmerchant\b|\bpurchase\b|\bcheque\b|\bpoints?\b|\bredeem/,
  metaAny: /\b(tel|telephone|phone|fax|abn|acn|www|https?|e-?mail|thank|thanks|please|bill to|served by|cashier|operator|salesperson|docket|invoice|receipt|welcome(?! drink))\b|\.com\b|@[a-z]/,
  metaLead: /\b(table|tbl|guests?|covers|pax|server|staff|date|time|order|ord|check|chk|doc|terminal|till|pos|station|seat|ref|trans|transaction|customer|member)\b\s?(?:no\.?|num|number|id)?\s?[:#.]?\s?#?\s?(?:\d|:)/,
  metaWhen: /\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b|\b\d{1,2}:\d{2}\b|\b\d{1,2} ?(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]* ?\d{2,4}\b/,
  address: /\b(jalan|jln|street|st|road|rd|avenue|ave|lane|ln|drive|level|floor|flr|lot|unit|shop|taman|vic|nsw|qld|selangor|kuala|bandar)\b|\b\d{4,5}\b/
};
/* A line about the visit rather than about what was ordered: a phone number, "Table 12", "Server: Ana", a date, "Thank you". */
const isMeta = lower => RX.metaAny.test(lower) || RX.metaLead.test(lower) || RX.metaWhen.test(lower);
const HEADING = /^(qty|quantity|description|desc|item|items|price|amount|amt|unit|u\/price|u\.price|total|code|tax|disc|rm|size)$/;
/* Two amounts that differ in exactly one digit: the mark of a single misread figure. */
const oneDigitOff = (a, b) => { const x = String(a), y = String(b); if (x.length !== y.length) return false; let diff = 0; for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) diff++; return diff === 1; };

function classify(lower) {
  const t = lower.replace(/[-_/]+/g, ' ').replace(/\s{2,}/g, ' ');
  const tax = RX.tax.exec(t), word = RX.totalWord.exec(t);
  if (RX.sub.test(t)) return 'sub';
  if (RX.totalOf.test(t)) return 'skip';
  if (tax && /incl/.test(t) && (!word || tax.index < word.index)) return 'taxinfo';
  if (tax && !word && !/amount ?due|balance ?due|to ?pay\b/.test(t)) return RX.taxInfo.test(t) ? 'taxinfo' : RX.service.test(t) ? 'service' : 'tax';
  if (RX.total.test(t)) return 'total';
  if (RX.surcharge.test(t) && !/\b(paid|tendered|change|approved)\b/.test(t)) return 'surcharge';
  if (RX.pay.test(t)) return 'pay';
  if (RX.rounding.test(t)) return 'rounding';
  if (RX.discount.test(t)) return 'discount';
  if (RX.service.test(t)) return 'service';
  if (RX.surcharge.test(t)) return 'surcharge';
  if (RX.tip.test(t)) return 'tip';
  if (RX.delivery.test(t)) return 'delivery';
  return 'item';
}

const tidyName = s => s.replace(/[|_~`^]+/g, ' ').replace(/\s{2,}/g, ' ').replace(/^[\s\-–—.,:;*#'"()\[\]]+|[\s\-–—.,:;*#'"(\[\]@=]+$/g, '').trim();
const letterCount = s => (s.match(/[a-z]/gi) || []).length;

/* "7 Up", "12 inch pizza", "6 pack": the number belongs to the name. */
const NOT_A_COUNT = /^(up\b|inch|in\b|"|oz\b|pcs?\b|pk\b|pack\b|pieces?\b|ml\b|cl\b|gm?\b|kg\b|lt?\b|cm\b|mm\b|yo\b|yrs?\b|years?\b|hrs?\b|hours?\b|mins?\b|days?\b|for\b|way\b|pines\b|spice\b|seeds\b)/i;

/* "2 x Beef taco", "Beef taco x2", "9071503 1 X" -> the name on its own, and how many. */
function nameAndQty(label) {
  let name = (' ' + label + ' ').replace(/\s\d{5,}[a-z]?(?=\s)/gi, ' ').trim().replace(/^[Il|]\s+(?=[A-Z][a-z])/, '1 '), qty = 0;
  const lead = /^(\d{1,3})\s?[x×*@]\s?/i.exec(name) || /^(\d{1,2})\s+(?=[a-z("']|\d{1,2}\s?[a-z])/i.exec(name);
  if (lead) { const q = parseInt(lead[1], 10), rest = name.slice(lead[0].length); if (q >= 1 && q <= 99 && !(NOT_A_COUNT.test(rest) && !/[x×*@]/.test(lead[0]))) { qty = q; name = rest; } }
  const trail = /\s[x×]\s?(\d{1,2})$/i.exec(name) || /\s(\d{1,2})\s?(?:pcs?|ea|nos?|units?)$/i.exec(name);
  if (trail) { qty = qty || parseInt(trail[1], 10); name = name.slice(0, trail.index); }
  name = tidyName(name.replace(/\s(?:[x×@]|sr|zrl|zr|tx|t\d?|a|s|n|f|\*)$/i, ''));
  // Number columns printed after the name ("Plastic 2 1550"): the first small whole number is the quantity.
  const cols = /((?:\s+[\d.,]+){2,})$/.exec(' ' + name);
  if (cols) { const first = cols[1].trim().split(/\s+/)[0]; if (!qty && /^\d{1,2}$/.test(first) && +first >= 1) qty = +first; name = tidyName((' ' + name).slice(0, cols.index)); }
  // What is left when numbers, "x", "@" and unit words are taken away? Nothing, for a line such as "10.00 NOS x 0.70".
  const core = name.replace(/\b(nos?|pcs?|pkts?|pack|rolls?|kgs?|gm?|units?|ea|each|btl|ctn|box|sets?|pairs?|qty|x)\b/gi, ' ').replace(/[\d.,@*×%$()\-]+/g, ' ');
  if (letterCount(core) < 2) name = '';
  return { name: name, qty: qty };
}

/* Rows of text -> { items, charges, total, currency, venue }.
   A row is { text, x0, x1, h }: its words, the left and right edges of the text, and the letter height. */
function parseRows(rows) {
  const lines = rows.map(r => {
    const words = (r.words && r.words.length ? r.words : String(r.text || '').split(/\s+/).map(t => ({ t: t, x0: r.x0 || 0, x1: r.x1 || 0 })))
      .map(w => ({ t: fixDigits(String(w.t || '').replace(/[“”]/g, '"').replace(/[‘’]/g, "'").trim()).replace(/(\d)[x×@](\d)/gi, '$1 x $2'), x0: w.x0, x1: w.x1 })).filter(w => w.t);
    const text = words.map(w => w.t).join(' ');
    let at = 0; words.forEach(w => { w.at = at; at += w.t.length + 1; });
    return { raw: text, words: words, lower: text.toLowerCase().split(' ').map(fixLetters).map(fixKeyword).join(' '), x0: r.x0 || 0, x1: r.x1 || 0, h: r.h || 0 };
  }).filter(l => l.raw);
  const pageWidth = Math.max(1, Math.max.apply(null, lines.map(l => l.x1).concat([1])) - Math.min.apply(null, lines.map(l => l.x0).concat([0])));
  const edgeOf = (l, end) => { let x = l.x1; l.words.forEach(w => { if (w.at < end) x = w.x1; }); return x; };

  // Cents or no cents? Most receipts print 12.50; some (rupiah, yen) print 12.500 or 12,500.
  let dec = 0, tho = 0;
  lines.forEach(l => { if (amountsIn(l.raw, false).length) dec++; else if (amountsIn(l.raw, true).length) tho++; });
  const thousands = tho >= 3 && tho > dec * 2;
  lines.forEach(l => { l.amounts = amountsIn(l.raw, thousands); l.amounts.forEach(a => { a.x1 = edgeOf(l, a.end); }); });

  // A price whose decimal point the reader missed ("700" for 7.00, "12 50" for 12.50). It is only believed when it
  // sits exactly in the column where the receipt's other prices end.
  const columns = []; lines.forEach(l => { if (l.amounts.length) columns.push(l.amounts[l.amounts.length - 1].x1); });
  if (!thousands && columns.length >= 3) {
    const near = x => columns.some(c => Math.abs(c - x) <= pageWidth * 0.025);
    const firstReal = lines.findIndex(l => l.amounts.length), lastReal = lines.length - 1 - lines.slice().reverse().findIndex(l => l.amounts.length);
    lines.forEach((l, index) => {
      if (index < firstReal - 1 || index > lastReal + 1) return;                        // only in the body of the receipt, never in the address block or the small print
      if (isMeta(l.lower) || /\d-\d|\d\/\d|\d:\d/.test(l.raw)) return;                     // phone numbers, dates and times are not prices
      let k = l.words.length - 1;
      while (k > 0 && /^(sr|zrl|zr|tx|[a-z*#|\\\]\[)(!.,:;'"-]{1,2})$/i.test(l.words[k].t)) k--;        // a tax letter or stray mark after the price
      const w = l.words[k], before = l.words[k - 1];
      if (!w || (l.amounts.length && near(l.amounts[l.amounts.length - 1].x1))) return;
      if (!near(w.x1) && !(k < l.words.length - 1 && near(l.words[l.words.length - 1].x1))) return;
      const one = /^[(\-−–]?(?:rm|a?\$)?(\d{3,7})\)?$/i.exec(w.t), two = before && /^\d{2}$/.test(w.t) && /^[(\-−–]?(?:rm|a?\$)?(\d{1,4})[.,]?$/i.exec(before.t);
      let cents = null, start = w.at;
      if (one) cents = parseInt(one[1], 10);
      else if (two && w.x0 - before.x1 < (l.h || 20) * 1.2) { cents = parseInt(two[1], 10) * 100 + parseInt(w.t, 10); start = before.at; }
      if (cents === null || cents > 99999999) return;
      if (/^[(\-−–]/.test((one ? w : before).t)) cents = -cents;
      l.amounts = l.amounts.filter(a => a.start < start).concat([{ cents: cents, start: start, end: w.at + w.t.length, money: false, x1: w.x1, guessed: true }]);
    });
  }
  lines.forEach(l => {
    l.label = tidyName(l.raw.slice(0, l.amounts.length ? l.amounts[0].start : l.raw.length));
    l.kind = classify(l.lower);
    const nq = nameAndQty(l.label);
    l.name = nq.name; l.qty = nq.qty; l.letters = letterCount(nq.name);
    l.heading = !l.amounts.length && l.lower.split(' ').filter(w => HEADING.test(w.replace(/[^a-z/.]/g, ''))).length >= 2;
    l.codeLike = (l.label.match(/\d/g) || []).length >= Math.max(3, l.label.replace(/\s/g, '').length * 0.3);
  });
  const nameLine = l => l && !l.amounts.length && l.kind === 'item' && l.letters >= 2 && !l.heading && !l.taken && !isMeta(l.lower);

  // Join what belongs together: a label with its amount on the next line, and a price line with the name printed above or below it.
  const merged = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.taken) continue;
    const p1 = merged[merged.length - 1], p2 = merged[merged.length - 2];
    if (l.amounts.length && l.letters < 2 && l.kind === 'item') {
      if (p1 && !p1.amounts.length && p1.kind !== 'item' && !p1.heading && !p1.taken) { p1.amounts = l.amounts; p1.x1 = Math.max(p1.x1, l.x1); p1.taken = true; continue; }   // "TOTAL :" then "99.00"
      let from = null;
      if (nameLine(p1)) from = (p1.codeLike && nameLine(p2)) ? p2 : p1;
      if (from) { l.name = from.name; from.taken = true; if (from === p2) p1.taken = true; }
      else if (nameLine(lines[i + 1]) && !(lines[i + 2] && lines[i + 2].amounts.length && lines[i + 2].letters < 2 && lines[i + 2].kind === 'item' && !nameLine(lines[i + 3]))) { l.name = lines[i + 1].name; lines[i + 1].taken = true; }
      l.letters = letterCount(l.name);
    }
    merged.push(l);
  }

  // The printed total: the last "total" line, preferring a rounded or clearly final one.
  const totals = [];
  merged.forEach((l, i) => { if (l.amounts.length && l.kind === 'total') totals.push({ cents: l.amounts[l.amounts.length - 1].cents, i: i, rounded: RX.rounding.test(l.lower), strong: /grand|due|payable|to ?pay|nett?|incl|after/.test(l.lower) }); });
  const firstPriced = merged.findIndex(l => l.amounts.length && l.kind === 'item' && l.letters >= 2);
  const pool = totals.filter(t => firstPriced < 0 || t.i > firstPriced);
  let final = null;
  if (pool.length) { const rounded = pool.filter(t => t.rounded), strong = pool.filter(t => t.strong); final = rounded.length ? rounded[rounded.length - 1] : strong.length ? strong[strong.length - 1] : pool[pool.length - 1]; }
  else if (totals.length) final = totals[totals.length - 1];
  let total = final ? final.cents : null;

  // Items sit between the column heading (when there is one) and the final total (or the payment lines).
  let stop = merged.length;
  if (final) stop = final.i; else { const pay = merged.findIndex((l, i) => i > firstPriced && firstPriced >= 0 && l.amounts.length && l.kind === 'pay'); if (pay >= 0) stop = pay; }
  let start = 0;
  const firstAmount = merged.findIndex(l => l.amounts.length);
  for (let i = 0; i < Math.min(stop, firstAmount < 0 ? stop : firstAmount); i++) if (merged[i].heading) start = i + 1;

  const items = [], charges = [];
  let subtotal = null;
  merged.forEach((l, i) => {
    if (!l.amounts.length || i >= stop) return;
    const last = l.amounts[l.amounts.length - 1];
    let value = last.cents, right = last.x1 || l.x1;
    if (l.kind === 'sub') { subtotal = value; return; }
    if (l.kind === 'total' || l.kind === 'pay' || l.kind === 'skip' || l.kind === 'taxinfo') return;
    if (l.kind !== 'item') {
      if (!value) return;
      const negative = l.kind === 'discount' || value < 0;
      charges.push({ label: (tidyName(l.label) || l.kind).slice(0, 40), amount: (negative ? -1 : 1) * Math.abs(value), kind: l.kind, i: i });
      return;
    }
    if (i < start) return;
    if (value < 0) { charges.push({ label: (l.name || 'Discount').slice(0, 40), amount: value, kind: 'discount', i: i }); return; }
    if (!value || l.letters < 2) return;
    if (isMeta(l.lower) && !last.money) return;
    let qty = l.qty;
    // "2 @ 48.00   96.00" says the price twice. When the last figure was misread, or could not be read at all, the first two give it.
    const each = /(?:^|\s)(\d{1,2})\s?[@x×]\s?(?:rm|a?\$)?\s?$/i.exec(l.raw.slice(0, l.amounts[0].start));
    if (each && +each[1] >= 1 && l.amounts[0].cents > 0) {
      const count = +each[1], want = count * l.amounts[0].cents, unread = /\d/.test(l.raw.slice(last.end));
      if (l.amounts.length === 1 ? unread : (value !== want && oneDigitOff(value, want))) { value = want; if (l.amounts.length === 1) right = l.x1; }
      if (value === want) { qty = count; l.name = tidyName(l.name.replace(new RegExp('\\s' + count + '\\s?[x×@]?$', 'i'), '')) || l.name; }
    }
    if (l.amounts.length >= 2) {
      const unit = l.amounts[l.amounts.length - 2].cents;
      if (unit > 0 && value > unit) { const q = value / unit; if (Math.abs(q - Math.round(q)) < 0.006 && q <= 99) qty = Math.round(q); }
    }
    items.push({ name: l.name.slice(0, 60), qty: qty >= 1 ? qty : 1, total: value, i: i, right: right });
  });

  // Prices sit in one column. A "price" far from that column is something else (a phone number, a date).
  if (items.length >= 4) {
    const col = median(items.map(it => it.right)), width = Math.max.apply(null, merged.map(l => l.x1)) - Math.min.apply(null, merged.map(l => l.x0));
    if (width > 0) for (let k = items.length - 1; k >= 0; k--) if (Math.abs(items[k].right - col) > width * 0.2) items.splice(k, 1);
  }

  // Which extra lines are really added on top? Use the arithmetic: items + extras should equal the printed total.
  const sum = items.reduce((a, it) => a + it.total, 0);
  let keep = charges.filter(c => !items.length || c.i > items[0].i);
  if (total !== null && items.length >= 2) {
    // A "total" far from what the items come to is some other line (a category total, a misread). Prefer one that is close.
    const rough = sum + keep.reduce((a, c) => a + c.amount, 0), off = t => Math.abs(t - rough) / Math.max(rough, 1);
    if (total < rough * 0.6) { const closer = totals.map(t => t.cents).filter(t => off(t) <= 0.35).sort((a, b) => off(a) - off(b)); total = closer.length ? closer[0] : null; }
  }
  if (total !== null && items.length && keep.length) {
    const add = set => set.reduce((a, c) => a + c.amount, 0);
    const fits = (base, set) => Math.abs(base + add(set) - total) <= 2;
    const search = base => { let best = null;
      if (keep.length <= 10) for (let mask = (1 << keep.length) - 1; mask >= 0; mask--) { const set = keep.filter((c, k) => mask & (1 << k)); if (fits(base, set) && (!best || set.length > best.length)) best = set; }
      return best; };
    const best = fits(sum, keep) ? keep : (search(sum) || (subtotal !== null ? search(subtotal) : null));
    if (best) keep = best;
  }

  // A receipt says most things twice, so one misread number can be put right from the others.
  const extras = () => keep.reduce((a, c) => a + c.amount, 0);
  const paidAfter = from => { const paid = []; merged.forEach((l, i) => { if (i >= from && l.kind === 'pay' && l.amounts.length) paid.push(l.amounts[l.amounts.length - 1].cents); }); return paid; };
  if (total === null && items.length) {
    // 0. No readable total: the amount paid by card, or the cash handed over less the change, is the total.
    const paid = paidAfter(items[items.length - 1].i + 1).filter(v => v > 0), floorAt = sum + extras() - 2;
    const cashLess = []; paid.forEach(a => paid.forEach(b => { if (a > b && a - b >= floorAt) cashLess.push(a - b); }));
    const card = paid.filter(v => v >= floorAt && v <= (sum + extras()) * 1.4);
    if (paid.length === 1 && card.length === 1) total = card[0];
    else if (paid.length === 2 && cashLess.length === 1 && cashLess[0] <= (sum + extras()) * 1.4) total = cashLess[0];
    else if (card.length && card.every(v => v === card[0])) total = card[0];
  }
  if (total !== null && items.length) {
    // A charge line whose amount could not be read ("Tax 1n.02"): when it is the only gap, it is what is left over.
    const left = total - sum - extras(), last = items[items.length - 1].i;
    const blanks = merged.filter((l, i) => i > last && !l.amounts.length && !l.taken && ['tax', 'service', 'surcharge', 'tip', 'delivery'].indexOf(l.kind) >= 0);
    if (left > 2 && left <= sum * 0.35 && blanks.length === 1 && (subtotal === null || Math.abs(subtotal - sum) <= 2)) {
      const label = tidyName(blanks[0].raw.replace(/[\d.,]*[a-z]?[.,]\d{2}\b.*$/i, '').replace(/\s\S{0,2}$/, m => /\d/.test(m) ? '' : m)) || blanks[0].kind;
      keep.push({ label: label.slice(0, 40), amount: left, kind: blanks[0].kind, i: merged.indexOf(blanks[0]) });
    }
  }
  if (total !== null && items.length && Math.abs(sum + extras() - total) > 2) {
    // 1. An extra charge that states its own percentage ("Service charge 5%") must be that share of the food.
    const base = subtotal !== null && Math.abs(subtotal - sum) <= 2 ? subtotal : sum;
    for (let k = 0; k < keep.length; k++) {
      const c = keep[k], pc = /(\d{1,2}(?:[.,]\d{1,2})?)\s?%/.exec(c.label);
      if (!pc) continue;
      const exact = base * parseFloat(pc[1].replace(',', '.')) / 100, rest = sum + extras() - c.amount;
      const right = [Math.floor(exact), Math.round(exact), Math.ceil(exact)].map(v => c.amount < 0 ? -v : v).filter(v => v !== c.amount && Math.abs(rest + v - total) <= 2)[0];
      if (right !== undefined) { c.amount = right; break; }
    }
  }
  if (total !== null && items.length && Math.abs(sum + extras() - total) > 2) {
    // 2. The printed total itself, often in heavy type and misread: the amount paid, or the subtotal, says what it was.
    const worked = sum + extras(), paid = paidAfter(stop + 1);
    const paidIt = paid.some(v => v === worked) || paid.some(a => paid.some(b => a - b === worked));       // card for the amount, or cash less change
    if (paidIt || (subtotal !== null && Math.abs(subtotal - sum) <= 2 && oneDigitOff(worked, total))) total = worked;
  }

  const all = merged.map(l => l.lower).join(' \n ');
  const currency = /\brm ?\d|\bmyr\b/.test(all) ? 'MYR' : /\brp\.? ?\d|\bidr\b/.test(all) ? 'IDR' : /\bsgd\b|s\$ ?\d/.test(all) ? 'SGD' : /\bnzd\b|nz\$/.test(all) ? 'NZD' : /\busd\b|us\$/.test(all) ? 'USD' :
    /€ ?\d|\d ?€|\beur\b/.test(all) ? 'EUR' : /£ ?\d|\bgbp\b/.test(all) ? 'GBP' : /\baud\b|a\$/.test(all) ? 'AUD' : null;

  // The business name: the first proper line of words at the top, or lettering clearly bigger than the rest.
  let venue = null;
  const upto = firstPriced < 0 ? 6 : Math.min(Math.max(1, firstPriced), 8);
  const top = merged.slice(0, upto).filter(l => letterCount(l.raw) >= 3 && !/tax invoice|invoice|receipt|welcome|thank|www\.|\.com/.test(l.lower) && !isMeta(l.lower) && !l.heading);
  if (top.length) {
    const typical = median(merged.map(l => l.h).filter(Boolean)) || 0;
    const big = top.filter(l => typical && l.h >= typical * 1.35), plain = top.filter(l => !RX.address.test(l.lower));
    venue = tidyName((big[0] || plain[0] || top[0]).raw.replace(/\(?\b[\d-]{5,}\s?-?[a-z]?\)?$/i, '')).slice(0, 60) || null;
  }

  return {
    items: items.map(it => ({ name: it.name, qty: it.qty, total: it.total / 100 })),
    charges: keep.map(c => ({ label: c.label.charAt(0).toUpperCase() + c.label.slice(1), amount: c.amount / 100 })),
    total: total !== null && total >= 0 ? total / 100 : null,
    currency: currency, venue: venue,
    rows: merged.map(l => (l.taken ? '(' + l.kind + ')' : l.kind).padEnd(9) + '| ' + l.raw)
  };
}

/* Lines as the engine reports them -> rows as a person sees them. Two pieces of text the engine split apart
   (a name on the left, a price far to the right) become one row, even when the photo is a little crooked. */
function rowsFromLines(lines) {
  const usable = lines.filter(l => l && l.words && l.words.length);
  if (!usable.length) return [];
  const pageWidth = Math.max.apply(null, usable.map(l => l.x1)) - Math.min.apply(null, usable.map(l => l.x0)) || 1;
  const slopes = usable.filter(l => l.x1 - l.x0 > pageWidth * 0.25 && l.slope !== undefined && isFinite(l.slope)).map(l => l.slope);
  const slope = slopes.length >= 3 ? median(slopes) : 0;
  const h = median(usable.map(l => l.h).filter(Boolean)) || 20;
  const level = l => (l.y0 + l.y1) / 2 - slope * ((l.x0 + l.x1) / 2);
  const sorted = usable.map(l => Object.assign({ level: level(l) }, l)).sort((a, b) => a.level - b.level);
  const rows = [];
  sorted.forEach(l => {
    const row = rows[rows.length - 1];
    const apart = row && row.parts.every(p => l.x0 >= p.x1 - h * 0.3 || l.x1 <= p.x0 + h * 0.3);
    if (row && apart && Math.abs(l.level - row.level) < Math.max(h, l.h, row.h) * 0.45) { row.parts.push(l); row.level = (row.level * (row.parts.length - 1) + l.level) / row.parts.length; row.h = Math.max(row.h, l.h); }
    else rows.push({ parts: [l], level: l.level, h: l.h });
  });
  return rows.map(r => {
    const words = [].concat.apply([], r.parts.map(p => p.words)).sort((a, b) => a.x0 - b.x0);
    return { text: words.map(w => w.t).join(' '), words: words, x0: words[0].x0, x1: words[words.length - 1].x1, h: r.h, conf: median(words.map(w => w.c)) };
  });
}

/* ====================================================================== *
 *  PART 2.  Cleaning the photo and running the engine (browser only)
 * ====================================================================== */

const LIB = 'ocr/tess7';
const LONG_EDGE = 2200;      // the photo is redrawn so its long side is about this many pixels
const PAPER_WIDTH = 1250;    // ...or, when the receipt has been found in the photo, so the paper is about this wide
const FIRST_LAYOUT = 4, SECOND_LAYOUT = 6;   // the engine's page modes, tried in this order (see read)
let enginePromise = null, worker = null, workerPromise = null, workerRound = 0, progressTo = null, idleTimer = null;

function loadEngine() {
  if (root.Tesseract) return Promise.resolve(root.Tesseract);
  if (!enginePromise) enginePromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = LIB + '/tesseract.min.js';
    s.onload = () => root.Tesseract ? resolve(root.Tesseract) : reject(new Error('engine missing'));
    s.onerror = () => { enginePromise = null; s.remove(); reject(new Error('engine not loaded')); };
    document.head.appendChild(s);
  });
  return enginePromise;
}

function getWorker(options) {
  if (worker) return Promise.resolve(worker);
  if (!workerPromise) {
    const base = new URL(LIB, document.baseURI).href.replace(/\/$/, ''), mine = ++workerRound;
    workerPromise = loadEngine().then(T => T.createWorker('eng', 1, {
      workerPath: base + '/worker.min.js', corePath: base, langPath: base, workerBlobURL: false, gzip: true, cacheMethod: 'none',
      logger: m => { if (progressTo) progressTo(m); }
    })).then(w => {
      const stale = () => { if (mine === workerRound) return false; try { w.terminate(); } catch (e) { /* already gone */ } return true; };   // stopped while it was starting
      if (stale()) throw { code: 'cancelled' };
      return w.setParameters({ preserve_interword_spaces: '1', user_defined_dpi: '300' }).then(() => { if (stale()) throw { code: 'cancelled' }; worker = w; return w; });
    }).catch(e => { if (mine === workerRound) workerPromise = null; throw e; });
  }
  return workerPromise;
}
function stopWorker() {
  const w = worker; worker = null; workerPromise = null; workerRound++; clearTimeout(idleTimer);
  if (w) { try { w.terminate(); } catch (e) { /* already gone */ } }
}

function loadPicture(file) {
  const viaImg = () => new Promise((resolve, reject) => {     // an <img> turns a sideways phone photo the right way up
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve({ src: img, w: img.naturalWidth, h: img.naturalHeight }); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
    img.src = url;
  });
  return viaImg().catch(() => createImageBitmap(file).then(bmp => ({ src: bmp, w: bmp.width, h: bmp.height })));
}

/* ---- Looking at the photo before it is read ---- */

function grayOf(ctx, W, H) {
  const image = ctx.getImageData(0, 0, W, H), d = image.data, n = W * H, gray = new Uint8Array(n), tint = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) { const r = d[j], g = d[j + 1], b = d[j + 2];
    gray[i] = (r * 77 + g * 150 + b * 29) >> 8;
    const hi = r > g ? (r > b ? r : b) : (g > b ? g : b), lo = r < g ? (r < b ? r : b) : (g < b ? g : b);
    tint[i] = hi ? ((hi - lo) * 255 / hi) | 0 : 0; }                       // how far from grey: 0 for white, grey and black; high for wood, cloth, skin
  return { image: image, gray: gray, tint: tint };
}

/* The picture as a grid of small squares. For each square: its brightest pixel (top), its usual paper brightness (hi, the level
   four fifths of its pixels stay under), its middle (mid) and its dark end (lo, the level one tenth of its pixels stay under). */
function cellStats(gray, W, H, cell, tint) {
  const cw = Math.ceil(W / cell), ch = Math.ceil(H / cell), n = cw * ch, step = cell >= 20 ? 2 : 1;
  const top = new Float32Array(n), hi = new Float32Array(n), mid = new Float32Array(n), lo = new Float32Array(n), hue = new Float32Array(n), hist = new Uint16Array(64);
  for (let cy = 0; cy < ch; cy++) for (let cx = 0; cx < cw; cx++) {
    hist.fill(0);
    let count = 0, max = 0, colour = 0;
    const y1 = Math.min(H, (cy + 1) * cell), x1 = Math.min(W, (cx + 1) * cell);
    for (let y = cy * cell; y < y1; y += step) { const row = y * W; for (let x = cx * cell; x < x1; x += step) { const v = gray[row + x]; hist[v >> 2]++; count++; if (v > max) max = v; if (tint) colour += tint[row + x]; } }
    let acc = 0, p10 = -1, p50 = -1, p80 = 255;
    for (let b = 0; b < 64; b++) { acc += hist[b]; if (p10 < 0 && acc >= count * 0.1) p10 = b * 4 + 2; if (p50 < 0 && acc >= count * 0.5) p50 = b * 4 + 2; if (acc >= count * 0.8) { p80 = b * 4 + 2; break; } }
    const i = cy * cw + cx; top[i] = max; hi[i] = p80; mid[i] = p50 < 0 ? p80 : p50; lo[i] = p10 < 0 ? p80 : p10; hue[i] = count ? colour / count / 255 : 0;
  }
  return { cw: cw, ch: ch, top: top, hi: hi, mid: mid, lo: lo, hue: hue };
}

const edgeCells = (mask, cw, ch) => { const out = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { if (!mask[y * cw + x]) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const ny = y + dy, nx = x + dx; if (ny >= 0 && ny < ch && nx >= 0 && nx < cw && !mask[ny * cw + nx]) out[y * cw + x] = 1; } }
  return out; };

/* Which squares are the receipt? The paper is the brightest large patch of evenly lit squares that has print on it, together
   with any part of it lying under a shadow or beyond a dark band. Returns a grid of 1s (paper) and 0s, or null when nothing
   needs cutting away: the picture is all paper (more than `most` of it), or no paper stands out. */
function findPaper(st, most, notes) {
  const cw = st.cw, ch = st.ch, hi = st.hi, lo = st.lo, n = cw * ch;
  if (cw < 6 || ch < 6) return null;
  const bright = Float32Array.from(hi).sort()[Math.floor(n * 0.97)] || 1, floor = bright * 0.3;
  const even = new Uint8Array(n);        // a square that is part paper and part table (or mostly ink) belongs to no patch
  for (let i = 0; i < n; i++) even[i] = hi[i] >= floor && st.mid[i] >= 0.9 * hi[i] ? 1 : 0;
  const label = new Int32Array(n).fill(-1), stack = new Int32Array(n), patches = [];
  for (let s0 = 0; s0 < n; s0++) {
    if (label[s0] >= 0 || !even[s0]) continue;
    const id = patches.length, patch = { id: id, area: 0, sum: 0, hue: 0, x0: cw, x1: 0, y0: ch, y1: 0 };
    let sp = 0; stack[sp++] = s0; label[s0] = id;
    while (sp) {
      const c = stack[--sp], x = c % cw, y = (c - x) / cw;
      patch.area++; patch.sum += hi[c]; patch.hue += st.hue[c];
      if (x < patch.x0) patch.x0 = x; if (x > patch.x1) patch.x1 = x; if (y < patch.y0) patch.y0 = y; if (y > patch.y1) patch.y1 = y;
      const around = [x > 0 ? c - 1 : -1, x < cw - 1 ? c + 1 : -1, y > 0 ? c - cw : -1, y < ch - 1 ? c + cw : -1];
      for (let k = 0; k < 4; k++) { const nb = around[k];
        if (nb >= 0 && label[nb] < 0 && even[nb] && Math.min(hi[nb], hi[c]) >= 0.88 * Math.max(hi[nb], hi[c])) { label[nb] = id; stack[sp++] = nb; } }
    }
    patch.mean = patch.sum / patch.area; patch.hue /= patch.area;
    patches.push(patch);
  }
  // How much of a patch carries print: squares with a dark tail (thin dark strokes on an even, lighter ground).
  patches.forEach(p => { p.printed = 0; });
  for (let i = 0; i < n; i++) if (label[i] >= 0 && lo[i] < 0.62 * hi[i]) patches[label[i]].printed++;
  if (notes) notes.push(patches.filter(p => p.area >= n * 0.004).map(p => ({ id: p.id, share: +(p.area / n).toFixed(3), mean: Math.round(p.mean), hue: +p.hue.toFixed(3), printed: +(p.printed / p.area).toFixed(3), box: [p.x0, p.y0, p.x1, p.y1] })));

  // Paper has no holes and no dents: fill each row, then each column, from the first square of the patch to the last,
  // bridging rows that a dark band has split off.
  const fill = ids => {
    const picked = new Uint8Array(patches.length); ids.forEach(id => { picked[id] = 1; });
    const left = new Int32Array(ch).fill(-1), right = new Int32Array(ch).fill(-1);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { const l = label[y * cw + x]; if (l >= 0 && picked[l]) { if (left[y] < 0) left[y] = x; right[y] = x; } }
    let prev = -1;
    for (let y = 0; y < ch; y++) { if (left[y] < 0) continue;
      if (prev >= 0 && y - prev > 1) for (let g = prev + 1; g < y; g++) { const t = (g - prev) / (y - prev); left[g] = Math.round(left[prev] + (left[y] - left[prev]) * t); right[g] = Math.round(right[prev] + (right[y] - right[prev]) * t); }
      prev = y; }
    const mask = new Uint8Array(n);
    for (let y = 0; y < ch; y++) if (left[y] >= 0) for (let x = left[y]; x <= right[y]; x++) mask[y * cw + x] = 1;
    for (let x = 0; x < cw; x++) { let top = -1, bottom = -1;
      for (let y = 0; y < ch; y++) if (mask[y * cw + x]) { if (top < 0) top = y; bottom = y; }
      for (let y = top; top >= 0 && y <= bottom; y++) mask[y * cw + x] = 1; }
    let area = 0; for (let i = 0; i < n; i++) area += mask[i];
    return { mask: mask, area: area };
  };
  const near = (p, mask) => { let count = 0;          // how many squares of patch p lie within two squares of the mask
    for (let y = p.y0; y <= p.y1; y++) for (let x = p.x0; x <= p.x1; x++) { if (label[y * cw + x] !== p.id) continue;
      let hit = false; for (let dy = -2; dy <= 2 && !hit; dy++) for (let dx = -2; dx <= 2 && !hit; dx++) { const ny = y + dy, nx = x + dx; if (ny >= 0 && ny < ch && nx >= 0 && nx < cw && mask[ny * cw + nx]) hit = true; }
      if (hit) count++; }
    return count; };

  // How squarely a shape fills its own frame: 1 for an upright rectangle, less for a triangle or an L.
  const squareness = f => { let x0 = cw, x1 = -1, y0 = ch, y1 = -1;
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (f.mask[y * cw + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    return x1 < 0 ? 0 : f.area / ((x1 - x0 + 1) * (y1 - y0 + 1)); };

  const big = patches.filter(p => p.area >= n * 0.04).sort((a, b) => (Math.abs(a.mean - b.mean) <= 0.06 * Math.max(a.mean, b.mean)) ? b.area - a.area : b.mean - a.mean);
  for (let k = 0; k < big.length && k < 4; k++) {
    const main = big[k], ids = [main.id];
    let box = { x0: main.x0, x1: main.x1, y0: main.y0, y1: main.y1 }, f = fill(ids), square = squareness(f);
    const others = patches.filter(p => p.id !== main.id && p.area >= n * 0.004 && p.mean >= main.mean * 0.3).sort((a, b) => b.area - a.area);
    for (let round = 0; round < 3; round++) {
      let added = false;
      others.forEach(p => {
        if (ids.indexOf(p.id) >= 0) return;
        const overlap = Math.min(p.x1, box.x1) - Math.max(p.x0, box.x0) + 1, gap = Math.max(p.y0 - box.y1, box.y0 - p.y1);
        // the same paper past a dark band: as bright, as wide, and above or below
        const beyondBand = p.mean >= main.mean * 0.85 && overlap >= 0.7 * Math.max(p.x1 - p.x0 + 1, box.x1 - box.x0 + 1) && gap >= -1 && gap <= 4;
        // the same paper under a shadow: darker, but a fair-sized piece, printed about as densely, as colourless as the paper, and right beside it
        const inShadow = !beyondBand && p.area >= n * 0.025 && p.printed / p.area >= Math.max(0.02, 0.4 * main.printed / main.area) && Math.abs(p.hue - main.hue) <= 0.04 &&
          near(p, f.mask) >= Math.max(3, Math.sqrt(p.area) * 0.5);
        if (!beyondBand && !inShadow) return;
        // Paper is a rectangle. The piece must complete that rectangle, or carry it on at the same width (or height).
        const f2 = fill(ids.concat([p.id])), square2 = squareness(f2), slack = Math.max(3, 0.08 * (box.x1 - box.x0 + 1));
        const carriesOn = (Math.abs(p.x0 - box.x0) <= slack && Math.abs(p.x1 - box.x1) <= slack) || (Math.abs(p.y0 - box.y0) <= slack && Math.abs(p.y1 - box.y1) <= slack);
        if (square2 < 0.8 || !(square2 >= square + 0.02 || (square2 >= square - 0.02 && carriesOn))) return;
        ids.push(p.id); added = true; f = f2; square = square2;
        if (notes) notes.push((beyondBand ? 'band ' : 'shadow ') + p.id + ' squareness ' + square2.toFixed(2));
        box = { x0: Math.min(box.x0, p.x0), x1: Math.max(box.x1, p.x1), y0: Math.min(box.y0, p.y0), y1: Math.max(box.y1, p.y1) };
      });
      if (!added) break;
    }
    let printed = 0; for (let i = 0; i < n; i++) if (f.mask[i] && lo[i] < 0.62 * (label[i] >= 0 ? hi[i] : main.mean)) printed++;
    if (notes) notes.push('main ' + main.id + ' area ' + (f.area / n).toFixed(3) + ' printed ' + (printed / f.area).toFixed(3));
    if (printed < f.area * 0.03) continue;                                // a plate, a napkin, a blank sheet: no print on it
    if (f.area >= n * (most || 0.85)) return null;                        // the picture is (nearly) all paper
    const grown = new Uint8Array(n);                                      // one square more all round, so the paper's own edge is kept
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { if (!f.mask[y * cw + x]) continue;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const ny = y + dy, nx = x + dx; if (ny >= 0 && ny < ch && nx >= 0 && nx < cw) grown[ny * cw + nx] = 1; } }
    return grown;
  }
  return null;
}

/* How does the print lie? Tries small turns and keeps the one where the ink falls into the sharpest rows: that is how crooked
   the photo is (angle, in degrees; 0 when unsure). The same is measured for the picture turned a quarter turn (sideAngle), with
   a hint (sideways) that the receipt may have been photographed on its side: more empty space between "lines" that way round. */
function layOf(gray, W, H, st, cell, mask) {
  const cw = st.cw, hi = st.hi, edge = mask ? edgeCells(mask, cw, st.ch) : null;
  const level = median(Array.from(hi).filter((v, i) => (!mask || mask[i]) && i % 2 === 0)) || 255;
  const hist = new Uint32Array(101); let seen = 0;                       // how dark is the print, next to the paper around it?
  for (let y = 0; y < H; y += 2) { const cy = (y / cell) | 0, row = y * W;
    for (let x = 0; x < W; x += 2) { const c = cy * cw + ((x / cell) | 0);
      if (mask && (!mask[c] || edge[c])) continue;
      const r = gray[row + x] / Math.max(hi[c], level * 0.7, 1); hist[r >= 1 ? 100 : (r * 100) | 0]++; seen++; } }
  let ink = 0.15, acc = 0;
  for (let k = 0; k <= 100 && seen; k++) { acc += hist[k]; if (acc >= seen * 0.02) { ink = k / 100; break; } }
  const dark = Math.max(0.5, Math.min(0.85, ink + 0.5 * (0.93 - ink)));
  const xs = [], ys = [];
  for (let y = 0; y < H; y++) { const cy = (y / cell) | 0, row = y * W;
    for (let x = 0; x < W; x++) { const c = cy * cw + ((x / cell) | 0);
      if (mask && (!mask[c] || edge[c])) continue;
      if (gray[row + x] < dark * Math.max(hi[c], level * 0.7)) { xs.push(x); ys.push(y); } } }
  if (xs.length < 300) return { angle: 0, sideAngle: 0, sideways: false, blank: true };
  const stride = Math.max(1, Math.floor(xs.length / 50000));
  const probe = (px, py, w, h) => {
    const rows = new Uint32Array(h + 2 * w + 4);
    const score = deg => { const a = deg * Math.PI / 180, cs = Math.cos(a), sn = Math.sin(a); rows.fill(0);
      for (let i = 0; i < px.length; i += stride) rows[(py[i] * cs - px[i] * sn + w) | 0]++;
      let s = 0; for (let i = 0; i < rows.length; i++) s += rows[i] * rows[i]; return s; };
    const tried = []; let best = 0, top = -1;
    for (let d = -12; d <= 12.01; d += 0.5) { const s = score(d); tried.push(s); if (s > top) { top = s; best = d; } }
    const sure = top >= median(tried) * 1.25, centre = best;
    if (sure) for (let d = centre - 0.4; d <= centre + 0.41; d += 0.1) { const s = score(d); if (s > top) { top = s; best = d; } }
    // How far the ink is gathered into lines with gaps between them: 1 when it is spread evenly, more for rows of print.
    score(best);
    let first = -1, last = -1, count = 0, sumSq = 0;
    for (let i = 0; i < rows.length; i++) if (rows[i]) { if (first < 0) first = i; last = i; count += rows[i]; sumSq += rows[i] * rows[i]; }
    // ...and how much of the way down is empty space between lines.
    const span = last - first + 1, thin = count / Math.max(1, span) * 0.15; let gaps = 0;
    for (let i = first; i <= last && first >= 0; i++) if (rows[i] < thin) gaps++;
    return { angle: sure && Math.abs(best) >= 0.25 ? Math.round(best * 10) / 10 : 0, lines: count ? sumSq * span / (count * count) : 0, gaps: first < 0 ? 0 : gaps / span, sure: sure };
  };
  const upright = probe(xs, ys, W, H);
  const tx = ys.map(y => H - 1 - y), turned = probe(tx, xs, H, W);        // the same ink with the picture turned a quarter turn clockwise
  return { angle: upright.angle, sideAngle: turned.angle, sideways: turned.gaps - upright.gaps > 0.1 };
}

/* The outer ring of paper squares (ring), and that ring together with the one inside it (edge). */
function edgeZone(mask, cw, ch) {
  const ring = edgeCells(mask, cw, ch), edge = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { if (!mask[y * cw + x]) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const ny = y + dy, nx = x + dx; if (ny >= 0 && ny < ch && nx >= 0 && nx < cw && ring[ny * cw + nx]) edge[y * cw + x] = 1; } }
  return { ring: ring, edge: edge };
}

/* Rubs out the bits of table left along the edge of the paper: anything dark there that is joined to the outside. */
function clearEdge(d, W, H, cell, cw, ch, mask, zone) {
  const ring = zone.ring, edge = zone.edge;
  let room = 0; for (let i = 0; i < edge.length; i++) if (edge[i]) room++;
  if (!room) return;
  const stack = new Int32Array(room * cell * cell + 16); let sp = 0;
  const cellAt = (x, y) => ((y / cell) | 0) * cw + ((x / cell) | 0);
  const push = (x, y) => { const p = y * W + x; if (d[p * 4] < 250) { d[p * 4] = d[p * 4 + 1] = d[p * 4 + 2] = 255; if (sp < stack.length) stack[sp++] = p; } };
  for (let cy = 0; cy < ch; cy++) for (let cx = 0; cx < cw; cx++) {
    if (!ring[cy * cw + cx]) continue;
    const x0 = cx * cell, y0 = cy * cell, x1 = Math.min(W, x0 + cell) - 1, y1 = Math.min(H, y0 + cell) - 1;
    if (cy > 0 && !mask[(cy - 1) * cw + cx]) for (let x = x0; x <= x1; x++) push(x, y0);
    if (cy < ch - 1 && !mask[(cy + 1) * cw + cx]) for (let x = x0; x <= x1; x++) push(x, y1);
    if (cx > 0 && !mask[cy * cw + cx - 1]) for (let y = y0; y <= y1; y++) push(x0, y);
    if (cx < cw - 1 && !mask[cy * cw + cx + 1]) for (let y = y0; y <= y1; y++) push(x1, y);
  }
  while (sp) {
    const p = stack[--sp], x = p % W, y = (p - x) / W;
    if (x > 0 && edge[cellAt(x - 1, y)]) push(x - 1, y);
    if (x < W - 1 && edge[cellAt(x + 1, y)]) push(x + 1, y);
    if (y > 0 && edge[cellAt(x, y - 1)]) push(x, y - 1);
    if (y < H - 1 && edge[cellAt(x, y + 1)]) push(x, y + 1);
  }
}

/* The brightness of the bare paper at every spot, at half size. Print (dark marks only a few pixels thick) is painted over
   with the paper around it, while shadows and uneven light stay exactly where they are, however sharp their edges. */
function paperLevels(gray, W, H, reach) {
  const w = (W + 1) >> 1, h = (H + 1) >> 1;
  let a = new Uint8Array(w * h), b = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) { const r0 = Math.min(H - 1, y * 2) * W, r1 = Math.min(H - 1, y * 2 + 1) * W;
    for (let x = 0; x < w; x++) { const x0 = Math.min(W - 1, x * 2), x1 = Math.min(W - 1, x * 2 + 1);
      let v = gray[r0 + x0]; if (gray[r0 + x1] > v) v = gray[r0 + x1]; if (gray[r1 + x0] > v) v = gray[r1 + x0]; if (gray[r1 + x1] > v) v = gray[r1 + x1];
      a[y * w + x] = v; } }
  const sweep = (src, dst, across, brightest) => {
    const lines = across ? h : w, len = across ? w : h, stride = across ? 1 : w;
    for (let l = 0; l < lines; l++) { const base = across ? l * w : l;
      for (let i = 0; i < len; i++) { const from = Math.max(0, i - reach), to = Math.min(len - 1, i + reach);
        let v = src[base + from * stride];
        if (brightest) { for (let k = from + 1; k <= to; k++) { const q = src[base + k * stride]; if (q > v) v = q; } }
        else { for (let k = from + 1; k <= to; k++) { const q = src[base + k * stride]; if (q < v) v = q; } }
        dst[base + i * stride] = v; } }
  };
  sweep(a, b, true, true); sweep(b, a, false, true);        // spread the bright paper over the print...
  sweep(a, b, true, false); sweep(b, a, false, false);      // ...then pull it back, so the edge of a shadow stays where it was
  const soften = (src, dst, across) => { const lines = across ? h : w, len = across ? w : h, stride = across ? 1 : w, r = 2;
    for (let l = 0; l < lines; l++) { const base = across ? l * w : l; let sum = 0, count = 0;
      for (let k = 0; k <= Math.min(len - 1, r); k++) { sum += src[base + k * stride]; count++; }
      for (let i = 0; i < len; i++) { dst[base + i * stride] = (sum / count + 0.5) | 0;
        const add = i + r + 1, drop = i - r; if (add < len) { sum += src[base + add * stride]; count++; } if (drop >= 0) { sum -= src[base + drop * stride]; count--; } } } };
  soften(a, b, true); soften(b, a, false);
  return { w: w, h: h, data: a };
}

/* Redraws the photo for reading: finds the receipt, turns it straight, cuts away the table, evens out shadows and lighting,
   and leaves clean black print on white. */
function prepare(pic, options) {
  options = options || {};
  const info = { paper: false, angle: 0, turn: 0 };
  let paper = null, paperCell = 0, angle = 0, turn = 0;

  // 1. A small copy of the photo: where is the paper, and how crooked is the print?
  const given = typeof options.turn === 'number';                         // the caller already knows which way up the print is
  if (given) { turn = options.turn; angle = options.angle || 0; }
  if (options.flatten !== false && (options.findPaper !== false || (options.deskew !== false && !given))) {
    const ka = Math.min(1, 1000 / Math.max(pic.w, pic.h)), aw = Math.max(8, Math.round(pic.w * ka)), ah = Math.max(8, Math.round(pic.h * ka));
    const small = document.createElement('canvas'); small.width = aw; small.height = ah;
    const sctx = small.getContext('2d', { willReadFrequently: true });
    sctx.fillStyle = '#fff'; sctx.fillRect(0, 0, aw, ah);
    sctx.imageSmoothingEnabled = true; sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(pic.src, 0, 0, aw, ah);
    const got0 = grayOf(sctx, aw, ah), g = got0.gray, cell = Math.max(6, Math.round(Math.min(aw, ah) / 64)), st = cellStats(g, aw, ah, cell, got0.tint);
    if (options.debug) info.notes = [];
    if (options.findPaper !== false) paper = findPaper(st, 0.85, info.notes);
    if (options.deskew !== false && !given) { const lay = layOf(g, aw, ah, st, cell, paper); angle = lay.angle; info.sideAngle = lay.sideAngle; info.sideways = lay.sideways; info.blank = !!lay.blank; }
    if (paper) { paper = { mask: paper, cw: st.cw, ch: st.ch }; paperCell = cell / ka; }
    small.width = small.height = 1;
  }

  // 2. The part of the photo to keep, turned straight, at a size that suits the print.
  const rad = (angle - turn) * Math.PI / 180, cs = Math.cos(rad), sn = Math.sin(rad);
  let cx = pic.w / 2, cy = pic.h / 2, pw, ph, k;
  if (paper) {
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let y = 0; y < paper.ch; y++) for (let x = 0; x < paper.cw; x++) {
      if (!paper.mask[y * paper.cw + x]) continue;
      for (let c = 0; c < 4; c++) {
        const px = Math.min(pic.w, (x + (c & 1)) * paperCell) - cx, py = Math.min(pic.h, (y + (c >> 1)) * paperCell) - cy;
        const u = px * cs + py * sn, v = -px * sn + py * cs;
        if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
      }
    }
    const margin = Math.max(pic.w, pic.h) * 0.012 + paperCell;
    u0 -= margin; u1 += margin; v0 -= margin; v1 += margin;
    pw = u1 - u0; ph = v1 - v0;
    const uc = (u0 + u1) / 2, vc = (v0 + v1) / 2;
    cx += uc * cs - vc * sn; cy += uc * sn + vc * cs;
    k = ph > pw * 1.15 ? Math.min((options.paperWidth || PAPER_WIDTH) / pw, 3600 / ph) : (options.longEdge || LONG_EDGE) / Math.max(pw, ph);
  } else {
    pw = pic.w * Math.abs(cs) + pic.h * Math.abs(sn); ph = pic.w * Math.abs(sn) + pic.h * Math.abs(cs);
    k = (options.longEdge || LONG_EDGE) / Math.max(pw, ph);
  }
  k = Math.max(0.1, Math.min(options.maxUpscale || 2, k));
  const W = Math.max(8, Math.round(pw * k)), H = Math.max(8, Math.round(ph * k));
  const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = paper ? '#000' : '#fff'; ctx.fillRect(0, 0, W, H);       // beyond the photo's own edge: counts as table when a receipt was found
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.save(); ctx.translate(W / 2, H / 2); ctx.scale(k, k); ctx.rotate(-rad); ctx.translate(-cx, -cy);
  ctx.drawImage(pic.src, 0, 0, pic.w, pic.h);
  ctx.restore();
  info.angle = angle; info.turn = turn; info.scale = Math.round(k * 1000) / 1000; info.paper = !!paper;
  canvas.info = info;
  if (options.flatten === false) return canvas;

  // 3. Clean black on white.
  const got = grayOf(ctx, W, H), image = got.image, gray = got.gray, d = image.data;
  const cell = Math.max(10, Math.round(Math.min(W, H) / 48)), st = cellStats(gray, W, H, cell, got.tint), cw = st.cw, ch = st.ch;
  if (info.notes) info.notes.push('second look');
  const mask = paper ? findPaper(st, 0.985, info.notes) : null;
  info.cut = !!mask;

  // Along the paper's edge the table has to come out dark so that it can be rubbed out. There, the paper's level is taken
  // from the squares of paper nearby: the brightest pixel in each, spread out and smoothed.
  const zone = mask ? edgeZone(mask, cw, ch) : null;
  let near = null;
  if (mask) {
    near = new Float32Array(cw * ch);
    for (let i = 0; i < near.length; i++) near[i] = mask[i] && !zone.ring[i] ? st.top[i] : -1;
    const pass = (src, fn, lend) => { const out = new Float32Array(cw * ch);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { const vals = [];
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const ny = y + dy, nx = x + dx; if (ny >= 0 && ny < ch && nx >= 0 && nx < cw && src[ny * cw + nx] >= 0) vals.push(src[ny * cw + nx]); }
        out[y * cw + x] = (src[y * cw + x] < 0 && !lend) || !vals.length ? -1 : fn(vals); }
      return out; };
    const mean = v => v.reduce((a, b) => a + b, 0) / v.length, most = v => Math.max.apply(null, v);
    near = pass(pass(pass(near, most), mean), mean);
    near = pass(pass(pass(near, mean, true), mean, true), mean, true);       // lend the paper's level to the squares at and beyond its edge
  }

  // Everywhere else: the paper's own brightness at that very spot.
  const lv = paperLevels(gray, W, H, Math.max(4, Math.round(Math.min(W, H) / 220)));
  const levels = []; for (let i = 0; i < lv.data.length; i += 7) levels.push(lv.data[i]);
  levels.sort((a, b) => a - b);
  const paperLevel = levels[Math.floor(levels.length * 0.75)] || 255, floor = paperLevel * 0.3;      // far darker than paper: not paper
  const levelAt = (x, y, c) => { let b = lv.data[(y >> 1) * lv.w + (x >> 1)]; if (zone && zone.edge[c] && near[c] > b) b = near[c]; return b; };

  // How dark is the print? Faded receipts are given back their contrast.
  const hist = new Uint32Array(101); let seen = 0;
  for (let y = 1; y < H; y += 3) { const row = ((y / cell) | 0) * cw;
    for (let x = 1; x < W; x += 3) { const c = row + ((x / cell) | 0);
      if (mask && (!mask[c] || zone.edge[c])) continue;
      const b = levelAt(x, y, c); if (b <= floor) continue;
      const r = gray[y * W + x] / b; hist[r >= 1 ? 100 : (r * 100) | 0]++; seen++; } }
  let ink = 0.15;
  if (seen > 500) { let acc = 0; for (let k = 0; k <= 100; k++) { acc += hist[k]; if (acc >= seen * 0.01) { ink = k / 100; break; } } }
  ink = Math.max(0.05, Math.min(0.75, ink));
  const black = Math.max(0.42, ink + 0.3 * (0.93 - ink)), span = 0.93 - black;
  info.ink = ink;

  for (let y = 0; y < H; y++) {
    const row = ((y / cell) | 0) * cw;
    for (let x = 0; x < W; x++) {
      const i = y * W + x, j = i * 4, c = row + ((x / cell) | 0);
      let v = 255;
      if (!mask || mask[c]) {
        const b = levelAt(x, y, c);
        if (b > floor) { const ratio = gray[i] / b; v = ratio >= 0.93 ? 255 : ratio <= black ? 0 : Math.round((ratio - black) / span * 255); }
      }
      d[j] = d[j + 1] = d[j + 2] = v; d[j + 3] = 255;
    }
  }
  if (mask) clearEdge(d, W, H, cell, cw, ch, mask, zone);
  ctx.putImageData(image, 0, 0);
  return canvas;
}

/* The cleaned picture as the bytes of a plain grey image file (PGM), which the engine opens directly. */
function greyFile(canvas) {
  const W = canvas.width, H = canvas.height, d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const head = 'P5\n' + W + ' ' + H + '\n255\n', out = new Uint8Array(head.length + W * H);
  for (let i = 0; i < head.length; i++) out[i] = head.charCodeAt(i);
  for (let i = 0, j = 0, k = head.length; i < W * H; i++, j += 4, k++) out[k] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
  return out;
}

function linesFromBlocks(blocks) {
  const lines = [];
  (blocks || []).forEach(b => (b.paragraphs || []).forEach(p => (p.lines || []).forEach(l => {
    const words = (l.words || []).filter(w => w.text && w.text.trim() && w.confidence > 5).map(w => ({ t: w.text.trim(), x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1, c: w.confidence }));
    if (!words.length) return;
    const bl = l.baseline || {}, run = (bl.x1 - bl.x0) || 0;
    lines.push({ words: words, x0: Math.min.apply(null, words.map(w => w.x0)), x1: Math.max.apply(null, words.map(w => w.x1)), y0: l.bbox.y0, y1: l.bbox.y1,
      h: median(words.map(w => w.y1 - w.y0)), slope: run > 40 ? (bl.y1 - bl.y0) / run : undefined });
  })));
  return lines;
}

/* How far a reading can be trusted, from its own arithmetic: do the lines add up to the printed total? */
function soundness(data) {
  if (!data) return -1;
  const cents = x => Math.round(x * 100);
  const sum = cents(data.items.reduce((a, i) => a + i.total, 0) + data.charges.reduce((a, c) => a + c.amount, 0));
  const addsUp = data.total !== null && data.items.length > 0 && Math.abs(sum - cents(data.total)) <= 2;
  return (addsUp ? 1000 : 0) + (data.total !== null ? 100 : 0) + data.items.length * 3 + data.charges.length;
}

/* One pass of the engine over the cleaned picture. `layout` is the engine's page mode: 4 reads the picture as one column of
   text of mixed sizes, 6 as one even block of lines. */
function readOnce(w, canvas, layout) {
  const stopped = () => w !== worker;                    // the engine was shut down (Stop, or a time-out) while this was waiting its turn
  if (stopped()) return Promise.reject({ code: 'cancelled' });
  const file = canvas.file || (canvas.file = greyFile(canvas));       // made once per picture; bytes, so the engine has nothing to wait for
  return w.setParameters({ tessedit_pageseg_mode: String(layout) })
    .then(() => { if (stopped()) throw { code: 'cancelled' }; return w.recognize(file, {}, { text: false, blocks: true }); })
    .then(result => {
      const rows = rowsFromLines(linesFromBlocks(result.data.blocks)), data = parseRows(rows);
      data.confidence = Math.round(median(rows.map(r => r.conf).filter(c => c >= 0)) || 0);
      data.words = 0; data.sure = 0;         // how many words there are, and how many are plain words the engine is sure of
      rows.forEach(r => r.words.forEach(word => { data.words++; if (word.c >= 80 && /^[A-Za-z]{3,}$/.test(word.t)) data.sure++; }));
      data.rawRows = rows;
      return data;
    });
}
/* Could the engine actually read it? Print that is upside down or sideways comes back as a jumble it is not sure of. */
const legible = data => !!data && data.confidence >= 65 && data.sure >= Math.max(4, data.words * 0.12);

/* Reads one photo. Rejects with { code } using the same short codes the page already understands.
   At most three full passes of the engine are made, and only the first when all goes well:
   - a reading that is a jumble is tried again with the photo turned (upside down, or on its side), once quick looks at
     small copies have shown which way up it reads;
   - a reading that does not add up to its printed total is tried again in the engine's other page mode;
   - a reading with no total at all, from a photo that had the table cut away, is tried again on the whole photo. */
function read(file, options) {
  options = options || {};
  const signal = options.signal, say = options.onProgress || function () {};
  const first = options.psm || FIRST_LAYOUT, second = options.psm2 === undefined ? SECOND_LAYOUT : options.psm2, limit = options.passes || 3;
  clearTimeout(idleTimer);
  return new Promise((resolve, reject) => {
    let finished = false, pass = 1;
    const fail = code => { if (finished) return; finished = true; progressTo = null; cleanup(); reject({ code: code }); };
    const onAbort = () => { stopWorker(); fail('cancelled'); };
    const timer = setTimeout(() => { stopWorker(); fail('timeout'); }, options.timeoutMs || 150000);
    const cleanup = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
    if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener('abort', onAbort); }

    say({ stage: 'photo', progress: 0 });
    let canvas = null, engine = null, picture = null;
    const looks = [];
    const again = () => { pass++; say({ stage: 'checking', progress: 0 }); };
    const done = c => { if (c) { c.file = null; c.width = c.height = 1; } };  // hand a picture's memory back
    loadPicture(file).then(pic => { picture = pic; canvas = prepare(pic, options); }, () => { throw { code: 'image_rejected' }; })
      .then(() => {
        say({ stage: 'engine', progress: 0 });
        progressTo = m => { if (finished) return; if (m.status === 'recognizing text') say({ stage: pass === 1 ? 'reading' : 'checking', progress: m.progress || 0 }); else say({ stage: 'engine', progress: m.progress || 0 }); };
        return getWorker(options).catch(e => { throw (e && e.code === 'cancelled') ? e : { code: (typeof navigator !== 'undefined' && navigator.onLine === false) ? 'offline' : 'reader_failed' }; });
      })
      .then(w => { if (finished) throw { code: 'cancelled' }; engine = w; return readOnce(w, canvas, first); })
      .then(one => {
        // A jumble, though there is plenty of print? The photo may have been taken upside down or sideways. Each other way up
        // is tried quickly on a small copy; the first that reads properly is then read in full.
        if (finished || legible(one) || canvas.info.blank || options.turns === false || pass >= limit) return one;
        const info = canvas.info, ways = info.sideways ? [90, 270, 180] : [180, 90, 270];
        const lie = extra => ({ turn: extra, angle: extra === 180 ? info.angle : (info.sideAngle || 0) });
        let found = null, chain = Promise.resolve();
        again();
        one.looks = looks;
        ways.forEach(extra => { chain = chain.then(() => {
          if (finished || found !== null) return;
          const small = prepare(picture, Object.assign({}, options, lie(extra), { paperWidth: 760, longEdge: 1320 }));
          return readOnce(engine, small, first).then(data => { done(small); looks.push({ turn: extra, size: small.info.scale, confidence: data.confidence, sure: data.sure, words: data.words }); if (legible(data)) found = extra; }, () => done(small));
        }); });
        return chain.then(() => {
          if (finished || found === null) return one;
          const turned = prepare(picture, Object.assign({}, options, lie(found)));
          return readOnce(engine, turned, first).then(data => { if (legible(data) || data.sure > one.sure) { done(canvas); canvas = turned; return data; } done(turned); return one; }, () => { done(turned); return one; });
        });
      })
      .then(best => {
        // Readable, but the lines do not add up to the printed total: the engine's other page mode may do better.
        if (finished || !legible(best) || !second || second === first || soundness(best) >= 1000 || pass >= limit) return best;
        again();
        return readOnce(engine, canvas, second).then(two => soundness(two) > soundness(best) ? two : best, () => best);
      })
      .then(best => {
        // Still no total, on a picture that had the table cut away? The cut may have taken part of the receipt: read the whole photo.
        if (finished || options.psm2 === 0 || !canvas.info.paper || (best.total !== null && best.items.length >= 2) || pass >= limit) return best;
        again();
        const whole = prepare(picture, Object.assign({}, options, { findPaper: false, turn: canvas.info.turn, angle: canvas.info.angle }));
        return readOnce(engine, whole, first).then(three => { done(whole); return soundness(three) > soundness(best) ? three : best; }, () => { done(whole); return best; });
      })
      .then(data => {
        if (finished) return;
        // Plenty of print, but none of it read with any certainty (blurred, crumpled, faded, or not in Latin letters):
        // say so, and do not fill the bill with guesses.
        if (data.words >= 8 && soundness(data) < 1000 && (data.confidence < 60 || data.sure < Math.max(3, data.words * 0.08)) && !options.debug) { done(canvas); return fail('unclear'); }
        data.photo = canvas.info || null; data.passes = pass; data.looks = looks;
        if (!options.debug) { delete data.rows; delete data.rawRows; delete data.photo; delete data.passes; delete data.words; delete data.sure; delete data.looks; }
        done(canvas);
        finished = true; progressTo = null; cleanup();
        idleTimer = setTimeout(stopWorker, 180000);          // free the phone's memory when scanning has stopped for a while
        resolve(data);
      })
      .catch(e => fail((e && e.code) || 'reader_failed'));
  });
}

const api = { read: read, parseRows: parseRows, rowsFromLines: rowsFromLines, amountsIn: amountsIn, soundness: soundness, stop: stopWorker, _prepare: prepare, _loadPicture: loadPicture };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
root.SplitzoScan = api;
})(typeof self !== 'undefined' ? self : this);
