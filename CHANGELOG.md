# Changelog

What changed in the app, newest first, so a change can be traced back to the day,
the commit and the files. Every push to `main` deploys to production (Fly), so
each entry here is something staff may have noticed.

**How to trace a change:** find it below, then `git show <hash>` for the exact
diff, or `git log --oneline -- <file>` for everything that ever touched a file.
Add an entry here with every push: date, what changed in plain words, the files,
and anything that touches the database.

---

## 2026-12-19 - Cup Printing: lid split, Blue/Orange Double Wall, clearer pricing

Files: `app.py`, `static/script.js`, `templates/index.html`

**Lid split on an order line**
- A cup line can send part of its cups out with one lid and part with another
  (150 strawless + 100 dome), and the lids may cover **fewer cups than the line**
  (200 lids on 250 cups - the rest go out with no lid, e.g. dine-in).
  Lids can never add up to more than the cups on the line.
- Order form: "Split lids, or fewer lids than cups" under the lid dropdown; a note
  shows "200 lids - 50 cups without a lid" and turns red if it is over.
- Pricing: the print price still comes from the whole line's quantity (one print
  run); each lid is priced for its own share; cups with no lid pay the print
  price only. The stored unit price is the average per cup, so every total that
  multiplies quantity by price stays right (rounded to the cent per cup).
- Cup Prints and the Status board show each lid with its share
  ("95 Strawless x200", "No lid x50"). A quote gets one row per lid plus a no-lid
  row, all at the print tier of the whole run.
- A line that already has a split cannot have its quantity or lid changed from
  the quick editors - use Edit on the order. Dashboard lid stats count only the
  first lid of a split line.
- **Database:** new table `print_order_item_lids` (item_id, lid_product_id,
  quantity), created by `init_db()` with `CREATE TABLE IF NOT EXISTS`. Only lines
  with a real split have rows; ordinary single-lid lines are unchanged.

**Double Wall colours and pricing**
- New Double Wall colour: **Orange**.
- Blue and Orange Double Wall are priced from the "Double Wall BLUE" price-list
  rows of the same size (the 8oz has no BLUE row and keeps its own price). Changing
  a line's colour only reprices it when that switches the price source, so a
  hand-set price survives a note edit. Existing orders keep the price they were
  taken at.
- "Double Wall BLUE" is no longer a cup in the New/Edit order dropdown; staff pick
  Double Wall and then the colour. Old lines already on that cup still show it.
- Quotes: a Double Wall line with a Blue/Orange colour is priced from the BLUE rows
  and labelled with its colour.

**Cup Pricing page**
- Lids are grouped under headers: **Hard lids** and **Plastic lids** (Double Wall
  lists hard lids first, every other cup lists plastic first). Hard lids always
  show in full, black included; black *plastic* lids only show on black cups.
- Double Wall BLUE is folded into the Double Wall tab: one **Blue & Orange** card
  (with colour dots) under the regular Double Wall prices. Edit prices shows a
  "Double Wall - Blue & Orange" block so those prices can still be changed.

**Ink colour chips**
- Blended ink names now show a blended colour ("yellow orange", "red - orange",
  "light green", "dark blue"); a name with no recognisable colour stays grey.
  Added royal blue, sky/light blue, purple, maroon, turquoise, beige, cream, peach,
  coral, tan and magenta.

---

## 2026-12-18 - `e13cde5` Cup Prints: read-only rows, Placed by required

Files: `app.py`, `static/script.js`, `templates/index.html`
- Cup Prints table lines are read-only (cup, colour, lid, quantity, ink, new-logo
  flag, remarks); changes go through the **Edit** button. The Status dropdown stays
  live (day-to-day workflow).
- **Placed by is required** on new orders (drafts too) and on any order that already
  names someone. Old finished orders with no name can still be edited without one.
- New order form: the free-text cup colour is hidden for cups other than Double Wall.

## Earlier history (from git, one line each)

| Date | Commit | Change |
|---|---|---|
| 2026-12-09 | `89ffcca` | Suppliers: contact person and number; Operating Expense: 30 per page with a shared pager |
| 2026-12-09 | `f06528a` | Operations Purchase Order: 20 per page, this month's transaction beside the totals, View year popup |
| 2026-12-02 | `031a39f` | "Gets 13th month pay" is superuser-only on the employee card |
| 2026-12-02 | `27ac9ef` | Payroll: read-only table with per-employee edit popup, peso formatting, Overtime popup, own Save for cup counts, Payroll Credited closes the cutoff |
| 2026-12-02 | `a11d8f2` | Holidays: a holiday not worked is no work, no pay (setting, off by default) |
| 2026-12-02 | `9294186` | Payroll: one Cup bonus settings popup, James and Chris off cup bonus, 13th month column on the Dec 10 payroll |
| 2026-11-26 | `34548e5` | Activity and Admin (renamed Users) tabs moved into the Admin app, superuser only |
| 2026-11-26 | `f167700` | Quick add: one + in the navbar for every new order, quote, client, product, expense, PO, note, supplier and employee |
| 2026-11-19 | `fadf44b` | Cup Pricing: centered layout, smaller text, Order fees popup, New quote button |
| 2026-11-19 | `07b5e17` | Cup Printing: order quotes and receipts, tabbed price lookup, client discounts, no payment tracking |
| 2026-11-18 | `56d9586` | Products: Catalog settings moved to its own tab |
| 2026-11-18 | `083448c` | Catalog: desktop layout |
| 2026-11-18 | `89694f8` | Fix Fly build (libatomic1 for Playwright); searchable product picker |
| 2026-11-18 | `d5bb909` | Products module and phone-first public catalog |
| 2026-11-11 | `cde1313` | Cup Prints: filters, page numbers, cups-to-be-printed total |
| 2026-11-11 | `2b09625` | Cup Printing orders: Placed by (who took the order) |
| 2026-11-10 | `a171280` | Start dates in the schedule, StoreHub daily export, 13th month pay history, employee tabs |
| 2026-11-10 | `be463bc` | Add employee: nickname, names, employment choice, required start date |
| 2026-11-10 | `c5426e0` | Holiday pay, holiday crew, purple holiday rows, editable nicknames |
| 2026-10-31 | `1b63842` | StoreHub imports accept the ISO date format |
| 2026-10-27 | `6438bf6` | Installable app (PWA) |
| 2026-10-26 | `9a2bdaa` | Cup Printing dashboard tab |
| 2026-10-24 | `3ddd577` | Payroll: Cup Bonus page with flags for unusual rates |
| 2026-10-24 | `34e8844` | Payroll: per-shift cup bonus with named operators, per-operator rates |

For anything older, `git log --oneline`.
