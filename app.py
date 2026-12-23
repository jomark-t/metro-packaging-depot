"""
Staff Scheduler - a small local web app that auto-generates a monthly
duty schedule for a 6-person retail/café team and stores it in Postgres.

Run with:  python app.py
Then open: http://127.0.0.1:5000
"""

import calendar
import csv
import io
import json
import os
import re
import secrets
from datetime import date, datetime, timedelta
from difflib import SequenceMatcher
from functools import wraps

import psycopg2
from dotenv import load_dotenv
from flask import Flask, g, jsonify, redirect, render_template, request, send_from_directory, session, url_for
from psycopg2.extras import Json, RealDictCursor
from werkzeug.security import check_password_hash, generate_password_hash

load_dotenv()

DATABASE_URL = os.environ.get("DATABASE_URL")
if not DATABASE_URL:
    raise RuntimeError(
        "DATABASE_URL is not set. Copy .env.example to .env and fill in your "
        "Postgres connection string (see README's Deploying section)."
    )
BUSINESS_NAME = "Metro Packaging Depot"
UPLOAD_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static", "uploads")
ALLOWED_PHOTO_EXTENSIONS = {"png", "jpg", "jpeg", "webp"}
os.makedirs(UPLOAD_DIR, exist_ok=True)

SECRET_KEY = os.environ.get("SECRET_KEY")
if not SECRET_KEY:
    raise RuntimeError(
        "SECRET_KEY is not set. Add one to .env (a long random string - "
        "python -c \"import secrets; print(secrets.token_hex(32))\") and as a Fly secret."
    )

# Login lockout: how many wrong PINs before an account is locked, and for
# how long - basic brute-force protection since PINs are short.
LOGIN_MAX_ATTEMPTS = 5
LOGIN_LOCKOUT_MINUTES = 15

# The session cookie is a browser-session cookie - gone when the browser
# closes, never written to disk. There is deliberately no idle timeout on
# top of that: the shop floor machine is used in long stretches and being
# thrown back to the PIN mid-task was costing more than it protected.

app = Flask(__name__)
app.secret_key = SECRET_KEY
app.config["MAX_CONTENT_LENGTH"] = 5 * 1024 * 1024  # 5MB upload cap
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
app.config["SESSION_COOKIE_SECURE"] = not app.debug  # HTTPS-only in production (Fly), plain HTTP ok for local dev


@app.after_request
def add_no_store_headers(response):
    """Never let a logged-in page sit in the browser (or an intermediate)
    cache - without this the back button after logging out happily
    re-renders the schedule from cache, PIN or no PIN."""
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    return response

# ---------------------------------------------------------------------------
# Staff roster & business rules (edit here if your team or rules change)
# ---------------------------------------------------------------------------
STAFF = [
    {"name": "Clare", "full_name": "Clare Paulite", "role": "Branch Manager", "category": "manager", "employment": "Permanent", "target": None, "daily_rate": None, "monthly_salary": 18000, "pto_entitlement": 10},
    {"name": "Jem", "full_name": "Jeremy Padayao", "role": "Sales Staff", "category": "sales", "employment": "Permanent", "target": 21, "daily_rate": 460, "pto_entitlement": 5},
    {"name": "Von", "full_name": "Yvony Nantes", "role": "Sales Staff", "category": "sales", "employment": "Permanent", "target": 21, "daily_rate": 460, "pto_entitlement": 5},
    {"name": "Jha", "full_name": "Jhannelha Opena", "role": "Sales Staff", "category": "sales_pt", "employment": "Part-time", "target": None, "daily_rate": 460, "pto_entitlement": 5},
    {"name": "Macky", "full_name": "Mark Jay Siruma", "role": "Machine Operator", "category": "machine", "employment": "Permanent", "target": None, "daily_rate": 400, "pto_entitlement": 5},
    {"name": "Joshua", "full_name": "Joshua Hermida", "role": "Machine Operator", "category": "machine", "employment": "Permanent", "target": None, "daily_rate": 350, "pto_entitlement": 5},
]

# The order categories appear in across the schedule table, the PDF and
# the Employees list. Machine operators sit at the end because their row
# is the fixed Mon-Fri block everyone reads last; a new sales hire lands
# beside the other sales staff rather than after them.
CATEGORY_ORDER = ("manager", "sales", "sales_pt", "machine")

# Categories the app understands. The scheduling algorithm has behaviour
# keyed to these, so a new employee has to be one of them.
STAFF_CATEGORIES = {
    "manager": "Manager",
    "sales": "Sales Staff",
    "sales_pt": "Sales Staff (part-time)",
    "machine": "Machine Operator",
}

# Payroll constants: cup-based performance bonus (per cup, by machine role)
# and the flat overtime hourly rate. Semi-monthly pay dates are the 10th
# (covers the 25th of the prior month through the 9th) and the 25th
# (covers the 10th through the 24th of the same month).
CUP_BONUS_RATE = {"Printer": 0.15, "Checker": 0.10}
OT_HOURLY_RATE = 50

# Paid hours in a full shift (8AM-5PM less the unpaid lunch hour), used to
# turn a daily rate into the hourly rate undertime is docked at. Unlike
# OT_HOURLY_RATE this is derived per person rather than flat, so it tracks
# whatever each employee is actually paid.
#
# Undertime is deliberately *not* netted against overtime: Art. 88 of the
# Labor Code forbids offsetting undertime on one day against overtime on
# another, so the two stay separate lines all the way to the payslip.
PAID_HOURS_PER_DAY = 8

# Only cups printed above this daily quota count toward the bonus - e.g.
# a 3500-cup day only has 2500 bonus-qualified cups. This is the quota from
# the beginning; a raise is recorded in cup_quota_changes with the date it
# starts, and cup_quota_on() picks the one in force for each day.
DAILY_CUP_QUOTA = 1000


def fetch_cup_quota_changes(cur):
    """[(effective_from ISO, quota)], oldest first."""
    cur.execute("SELECT effective_from, quota FROM cup_quota_changes ORDER BY effective_from")
    return [(r["effective_from"].isoformat(), r["quota"]) for r in cur.fetchall()]


def cup_quota_on(changes, day_iso):
    """The daily quota in force on a day: the latest change that has started."""
    quota = DAILY_CUP_QUOTA
    for effective_from, q in changes:
        if effective_from > day_iso:
            break
        quota = q
    return quota

# The 13th month is paid with this payday's payroll (December 10th).
THIRTEENTH_MONTH_PAYDAY = (12, 10)


def cup_bonus_active(staff_row, on_or_before_iso):
    """Whether someone still earns the cup bonus at the end of a stretch of days:
    no switch-off date, or one that comes after it."""
    off = staff_row.get("cup_bonus_off_from")
    return not off or off > on_or_before_iso


def fetch_cup_rate_changes(cur):
    """{staff_id: [(effective_from ISO, printer, checker)]}, oldest first."""
    cur.execute(
        "SELECT staff_id, effective_from, printer_rate, checker_rate FROM cup_rate_changes ORDER BY effective_from"
    )
    out = {}
    for r in cur.fetchall():
        out.setdefault(r["staff_id"], []).append(
            (r["effective_from"].isoformat(), float(r["printer_rate"]), float(r["checker_rate"]))
        )
    return out


def cup_rate_on(changes, staff_id, day_iso, role):
    """Per-cup bonus this person earns in `role` on a day: the latest change
    of theirs that has started, else the standing CUP_BONUS_RATE."""
    rate = CUP_BONUS_RATE[role]
    for effective_from, printer, checker in changes.get(staff_id, []):
        if effective_from > day_iso:
            break
        rate = printer if role == "Printer" else checker
    return rate


# Fraction of a full day's rate a shift counts for in payroll. Half Day
# is the generator's standing Friday shift for a part-timer, and is also
# assignable by hand to anyone (see EDITABLE_OPTIONS). Everything else
# not listed here counts as a full day.
SHIFT_DAY_FRACTION = {"Half Day": 0.5}

# Single source of truth for each shift's time range, shared by the
# generator and the manual-edit API below.
SHIFT_TIME_RANGES = {
    "Opening": "8:00 AM - 5:00 PM",
    "Closing": "11:00 AM - 8:00 PM",
    "Half Day": "8:00 AM - 12:00 PM",
    "Inventory": "8:00 AM - 5:00 PM",
    "Printer": "9:00 AM - 6:00 PM",
    "Checker": "9:00 AM - 6:00 PM",
    "Paid Time Off": "Full day",
}

# Tailwind utility classes per shift label, shared with the print/PDF
# template so it renders pixel-identical chips to the on-screen table.
# Mirrors CHIP_CLASSES in static/script.js.
CHIP_CLASSES = {
    "Opening": "bg-blue-50 text-brand-blue border-l-2 border-brand-blue",
    "Closing": "bg-gray-100 text-black border-l-2 border-black",
    "Half Day": "bg-[#F4EBDF] text-brand-tan border-l-2 border-brand-tan",
    "Inventory": "bg-green-50 text-brand-green border-l-2 border-brand-green",
    "Printer": "bg-[#e3d1ba] text-[#8a6a3e] border-l-2 border-[#8a6a3e]",
    "Checker": "bg-gray-300 text-black border-l-2 border-black",
    "Paid Time Off": "bg-purple-50 text-purple-700 border-l-2 border-purple-700",
}

# How many days the printable schedule PDF shows per page, and the
# render viewport/scale that fits a 16-row page (headers, chips and all)
# onto one landscape A4 sheet without changing the on-screen proportions
# (a wider viewport rendered smaller via `scale`, like a browser's print
# "fit to page" - not a redesign, just a uniform shrink).
#
# PDF_MAX_DAYS_PER_PAGE is the ceiling a trailing short chunk can grow to
# rather than spilling onto its own near-empty page - e.g. a 31-day month
# would otherwise split 15+15+1; this merges the last day into page 2
# (15+16) instead. Every real month is 28-31 days, so with a 15/16 split
# this always lands on exactly 2 pages.
PDF_DAYS_PER_PAGE = 15
PDF_MAX_DAYS_PER_PAGE = 16
PDF_VIEWPORT_WIDTH = 1700
PDF_VIEWPORT_HEIGHT = 900
PDF_SCALE = 0.64

# Shifts a person can be manually reassigned to via the edit dropdown,
# keyed by staff category.
EDITABLE_OPTIONS = {
    "manager": ["Opening", "Closing", "Half Day", "Inventory", "Paid Time Off", "Off"],
    "sales": ["Opening", "Closing", "Half Day", "Inventory", "Paid Time Off", "Off"],
    "sales_pt": ["Opening", "Closing", "Half Day", "Inventory", "Paid Time Off", "Off"],
    "machine": ["Printer", "Checker", "Half Day", "Inventory", "Paid Time Off", "Off"],
}


# ---------------------------------------------------------------------------
# Database helpers
# ---------------------------------------------------------------------------
def get_db():
    db = getattr(g, "_database", None)
    if db is None:
        db = g._database = psycopg2.connect(DATABASE_URL, cursor_factory=RealDictCursor)
    return db


@app.teardown_appcontext
def close_connection(exception):
    db = getattr(g, "_database", None)
    if db is not None:
        db.close()


def init_db():
    db = psycopg2.connect(DATABASE_URL, cursor_factory=RealDictCursor)
    cur = db.cursor()
    cur.execute(
        """CREATE TABLE IF NOT EXISTS staff (
            id SERIAL PRIMARY KEY,
            name TEXT UNIQUE,
            full_name TEXT,
            role TEXT,
            category TEXT,
            employment TEXT,
            target INTEGER,
            daily_rate REAL,
            address TEXT,
            phone TEXT,
            email TEXT,
            photo_filename TEXT,
            birthday TEXT,
            default_sss REAL,
            default_pagibig REAL,
            default_philhealth REAL,
            default_hmo REAL,
            sss_id TEXT,
            pagibig_id TEXT,
            philhealth_id TEXT,
            hmo_id TEXT,
            bank_name TEXT,
            bank_account_name TEXT,
            bank_account_number TEXT,
            monthly_salary REAL,
            pto_entitlement INTEGER
        )"""
    )
    # already-existing databases (from before fixed-salary staff/PTO
    # entitlements existed) won't get new columns from CREATE TABLE IF NOT
    # EXISTS above, since that's a no-op once the table exists - add them
    # explicitly, idempotently
    cur.execute("ALTER TABLE staff ADD COLUMN IF NOT EXISTS monthly_salary REAL")
    # the day they started working here (ISO date text, like birthday); filled in
    # at hire, and blank for people who were here before it was asked
    cur.execute("ALTER TABLE staff ADD COLUMN IF NOT EXISTS start_date TEXT")
    cur.execute("ALTER TABLE staff ADD COLUMN IF NOT EXISTS pto_entitlement INTEGER")
    # employees are archived, never deleted - payroll history, past
    # schedules and 13th month all reference these rows
    cur.execute("ALTER TABLE staff ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE")
    cur.execute("ALTER TABLE staff ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ")
    # Two payroll switches. Each is added once; the moment it is added, James and
    # Chris - who have not started on the machines / are not part of this year's
    # 13th month - are set the way the owner asked, and from then on it is only
    # edited from the app.
    #  cup_bonus_off_from: ISO date. From that day a person earns no cup bonus
    #    (days before it are paid as they were). NULL = earns it.
    #  gets_13th_month: whether the 13th month column starts filled in for them.
    cur.execute(
        "SELECT 1 FROM information_schema.columns WHERE table_name='staff' AND column_name='cup_bonus_off_from'"
    )
    first_boot = cur.fetchone() is None
    cur.execute("ALTER TABLE staff ADD COLUMN IF NOT EXISTS cup_bonus_off_from TEXT")
    cur.execute("ALTER TABLE staff ADD COLUMN IF NOT EXISTS gets_13th_month BOOLEAN NOT NULL DEFAULT TRUE")
    if first_boot:
        cur.execute("UPDATE staff SET cup_bonus_off_from='2026-11-25' WHERE name IN ('James','Chris')")
        cur.execute("UPDATE staff SET gets_13th_month=FALSE WHERE name IN ('James','Chris')")
    # per-person app access, superuser-editable only (Employees tab). A
    # manager bypasses these entirely - they're for reining in what a
    # regular staff account can open, not for restricting managers.
    cur.execute("ALTER TABLE staff ADD COLUMN IF NOT EXISTS can_access_payroll_app BOOLEAN NOT NULL DEFAULT TRUE")
    cur.execute("ALTER TABLE staff ADD COLUMN IF NOT EXISTS can_access_cup_printing_app BOOLEAN NOT NULL DEFAULT TRUE")
    # machine operators open Cup Printing to look only; this lets one of them edit it too
    cur.execute("ALTER TABLE staff ADD COLUMN IF NOT EXISTS can_edit_cup_printing BOOLEAN NOT NULL DEFAULT FALSE")
    cur.execute("ALTER TABLE staff ADD COLUMN IF NOT EXISTS can_access_admin_app BOOLEAN NOT NULL DEFAULT FALSE")
    cur.execute(
        """CREATE TABLE IF NOT EXISTS schedule (
            id SERIAL PRIMARY KEY,
            staff_id INTEGER REFERENCES staff(id),
            date TEXT,
            shift_label TEXT,
            time_range TEXT,
            detail TEXT
        )"""
    )
    # the "Assist" half-day shift was renamed "Half Day" - back-fill the
    # rows already on the schedule, or they render unstyled and pay as a
    # full day (SHIFT_DAY_FRACTION is keyed by label). Idempotent, so it
    # is a no-op on every restart after the first.
    cur.execute("UPDATE schedule SET shift_label='Half Day' WHERE shift_label='Assist'")

    # point-in-time backups of a month's schedule, so a bad regenerate or
    # edit can be undone. data is the staff-name-keyed row list (not
    # staff_id) so a restore doesn't depend on ids staying stable.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS schedule_snapshots (
            id SERIAL PRIMARY KEY,
            year INTEGER NOT NULL,
            month INTEGER NOT NULL,
            label TEXT NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT NOW(),
            data JSONB NOT NULL
        )"""
    )
    # the same rename inside the snapshots' JSON payload - restoring an
    # old backup would otherwise put "Assist" rows back on the schedule.
    # Done as a text replace over the whole document: the shift label is
    # the only place that exact quoted value occurs.
    cur.execute(
        """UPDATE schedule_snapshots
           SET data = REPLACE(data::text, '"Assist"', '"Half Day"')::jsonb
           WHERE data::text LIKE '%"Assist"%'"""
    )

    # who last touched a given month's schedule, and how - one row per
    # month, overwritten on each edit (the full history lives in the
    # snapshots table, this is just the "last edited by" line in the UI)
    cur.execute(
        """CREATE TABLE IF NOT EXISTS schedule_edits (
            year INTEGER NOT NULL,
            month INTEGER NOT NULL,
            edited_by TEXT NOT NULL,
            action TEXT NOT NULL,
            -- timestamptz, not timestamp: the server runs UTC on Fly but
            -- the browser formats in the viewer's local time, so the
            -- offset has to survive the round trip
            edited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (year, month)
        )"""
    )
    # who changed what, across the whole app. Append-only: rows are never
    # updated or deleted, which is the point of an audit trail.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS audit_log (
            id SERIAL PRIMARY KEY,
            at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            actor TEXT NOT NULL,
            action TEXT NOT NULL,
            target TEXT,
            details JSONB
        )"""
    )
    cur.execute("CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC)")

    # cash advances granted to staff. Repayments aren't stored here -
    # they're the per-cutoff cash_advance deductions on payroll_extras,
    # so the outstanding balance always matches what payroll actually
    # withheld rather than drifting from it.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS cash_advances (
            id SERIAL PRIMARY KEY,
            staff_id INTEGER NOT NULL REFERENCES staff(id),
            amount REAL NOT NULL,
            date_granted TEXT NOT NULL,
            installment REAL,
            note TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            created_by TEXT
        )"""
    )
    cur.execute("CREATE INDEX IF NOT EXISTS cash_advances_staff_idx ON cash_advances (staff_id)")

    # leave requests: one row per requested day (a multi-day request is
    # just several rows created together). Approving a Paid Time Off row
    # writes the matching 'Paid Time Off' entry into the schedule, which
    # is what the PTO balance counts - this table is the paper trail of
    # who asked, who decided, and when.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS leave_requests (
            id SERIAL PRIMARY KEY,
            staff_id INTEGER NOT NULL REFERENCES staff(id),
            date TEXT NOT NULL,
            leave_type TEXT NOT NULL,
            reason TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            decided_by TEXT,
            decided_at TIMESTAMPTZ,
            decision_note TEXT
        )"""
    )
    cur.execute(
        "CREATE INDEX IF NOT EXISTS leave_requests_staff_date_idx ON leave_requests (staff_id, date)"
    )
    # cup counts: store-wide printed-cup quantity for a given work day,
    # used to compute Macky/Joshua's performance bonus
    cur.execute(
        """CREATE TABLE IF NOT EXISTS cup_counts (
            date TEXT PRIMARY KEY,
            quantity INTEGER NOT NULL DEFAULT 0
        )"""
    )
    # A day that needs more than "everyone on the schedule shares the day's
    # count": the cups printed per shift and exactly who printed / checked in
    # each. A date with rows here is paid from these and nothing else; a date
    # without keeps the original rule (the day's count, whoever the schedule
    # made Printer and Checker). Additive - old days are never touched.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS cup_day_shifts (
            date TEXT NOT NULL,
            shift_no INTEGER NOT NULL CHECK (shift_no BETWEEN 1 AND 3),
            quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
            PRIMARY KEY (date, shift_no)
        )"""
    )
    cur.execute(
        """CREATE TABLE IF NOT EXISTS cup_day_shift_staff (
            date TEXT NOT NULL,
            shift_no INTEGER NOT NULL,
            staff_id INTEGER NOT NULL REFERENCES staff(id),
            role TEXT NOT NULL CHECK (role IN ('Printer', 'Checker')),
            PRIMARY KEY (date, shift_no, staff_id),
            FOREIGN KEY (date, shift_no) REFERENCES cup_day_shifts(date, shift_no) ON DELETE CASCADE
        )"""
    )
    # changes to the daily cup quota, each from a date onward - so raising it
    # never rewrites the bonus of a cutoff that was already worked out
    cur.execute(
        """CREATE TABLE IF NOT EXISTS cup_quota_changes (
            effective_from DATE PRIMARY KEY,
            quota INTEGER NOT NULL CHECK (quota >= 0),
            set_by TEXT,
            set_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    # Holidays, for holiday pay. `type` is "regular" or "special" (a special
    # non-working day); a proclaimed special *working* day pays normally, so it
    # is simply not listed. payroll_settings holds the on/off switch and the
    # date holiday pay starts from - payroll is recomputed live from the
    # schedule, so without a start date adding holidays would quietly change a
    # cutoff that was already paid.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS holidays (
            date DATE PRIMARY KEY,
            name TEXT NOT NULL,
            type TEXT NOT NULL CHECK (type IN ('regular', 'special')),
            set_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    cur.execute("CREATE TABLE IF NOT EXISTS holiday_seeded_years (year INTEGER PRIMARY KEY)")
    cur.execute("CREATE TABLE IF NOT EXISTS payroll_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    # this year and next get the standard dates once; a holiday someone later
    # deletes stays deleted because the year is marked as done
    for seed_year in (date.today().year, date.today().year + 1):
        cur.execute("SELECT 1 FROM holiday_seeded_years WHERE year=%s", (seed_year,))
        if cur.fetchone() is None:
            seed_standard_holidays(cur, seed_year)
    # What each operator earns per cup as Printer and as Checker, from a date
    # onward - the same idea as the quota, so changing someone's rate never
    # rewrites a cutoff that was already worked out. Someone with no row uses
    # CUP_BONUS_RATE.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS cup_rate_changes (
            staff_id INTEGER NOT NULL REFERENCES staff(id),
            effective_from DATE NOT NULL,
            printer_rate NUMERIC(6,3) NOT NULL CHECK (printer_rate >= 0),
            checker_rate NUMERIC(6,3) NOT NULL CHECK (checker_rate >= 0),
            set_by TEXT,
            set_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (staff_id, effective_from)
        )"""
    )
    # per-staff, per-payday manual payroll inputs (OT hours + benefit
    # deductions). pay_date is the ISO date of the 10th or 25th payout.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS payroll_extras (
            id SERIAL PRIMARY KEY,
            staff_id INTEGER REFERENCES staff(id),
            pay_date TEXT,
            ot_hours REAL NOT NULL DEFAULT 0,
            sss REAL NOT NULL DEFAULT 0,
            pagibig REAL NOT NULL DEFAULT 0,
            philhealth REAL NOT NULL DEFAULT 0,
            hmo REAL NOT NULL DEFAULT 0,
            error_deduction REAL NOT NULL DEFAULT 0,
            cash_advance REAL NOT NULL DEFAULT 0,
            manual_bonus REAL NOT NULL DEFAULT 0,
            UNIQUE(staff_id, pay_date)
        )"""
    )
    cur.execute("ALTER TABLE payroll_extras ADD COLUMN IF NOT EXISTS cash_advance REAL NOT NULL DEFAULT 0")
    # discretionary bonus, entered per cutoff for anyone - distinct from
    # the cup bonus, which only machine operators earn and which is
    # computed from cup counts rather than typed in
    cur.execute("ALTER TABLE payroll_extras ADD COLUMN IF NOT EXISTS manual_bonus REAL NOT NULL DEFAULT 0")
    # the Christmas bonus: its own figure per person per cutoff, only shown on a
    # payroll when "Christmas bonus" is ticked there (or something is saved)
    cur.execute("ALTER TABLE payroll_extras ADD COLUMN IF NOT EXISTS christmas_bonus REAL NOT NULL DEFAULT 0")
    cur.execute("ALTER TABLE payroll_extras ADD COLUMN IF NOT EXISTS undertime_hours REAL NOT NULL DEFAULT 0")
    # 13th month pay included in this cutoff. NULL = not entered yet, so the
    # payroll shows what the year's schedule works out to; a saved figure wins.
    cur.execute("ALTER TABLE payroll_extras ADD COLUMN IF NOT EXISTS thirteenth_month REAL")
    # Overtime, one row per day it was worked, belonging to a cutoff by its pay
    # date. When a person has any rows for a cutoff their overtime hours are the
    # total of them (and the payslip lists the days); otherwise the single
    # figure saved in payroll_extras.ot_hours is used, as before. work_date can
    # be blank for hours that were entered before days were recorded.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS payroll_overtime (
            id SERIAL PRIMARY KEY,
            staff_id INTEGER NOT NULL REFERENCES staff(id),
            pay_date TEXT NOT NULL,
            work_date TEXT,
            hours REAL NOT NULL CHECK (hours > 0),
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    cur.execute("CREATE INDEX IF NOT EXISTS payroll_overtime_pay_date ON payroll_overtime (pay_date)")
    # login accounts. staff_name is NULL for the superuser (not a staff
    # member with a schedule/payroll record - just the app owner). Staff
    # logins are managed from their Employees card (login-eligible tick +
    # PIN box), which upserts a row here keyed by staff_name.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS app_users (
            id SERIAL PRIMARY KEY,
            staff_name TEXT UNIQUE REFERENCES staff(name),
            display_name TEXT NOT NULL,
            is_superuser BOOLEAN NOT NULL DEFAULT FALSE,
            login_enabled BOOLEAN NOT NULL DEFAULT TRUE,
            pin_hash TEXT,
            failed_attempts INTEGER NOT NULL DEFAULT 0,
            locked_until TIMESTAMP
        )"""
    )
    # the nickname (staff.name) can be changed; the old ones are kept here so a
    # saved schedule snapshot that still carries the old name can find the person
    cur.execute(
        """CREATE TABLE IF NOT EXISTS staff_aliases (
            old_name TEXT PRIMARY KEY,
            staff_id INTEGER NOT NULL REFERENCES staff(id)
        )"""
    )
    # what each person was paid when: one row per change of base pay, effective
    # from a date. Only the 13th month reads it (so each day is priced at the
    # rate that applied then); the payroll cutoffs keep using the current rate on
    # the employee card.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS staff_pay_history (
            id SERIAL PRIMARY KEY,
            staff_id INTEGER NOT NULL REFERENCES staff(id),
            effective_from DATE NOT NULL,
            daily_rate NUMERIC(12,2) NOT NULL DEFAULT 0,
            monthly_salary NUMERIC(12,2) NOT NULL DEFAULT 0,
            note TEXT,
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (staff_id, effective_from)
        )"""
    )
    # accounts for people who aren't on the payroll - co-owners and the
    # like. They're app_users rows with staff_name NULL and is_superuser
    # FALSE: read-only everywhere, Dashboard and Schedule by default, and
    # the Payroll tab only if this flag is switched on for them.
    cur.execute("ALTER TABLE app_users ADD COLUMN IF NOT EXISTS can_view_payroll BOOLEAN NOT NULL DEFAULT FALSE")
    # a co-owner promoted to superuser from the Admin screen - told apart from
    # the original owner, who can't be edited or removed there
    cur.execute("ALTER TABLE app_users ADD COLUMN IF NOT EXISTS full_access BOOLEAN NOT NULL DEFAULT FALSE")
    cur.execute("ALTER TABLE app_users ADD COLUMN IF NOT EXISTS note TEXT")
    cur.execute("ALTER TABLE app_users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()")

    # ------------------------------------------------------------------
    # Cup printing. Separate from everything above: this is the order book
    # for the printing side of the business, not the payroll side. It
    # shares the app and the login, nothing else.
    # ------------------------------------------------------------------

    # the cafes we print for. `name` is what shows everywhere; the sheet it
    # came from spells several of them more than one way, so the importer
    # merges on this table rather than creating a row per spelling.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS print_clients (
            id SERIAL PRIMARY KEY,
            name TEXT UNIQUE NOT NULL,
            contact_person TEXT,
            phone TEXT,
            email TEXT,
            instagram TEXT,
            facebook TEXT,
            logo_filename TEXT,
            is_discounted BOOLEAN NOT NULL DEFAULT FALSE,
            status TEXT NOT NULL DEFAULT 'active',
            notes TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    # contact_person is superseded by these two but stays in place,
    # untouched - no migration copies it forward (never backfill on this
    # database); every read instead falls back to it with COALESCE until
    # someone actually edits the new fields.
    cur.execute("ALTER TABLE print_clients ADD COLUMN IF NOT EXISTS primary_contact TEXT")
    cur.execute("ALTER TABLE print_clients ADD COLUMN IF NOT EXISTS secondary_contact TEXT")
    # for sales invoices - a client's registered trade name and TIN differ
    # from the name we know them by day to day
    cur.execute("ALTER TABLE print_clients ADD COLUMN IF NOT EXISTS trade_name TEXT")
    cur.execute("ALTER TABLE print_clients ADD COLUMN IF NOT EXISTS tax_id TEXT")

    # cups and lids as priced things. `kind` splits the two so a lid can be
    # picked for a line without appearing as something to print on.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS print_products (
            id SERIAL PRIMARY KEY,
            family TEXT NOT NULL,
            -- empty rather than NULL: lids carry no size, and in Postgres
            -- two NULLs never conflict, so a nullable column here would let
            -- the same lid be inserted twice under a UNIQUE constraint
            size TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL DEFAULT 'cup',
            moq INTEGER,
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            UNIQUE(family, size, kind)
        )"""
    )

    # the price grid. Print pricing splits at 1,000 pcs, which is why there
    # are four print columns rather than one - the tier is chosen from the
    # quantity on the line, not stored on it.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS print_product_prices (
            product_id INTEGER PRIMARY KEY REFERENCES print_products(id) ON DELETE CASCADE,
            cost NUMERIC(10,2),
            retail NUMERIC(10,2),
            wholesale NUMERIC(10,2),
            -- printing is priced per cup and the lid is added on top, which
            -- is how the price sheet reads: two tiers either side of 1,000
            print_only_1k NUMERIC(10,2),
            print_only_sub1k NUMERIC(10,2),
            -- the two discounted-client columns
            discounted_1k NUMERIC(10,2),
            discounted_no_min NUMERIC(10,2),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )

    # hand-agreed rates that beat the grid for one client and one product
    cur.execute(
        """CREATE TABLE IF NOT EXISTS print_client_prices (
            id SERIAL PRIMARY KEY,
            client_id INTEGER NOT NULL REFERENCES print_clients(id) ON DELETE CASCADE,
            product_id INTEGER NOT NULL REFERENCES print_products(id) ON DELETE CASCADE,
            price NUMERIC(10,2) NOT NULL,
            note TEXT,
            UNIQUE(client_id, product_id)
        )"""
    )

    # a freeform per-client discount table, typed in by staff rather than
    # looked up against print_products - not every client buys cups, so
    # "item" can't be bound to the cup catalog the way print_client_prices is
    cur.execute(
        """CREATE TABLE IF NOT EXISTS print_client_discounts (
            id SERIAL PRIMARY KEY,
            client_id INTEGER NOT NULL REFERENCES print_clients(id) ON DELETE CASCADE,
            item TEXT NOT NULL,
            discount TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )

    # a discount row can optionally be tied to the price list so a quote can
    # use it: product_id is the cup (or lid) it prices, includes_lid says the
    # amount covers cup AND lid together, lid_product_id narrows that to one lid
    cur.execute("ALTER TABLE print_client_discounts ADD COLUMN IF NOT EXISTS product_id INTEGER REFERENCES print_products(id) ON DELETE SET NULL")
    cur.execute("ALTER TABLE print_client_discounts ADD COLUMN IF NOT EXISTS includes_lid BOOLEAN NOT NULL DEFAULT FALSE")
    cur.execute("ALTER TABLE print_client_discounts ADD COLUMN IF NOT EXISTS lid_product_id INTEGER REFERENCES print_products(id) ON DELETE SET NULL")

    cur.execute(
        """CREATE TABLE IF NOT EXISTS print_orders (
            id SERIAL PRIMARY KEY,
            client_id INTEGER NOT NULL REFERENCES print_clients(id),
            order_date DATE NOT NULL,
            due_date DATE,
            -- the day this job is meant to go on the press. Distinct from
            -- due_date, which is when the client needs it: you print on
            -- Tuesday for a Friday deadline.
            scheduled_date DATE,
            is_rush BOOLEAN NOT NULL DEFAULT FALSE,
            needs_new_frame BOOLEAN NOT NULL DEFAULT FALSE,
            is_paid BOOLEAN NOT NULL DEFAULT FALSE,
            remarks TEXT,
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )

    # one row per cup being printed. unit_price is captured at entry rather
    # than looked up at read time: the grid changes, and an order printed in
    # March must still total what it totalled in March.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS print_order_items (
            id SERIAL PRIMARY KEY,
            order_id INTEGER NOT NULL REFERENCES print_orders(id) ON DELETE CASCADE,
            product_id INTEGER REFERENCES print_products(id),
            -- the lid is a product too, so it can be picked from a list
            -- rather than typed; the _text columns keep whatever the sheet
            -- originally said, for tracing a row back
            lid_product_id INTEGER REFERENCES print_products(id),
            item_text TEXT,
            lid_text TEXT,
            ink_color TEXT,
            -- the colour of the cup itself, which is not the colour it is
            -- printed in: a white Double Wall printed in black is two
            -- different colours and the press needs both
            cup_color TEXT,
            quantity INTEGER NOT NULL DEFAULT 0,
            qty_delivered INTEGER NOT NULL DEFAULT 0,
            -- NUMERIC, not REAL: float4 cannot represent 5.70, so a
            -- REAL price turns a 10,215.00 order into 10,214.999771 once
            -- it is summed. Money is exact here even though the older
            -- payroll columns predate this.
            unit_price NUMERIC(12,2) NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'not_started',
            notes TEXT
        )"""
    )
    cur.execute("ALTER TABLE print_order_items ADD COLUMN IF NOT EXISTS lid_product_id INTEGER REFERENCES print_products(id)")
    cur.execute("ALTER TABLE print_order_items ADD COLUMN IF NOT EXISTS cup_color TEXT")
    # A line whose cups go out with more than one lid (150 strawless + 100
    # dome). Only lines with a real split have rows here; a plain single-lid
    # line keeps using print_order_items.lid_product_id, which for a split
    # line holds the first lid.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS print_order_item_lids (
            id SERIAL PRIMARY KEY,
            item_id INTEGER NOT NULL REFERENCES print_order_items(id) ON DELETE CASCADE,
            lid_product_id INTEGER NOT NULL REFERENCES print_products(id),
            quantity INTEGER NOT NULL DEFAULT 0
        )"""
    )
    cur.execute("CREATE INDEX IF NOT EXISTS print_order_item_lids_item_idx ON print_order_item_lids(item_id)")
    cur.execute("ALTER TABLE print_orders ADD COLUMN IF NOT EXISTS scheduled_date DATE")
    # an order still being worked out with the client - saved so it isn't
    # lost, but not yet confirmed. Finalizing just clears the flag.
    cur.execute("ALTER TABLE print_orders ADD COLUMN IF NOT EXISTS is_draft BOOLEAN NOT NULL DEFAULT FALSE")
    # who took the order - picked by hand, because created_by is just whoever
    # was logged in (usually the manager, with other staff using her session)
    cur.execute("ALTER TABLE print_orders ADD COLUMN IF NOT EXISTS placed_by TEXT")
    cur.execute("CREATE INDEX IF NOT EXISTS print_orders_scheduled_idx ON print_orders(scheduled_date)")
    for col in ("discounted_1k", "discounted_no_min"):
        cur.execute(f"ALTER TABLE print_product_prices ADD COLUMN IF NOT EXISTS {col} NUMERIC(10,2)")
    # the combined lid-and-print columns are gone: the price sheet now
    # prices the print and the lid separately
    for col in ("lid_and_print_1k", "lid_and_print_sub1k", "wholesale_lid"):
        cur.execute(f"ALTER TABLE print_product_prices DROP COLUMN IF EXISTS {col}")

    # these tables were first created with REAL money columns; move any
    # such column to NUMERIC once, guarded so a boot on the right type is
    # a no-op rather than a table rewrite
    for table, column, spec in (
        ("print_order_items", "unit_price", "NUMERIC(12,2)"),
        ("print_client_prices", "price", "NUMERIC(10,2)"),
        ("print_product_prices", "cost", "NUMERIC(10,2)"),
        ("print_product_prices", "retail", "NUMERIC(10,2)"),
        ("print_product_prices", "wholesale", "NUMERIC(10,2)"),
        ("print_product_prices", "print_only_1k", "NUMERIC(10,2)"),
        ("print_product_prices", "print_only_sub1k", "NUMERIC(10,2)"),
    ):
        cur.execute(
            """SELECT 1 FROM information_schema.columns
               WHERE table_name=%s AND column_name=%s AND data_type='real'""",
            (table, column),
        )
        if cur.fetchone():
            cur.execute(f"ALTER TABLE {table} ALTER COLUMN {column} TYPE {spec}")

    # small key/value store for Cup Printing (rush fee, new-frame fee)
    cur.execute("CREATE TABLE IF NOT EXISTS print_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")

    # Lids are universal: the Mario flat lid and the Non-PET strawless lid are
    # folded into the plain lid of the same size. Lines and discounts that used
    # them move across (their saved prices are untouched), then the variant is
    # switched off so it stops appearing in any picker. Safe to run every boot:
    # once a variant is inactive it is skipped.
    for old_name, new_name in (("95 Flat Lid - Mario", "95 Flat Lid"), ("95 Strawless Non-PET", "95 Strawless")):
        cur.execute("SELECT id FROM print_products WHERE kind='lid' AND family=%s AND is_active", (old_name,))
        old = cur.fetchone()
        cur.execute("SELECT id FROM print_products WHERE kind='lid' AND family=%s AND is_active", (new_name,))
        new = cur.fetchone()
        if not old or not new:
            continue
        cur.execute("UPDATE print_order_items SET lid_product_id=%s WHERE lid_product_id=%s", (new["id"], old["id"]))
        cur.execute("UPDATE print_client_discounts SET product_id=%s WHERE product_id=%s", (new["id"], old["id"]))
        cur.execute("UPDATE print_client_discounts SET lid_product_id=%s WHERE lid_product_id=%s", (new["id"], old["id"]))
        cur.execute("UPDATE print_products SET is_active=FALSE WHERE id=%s", (old["id"],))

    cur.execute("CREATE INDEX IF NOT EXISTS print_order_items_order_idx ON print_order_items(order_id)")
    cur.execute("CREATE INDEX IF NOT EXISTS print_orders_date_idx ON print_orders(order_date DESC)")

    # What a client bought over the counter, from StoreHub transaction
    # exports. One row per receipt; the receipt number is the key, so
    # importing an overlapping export updates rather than duplicates.
    # `amount` is signed (a return is negative), and a cancelled receipt is
    # kept but flagged so every total can leave it out.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS client_transactions (
            id SERIAL PRIMARY KEY,
            receipt_number TEXT UNIQUE NOT NULL,
            client_id INTEGER NOT NULL REFERENCES print_clients(id),
            txn_time TIMESTAMP NOT NULL,
            txn_type TEXT,
            original_receipt TEXT,
            amount NUMERIC(12,2) NOT NULL DEFAULT 0,
            discount NUMERIC(12,2) NOT NULL DEFAULT 0,
            cash NUMERIC(12,2) NOT NULL DEFAULT 0,
            gcash NUMERIC(12,2) NOT NULL DEFAULT 0,
            bank NUMERIC(12,2) NOT NULL DEFAULT 0,
            po NUMERIC(12,2) NOT NULL DEFAULT 0,
            own_use BOOLEAN NOT NULL DEFAULT FALSE,
            is_cancelled BOOLEAN NOT NULL DEFAULT FALSE,
            cashier TEXT,
            customer_text TEXT,
            notes TEXT,
            store TEXT,
            imported_by TEXT,
            imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    cur.execute("CREATE INDEX IF NOT EXISTS client_transactions_client_idx ON client_transactions(client_id, txn_time DESC)")
    # Other spellings of a client's name, learned when an import suggestion is
    # confirmed or two clients are merged. alias_key is the name reduced by
    # _client_key, so "Brew Star" and "BREW-STAR" are one alias.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS client_aliases (
            alias_key TEXT PRIMARY KEY,
            client_id INTEGER NOT NULL REFERENCES print_clients(id) ON DELETE CASCADE,
            alias_text TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )

    # ------------------------------------------------------------------
    # Admin app - back-office record-keeping that isn't payroll and isn't
    # a print job.
    # ------------------------------------------------------------------
    # print_payments was Collections' first design: money logged against a
    # print order's own job-tracking total. Superseded by purchase_orders/
    # purchase_order_payments below (a PO is what was actually invoiced,
    # which isn't the same figure) - kept here, unused, rather than dropped,
    # since this database is never touched destructively.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS print_payments (
            id SERIAL PRIMARY KEY,
            client_id INTEGER NOT NULL REFERENCES print_clients(id),
            order_id INTEGER REFERENCES print_orders(id),
            amount NUMERIC(12,2) NOT NULL,
            paid_on DATE NOT NULL,
            method TEXT,
            reference TEXT,
            collected_by TEXT,
            note TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    cur.execute("CREATE INDEX IF NOT EXISTS print_payments_client_idx ON print_payments(client_id)")

    # Collections proper: a hand-entered PO ledger, one row per PO, replacing
    # what used to be one Google Sheet per client. A PO can receive more
    # than one payment (a partial payment now, the rest later), so the
    # amount actually collected and the balance are always derived from
    # purchase_order_payments rather than stored on the PO itself.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS purchase_orders (
            id SERIAL PRIMARY KEY,
            client_id INTEGER NOT NULL REFERENCES print_clients(id),
            po_date DATE NOT NULL,
            amount NUMERIC(12,2) NOT NULL,
            remarks TEXT,
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    cur.execute("CREATE INDEX IF NOT EXISTS purchase_orders_client_idx ON purchase_orders(client_id)")
    # payment terms in days (15/30/45/60). NULL for POs entered before terms
    # existed - they have no due date rather than a made-up one.
    cur.execute("ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS terms_days INTEGER")
    cur.execute(
        """CREATE TABLE IF NOT EXISTS purchase_order_payments (
            id SERIAL PRIMARY KEY,
            purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
            paid_date DATE NOT NULL,
            amount NUMERIC(12,2) NOT NULL,
            note TEXT,
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    cur.execute(
        "CREATE INDEX IF NOT EXISTS purchase_order_payments_po_idx "
        "ON purchase_order_payments(purchase_order_id)"
    )

    cur.execute(
        """CREATE TABLE IF NOT EXISTS office_expenses (
            id SERIAL PRIMARY KEY,
            expense_date DATE NOT NULL,
            category TEXT,
            description TEXT,
            amount NUMERIC(12,2) NOT NULL,
            paid_by TEXT,
            note TEXT,
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    # what was bought - the expense's headline; description became optional
    cur.execute("ALTER TABLE office_expenses ADD COLUMN IF NOT EXISTS item TEXT")
    # 'operating' (used up) or 'capital' (assets that last: machines, molds,
    # renovation, fixtures). Both stay in the one list; the type splits them.
    cur.execute("ALTER TABLE office_expenses ADD COLUMN IF NOT EXISTS expense_type TEXT NOT NULL DEFAULT 'operating'")
    # depreciation of a capital item: how long it lasts and what it is worth
    # at the end. NULL life means "use the category's default".
    cur.execute("ALTER TABLE office_expenses ADD COLUMN IF NOT EXISTS life_months INTEGER")
    cur.execute("ALTER TABLE office_expenses ADD COLUMN IF NOT EXISTS salvage_value NUMERIC(12,2) NOT NULL DEFAULT 0")

    # Operations app (owners only) - daily sales, monthly operating costs,
    # supplier purchase orders. Money is NUMERIC; every table is additive.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS ops_sales_days (
            id SERIAL PRIMARY KEY,
            sale_date DATE NOT NULL UNIQUE,
            sales NUMERIC(12,2) NOT NULL DEFAULT 0,
            gross_profit NUMERIC(12,2) NOT NULL DEFAULT 0,
            cash NUMERIC(12,2) NOT NULL DEFAULT 0,
            gcash NUMERIC(12,2) NOT NULL DEFAULT 0,
            bank NUMERIC(12,2) NOT NULL DEFAULT 0,
            po NUMERIC(12,2) NOT NULL DEFAULT 0,
            collected_date DATE,
            note TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    # what the shop itself took off the shelf (StoreHub "MPD Usage"); it is part
    # of Sales but was never paid for, so it explains Sales - payments
    cur.execute("ALTER TABLE ops_sales_days ADD COLUMN IF NOT EXISTS own_use NUMERIC(12,2) NOT NULL DEFAULT 0")
    cur.execute(
        """CREATE TABLE IF NOT EXISTS ops_monthly_opex (
            id SERIAL PRIMARY KEY,
            year INTEGER NOT NULL,
            month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
            rent NUMERIC(12,2),
            salary NUMERIC(12,2),
            electric NUMERIC(12,2),
            water NUMERIC(12,2),
            internet NUMERIC(12,2),
            rent_tax_bookkeeper NUMERIC(12,2),
            govt_contribution NUMERIC(12,2),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (year, month)
        )"""
    )
    cur.execute("ALTER TABLE ops_monthly_opex ADD COLUMN IF NOT EXISTS misc NUMERIC(12,2)")
    cur.execute(
        """CREATE TABLE IF NOT EXISTS ops_electric_readings (
            id SERIAL PRIMARY KEY,
            year INTEGER NOT NULL,
            month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
            meter_before NUMERIC(12,2),
            meter_after NUMERIC(12,2),
            rate NUMERIC(12,2),
            UNIQUE (year, month)
        )"""
    )
    cur.execute(
        """CREATE TABLE IF NOT EXISTS ops_suppliers (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            location TEXT,
            product TEXT
        )"""
    )
    cur.execute("CREATE UNIQUE INDEX IF NOT EXISTS ops_suppliers_name_idx ON ops_suppliers (LOWER(name))")
    cur.execute(
        """CREATE TABLE IF NOT EXISTS ops_purchase_orders (
            id SERIAL PRIMARY KEY,
            txn_no TEXT NOT NULL UNIQUE,
            order_date DATE NOT NULL,
            supplier_id INTEGER NOT NULL REFERENCES ops_suppliers(id),
            amount NUMERIC(12,2) NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    cur.execute(
        """CREATE TABLE IF NOT EXISTS ops_po_payments (
            id SERIAL PRIMARY KEY,
            po_id INTEGER NOT NULL REFERENCES ops_purchase_orders(id) ON DELETE CASCADE,
            pay_date DATE NOT NULL,
            amount NUMERIC(12,2) NOT NULL
        )"""
    )
    # a payroll cutoff marked as credited: its total feeds Monthly OpEx's Salary
    cur.execute(
        """CREATE TABLE IF NOT EXISTS payroll_credits (
            pay_date DATE PRIMARY KEY,
            total NUMERIC(12,2) NOT NULL,
            credited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            credited_by TEXT
        )"""
    )
    # what was bought, the 2025 sheet's box count and delivery date, how a
    # supplier is paid (on order, or in installments), and a note on a payment
    cur.execute("ALTER TABLE ops_purchase_orders ADD COLUMN IF NOT EXISTS description TEXT")
    cur.execute("ALTER TABLE ops_purchase_orders ADD COLUMN IF NOT EXISTS boxes INTEGER")
    cur.execute("ALTER TABLE ops_purchase_orders ADD COLUMN IF NOT EXISTS delivery_date DATE")
    cur.execute("ALTER TABLE ops_suppliers ADD COLUMN IF NOT EXISTS terms TEXT")
    # who to call at the supplier
    cur.execute("ALTER TABLE ops_suppliers ADD COLUMN IF NOT EXISTS contact_person TEXT")
    cur.execute("ALTER TABLE ops_suppliers ADD COLUMN IF NOT EXISTS contact_number TEXT")
    cur.execute("ALTER TABLE ops_po_payments ADD COLUMN IF NOT EXISTS note TEXT")

    cur.execute(
        """CREATE TABLE IF NOT EXISTS office_inventory_items (
            id SERIAL PRIMARY KEY,
            name TEXT UNIQUE NOT NULL,
            unit TEXT,
            quantity NUMERIC(12,2) NOT NULL DEFAULT 0,
            low_stock_at NUMERIC(12,2),
            note TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    # append-only trail so a quantity change is traceable, same spirit as
    # cash_advances/audit_log elsewhere in this app
    cur.execute(
        """CREATE TABLE IF NOT EXISTS office_inventory_adjustments (
            id SERIAL PRIMARY KEY,
            item_id INTEGER NOT NULL REFERENCES office_inventory_items(id) ON DELETE CASCADE,
            delta NUMERIC(12,2) NOT NULL,
            reason TEXT,
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )

    cur.execute(
        """CREATE TABLE IF NOT EXISTS office_notes (
            id SERIAL PRIMARY KEY,
            title TEXT NOT NULL,
            body TEXT,
            attachment_filename TEXT,
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )

    # Products: the catalogue clients browse at /shop. A family is what a
    # client sees as one card ("Double Wall Cup"); its variants are the sizes
    # and colours it comes in. What the shop pays for them lives in its own
    # table, which no public route ever selects from.
    cur.execute(
        """CREATE TABLE IF NOT EXISTS catalog_families (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            section TEXT NOT NULL DEFAULT 'Others',
            description TEXT,
            photo_filename TEXT,
            is_visible BOOLEAN NOT NULL DEFAULT TRUE,
            sort_order INTEGER NOT NULL DEFAULT 0,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    cur.execute(
        """CREATE TABLE IF NOT EXISTS catalog_variants (
            id SERIAL PRIMARY KEY,
            family_id INTEGER NOT NULL REFERENCES catalog_families(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            sku TEXT,
            size TEXT,
            color TEXT,
            note TEXT,
            unit_type TEXT,
            qty_per_unit NUMERIC(12,2),
            qty_per_box NUMERIC(12,2),
            price NUMERIC(12,2),
            box_price NUMERIC(12,2),
            min_qty NUMERIC(12,2),
            status TEXT NOT NULL DEFAULT '',
            is_visible BOOLEAN NOT NULL DEFAULT TRUE,
            sort_order INTEGER NOT NULL DEFAULT 0,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    cur.execute("CREATE INDEX IF NOT EXISTS catalog_variants_family_idx ON catalog_variants(family_id)")
    # the sheet's own columns: Product and Sub, and the Unit Price (per piece)
    # that Price is worked out from
    cur.execute("ALTER TABLE catalog_variants ADD COLUMN IF NOT EXISTS product TEXT")
    cur.execute("ALTER TABLE catalog_variants ADD COLUMN IF NOT EXISTS sub TEXT")
    cur.execute("ALTER TABLE catalog_variants ADD COLUMN IF NOT EXISTS unit_price NUMERIC(12,4)")
    cur.execute(
        """UPDATE catalog_variants SET unit_price = price / COALESCE(NULLIF(qty_per_unit, 0), 1)
           WHERE unit_price IS NULL AND price IS NOT NULL"""
    )
    cur.execute("ALTER TABLE catalog_variants ADD COLUMN IF NOT EXISTS photo_filename TEXT")
    cur.execute(
        """CREATE TABLE IF NOT EXISTS catalog_categories (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            photo_filename TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    cur.execute(
        """CREATE TABLE IF NOT EXISTS catalog_costs (
            variant_id INTEGER PRIMARY KEY REFERENCES catalog_variants(id) ON DELETE CASCADE,
            supplier TEXT,
            unit_cost NUMERIC(12,2)
        )"""
    )
    cur.execute(
        """CREATE TABLE IF NOT EXISTS catalog_price_history (
            id SERIAL PRIMARY KEY,
            variant_id INTEGER NOT NULL REFERENCES catalog_variants(id) ON DELETE CASCADE,
            field TEXT NOT NULL,
            old_value NUMERIC(14,4),
            new_value NUMERIC(14,4),
            changed_by TEXT,
            changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )"""
    )
    cur.execute("CREATE INDEX IF NOT EXISTS catalog_price_history_variant_idx ON catalog_price_history(variant_id, changed_at)")
    cur.execute(
        """CREATE TABLE IF NOT EXISTS catalog_settings (
            key TEXT PRIMARY KEY,
            value TEXT
        )"""
    )

    cur.execute("SELECT COUNT(*) AS c FROM staff")
    roster_is_empty = cur.fetchone()["c"] == 0
    for s in STAFF:
        cur.execute("SELECT id FROM staff WHERE name=%s", (s["name"],))
        row = cur.fetchone()
        if row is None:
            if not roster_is_empty:
                # nicknames can be changed from the Employees tab, so a seed
                # name that is missing now is a rename - not someone to re-hire
                continue
            # first-run seed only - full_name/role/employment/target/daily_rate
            # and everything else become user-editable via the Employees tab
            # after this, so they're never touched again below
            cur.execute(
                "INSERT INTO staff (name, full_name, role, category, employment, target, daily_rate, monthly_salary, pto_entitlement) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                (
                    s["name"], s["full_name"], s["role"], s["category"], s["employment"],
                    s["target"], s["daily_rate"], s.get("monthly_salary"), s.get("pto_entitlement"),
                ),
            )
        else:
            # category is structural - the scheduling algorithm has logic
            # keyed to it, so it must always match the code, but every other
            # field is user-editable now and must survive app restarts
            cur.execute("UPDATE staff SET category=%s WHERE id=%s", (s["category"], row["id"]))

    # one-time login bootstrap - only runs if no superuser exists yet, so
    # it never re-fires (and never resets anyone's PIN) on later restarts
    cur.execute("SELECT id FROM app_users WHERE is_superuser = TRUE LIMIT 1")
    if cur.fetchone() is None:
        bootstrap_pin = secrets.token_hex(4)  # random 8-char hex PIN
        cur.execute(
            "INSERT INTO app_users (staff_name, display_name, is_superuser, login_enabled, pin_hash) "
            "VALUES (NULL, %s, TRUE, TRUE, %s)",
            ("Jomark", generate_password_hash(bootstrap_pin)),
        )
        print(
            f"\n{'=' * 60}\n"
            f"Superuser account created: Jomark\n"
            f"Initial PIN: {bootstrap_pin}\n"
            f"Log in with this once, then change it from the Employees tab.\n"
            f"{'=' * 60}\n",
            flush=True,
        )
        # Clare logs in by default too, per the original setup - no PIN
        # yet, set on her Employees card (Jomark or Clare herself once
        # she's logged in with a PIN someone gave her out of band)
        cur.execute(
            "INSERT INTO app_users (staff_name, display_name, is_superuser, login_enabled, pin_hash) "
            "VALUES ('Clare', 'Clare', FALSE, TRUE, NULL) ON CONFLICT (staff_name) DO NOTHING"
        )

    db.commit()
    db.close()


# ---------------------------------------------------------------------------
# Roster
# ---------------------------------------------------------------------------
# The STAFF list above is first-run seed data only. Once the app has run,
# the `staff` table is the source of truth: people can be hired and
# archived from the Employees tab, so anything that needs "who works
# here" has to ask the database rather than the constant.
ROSTER_FIELDS = (
    "id, name, full_name, role, category, employment, target, daily_rate, "
    "monthly_salary, pto_entitlement, active"
)


def fetch_roster(cur, include_archived=False):
    """Everyone currently on the books, in the order the schedule table
    shows them: by CATEGORY_ORDER, then insertion order within a category.

    Sorted here rather than in SQL so the one tuple above governs every
    caller - the table, the PDF and the payroll list all come through
    this function."""
    sql = f"SELECT {ROSTER_FIELDS} FROM staff"
    if not include_archived:
        sql += " WHERE active"
    cur.execute(sql + " ORDER BY id")
    rows = [dict(r) for r in cur.fetchall()]
    rank = {c: i for i, c in enumerate(CATEGORY_ORDER)}
    # an unknown category sorts after the known ones rather than crashing
    return sorted(rows, key=lambda r: (rank.get(r["category"], len(rank)), r["id"]))


SCHEDULE_GROUP_LABELS = {"sales": "Sales", "printing": "Printing"}


def schedule_group(row):
    """Which side of the shop someone works on, for the schedule's columns:
    the printing side is the machine operators - by category, or by role for
    someone (James) who is on the sales roster but runs the machines."""
    role = (row.get("role") or "").lower()
    return "printing" if row.get("category") == "machine" or "machine operator" in role else "sales"


def group_for_schedule(rows):
    """The schedule and its PDF: sales side first, then printing, each person
    keeping their usual order within it. Only the columns are regrouped -
    the roster order the generator and payroll use is left alone."""
    tagged = [{**r, "group": schedule_group(r)} for r in rows]
    return sorted(tagged, key=lambda r: r["group"] == "printing")  # stable


def schedule_group_runs(rows):
    """[(group, label, how many columns)] for the header band above the names."""
    runs = []
    for r in rows:
        if runs and runs[-1][0] == r["group"]:
            runs[-1][2] += 1
        else:
            runs.append([r["group"], SCHEDULE_GROUP_LABELS[r["group"]], 1])
    return runs


def roster(include_archived=False):
    """fetch_roster against the current request's connection."""
    return fetch_roster(get_db().cursor(), include_archived)


def roster_by_name(include_archived=True):
    """Lookup used to validate a :name route segment. Defaults to
    including archived staff - you still need to read a leaver's payroll
    and past schedule; the individual routes decide whether an archived
    person may be *changed*."""
    return {s["name"]: s for s in roster(include_archived)}


def hide_targets(rows):
    """Monthly day targets are management information - they invite
    comparison between staff and they're really a scheduling input, not
    something the team needs on their screens. Blank them out of any
    payload going to someone who isn't a manager, rather than merely
    hiding them in the page: the numbers shouldn't leave the server at
    all. Callers pass a list of roster dicts and get copies back."""
    if is_manager():
        return rows
    return [{**r, "target": None} for r in rows]


def roster_for_month(db, year, month):
    """Active staff, plus anyone archived who still has shifts that month
    so their history keeps its column in the table and the PDF."""
    cur = db.cursor()
    active = fetch_roster(cur, include_archived=False)
    first_day = date(year, month, 1)
    last_day = date(year, month, calendar.monthrange(year, month)[1])
    cur.execute(
        f"""SELECT {ROSTER_FIELDS} FROM staff
            WHERE NOT active AND id IN (
                SELECT DISTINCT staff_id FROM schedule WHERE date BETWEEN %s AND %s
            ) ORDER BY id""",
        (first_day.isoformat(), last_day.isoformat()),
    )
    return active + [dict(r) for r in cur.fetchall()]


# ---------------------------------------------------------------------------
# Scheduling algorithm
# ---------------------------------------------------------------------------
# Weekday numbers used throughout (Python's date.weekday()):
#   Mon=0, Tue=1, Wed=2, Thu=3, Fri=4, Sat=5, Sun=6
#
# Store hours:  Mon-Sat 8:00am-8:00pm | Sun 8:00am-5:00pm
# Sales shifts: Opening 8:00am-5:00pm | Closing 11:00am-8:00pm
# Machine ops:  fixed 9:00am-6:00pm, Mon-Fri only
#
# Part-timers are permanent Wednesday + Friday assist helpers, plus a
# share of the Sundays:
#   Wed  8:00am-5:00pm  covers the Opening slot
#   Fri  8:00am-12:00pm assist only - doesn't replace a full shift
#   Sun  8:00am-5:00pm  one of the two Sunday Opening slots
# A lone part-timer keeps at least 2 Sundays a month to rest; several
# take turns instead.
#
# Sundays always run 2 people on Opening (8-5). The 1st Sunday of the
# month is inventory day - the whole roster works.
#
# Holidays (Mon-Sat) run a skeleton crew: the manager, plus exactly one sales
# person to cover the other of Opening/Closing, and no machine operators. A
# holiday that falls on a Sunday keeps the Sunday rule above.
#
# Nothing below is keyed to a person's name: staff are picked up by
# category from the database, so hiring and archiving just work.
def compute_machine_roles(days, operators):
    """Weekly (Mon-Fri) Printer/Checker split across the machine
    operators. Exactly one Printer works each day and everyone else that
    day is a Checker, so coverage never depends on how many operators
    are on the roster.

    Printer days are shared out a week at a time: the week's days are
    divided as evenly as possible, with any remainder going to whoever
    has printed least so far, and each operator's days laid out as one
    block. With the usual two operators that reproduces the original
    behaviour exactly - one of them is "heavy" with 3 printer days and 2
    checker days, the other the reverse, alternating week to week."""
    if not operators:
        return {}

    weeks = {}
    for d in days:
        if d.weekday() <= 4:
            weeks.setdefault(d.isocalendar()[:2], []).append(d)  # (iso_year, iso_week)

    role_map = {}
    cumulative_printer = {n: 0 for n in operators}
    previous_heavy = None
    for key in sorted(weeks.keys()):
        week_days = sorted(weeks[key])
        n_days = len(week_days)
        # fewest printer days so far goes first; on a tie it's whoever
        # wasn't heavy last week, so an all-square roster alternates
        # rather than always favouring the same person
        order = sorted(
            operators,
            key=lambda nm: (cumulative_printer[nm], nm == previous_heavy, operators.index(nm)),
        )

        base, remainder = divmod(n_days, len(operators))
        printer_sequence = []
        for i, nm in enumerate(order):
            printer_sequence.extend([nm] * (base + (1 if i < remainder else 0)))

        for d, printer in zip(week_days, printer_sequence):
            role_map[d] = {nm: ("Printer" if nm == printer else "Checker") for nm in operators}
            cumulative_printer[printer] += 1
        previous_heavy = order[0]
    return role_map


def _part_timer_sunday_cover(part_timers, other_sundays):
    """Which part-timer (if any) takes each non-inventory Sunday.

    One part-timer keeps the original rule - they work most Sundays but
    always keep at least two a month to rest. Two or more simply take
    turns, which gives everyone plenty of Sundays off on its own and
    keeps the Sunday cap free for a full-timer."""
    cover = {}
    if not part_timers or not other_sundays:
        return cover

    if len(part_timers) == 1:
        if len(other_sundays) >= 4:
            resting = {other_sundays[1], other_sundays[3]}
        elif len(other_sundays) == 3:
            resting = {other_sundays[1], other_sundays[2]}
        else:
            resting = set(other_sundays)  # 0-2 Sundays: rest all of them
        for s in other_sundays:
            if s not in resting:
                cover[s] = part_timers[0]
        return cover

    for i, s in enumerate(other_sundays):
        cover[s] = part_timers[i % len(part_timers)]
    return cover


def started_by(start_text, day):
    """False only for someone whose start date is after `day`. No start date (the
    people who were here before it was asked) or one that can't be read means
    they are already working."""
    start_text = (start_text or "").strip()
    if not start_text:
        return True
    try:
        return date.fromisoformat(start_text) <= day
    except ValueError:
        return True


# A manager is rostered Mon-Sat except that she only works this many Saturdays
# a month (plus any holiday that falls on one - the manager always works those).
MANAGER_SATURDAYS_PER_MONTH = 2
# ...from this date on (the Jan 10, 2027 payroll onward, as the owner asked).
# Every earlier day keeps the old Mon-Sat pattern, so a past or current payroll,
# a 13th month absence count, or a regenerated earlier month all come out as
# they did before the rule.
MANAGER_SATURDAYS_FROM = date(2027, 1, 10)


def manager_working_saturdays(days):
    """The Saturdays of the month (given its dates) a manager is rostered: the
    2nd and 4th, so they are spread through the month and the first weekend,
    which holds the inventory Sunday, is off."""
    saturdays = [d for d in days if d.weekday() == 5]
    return set(saturdays[1::2][:MANAGER_SATURDAYS_PER_MONTH])


class ScheduleGenerationError(Exception):
    """The roster can't drive the generator (see generate_schedule)."""


def generate_schedule(year, month):
    """Builds and saves a month's schedule from whoever is on the roster.

    Staff are handled by category, not by name, so hiring or archiving
    someone is picked up automatically:

      machine   fixed Mon-Fri, one Printer + everyone else Checker
      sales_pt  fixed Wed Opening and Fri assist, plus a share of Sundays
      manager   fixed Mon-Sat, alternating Opening/Closing a week at a
                time; several managers are staggered so they don't all
                open the same week
      sales     the flexible pool - fills whatever Opening/Closing slots
                the fixed staff above haven't already covered, honouring
                monthly targets, the 6-day cap and 2-day off blocks
    """
    db = psycopg2.connect(DATABASE_URL, cursor_factory=RealDictCursor)
    cur = db.cursor()

    cur.execute("SELECT id, name, target, category, role, start_date FROM staff WHERE active ORDER BY id")
    staff_rows = {r["name"]: dict(r) for r in cur.fetchall()}

    def started(name, d):
        """Whether `name` has begun working here by day d (their start date)."""
        return started_by(staff_rows[name].get("start_date"), d)

    def names_in(category):
        return [n for n, r in staff_rows.items() if r["category"] == category]

    managers = names_in("manager")
    sales_pool = names_in("sales")
    part_timers = names_in("sales_pt")
    operators = names_in("machine")

    if not (managers or sales_pool or part_timers):
        raise ScheduleGenerationError(
            "There's nobody on the roster who can cover Opening or Closing shifts - "
            "add at least one manager or sales staff member first."
        )

    first_day = date(year, month, 1)
    last_day_num = calendar.monthrange(year, month)[1]
    last_day = date(year, month, last_day_num)

    # wipe any previous schedule for this month before regenerating
    cur.execute(
        "DELETE FROM schedule WHERE date BETWEEN %s AND %s",
        (first_day.isoformat(), last_day.isoformat()),
    )
    db.commit()

    days = [first_day + timedelta(days=i) for i in range(last_day_num)]
    assignments = {d: [] for d in days}

    # holidays Mon-Sat: the skeleton crew (see the notes above the generator).
    # The inventory Sunday is a Sunday, so it can never be one of these.
    holiday_days = {d for d in fetch_holidays(cur, first_day, last_day) if d.weekday() <= 5}
    # someone filed as sales staff but who runs the machines (James) is in the
    # sales pool for ordinary days, yet is a machine operator on a holiday
    machine_side = {n for n, r in staff_rows.items() if schedule_group(r) == "printing"}
    holiday_pool = [n for n in sales_pool if n not in machine_side]

    def add(d, name, label, time_range, detail=None):
        assignments[d].append({"name": name, "label": label, "time_range": time_range, "detail": detail})

    sundays = [d for d in days if d.weekday() == 6]
    first_sunday = sundays[0] if sundays else None
    other_sundays = sundays[1:]

    pt_sunday_cover = _part_timer_sunday_cover(part_timers, other_sundays)
    # operators don't work holidays, so those days aren't part of the weekly
    # Printer/Checker split (it divides the days that are left evenly)
    # (and only operators who have started are in the split on a given day)
    machine_role_map = {}
    role_segments = {}
    for d in days:
        if d not in holiday_days:
            role_segments.setdefault(tuple(n for n in operators if started(n, d)), []).append(d)
    for active_ops, seg_days in role_segments.items():
        machine_role_map.update(compute_machine_roles(seg_days, list(active_ops)))

    # 2nd Wednesday of the month is a guaranteed all-hands day (operators
    # and part-timers already work every Wednesday, so this just pulls the
    # manager and the sales pool in too)
    wednesdays = [d for d in days if d.weekday() == 2]
    second_wednesday = wednesdays[1] if len(wednesdays) >= 2 else None

    # spread extra coverage days evenly across the month (one per week,
    # Thursdays) instead of letting them fall wherever quota exhaustion
    # happens to land - which was clustering them at month-end
    spread_overlap_days = {d for d in days if d.weekday() == 3}  # every Thursday
    if second_wednesday is not None:
        spread_overlap_days.add(second_wednesday)
    spread_overlap_days -= holiday_days  # a holiday is a skeleton crew, not an all-hands day

    # --- Inventory day: everyone works -------------------------------
    if first_sunday is not None:
        for name in staff_rows:
            if started(name, first_sunday):
                add(first_sunday, name, "Inventory", SHIFT_TIME_RANGES["Inventory"])

    # --- Pass A: fixed assignments (machine operators + part-timers) ---
    for d in days:
        if d == first_sunday:
            continue
        wd = d.weekday()

        if d in holiday_days:
            # operators are off, and so are the part-timers (the one sales
            # person on a holiday comes from the sales pool - unless there
            # isn't one, in which case a part-timer takes it below)
            continue

        if wd <= 4 and operators:  # Mon-Fri
            roles = machine_role_map.get(d, {})
            for name in operators:
                if name in roles:
                    add(d, name, roles[name], SHIFT_TIME_RANGES[roles[name]])

        for name in part_timers:
            if not started(name, d):
                continue
            if wd == 2:  # Wednesday - covers the Opening slot
                add(d, name, "Opening", SHIFT_TIME_RANGES["Opening"])
            elif wd == 4:  # Friday - assist only, doesn't cover a slot
                add(d, name, "Half Day", SHIFT_TIME_RANGES["Half Day"])
            elif wd == 6 and pt_sunday_cover.get(d) == name:
                add(d, name, "Opening", SHIFT_TIME_RANGES["Opening"])

    # --- Pass A2: managers - fixed Mon-Sat, Sunday off -----------------
    # A manager alternates Opening/Closing a full week at a time rather
    # than day-to-day, and the alternation continues seamlessly across
    # month boundaries (whichever phase their last Opening/Closing day was
    # in carries forward) instead of resetting every time a month is
    # (re)generated. Managers with no history yet are staggered against
    # each other so two of them don't both open the same week. The day
    # after each month's inventory Sunday (which they work, like everyone
    # else) is an automatic rest day in lieu of the usual Sunday off.
    def _week_monday(d):
        return d - timedelta(days=d.weekday())

    manager_reference = {}
    for i, name in enumerate(managers):
        cur.execute(
            """SELECT schedule.date, schedule.shift_label FROM schedule
               JOIN staff ON schedule.staff_id = staff.id
               WHERE staff.name = %s AND schedule.shift_label IN ('Opening', 'Closing') AND schedule.date < %s
               ORDER BY schedule.date DESC LIMIT 1""",
            (name, first_day.isoformat()),
        )
        ref_row = cur.fetchone()
        if ref_row is not None:
            manager_reference[name] = (_week_monday(date.fromisoformat(ref_row["date"])), ref_row["shift_label"])
        else:
            manager_reference[name] = (_week_monday(first_day), "Opening" if i % 2 == 0 else "Closing")

    def manager_phase_for(name, d):
        ref_monday, ref_phase = manager_reference[name]
        weeks_diff = (_week_monday(d) - ref_monday).days // 7
        if weeks_diff % 2 == 0:
            return ref_phase
        return "Closing" if ref_phase == "Opening" else "Opening"

    comp_off = set()
    if first_sunday is not None:
        comp_monday = first_sunday + timedelta(days=1)
        if comp_monday in assignments:
            comp_off.add(comp_monday)

    manager_saturdays = manager_working_saturdays(days)
    for d in days:
        # the manager always works a holiday, even the rest day that would
        # otherwise follow the inventory Sunday
        if d.weekday() == 6 or (d in comp_off and d not in holiday_days):
            continue
        # only two Saturdays a month (the rest are the sales pool's to cover)
        if (d >= MANAGER_SATURDAYS_FROM and d.weekday() == 5
                and d not in manager_saturdays and d not in holiday_days):
            continue
        for name in managers:
            if not started(name, d):
                continue
            phase = manager_phase_for(name, d)
            add(d, name, phase, SHIFT_TIME_RANGES[phase])

    # a holiday with no sales pool to draw on: one part-timer covers the slot
    # the manager doesn't (they take turns), so the store still has two people
    if not holiday_pool and part_timers:
        for i, d in enumerate(sorted(holiday_days)):
            if d == first_sunday:
                continue
            held = {e["label"] for e in assignments[d]}
            label = "Closing" if "Opening" in held else "Opening"
            pts = [n for n in part_timers if started(n, d)]
            if pts:
                add(d, pts[i % len(pts)], label, SHIFT_TIME_RANGES[label])

    # --- Pass B: fill the sales pool, biasing toward 2-day-off blocks,
    #             capping consecutive work days at 6, spreading overlap
    #             days across the month, and keeping each person on
    #             blocks of the same shift type (max 4 days) instead of
    #             flipping Opening/Closing day to day ------------------
    OPEN = ("Opening", SHIFT_TIME_RANGES["Opening"])
    CLOSE = ("Closing", SHIFT_TIME_RANGES["Closing"])
    MAX_CONSECUTIVE_DAYS = 6
    MAX_SAME_TYPE_STREAK = 4
    SUNDAY_MAX_WORKERS = 2

    def day_requirement(d):
        """Shift labels the sales pool still has to fill that day, after
        the fixed-schedule staff above are accounted for. Reading the
        coverage back off the assignments made so far means this doesn't
        care who provided it - a manager's weekly phase, a part-timer's
        Wednesday, or nobody at all."""
        covered = {"Opening": 0, "Closing": 0}
        for entry in assignments[d]:
            if entry["label"] in covered:
                covered[entry["label"]] += 1

        if d.weekday() == 6:  # Sunday: whole store capped at 2, all on Opening
            return [OPEN] * max(0, SUNDAY_MAX_WORKERS - covered["Opening"])

        remaining = []
        for slot in (OPEN, CLOSE):
            if covered[slot[0]] > 0:
                covered[slot[0]] -= 1
            else:
                remaining.append(slot)
        return remaining

    # A sales person with no monthly target set is treated as full-time
    # (Mon-Sat); the 6-day cap and off-pairing below still apply.
    # Someone who starts mid-month only owes the days from their start date, so
    # the target is pro-rated to those (a full month works out exactly as before).
    avail_days = {n: [d for d in days if started(n, d)] for n in sales_pool}
    targets = {}
    for n in sales_pool:
        mine = avail_days[n]
        if staff_rows[n]["target"]:
            targets[n] = (
                staff_rows[n]["target"]
                if len(mine) == last_day_num
                else round(staff_rows[n]["target"] * len(mine) / last_day_num)
            )
        else:
            targets[n] = len(mine) - sum(1 for d in mine if d.weekday() == 6)
    off_needed = {n: max(0, len(avail_days[n]) - targets[n]) for n in sales_pool}
    consecutive_worked = {n: 0 for n in sales_pool}
    shift_state = {n: {"type": None, "streak": 0} for n in sales_pool}

    def assign_day_labels(working_today, labels_needed):
        """Keep each person on their current Opening/Closing streak (up to
        MAX_SAME_TYPE_STREAK days) where possible. People who've hit the
        cap MUST switch - they get priority pick of a different label so
        a continuer's preference never bumps them back onto their maxed
        type. Returns list of (name, label, time_range)."""
        remaining_labels = list(labels_needed)
        people = list(working_today)
        assigned = []

        forced_switch = [
            p for p in people
            if shift_state[p]["type"] is not None and shift_state[p]["streak"] >= MAX_SAME_TYPE_STREAK
        ]
        continuers = [
            p for p in people
            if p not in forced_switch
            and shift_state[p]["type"] is not None
            and shift_state[p]["streak"] < MAX_SAME_TYPE_STREAK
        ]

        # forced switchers go first - they must NOT get their maxed-out type
        for p in forced_switch:
            maxed_type = shift_state[p]["type"]
            idx = next((i for i, (lbl, _tr) in enumerate(remaining_labels) if lbl != maxed_type), None)
            if idx is not None:
                lbl, tr = remaining_labels.pop(idx)
                assigned.append((p, lbl, tr))
                people.remove(p)

        # continuers get their matching label if one's still available
        for p in continuers:
            if p not in people:
                continue
            want = shift_state[p]["type"]
            idx = next((i for i, (lbl, _tr) in enumerate(remaining_labels) if lbl == want), None)
            if idx is not None:
                lbl, tr = remaining_labels.pop(idx)
                assigned.append((p, lbl, tr))
                people.remove(p)

        # everyone left (fresh starts, unmatched continuers, or a forced
        # switcher with no alternative available) takes what's left
        for p in list(people):
            if not remaining_labels:
                break
            lbl, tr = remaining_labels.pop(0)
            assigned.append((p, lbl, tr))
            people.remove(p)

        for person, lbl, _tr in assigned:
            state = shift_state[person]
            if state["type"] == lbl:
                state["streak"] += 1
            else:
                state["type"] = lbl
                state["streak"] = 1
        return assigned

    off_streak_person = None
    off_streak_remaining = 0
    extra_toggle = 0

    for d in days:
        pool_d = [n for n in sales_pool if started(n, d)]  # nobody is rostered before their start date
        if d == first_sunday:
            # inventory day: everyone works it, but it's a distinct task -
            # counts toward the 6-day work cap, but breaks any
            # Opening/Closing streak (like a day off would)
            for n in pool_d:
                consecutive_worked[n] += 1
                shift_state[n] = {"type": None, "streak": 0}
            continue
        required = day_requirement(d)

        if d in holiday_days:
            # Skeleton crew: the manager (already in) plus exactly as many from
            # the sales pool as the day still needs (one), and nobody from the
            # machine side. Everyone else is off whatever their day-off quota
            # says - like the Sunday cap, this is a hard limit, not a target.
            cap = MAX_CONSECUTIVE_DAYS
            fresh = [n for n in holiday_pool if n in pool_d and consecutive_worked[n] < cap]
            # the person who most needs the days (fewest days off still owed)
            # and has worked the fewest in a row takes it
            fresh.sort(key=lambda n: (off_needed[n], consecutive_worked[n]))
            rest = [n for n in holiday_pool if n in pool_d and n not in fresh]
            rest.sort(key=lambda n: consecutive_worked[n])  # only if everyone is at the cap
            working_today = (fresh + rest)[: len(required)]
            offs_today = [n for n in pool_d if n not in working_today]
            for n in offs_today:
                off_needed[n] -= 1
            for name, label, time_range in assign_day_labels(working_today, list(required)):
                add(d, name, label, time_range)
            for n in offs_today:
                consecutive_worked[n] = 0
                shift_state[n] = {"type": None, "streak": 0}
            for n in working_today:
                consecutive_worked[n] += 1
            continue

        allowed_off = max(0, len(pool_d) - len(required))
        if d in spread_overlap_days:
            allowed_off = 0  # designated all-hands / spread coverage day

        offs_today = []

        # mandatory rest: nobody works more than MAX_CONSECUTIVE_DAYS in a row.
        # The day before inventory day uses a tighter threshold, since
        # inventory day unconditionally forces everyone to work - without
        # this, someone could hit the cap right as inventory day forces
        # a 7th straight day on them.
        cap_today = MAX_CONSECUTIVE_DAYS
        if first_sunday is not None and d == first_sunday - timedelta(days=1):
            cap_today = MAX_CONSECUTIVE_DAYS - 1
        mandatory = [n for n in pool_d if consecutive_worked[n] >= cap_today]
        mandatory.sort(key=lambda n: consecutive_worked[n], reverse=True)

        # rare edge case: more people hit the cap than the day can spare on
        # a Sunday a part-timer was due to rest - pull one in as backup so
        # they can actually rest
        if len(mandatory) > allowed_off and d.weekday() == 6:
            resting_pt = next(
                (n for n in part_timers if not any(a["name"] == n for a in assignments[d])), None
            )
            if resting_pt is not None:
                add(d, resting_pt, "Opening", SHIFT_TIME_RANGES["Opening"])
                required = required[1:]  # the part-timer now covers one Opening slot
                allowed_off = max(0, len(pool_d) - len(required))

        for n in mandatory:
            if n in offs_today:
                continue
            if len(offs_today) >= allowed_off:
                # last resort: rest still wins over the minimum-coverage target
                # on the very rare day this can't be avoided otherwise
                pass
            offs_today.append(n)
            off_needed[n] -= 1

        if (
            off_streak_person
            and off_streak_person not in offs_today
            and off_streak_remaining > 0
            and len(offs_today) < allowed_off
            and off_needed[off_streak_person] > 0
        ):
            offs_today.append(off_streak_person)
            off_needed[off_streak_person] -= 1
            off_streak_remaining -= 1
            if off_streak_remaining == 0 or off_needed[off_streak_person] == 0:
                off_streak_person = None

        while len(offs_today) < allowed_off:
            candidates = [n for n in pool_d if n not in offs_today and off_needed[n] > 0]
            if not candidates:
                break
            candidates.sort(key=lambda n: off_needed[n], reverse=True)
            chosen = candidates[0]
            offs_today.append(chosen)
            off_needed[chosen] -= 1
            if off_streak_person is None and off_needed[chosen] > 0:
                off_streak_person = chosen
                off_streak_remaining = 1  # try to pair with tomorrow too

        # Sunday is hard-capped at 2 total workers - if quota exhaustion left
        # nobody "needing" an off day, still force enough rest to hit the cap
        if d.weekday() == 6:
            while len(offs_today) < allowed_off:
                candidates = [n for n in pool_d if n not in offs_today]
                if not candidates:
                    break
                candidates.sort(key=lambda n: off_needed[n], reverse=True)
                chosen = candidates[0]
                offs_today.append(chosen)
                off_needed[chosen] -= 1

        working_today = [n for n in pool_d if n not in offs_today]

        # more workers than required labels (nobody needed an off day) ->
        # natural busy-day overlap; double up on Opening/Closing (not Support).
        # Sunday never gets this - it's capped at 2 workers total.
        labels_needed = list(required)
        if d.weekday() != 6:
            extra = len(working_today) - len(labels_needed)
            for _ in range(extra):
                labels_needed.append(OPEN if extra_toggle % 2 == 0 else CLOSE)
                extra_toggle += 1

        for name, label, time_range in assign_day_labels(working_today, labels_needed):
            add(d, name, label, time_range)

        for n in offs_today:
            consecutive_worked[n] = 0
            shift_state[n] = {"type": None, "streak": 0}  # fresh start after a break
        for n in working_today:
            consecutive_worked[n] += 1

    # --- Pass C: smooth out isolated single-work-day "sandwiches" ------
    # (Off, Work, Off) within the sales pool. Best-effort, single forward
    # pass, checked per-person (a lone work day can be isolated even on a
    # day someone else also works - an overlap day): an isolated day that's
    # part of an overlap just gets dropped, otherwise it's handed to a
    # colleague who's already working either side of it. Either way, only
    # applied while the person losing the day is still within
    # SANDWICH_FIX_TOLERANCE days of their monthly target - fixing
    # sandwiches shouldn't come at the cost of meaningfully undershooting
    # someone's quota (and pay).
    SANDWICH_FIX_TOLERANCE = 1
    if len(sales_pool) >= 2:

        def _entry_for(d, name):
            return next((e for e in assignments[d] if e["name"] == name), None)

        def _works(d, name):
            # Inventory counts as worked here: it's a full day on duty, so
            # the day after inventory Sunday isn't an "isolated" work day
            e = _entry_for(d, name)
            return e is not None and e["label"] in ("Opening", "Closing", "Inventory")

        def _consecutive_run(name, idx, direction):
            count = 0
            i = idx + direction
            while 0 <= i < len(days) and _works(days[i], name):
                count += 1
                i += direction
            return count

        for i, d in enumerate(days):
            if d == first_sunday:
                continue
            prev_d = days[i - 1] if i > 0 else None
            next_d = days[i + 1] if i < len(days) - 1 else None

            def _isolated(name, day=d, previous=prev_d, following=next_d):
                return (
                    _works(day, name)
                    and (previous is None or not _works(previous, name))
                    and (following is None or not _works(following, name))
                )

            isolated_people = [n for n in sales_pool if _isolated(n)]
            if len(isolated_people) != 1:
                continue  # nobody to fix, or everyone here is isolated - no clean fix

            worker = isolated_people[0]
            if off_needed[worker] < -SANDWICH_FIX_TOLERANCE:
                continue  # no target slack left to give this day up

            # A lone day may only be dropped outright if it really was
            # spare coverage - that is, somebody else on duty holds the
            # SAME shift. Dropping a person whose label nobody else has
            # would leave the store with no Opening (or no Closing) that
            # day, which is how Mondays after inventory Sunday used to end
            # up with nobody opening.
            worker_entry = _entry_for(d, worker)
            duplicated = any(
                e["name"] != worker and e["label"] == worker_entry["label"] for e in assignments[d]
            )
            if duplicated:
                assignments[d] = [e for e in assignments[d] if e["name"] != worker]
                off_needed[worker] -= 1
                continue
            if any(_works(d, n) for n in sales_pool if n != worker):
                continue  # colleague on duty but on the other shift - worker's slot is needed

            # hand it to a colleague who is already working either side of
            # it, and whose run can absorb one more day
            replacement = next(
                (
                    n
                    for n in sales_pool
                    if n != worker
                    and not (d in holiday_days and n in machine_side)  # never hand a holiday to the machine side
                    and started(n, d)
                    and not _works(d, n)
                    and not _isolated(n)
                    and ((prev_d is not None and _works(prev_d, n)) or (next_d is not None and _works(next_d, n)))
                    and _consecutive_run(n, i, -1) + 1 + _consecutive_run(n, i, 1) <= MAX_CONSECUTIVE_DAYS
                ),
                None,
            )
            if replacement is None:
                continue

            _entry_for(d, worker)["name"] = replacement
            off_needed[worker] -= 1

    # --- persist -------------------------------------------------------
    counts = {n: 0 for n in staff_rows}
    for d in days:
        for a in assignments[d]:
            if not started(a["name"], d):
                continue  # belt and braces: nobody is saved before their start date
            staff_id = staff_rows[a["name"]]["id"]
            cur.execute(
                "INSERT INTO schedule (staff_id, date, shift_label, time_range, detail) VALUES (%s,%s,%s,%s,%s)",
                (staff_id, d.isoformat(), a["label"], a["time_range"], a["detail"]),
            )
            counts[a["name"]] += 1
    db.commit()
    db.close()
    return counts


HOLIDAY_WORK_LABELS = ("Opening", "Closing", "Half Day", "Inventory", "Printer", "Checker")


def plan_holiday_staffing(cur, start, end):
    """What it would take to put the holidays in start..end (Mon-Sat only) on
    the skeleton crew in a schedule that already exists: the manager works, one
    sales person covers the other of Opening/Closing, and nobody from the
    machines works. Leave days (Paid Time Off) are never touched.

    Returns one dict per holiday that needs changes - {date, name, type,
    keep, remove, add, change, note} - and leaves out holidays whose month has
    no schedule yet (the generator does the right thing when it builds one) and
    holidays already staffed this way. Nothing is written."""
    holidays = {d: h for d, h in fetch_holidays(cur, start, end).items() if d.weekday() <= 5}
    if not holidays:
        return []
    cur.execute("SELECT id, name, category, role, start_date FROM staff WHERE active ORDER BY id")
    staff = [dict(r) for r in cur.fetchall()]
    by_id = {p["id"]: p for p in staff}
    all_managers = [p for p in staff if p["category"] == "manager"]
    machines = {p["id"] for p in staff if schedule_group(p) == "printing"}
    all_sales_side = [p for p in staff if p["category"] in ("sales", "sales_pt") and p["id"] not in machines]

    cur.execute("SELECT staff_id, date, shift_label FROM schedule WHERE date BETWEEN %s AND %s",
                (start.isoformat(), end.isoformat()))
    labels, days_worked = {}, {}
    for r in cur.fetchall():
        labels[(r["staff_id"], r["date"])] = r["shift_label"]
        if r["shift_label"] in HOLIDAY_WORK_LABELS:
            days_worked[r["staff_id"]] = days_worked.get(r["staff_id"], 0) + 1

    plans = []
    for day, h in sorted(holidays.items()):
        iso = day.isoformat()
        today_rows = {sid: lab for (sid, d), lab in labels.items() if d == iso}
        if not today_rows:
            continue  # nothing scheduled for that day: the month hasn't been built
        item = {"date": iso, "name": h["name"], "type": h["type"], "keep": [], "remove": [], "add": [], "change": [], "note": ""}
        notes = []
        # someone who starts after this holiday can't be put on it
        managers = [p for p in all_managers if started_by(p["start_date"], day)]
        sales_side = [p for p in all_sales_side if started_by(p["start_date"], day)]

        def label_of(p):
            return today_rows.get(p["id"])

        # the manager: a must
        manager_label = None
        for m in managers:
            lab = label_of(m)
            if lab in HOLIDAY_WORK_LABELS:
                item["keep"].append({"name": m["name"], "label": lab})
                manager_label = manager_label or lab
            elif lab == "Paid Time Off":
                notes.append(f"{m['name']} is on leave")
            else:
                item["add"].append({"name": m["name"], "staff_id": m["id"], "label": "Opening"})
                manager_label = manager_label or "Opening"

        # the one sales person covers the other of Opening / Closing
        need = "Closing" if manager_label in (None, "Opening", "Half Day", "Inventory") else "Opening"
        working = [(p, label_of(p)) for p in sales_side if label_of(p) in HOLIDAY_WORK_LABELS]
        pick = (
            next(((p, lab) for p, lab in working if p["category"] == "sales" and lab == need), None)
            or next(((p, lab) for p, lab in working if lab == need), None)
            or next(((p, lab) for p, lab in working if p["category"] == "sales"), None)
            or (working[0] if working else None)
        )
        if pick is not None:
            p, lab = pick
            if lab == need:
                item["keep"].append({"name": p["name"], "label": lab})
            else:
                item["change"].append({"name": p["name"], "staff_id": p["id"], "from": lab, "to": need})
        else:
            free = [p for p in sales_side if label_of(p) != "Paid Time Off"]
            free.sort(key=lambda p: (p["category"] != "sales", days_worked.get(p["id"], 0), p["id"]))
            if free:
                item["add"].append({"name": free[0]["name"], "staff_id": free[0]["id"], "label": need})
            else:
                notes.append("no sales staff available to cover")

        chosen = {pick[0]["id"]} if pick else {a["staff_id"] for a in item["add"] if a["staff_id"] not in {m["id"] for m in managers}}
        for p in sales_side:
            if p["id"] not in chosen and label_of(p) in HOLIDAY_WORK_LABELS:
                item["remove"].append({"name": p["name"], "staff_id": p["id"], "label": label_of(p)})
        for pid in machines:
            if label_of(by_id[pid]) in HOLIDAY_WORK_LABELS:
                item["remove"].append({"name": by_id[pid]["name"], "staff_id": pid, "label": label_of(by_id[pid])})

        item["note"] = "; ".join(notes)
        if item["remove"] or item["add"] or item["change"]:
            plans.append(item)
    return plans


def apply_holiday_staffing(cur, plans):
    """Carry out plan_holiday_staffing's plan. Caller commits."""
    for item in plans:
        for r in item["remove"]:
            cur.execute("DELETE FROM schedule WHERE staff_id=%s AND date=%s", (r["staff_id"], item["date"]))
        for c in item["change"]:
            cur.execute("UPDATE schedule SET shift_label=%s, time_range=%s WHERE staff_id=%s AND date=%s",
                        (c["to"], SHIFT_TIME_RANGES[c["to"]], c["staff_id"], item["date"]))
        for a in item["add"]:
            cur.execute("DELETE FROM schedule WHERE staff_id=%s AND date=%s", (a["staff_id"], item["date"]))
            cur.execute("INSERT INTO schedule (staff_id, date, shift_label, time_range, detail) VALUES (%s,%s,%s,%s,NULL)",
                        (a["staff_id"], item["date"], a["label"], SHIFT_TIME_RANGES[a["label"]]))


def fetch_schedule_days(db, year, month, roster_names=None):
    """Returns the list of per-day schedule dicts for a given month.
    roster_names drives the "Off Today" column - pass the same roster the
    table renders columns for, so a leaver isn't listed as off forever."""
    if roster_names is None:
        roster_names = [s["name"] for s in roster_for_month(db, year, month)]
    cur = db.cursor()
    first_day = date(year, month, 1)
    last_day_num = calendar.monthrange(year, month)[1]
    last_day = date(year, month, last_day_num)

    cur.execute(
        """SELECT schedule.date, staff.name, staff.category, schedule.shift_label,
                  schedule.time_range, schedule.detail
           FROM schedule
           JOIN staff ON schedule.staff_id = staff.id
           WHERE date BETWEEN %s AND %s
           ORDER BY date""",
        (first_day.isoformat(), last_day.isoformat()),
    )
    rows = [dict(r) for r in cur.fetchall()]

    by_date = {}
    for r in rows:
        by_date.setdefault(r["date"], []).append(r)
    month_holidays = fetch_holidays(cur, first_day, last_day)

    days = []
    for i in range(last_day_num):
        d = first_day + timedelta(days=i)
        diso = d.isoformat()
        entries = by_date.get(diso, [])
        working_names = set(e["name"] for e in entries)
        off_names = [n for n in roster_names if n not in working_names]
        days.append(
            {
                "date": diso,
                "day_num": d.day,
                "weekday": d.strftime("%A"),
                "weekday_short": d.strftime("%a"),
                "holiday": month_holidays.get(d),
                "entries": entries,
                "off": off_names,
            }
        )
    return days


# ---------------------------------------------------------------------------
# Payroll
# ---------------------------------------------------------------------------
def payroll_period_range(year, month, payday):
    """payday is 10 or 25. The 10th payout covers the 25th of the prior
    month through the 9th of this month; the 25th payout covers the 10th
    through the 24th of this month. Returns (start_date, end_date, pay_date)."""
    pay_date = date(year, month, payday)
    if payday == 10:
        prev_month = 12 if month == 1 else month - 1
        prev_year = year - 1 if month == 1 else year
        start = date(prev_year, prev_month, 25)
        end = date(year, month, 9)
    else:
        start = date(year, month, 10)
        end = date(year, month, 24)
    return start, end, pay_date


def _manager_comp_off_dates(start, end):
    """Dates in [start, end] that are automatic compensatory rest days for
    a fixed-schedule manager: the day after each month's 1st Sunday
    (mandatory inventory day) that falls in range. Mirrors the same rule
    applied when the schedule is generated (see generate_schedule)."""
    comp_dates = set()
    y, m = start.year, start.month
    while (y, m) <= (end.year, end.month):
        for day_num in range(1, 8):  # the 1st Sunday always falls within days 1-7
            d = date(y, m, day_num)
            if d.weekday() == 6:
                comp = d + timedelta(days=1)
                if start <= comp <= end:
                    comp_dates.add(comp)
                break
        m += 1
        if m == 13:
            m = 1
            y += 1
    return comp_dates


def _manager_absence_deduction(dates_worked, start, end, per_day_rate, holiday_dates=frozenset()):
    """Mon-Sat is the expected work pattern for a fixed-salary manager
    (Sunday is her standing day off, aside from the mandatory inventory
    Sunday). From MANAGER_SATURDAYS_FROM, Saturdays are not deducted at all,
    since she is only rostered for two a month. The day after that
    inventory Sunday is an automatic compensatory rest day, not an
    absence. Each other unreported working
    day deducts per_day_rate, offset 1-for-1 by any additional
    (non-inventory) Sunday actually worked in the same cutoff. A holiday
    she does not work is paid in her salary, so it is never an absence."""
    comp_off = _manager_comp_off_dates(start, end)
    absences = 0
    sundays_worked = 0
    d = start
    while d <= end:
        if d.weekday() == 6:
            is_inventory_sunday = d.day <= 7
            if not is_inventory_sunday and d in dates_worked:
                sundays_worked += 1
        elif (not (d.weekday() == 5 and d >= MANAGER_SATURDAYS_FROM)
              and d not in comp_off and d not in dates_worked and d not in holiday_dates):
            absences += 1
        d += timedelta(days=1)
    deductible_days = max(0, absences - sundays_worked)
    return round(deductible_days * per_day_rate, 2)


def cash_advance_balances(cur, staff_ids=None):
    """Outstanding cash advance per staff id.

    Advances are the ledger; repayments are the per-cutoff `cash_advance`
    deductions already recorded on payroll_extras, so the balance can
    never drift from what payroll actually withheld. Only repayments from
    the first advance onward are counted - deductions saved before this
    ledger existed have no advance to pay off and would otherwise show up
    as a credit."""
    where = ""
    params = []
    if staff_ids is not None:
        if not staff_ids:
            return {}
        where = " WHERE staff_id = ANY(%s)"
        params = [list(staff_ids)]

    cur.execute(
        f"SELECT staff_id, SUM(amount) AS granted, MIN(date_granted) AS first_date "
        f"FROM cash_advances{where} GROUP BY staff_id",
        params,
    )
    granted = {r["staff_id"]: (float(r["granted"] or 0), r["first_date"]) for r in cur.fetchall()}
    if not granted:
        return {}

    balances = {}
    for staff_id, (total_granted, first_date) in granted.items():
        cur.execute(
            "SELECT COALESCE(SUM(cash_advance), 0) AS repaid FROM payroll_extras "
            "WHERE staff_id=%s AND pay_date >= %s",
            (staff_id, first_date),
        )
        repaid = float(cur.fetchone()["repaid"] or 0)
        balances[staff_id] = {
            "granted": round(total_granted, 2),
            "repaid": round(repaid, 2),
            "outstanding": round(max(0.0, total_granted - repaid), 2),
        }
    return balances


def _undertime_hourly_rate(staff_row):
    """What one hour of undertime costs this person. Daily-rate staff get
    their own rate over an 8-hour paid day; fixed-salary staff get the same
    26-day divisor the absence deduction already uses, so an hour missed
    is priced consistently however someone is paid."""
    if staff_row.get("monthly_salary"):
        return staff_row["monthly_salary"] / 26 / PAID_HOURS_PER_DAY
    return (staff_row.get("daily_rate") or 0) / PAID_HOURS_PER_DAY


def payroll_order(row):
    """The payroll list and the payslips: the manager first, then the staff,
    then the machine operators last; within each group the same order as the
    schedule (category, then roster order)."""
    if row["category"] == "manager":
        rank = 0
    elif schedule_group(row) == "printing":
        rank = 2
    else:
        rank = 1
    category_rank = CATEGORY_ORDER.index(row["category"]) if row["category"] in CATEGORY_ORDER else len(CATEGORY_ORDER)
    return (rank, category_rank, row["id"])


def fetch_cup_day_shifts(cur, start_iso, end_iso):
    """{date: [{shift_no, quantity, staff: {"Printer": {ids}, "Checker": {ids}}}]}
    for the days in range that were given their own shifts."""
    cur.execute(
        "SELECT date, shift_no, quantity FROM cup_day_shifts WHERE date BETWEEN %s AND %s ORDER BY date, shift_no",
        (start_iso, end_iso),
    )
    days = {}
    index = {}
    for r in cur.fetchall():
        shift = {"shift_no": r["shift_no"], "quantity": r["quantity"], "staff": {"Printer": set(), "Checker": set()}}
        days.setdefault(r["date"], []).append(shift)
        index[(r["date"], r["shift_no"])] = shift
    if index:
        cur.execute(
            "SELECT date, shift_no, staff_id, role FROM cup_day_shift_staff WHERE date BETWEEN %s AND %s",
            (start_iso, end_iso),
        )
        for r in cur.fetchall():
            shift = index.get((r["date"], r["shift_no"]))
            if shift is not None:
                shift["staff"][r["role"]].add(r["staff_id"])
    return days


# ---------------------------------------------------------------------------
# Holidays and holiday pay
#
#   Regular holiday        worked: 200% of the day     not worked: no work, no pay
#                          (or 100%, if "pay regular holidays not worked" is switched on)
#   Special non-working    worked: 130% of the day     not worked: no work, no pay
#
# Base pay already counts a worked day at 100%, so holiday pay is only the part
# on top of it - its own payslip line. Two groups differ on a day not worked,
# and that difference is decided here and only here:
#
#   daily-rate staff  a holiday not worked is not paid (no work, no pay). Only
#                     when "pay regular holidays not worked" is switched on is
#                     a regular one paid (+100% of the day) - and then only if
#                     they worked in the 7 days before it.
#   the salaried      the monthly salary already pays every day, so nothing is
#   manager           added for a holiday not worked and it is never counted as
#                     an absence; a holiday worked adds the premium on top.
#
# A day of Paid Time Off on a holiday is already paid in full, so nothing more.
# Not modelled: a holiday that is also a rest day (a higher rate), and overtime
# on a holiday (the flat OT rate is a separate question).
# ---------------------------------------------------------------------------
HOLIDAY_REGULAR_EXTRA = 1.0  # a regular holiday: +100% on top of the day
HOLIDAY_SPECIAL_EXTRA = 0.30  # a special non-working day worked: +30%
HOLIDAY_LOOKBACK_DAYS = 7  # "present the working day before", read as worked in the week before
HOLIDAY_PAY_DEFAULT_FROM = date(2026, 11, 10)  # the first cutoff not yet paid when this was built


def _easter(year):
    """Easter Sunday (the anonymous Gregorian algorithm)."""
    a, b, c = year % 19, year // 100, year % 100
    d, e = b // 4, b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    L = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * L) // 451
    month = (h + L - 7 * m + 114) // 31
    day = (h + L - 7 * m + 114) % 31 + 1
    return date(year, month, day)


def standard_holidays(year):
    """The holidays fixed by law (and Holy Week, worked out from Easter) as
    [(date, name, type)]. The days proclaimed each year - Eid'l Fitr and
    Eid'l Adha, Chinese New Year, 24 and 31 December and any one-off - are
    announced by proclamation and have to be added by hand."""
    easter = _easter(year)
    last_monday_aug = max(d for d in (date(year, 8, n) for n in range(25, 32)) if d.weekday() == 0)
    return [
        (date(year, 1, 1), "New Year's Day", "regular"),
        (easter - timedelta(days=3), "Maundy Thursday", "regular"),
        (easter - timedelta(days=2), "Good Friday", "regular"),
        (easter - timedelta(days=1), "Black Saturday", "special"),
        (date(year, 4, 9), "Araw ng Kagitingan", "regular"),
        (date(year, 5, 1), "Labor Day", "regular"),
        (date(year, 6, 12), "Independence Day", "regular"),
        (date(year, 8, 21), "Ninoy Aquino Day", "special"),
        (last_monday_aug, "National Heroes Day", "regular"),
        (date(year, 11, 1), "All Saints' Day", "special"),
        (date(year, 11, 30), "Bonifacio Day", "regular"),
        (date(year, 12, 8), "Feast of the Immaculate Conception", "special"),
        (date(year, 12, 25), "Christmas Day", "regular"),
        (date(year, 12, 30), "Rizal Day", "regular"),
    ]


def seed_standard_holidays(cur, year, set_by="standard list"):
    """Add a year's standard holidays (never overwriting one that is there) and
    note the year as done. Returns how many were added."""
    added = 0
    for d, name, kind in standard_holidays(year):
        cur.execute(
            "INSERT INTO holidays (date, name, type, set_by) VALUES (%s,%s,%s,%s) ON CONFLICT (date) DO NOTHING",
            (d, name, kind, set_by),
        )
        added += cur.rowcount
    cur.execute("INSERT INTO holiday_seeded_years (year) VALUES (%s) ON CONFLICT DO NOTHING", (year,))
    return added


def holiday_settings(cur):
    """{enabled, pay_from, pay_unworked}: whether holiday pay is switched on, the
    first date it applies to (earlier cutoffs are left exactly as they were), and
    whether a regular holiday that was not worked is still paid (off: no work, no
    pay)."""
    cur.execute(
        "SELECT key, value FROM payroll_settings "
        "WHERE key IN ('holiday_pay_enabled', 'holiday_pay_from', 'holiday_pay_unworked')"
    )
    saved = {r["key"]: r["value"] for r in cur.fetchall()}
    try:
        pay_from = date.fromisoformat(saved["holiday_pay_from"])
    except (KeyError, ValueError):
        pay_from = HOLIDAY_PAY_DEFAULT_FROM
    return {
        "enabled": saved.get("holiday_pay_enabled", "1") != "0",
        "pay_from": pay_from,
        "pay_unworked": saved.get("holiday_pay_unworked", "0") == "1",
    }


def fetch_holidays(cur, start, end):
    """{date: {name, type}} for the holidays between two dates."""
    cur.execute("SELECT date, name, type FROM holidays WHERE date BETWEEN %s AND %s ORDER BY date", (start, end))
    return {r["date"]: {"name": r["name"], "type": r["type"]} for r in cur.fetchall()}


def holiday_pay_lines(person, per_day_rate, holidays, labels, worked_dates, pay_unworked=False):
    """What one person is owed for holidays: one line per holiday in the
    cutoff, each with the status that explains the amount (see the rules
    above). `labels` maps (staff id, ISO date) to that day's shift;
    `worked_dates` is the set of dates this person has a schedule row."""
    salaried = bool(person.get("monthly_salary"))
    lines = []
    for day, h in sorted(holidays.items()):
        label = labels.get((person["id"], day.isoformat()))
        on_leave = label == "Paid Time Off"
        worked = label is not None and not on_leave
        fraction = SHIFT_DAY_FRACTION.get(label, 1.0) if worked else 0.0
        amount, status = 0.0, ""
        if h["type"] == "regular":
            if on_leave:
                status = "on paid leave - already paid"
            elif worked:
                # a daily-rate person's half day still earns the full holiday
                # day (200% on the hours worked + 100% on the rest)
                amount = per_day_rate * HOLIDAY_REGULAR_EXTRA * (fraction if salaried else 1.0)
                status = "worked - double pay"
            elif salaried:
                status = "not worked - paid in the monthly salary"
            elif not pay_unworked:
                status = "not worked - no work, no pay"
            elif any(0 < (day - d).days <= HOLIDAY_LOOKBACK_DAYS for d in worked_dates):
                amount = per_day_rate * HOLIDAY_REGULAR_EXTRA
                status = "not worked - holiday pay"
            else:
                status = "not worked - didn't work the week before, no holiday pay"
        else:
            if worked:
                amount = per_day_rate * HOLIDAY_SPECIAL_EXTRA * fraction
                status = "worked - 130%"
            else:
                status = "not worked - no work, no pay" if not on_leave else "on paid leave - already paid"
        lines.append({"date": day.isoformat(), "name": h["name"], "type": h["type"], "status": status, "amount": round(amount, 2)})
    return lines


def cup_bonus_lines(sid, role_days, cup_counts, custom_days, quota_changes, rate_changes, off_from=None):
    """Every peso of one person's cup bonus, one line per day (or per shift on
    a day with named shifts): the cups, the quota, what is left over, the rate
    and the amount. The payroll adds these up and the Cup Bonus page shows
    them, so the two can never disagree.

    role_days: [(date, "Printer"/"Checker")] from the schedule. A day with
    named shifts ignores that and is paid from the shifts instead."""
    lines = []

    def add(d_iso, shift_no, role, cups, source):
        if off_from and d_iso >= off_from:  # no bonus from this day on
            return
        quota = cup_quota_on(quota_changes, d_iso)
        qualifying = max(0, cups - quota)
        rate = cup_rate_on(rate_changes, sid, d_iso, role)
        lines.append({
            "date": d_iso, "shift": shift_no, "role": role, "cups": cups, "quota": quota,
            "qualifying": qualifying, "rate": rate, "amount": round(qualifying * rate, 2), "source": source,
        })

    for d_iso, role in role_days:
        if d_iso not in custom_days:  # those days are paid from their shifts
            add(d_iso, None, role, cup_counts.get(d_iso, 0), "schedule")
    for d_iso, shifts in custom_days.items():
        multi = len(shifts) > 1
        for shift in shifts:
            for role in ("Printer", "Checker"):
                if sid in shift["staff"][role]:
                    add(d_iso, shift["shift_no"] if multi else None, role, shift["quantity"], "assigned")
    lines.sort(key=lambda l: (l["date"], l["shift"] or 0))
    return lines


def compute_payroll(db, start, end, pay_date):
    """Days worked and cup-bonus come from the generated schedule + saved
    cup counts; OT hours and benefit deductions are manually entered per
    staff per pay date via /api/payroll/save."""
    cur = db.cursor()
    cur.execute(
        """SELECT id, name, full_name, role, category, daily_rate, monthly_salary,
                  default_sss, default_pagibig, default_philhealth, default_hmo,
                  cup_bonus_off_from, gets_13th_month
           FROM staff WHERE active"""
    )
    staff_rows = sorted((dict(r) for r in cur.fetchall()), key=payroll_order)
    off_from_by_id = {s["id"]: s.get("cup_bonus_off_from") for s in staff_rows}
    # who earns the cup bonus in this cutoff (printing side, and not switched off)
    bonus_people = {
        s["id"] for s in staff_rows if schedule_group(s) == "printing" and cup_bonus_active(s, end.isoformat())
    }

    cur.execute(
        "SELECT staff_id, date, shift_label FROM schedule WHERE date BETWEEN %s AND %s",
        (start.isoformat(), end.isoformat()),
    )
    schedule_rows = cur.fetchall()

    days_worked = {s["id"]: 0.0 for s in staff_rows}
    dates_worked = {s["id"]: set() for s in staff_rows}
    cup_shifts = {s["id"]: [] for s in staff_rows}  # (date, label) for Printer/Checker days
    for r in schedule_rows:
        # a schedule row can still exist for someone archived mid-cutoff -
        # staff_rows (and the dicts built from it, just above) are active
        # employees only, so such a row has nothing to add to
        if r["staff_id"] not in days_worked:
            continue
        days_worked[r["staff_id"]] += SHIFT_DAY_FRACTION.get(r["shift_label"], 1.0)
        dates_worked[r["staff_id"]].add(date.fromisoformat(r["date"]))
        off = off_from_by_id.get(r["staff_id"])
        if r["shift_label"] in CUP_BONUS_RATE and not (off and r["date"] >= off):
            cup_shifts[r["staff_id"]].append((r["date"], r["shift_label"]))

    # ---- holidays that apply to this cutoff (on, and not before the start date)
    hol_settings = holiday_settings(cur)
    holidays_all = fetch_holidays(cur, start, end)
    holidays = {d: h for d, h in holidays_all.items() if hol_settings["enabled"] and d >= hol_settings["pay_from"]}
    schedule_labels = {(r["staff_id"], r["date"]): r["shift_label"] for r in schedule_rows}
    worked_window = {}  # staff id -> dates with a schedule row, a week before the cutoff on
    if any(h["type"] == "regular" for h in holidays.values()):
        cur.execute(
            "SELECT staff_id, date FROM schedule WHERE date BETWEEN %s AND %s",
            ((start - timedelta(days=HOLIDAY_LOOKBACK_DAYS)).isoformat(), end.isoformat()),
        )
        for r in cur.fetchall():
            worked_window.setdefault(r["staff_id"], set()).add(date.fromisoformat(r["date"]))

    cur.execute(
        "SELECT date, quantity FROM cup_counts WHERE date BETWEEN %s AND %s",
        (start.isoformat(), end.isoformat()),
    )
    cup_counts = {r["date"]: r["quantity"] for r in cur.fetchall()}
    quota_changes = fetch_cup_quota_changes(cur)
    rate_changes = fetch_cup_rate_changes(cur)

    # days with their own shifts and named operators (see cup_day_shifts)
    custom_days = fetch_cup_day_shifts(cur, start.isoformat(), end.isoformat())
    id_by_name = {s["name"]: s["id"] for s in staff_rows}
    name_by_id = {s["id"]: s["name"] for s in staff_rows}
    # who the schedule made Printer / Checker each day: what an assignment is
    # offered against, and what a day without one is paid on
    scheduled_roles = {}
    for r in schedule_rows:
        off = off_from_by_id.get(r["staff_id"])
        if r["shift_label"] in CUP_BONUS_RATE and r["staff_id"] in name_by_id and not (off and r["date"] >= off):
            scheduled_roles.setdefault(r["date"], {"Printer": [], "Checker": []})[r["shift_label"]].append(
                name_by_id[r["staff_id"]]
            )

    cur.execute(
        "SELECT staff_id, ot_hours, undertime_hours, sss, pagibig, philhealth, hmo, "
        "error_deduction, cash_advance, manual_bonus, christmas_bonus, thirteenth_month "
        "FROM payroll_extras WHERE pay_date=%s",
        (pay_date.isoformat(),),
    )
    extras_by_staff = {r["staff_id"]: dict(r) for r in cur.fetchall()}

    # overtime by day for this cutoff (see payroll_overtime)
    cur.execute(
        "SELECT staff_id, work_date, hours FROM payroll_overtime WHERE pay_date=%s "
        "ORDER BY work_date NULLS LAST, id",
        (pay_date.isoformat(),),
    )
    ot_entries_by_staff = {}
    for r in cur.fetchall():
        ot_entries_by_staff.setdefault(r["staff_id"], []).append({"date": r["work_date"], "hours": float(r["hours"])})

    # outstanding advances, plus the per-cutoff installment each person
    # agreed to - used to prefill the deduction on an unsaved cutoff
    balances = cash_advance_balances(cur, [s["id"] for s in staff_rows])
    cur.execute(
        "SELECT staff_id, SUM(COALESCE(installment, 0)) AS installment FROM cash_advances GROUP BY staff_id"
    )
    installments = {r["staff_id"]: float(r["installment"] or 0) for r in cur.fetchall()}

    # 13th month pay rides along on the December 10th payroll only
    thirteenth_applies = (pay_date.month, pay_date.day) == THIRTEENTH_MONTH_PAYDAY
    thirteenth_computed = {}
    if thirteenth_applies:
        thirteenth_computed = {
            r["name"]: r["thirteenth_month"] for r in compute_thirteenth_month(db, pay_date.year)["staff"]
        }

    results = []
    for s in staff_rows:
        sid = s["id"]
        worked = days_worked[sid]
        worked_display = int(worked) if worked == int(worked) else worked

        if s.get("monthly_salary"):
            # Fixed monthly salary, split evenly across the two semi-monthly
            # cutoffs; absences deduct a 26-day-divisor day-rate, offset by
            # any Sunday worked in lieu of a missed weekday (see helper).
            base_pay = s["monthly_salary"] / 2
            per_day_rate = s["monthly_salary"] / 26
            absence_deduction = _manager_absence_deduction(dates_worked[sid], start, end, per_day_rate, set(holidays))
        else:
            base_pay = worked * (s["daily_rate"] or 0)
            per_day_rate = s["daily_rate"] or 0
            absence_deduction = 0
        holiday_lines = holiday_pay_lines(
            s, per_day_rate, holidays, schedule_labels, worked_window.get(sid, set()), hol_settings["pay_unworked"]
        )
        holiday_pay = sum(l["amount"] for l in holiday_lines)

        bonus_lines = cup_bonus_lines(
            sid, cup_shifts[sid], cup_counts, custom_days, quota_changes, rate_changes, off_from_by_id.get(sid)
        )
        bonus = sum(l["amount"] for l in bonus_lines)

        # once a cutoff has been saved (a payroll_extras row exists), its
        # values are the source of truth; before that, prefill deductions
        # from the staff member's standing default contribution amounts
        # what's still owed *before* this cutoff's deduction. If the
        # cutoff is already saved its own deduction is part of `repaid`,
        # so add it back to show the balance this cutoff started from.
        balance = balances.get(sid, {"granted": 0, "repaid": 0, "outstanding": 0})
        saved_repayment = float((extras_by_staff.get(sid) or {}).get("cash_advance") or 0)
        outstanding_before = round(balance["outstanding"] + saved_repayment, 2)

        extras = extras_by_staff.get(sid)
        if extras is not None:
            ot_hours = extras.get("ot_hours") or 0
            undertime_hours = extras.get("undertime_hours") or 0
            sss = extras.get("sss") or 0
            pagibig = extras.get("pagibig") or 0
            philhealth = extras.get("philhealth") or 0
            hmo = extras.get("hmo") or 0
            error_deduction = extras.get("error_deduction") or 0
            cash_advance = extras.get("cash_advance") or 0
            manual_bonus = extras.get("manual_bonus") or 0
            christmas_bonus = extras.get("christmas_bonus") or 0
        else:
            ot_hours = 0
            undertime_hours = 0
            sss = s.get("default_sss") or 0
            pagibig = s.get("default_pagibig") or 0
            philhealth = s.get("default_philhealth") or 0
            hmo = s.get("default_hmo") or 0
            error_deduction = 0
            # unsaved cutoff: suggest this person's agreed installment,
            # capped at what's actually left to repay (so the final
            # instalment is the remainder, not an overpayment)
            cash_advance = round(min(installments.get(sid, 0) or outstanding_before, outstanding_before), 2)
            manual_bonus = 0
            christmas_bonus = 0
        # overtime by day, when it has been entered that way, is the hours
        ot_entries = ot_entries_by_staff.get(sid, [])
        if ot_entries:
            ot_hours = round(sum(e["hours"] for e in ot_entries), 2)

        # 13th month: what the year's schedule works out to (nothing for someone
        # switched off), until a figure has been saved for this payroll
        thirteenth_month = 0.0
        thirteenth_default = 0.0
        if thirteenth_applies:
            thirteenth_default = thirteenth_computed.get(s["name"], 0.0) if s.get("gets_13th_month") else 0.0
            saved_13th = (extras or {}).get("thirteenth_month")
            thirteenth_month = saved_13th if saved_13th is not None else thirteenth_default
        ot_pay = ot_hours * OT_HOURLY_RATE
        undertime_rate = _undertime_hourly_rate(s)
        undertime_deduction = undertime_hours * undertime_rate
        total_deductions = (
            sss + pagibig + philhealth + hmo + error_deduction + cash_advance
            + absence_deduction + undertime_deduction
        )
        net_pay = (base_pay + holiday_pay + ot_pay + bonus + manual_bonus + christmas_bonus
                   + thirteenth_month - total_deductions)

        results.append(
            {
                "name": s["name"],
                "full_name": s["full_name"],
                "role": s["role"],
                "category": s["category"],
                "daily_rate": s["daily_rate"],
                "monthly_salary": s.get("monthly_salary"),
                "days_worked": worked_display,
                "base_pay": round(base_pay, 2),
                "holiday_pay": round(holiday_pay, 2),
                "holiday_lines": holiday_lines,
                # cup bonus - the machine operators, which includes anyone on the
                # printing side by role (James), so he can be named on a shift
                "has_bonus": sid in bonus_people,
                "bonus": round(bonus, 2),
                # the lines behind it, for the Cup Bonus page - printing side only
                "bonus_lines": bonus_lines if sid in bonus_people else [],
                "manual_bonus": manual_bonus,
                "christmas_bonus": round(float(christmas_bonus or 0), 2),
                "thirteenth_month": round(float(thirteenth_month or 0), 2),
                "thirteenth_month_default": round(float(thirteenth_default or 0), 2),
                "gets_13th_month": bool(s.get("gets_13th_month")),
                "ot_hours": ot_hours,
                "ot_entries": ot_entries,
                "ot_pay": round(ot_pay, 2),
                "undertime_hours": undertime_hours,
                "undertime_rate": round(undertime_rate, 2),
                "undertime_deduction": round(undertime_deduction, 2),
                "sss": sss,
                "pagibig": pagibig,
                "philhealth": philhealth,
                "hmo": hmo,
                "error_deduction": error_deduction,
                "cash_advance": cash_advance,
                "advance_outstanding_before": outstanding_before,
                "advance_outstanding_after": round(max(0.0, outstanding_before - cash_advance), 2),
                "absence_deduction": round(absence_deduction, 2),
                "total_deductions": round(total_deductions, 2),
                "net_pay": round(net_pay, 2),
            }
        )

    # cup-count entry rows: every date in the cutoff (not just weekdays -
    # operations sometimes run weekends too, e.g. inventory day or a
    # manually-added Saturday/Sunday shift)
    cup_rows = []
    d = start
    while d <= end:
        d_iso = d.isoformat()
        shifts = custom_days.get(d_iso, [])
        cup_rows.append(
            {
                "date": d_iso,
                "quantity": sum(sh["quantity"] for sh in shifts) if shifts else cup_counts.get(d_iso, 0),
                "shifts": [
                    {
                        "shift_no": sh["shift_no"],
                        "quantity": sh["quantity"],
                        "printers": [name_by_id[i] for i in sh["staff"]["Printer"] if i in name_by_id],
                        "checkers": [name_by_id[i] for i in sh["staff"]["Checker"] if i in name_by_id],
                    }
                    for sh in shifts
                ],
                "scheduled": scheduled_roles.get(d_iso, {"Printer": [], "Checker": []}),
                "quota": cup_quota_on(quota_changes, d_iso),
                "weekday_short": d.strftime("%a"),
                "is_weekend": d.weekday() >= 5,
            }
        )
        d += timedelta(days=1)

    return {
        "period_start": start.isoformat(),
        "period_end": end.isoformat(),
        "pay_date": pay_date.isoformat(),
        "staff": results,
        "cup_counts": cup_rows,
        # every holiday in the cutoff, and whether it is paid (on, and not
        # before the date holiday pay starts)
        "holidays": [
            {"date": d.isoformat(), "name": h["name"], "type": h["type"], "applies": d in holidays}
            for d, h in sorted(holidays_all.items())
        ],
        "holiday_settings": {
            "enabled": hol_settings["enabled"],
            "pay_from": hol_settings["pay_from"].isoformat(),
            "pay_unworked": hol_settings["pay_unworked"],
        },
        "thirteenth_month_applies": thirteenth_applies,
        "cup_operators": [s["name"] for s in staff_rows if s["id"] in bonus_people],
        # each operator's rates: what applies at the end of this cutoff, and
        # the dated changes behind it
        "cup_rates": {
            s["name"]: {
                "printer": cup_rate_on(rate_changes, s["id"], end.isoformat(), "Printer"),
                "checker": cup_rate_on(rate_changes, s["id"], end.isoformat(), "Checker"),
                "changes": [
                    {"effective_from": d, "printer": pr, "checker": ck} for d, pr, ck in rate_changes.get(s["id"], [])
                ],
            }
            for s in staff_rows
            if s["id"] in bonus_people
        },
        "ot_rate": OT_HOURLY_RATE,
        "cup_bonus_rate": CUP_BONUS_RATE,
        "cup_daily_quota": cup_quota_on(quota_changes, end.isoformat()),
        "cup_quota": {
            "baseline": DAILY_CUP_QUOTA,
            "changes": [{"effective_from": d, "quota": q} for d, q in quota_changes],
        },
    }


def _pay_terms(staff_row, history):
    """The base pay a person had over time, as [(from_date, daily_rate,
    monthly_salary)] oldest first. Without any history it is just what the
    employee card says today, for all time. Days before the first entry take
    the first entry's pay."""
    if history:
        return [(h["effective_from"], float(h["daily_rate"] or 0), float(h["monthly_salary"] or 0)) for h in history]
    return [(date.min, float(staff_row.get("daily_rate") or 0), float(staff_row.get("monthly_salary") or 0))]


def _month_segments(terms, first, last):
    """Split one calendar month wherever the base pay changed:
    [(seg_start, seg_end, daily_rate, monthly_salary)]."""
    cuts = [first] + [t[0] for t in terms if first < t[0] <= last]
    segs = []
    for i, start in enumerate(cuts):
        end = (cuts[i + 1] - timedelta(days=1)) if i + 1 < len(cuts) else last
        term = terms[0]
        for t in terms:
            if t[0] <= start:
                term = t
        segs.append((start, end, term[1], term[2]))
    return segs


def compute_thirteenth_month(db, year):
    """13th month pay = total *basic* salary earned in the calendar year
    divided by 12 (PD 851). Basic salary only - overtime, cup bonus,
    discretionary bonus and allowances are all excluded by law, and
    deductions for absences and undertime reduce it.

    Every day is priced at the base pay that applied on that day (see
    staff_pay_history), so a raise or a change from daily pay to a monthly
    salary part-way through the year is counted exactly, not backdated.

    Daily-rate days: days actually worked x the daily rate then, read straight
    off the schedule (a Half Day counts as 0.5, same as in the semi-monthly
    payroll).

    Fixed-salary stretches (the manager): the monthly salary for each month the
    schedule covers - pro-rated by calendar days if the salary starts or
    changes mid-month - less the same unreported-day absence deduction the
    cutoffs apply, worked out month by month here since the year is the unit
    that matters.

    Months with no schedule at all are skipped rather than counted as
    zero-earning, so running this mid-year reports what's been earned so
    far instead of understating it."""
    cur = db.cursor()
    cur.execute(
        "SELECT staff_id, effective_from, daily_rate, monthly_salary FROM staff_pay_history ORDER BY staff_id, effective_from"
    )
    history_by_staff = {}
    for h in cur.fetchall():
        history_by_staff.setdefault(h["staff_id"], []).append(h)
    cur.execute(
        "SELECT id, name, full_name, role, category, daily_rate, monthly_salary FROM staff ORDER BY id"
    )
    staff_rows = [dict(r) for r in cur.fetchall()]

    year_start = date(year, 1, 1)
    year_end = date(year, 12, 31)
    cur.execute(
        "SELECT staff_id, date, shift_label FROM schedule WHERE date BETWEEN %s AND %s",
        (year_start.isoformat(), year_end.isoformat()),
    )
    schedule_rows = cur.fetchall()

    days_worked = {s["id"]: 0.0 for s in staff_rows}
    dates_worked = {s["id"]: set() for s in staff_rows}
    day_fraction = {s["id"]: {} for s in staff_rows}
    months_with_data = set()
    for r in schedule_rows:
        d = date.fromisoformat(r["date"])
        frac = SHIFT_DAY_FRACTION.get(r["shift_label"], 1.0)
        days_worked[r["staff_id"]] += frac
        dates_worked[r["staff_id"]].add(d)
        day_fraction[r["staff_id"]][d] = frac
        months_with_data.add(d.month)

    # undertime reduces basic salary actually earned, so it reduces the
    # 13th month too - same reasoning as the absence deduction below.
    # Summed by pay date rather than work date, which is the only stamp
    # payroll_extras carries; the January cutoffs therefore land in the
    # year they were paid, matching how absences are already counted.
    cur.execute(
        """SELECT staff_id, SUM(undertime_hours) AS hours FROM payroll_extras
           WHERE pay_date BETWEEN %s AND %s GROUP BY staff_id""",
        (year_start.isoformat(), year_end.isoformat()),
    )
    undertime_by_staff = {r["staff_id"]: float(r["hours"] or 0) for r in cur.fetchall()}

    results = []
    for s in staff_rows:
        sid = s["id"]
        worked = days_worked[sid]
        months_counted = len(months_with_data)
        undertime_hours = undertime_by_staff.get(sid, 0.0)
        undertime_deduction = undertime_hours * _undertime_hourly_rate(s)

        terms = _pay_terms(s, history_by_staff.get(sid))
        absence_deduction = 0.0
        salary_earned = 0.0
        daily_earned = 0.0
        salaried_months = 0
        for m in sorted(months_with_data):
            month_days = calendar.monthrange(year, m)[1]
            for seg_start, seg_end, seg_daily, seg_monthly in _month_segments(
                terms, date(year, m, 1), date(year, m, month_days)
            ):
                if seg_monthly:
                    seg_len = (seg_end - seg_start).days + 1
                    salary_earned += seg_monthly * seg_len / month_days
                    absence_deduction += _manager_absence_deduction(
                        dates_worked[sid], seg_start, seg_end, seg_monthly / 26
                    )
                    if seg_len == month_days:
                        salaried_months += 1
                else:
                    daily_earned += seg_daily * sum(
                        f for d, f in day_fraction[sid].items() if seg_start <= d <= seg_end
                    )
        basic_earned = salary_earned + daily_earned - absence_deduction
        basic_earned -= undertime_deduction

        results.append(
            {
                "name": s["name"],
                "full_name": s["full_name"],
                "role": s["role"],
                "daily_rate": s["daily_rate"],
                "monthly_salary": s.get("monthly_salary"),
                "days_worked": int(worked) if worked == int(worked) else worked,
                "months_counted": months_counted,
                "salaried_months": salaried_months,
                "salary_earned": round(salary_earned, 2),
                "daily_earned": round(daily_earned, 2),
                "pay_history": bool(history_by_staff.get(sid)),
                "absence_deduction": round(absence_deduction, 2),
                "undertime_hours": round(undertime_hours, 2),
                "undertime_deduction": round(undertime_deduction, 2),
                "basic_earned": round(basic_earned, 2),
                "thirteenth_month": round(basic_earned / 12, 2),
            }
        )

    return {
        "year": year,
        "months_counted": len(months_with_data),
        "months_with_data": sorted(months_with_data),
        "staff": results,
    }


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# Development-only auto-login
#
# Set DEV_AUTO_LOGIN=<name> in .env to skip the PIN screen while working on
# the app locally. Four things must ALL be true before it does anything, so
# it cannot follow the code to production:
#
#   1. DEV_AUTO_LOGIN is set          - never set as a Fly secret
#   2. app.debug is True              - production runs gunicorn, which does not
#   3. no FLY_* in the environment    - belt and braces if debug ever leaks on
#   4. the request came from this machine
#
# If you are reading this in a running production app, something is very
# wrong - check the Fly secrets.
# ---------------------------------------------------------------------------
DEV_AUTO_LOGIN = os.environ.get("DEV_AUTO_LOGIN", "").strip()


def _dev_login_allowed():
    if not DEV_AUTO_LOGIN:
        return False
    if not app.debug:
        return False
    if os.environ.get("FLY_APP_NAME") or os.environ.get("FLY_MACHINE_ID"):
        return False
    return request.remote_addr in ("127.0.0.1", "::1", None)


@app.before_request
def _dev_auto_login():
    """Sign in as DEV_AUTO_LOGIN when there is no session, locally only."""
    if not _dev_login_allowed():
        return None
    if "user_id" in session:
        return None

    cur = get_db().cursor()
    cur.execute(
        """SELECT * FROM app_users
           WHERE display_name = %s OR staff_name = %s
           ORDER BY is_superuser DESC LIMIT 1""",
        (DEV_AUTO_LOGIN, DEV_AUTO_LOGIN),
    )
    user = cur.fetchone()
    if user is None:
        return None

    session.clear()
    session["user_id"] = user["id"]
    session["display_name"] = user["display_name"]
    session["is_superuser"] = user["is_superuser"]
    session["staff_name"] = user["staff_name"]
    # skip the payroll PIN too - the point is to develop without prompts.
    # Call POST /api/payroll/lock to put the lock back and exercise it.
    session["payroll_unlocked_at"] = datetime.now().isoformat()
    return None


# How long a payroll unlock lasts. The point is the shared computer in the
# shop, where the risk is a manager walking away from an unlocked screen.
PAYROLL_UNLOCK_MINUTES = 10

# Everything under these paths needs a fresh PIN from a manager. The two
# exceptions are a person's own payslip and their own record - those are
# self-service, they belong to whoever is logged in, and locking someone
# out of their own details would be nonsense.
PAYROLL_LOCKED_PREFIXES = ("/api/payroll", "/api/staff", "/api/admin", "/api/audit-log")
# the lock and unlock endpoints live under /api/payroll themselves, so they
# have to be exempt - guarding them would mean the PIN prompt could never
# be answered
PAYROLL_UNLOCKED_PATHS = (
    "/api/payroll/unlock", "/api/payroll/lock", "/api/payroll/mine", "/api/staff/me",
)


def payroll_unlocked():
    """True if this session entered its PIN recently enough.

    Only meaningful for managers: they are the ones who can be in the
    Admin app with payroll a click away. Everyone else has one app, so
    there is nothing to unlock.

    The superuser is exempt: it is the owner's own account, it is the one
    that can already change every PIN in the app, and a second prompt on
    the way to payroll guards nothing it does not already hold."""
    if session.get("is_superuser"):
        return True
    if not is_manager():
        return True
    stamp = session.get("payroll_unlocked_at")
    if not stamp:
        return False
    try:
        idle = datetime.now() - datetime.fromisoformat(stamp)
    except (TypeError, ValueError):
        return False
    return idle <= timedelta(minutes=PAYROLL_UNLOCK_MINUTES)


@app.before_request
def _refresh_role():
    """Read the superuser flag fresh on every request, so promoting or
    demoting a co-owner takes effect at once instead of at their next
    login (and a removed account stops working immediately)."""
    uid = session.get("user_id")
    if uid is None or request.path.startswith("/static"):
        return None
    cur = get_db().cursor()
    cur.execute("SELECT is_superuser FROM app_users WHERE id=%s", (uid,))
    row = cur.fetchone()
    if row is None:
        session.clear()
        return None
    session["is_superuser"] = bool(row["is_superuser"])
    return None


# Signing out and the payroll lock/unlock change nothing in the books, so a
# view-only account keeps them
VIEW_ONLY_ALLOWED_PATHS = ("/logout", "/api/payroll/unlock", "/api/payroll/lock")


@app.before_request
def _guard_view_only():
    """A co-owner without full access can look at everything and change
    nothing. One rule here covers every write route, present and future,
    rather than a check in each of them."""
    if request.method in ("GET", "HEAD", "OPTIONS") or "user_id" not in session:
        return None
    if request.path in VIEW_ONLY_ALLOWED_PATHS or not is_coowner_viewer():
        return None
    return jsonify({"status": "error", "message": "This account is view-only."}), 403


def cup_printing_read_only():
    """A machine operator sees Cup Printing but can't change it, unless the
    superuser has switched editing on for them. Everyone else on staff keeps
    the full access they have always had."""
    staff_name = session.get("staff_name")
    if not staff_name or session.get("is_superuser"):
        return False
    cur = get_db().cursor()
    cur.execute("SELECT role, category, can_edit_cup_printing FROM staff WHERE name=%s", (staff_name,))
    row = cur.fetchone()
    if row is None or row["category"] == "manager":
        return False
    return schedule_group(row) == "printing" and not row["can_edit_cup_printing"]


@app.before_request
def _guard_cup_printing_read_only():
    """One rule for every Cup Printing write (/api/print/...), rather than a
    check in each route."""
    if request.method in ("GET", "HEAD", "OPTIONS") or "user_id" not in session:
        return None
    if not request.path.startswith("/api/print/") or not cup_printing_read_only():
        return None
    return jsonify({"status": "error", "message": "Cup Printing is view-only for your account."}), 403


@app.before_request
def _guard_payroll():
    """Refuse payroll and employee data until the PIN has been re-entered.

    A before_request rather than a decorator on twenty routes: the rule is
    "these paths, for managers, need a recent PIN", and it should be
    readable in one place rather than reconstructed from scattered
    decorators."""
    path = request.path
    if not path.startswith(PAYROLL_LOCKED_PREFIXES):
        return None
    if path.startswith(PAYROLL_UNLOCKED_PATHS):
        return None
    if "user_id" not in session or not is_manager():
        return None  # login_required and manager_required still apply
    if payroll_unlocked():
        return None
    return jsonify({"status": "locked", "message": "Enter your PIN to open Payroll & HRMS."}), 423


def login_required(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        if "user_id" not in session:
            if request.path.startswith("/api/"):
                return jsonify({"status": "error", "message": "Login required"}), 401
            return redirect(url_for("login_page"))
        return view(*args, **kwargs)

    return wrapped


def is_manager():
    """Superuser (Jomark) or an active manager-category staff member
    (Clare) - the only people who may see payroll figures and employee
    records. Read live rather than cached in the session so promoting or
    archiving someone takes effect on their next request, not their next
    login."""
    if session.get("is_superuser"):
        return True
    staff_name = session.get("staff_name")
    if not staff_name:
        return False
    cur = get_db().cursor()
    cur.execute("SELECT 1 FROM staff WHERE name=%s AND category='manager' AND active", (staff_name,))
    return cur.fetchone() is not None


def manager_required(view):
    @wraps(view)
    @login_required
    def wrapped(*args, **kwargs):
        if not is_manager():
            return jsonify({"status": "error", "message": "Not allowed"}), 403
        return view(*args, **kwargs)

    return wrapped


def is_outside_viewer():
    """A logged-in account that isn't a staff member and isn't the
    superuser - a co-owner or similar. Read-only almost everywhere: they're
    neither manager nor superuser, so every payroll/staff write route
    already refuses them, and they see the branch at a glance, not the
    payroll, unless can_view_payroll is switched on for them. The one
    deliberate exception is Cup Printing - every /api/print/* route is
    login_required, not manager_required, so an outside viewer (like any
    other logged-in account) can fully use it."""
    return not session.get("is_superuser") and not session.get("staff_name")


def can_view_payroll():
    if is_manager():
        return True
    if not is_outside_viewer():
        return False
    cur = get_db().cursor()
    cur.execute("SELECT can_view_payroll FROM app_users WHERE id=%s", (session.get("user_id"),))
    row = cur.fetchone()
    return bool(row and row["can_view_payroll"])


def is_coowner_viewer():
    """A co-owner account that has not been given full access: sees every
    app, edits none of them."""
    return is_outside_viewer() and can_view_payroll()


def user_has_office_app():
    """Whether this account has the Admin app (Collections and friends): a
    manager, a co-owner, or a staff member it was switched on for. The same
    rule the app switcher applies, for routes that mix in Collections money."""
    if is_manager() or is_coowner_viewer():
        return True
    staff_name = session.get("staff_name")
    if not staff_name:
        return False
    cur = get_db().cursor()
    cur.execute("SELECT can_access_admin_app FROM staff WHERE name=%s", (staff_name,))
    row = cur.fetchone()
    return bool(row and row["can_access_admin_app"])


def payroll_view_required(view):
    """Reading payroll figures. Saving them stays superuser-only."""

    @wraps(view)
    @login_required
    def wrapped(*args, **kwargs):
        if not can_view_payroll():
            return jsonify({"status": "error", "message": "Not allowed"}), 403
        return view(*args, **kwargs)

    return wrapped


def hr_view_required(view):
    """Reading employee records, advances and leave. A manager, or an outside
    account switched on for payroll (a co-owner): Payroll and HRMS are one
    area, so seeing one means seeing the other. Every write stays
    manager_required, so for a co-owner this is view-only."""

    @wraps(view)
    @login_required
    def wrapped(*args, **kwargs):
        if not (is_manager() or can_view_payroll()):
            return jsonify({"status": "error", "message": "Not allowed"}), 403
        return view(*args, **kwargs)

    return wrapped


def superuser_required(view):
    @wraps(view)
    @login_required
    def wrapped(*args, **kwargs):
        if not session.get("is_superuser"):
            return jsonify({"status": "error", "message": "Superuser access required"}), 403
        return view(*args, **kwargs)

    return wrapped


def is_owner():
    """The superuser and co-owners (outside viewers) - the only people who
    see the Operations app. Managers are deliberately not included."""
    return bool(session.get("is_superuser")) or is_outside_viewer()


def owner_required(view):
    @wraps(view)
    @login_required
    def wrapped(*args, **kwargs):
        if not is_owner():
            return jsonify({"status": "error", "message": "Not allowed"}), 403
        return view(*args, **kwargs)

    return wrapped


@app.route("/login", methods=["GET", "POST"])
def login_page():
    if "user_id" in session:
        return redirect(url_for("index"))
    session.clear()

    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT id, staff_name, display_name FROM app_users
           WHERE login_enabled = TRUE AND pin_hash IS NOT NULL
           ORDER BY is_superuser DESC, display_name"""
    )
    candidates = cur.fetchall()

    error = None
    if request.method == "POST":
        user_id = request.form.get("user_id")
        pin = request.form.get("pin", "")
        cur.execute("SELECT * FROM app_users WHERE id=%s", (user_id,))
        user = cur.fetchone()

        if user is None or not user["login_enabled"] or not user["pin_hash"]:
            error = "Invalid login."
        elif user["locked_until"] and user["locked_until"] > datetime.now():
            minutes = int((user["locked_until"] - datetime.now()).total_seconds() // 60) + 1
            error = f"Too many failed attempts. Try again in {minutes} minute(s)."
        elif check_password_hash(user["pin_hash"], pin):
            cur.execute(
                "UPDATE app_users SET failed_attempts=0, locked_until=NULL WHERE id=%s", (user["id"],)
            )
            db.commit()
            session.clear()
            session["user_id"] = user["id"]
            session["display_name"] = user["display_name"]
            session["is_superuser"] = user["is_superuser"]
            session["staff_name"] = user["staff_name"]
            # a browser-session cookie, not a persistent one - closing the
            # browser ends the session and the PIN is required again
            session.permanent = False
            return redirect(url_for("index"))
        else:
            attempts = user["failed_attempts"] + 1
            locked_until = None
            if attempts >= LOGIN_MAX_ATTEMPTS:
                locked_until = datetime.now() + timedelta(minutes=LOGIN_LOCKOUT_MINUTES)
                error = f"Too many failed attempts. Locked for {LOGIN_LOCKOUT_MINUTES} minutes."
            else:
                error = "Incorrect PIN."
            cur.execute(
                "UPDATE app_users SET failed_attempts=%s, locked_until=%s WHERE id=%s",
                (attempts, locked_until, user["id"]),
            )
            db.commit()

    return render_template("login.html", business_name=BUSINESS_NAME, candidates=candidates, error=error)


@app.route("/api/payroll/unlock", methods=["POST"])
@login_required
def api_payroll_unlock():
    """Re-enter the same PIN used to log in, to open the payroll side."""
    pin = (request.get_json(force=True) or {}).get("pin") or ""
    cur = get_db().cursor()
    cur.execute("SELECT pin_hash FROM app_users WHERE id=%s", (session.get("user_id"),))
    row = cur.fetchone()
    if row is None or not row["pin_hash"] or not check_password_hash(row["pin_hash"], pin):
        return jsonify({"status": "error", "message": "That PIN doesn't match."}), 400
    session["payroll_unlocked_at"] = datetime.now().isoformat()
    return jsonify({"status": "ok", "minutes": PAYROLL_UNLOCK_MINUTES})


@app.route("/api/payroll/lock", methods=["POST"])
@login_required
def api_payroll_lock():
    """Drop the unlock - used when switching back to Admin."""
    session.pop("payroll_unlocked_at", None)
    return jsonify({"status": "ok"})


@app.route("/logout", methods=["POST"])
def logout():
    session.clear()
    return redirect(url_for("login_page"))


@app.route("/api/staff/<name>/login", methods=["POST"])
@login_required
def api_set_staff_login(name):
    """Sets a staff member's login eligibility and/or PIN. Granting/revoking
    login access (and resetting someone else's PIN) is superuser-only; a
    logged-in staff member may only change their own PIN."""
    is_superuser = session.get("is_superuser")
    is_self = session.get("staff_name") == name
    if not is_superuser and not is_self:
        return jsonify({"status": "error", "message": "Not allowed"}), 403

    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM staff WHERE name=%s", (name,))
    if cur.fetchone() is None:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400

    cur.execute("SELECT id FROM app_users WHERE staff_name=%s", (name,))
    existing = cur.fetchone()

    pin = data.get("pin") or None
    if pin is not None and len(pin) < 4:
        return jsonify({"status": "error", "message": "PIN must be at least 4 characters"}), 400

    if not is_superuser:
        # self-service: PIN only, can't touch login_enabled
        if pin is None:
            return jsonify({"status": "error", "message": "No PIN provided"}), 400
        if existing is None:
            return jsonify({"status": "error", "message": "Login isn't enabled for this account"}), 400
        cur.execute("UPDATE app_users SET pin_hash=%s WHERE staff_name=%s", (generate_password_hash(pin), name))
    else:
        login_enabled = bool(data.get("login_enabled"))
        if existing is None:
            cur.execute(
                "INSERT INTO app_users (staff_name, display_name, login_enabled, pin_hash) VALUES (%s,%s,%s,%s)",
                (name, name, login_enabled, generate_password_hash(pin) if pin else None),
            )
        else:
            if pin is not None:
                cur.execute(
                    "UPDATE app_users SET login_enabled=%s, pin_hash=%s, failed_attempts=0, locked_until=NULL WHERE staff_name=%s",
                    (login_enabled, generate_password_hash(pin), name),
                )
            else:
                cur.execute("UPDATE app_users SET login_enabled=%s WHERE staff_name=%s", (login_enabled, name))
    # never record the PIN itself, only that one was set
    record_audit(
        cur,
        "Changed login access" if is_superuser else "Changed own PIN",
        name,
        {"pin_changed": pin is not None, "login_enabled": bool(data.get("login_enabled")) if is_superuser else None},
    )
    db.commit()
    return jsonify({"status": "ok"})


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------
def compute_staff_counts(days, roster_names):
    counts = {n: 0 for n in roster_names}
    for day in days:
        for e in day["entries"]:
            if e["name"] in counts:
                counts[e["name"]] += 1
    return counts


@app.route("/manifest.webmanifest")
def web_manifest():
    """What lets the browser offer to install the app: its name, icons, and
    that it opens as a window of its own rather than a tab. Public, like the
    login page - the browser reads it before anyone has signed in."""
    manifest = {
        "id": "/",
        "name": BUSINESS_NAME,
        "short_name": "MPD",
        "description": "Schedule, payroll, cup printing and collections for " + BUSINESS_NAME + ".",
        "start_url": "/",
        "scope": "/",
        "display": "standalone",
        "orientation": "any",
        "theme_color": "#1c33bb",
        "background_color": "#1c33bb",
        "icons": [
            {"src": "/static/icons/android-chrome-192x192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
            {"src": "/static/icons/android-chrome-512x512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
            {"src": "/static/icons/maskable-192.png", "sizes": "192x192", "type": "image/png", "purpose": "maskable"},
            {"src": "/static/icons/maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
        ],
    }
    resp = app.response_class(json.dumps(manifest), mimetype="application/manifest+json")
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.route("/sw.js")
def service_worker():
    """The service worker has to be served from the site root for it to cover
    the whole app (a file under /static/ could only control /static/). Never
    cached, so an updated worker is picked up on the next visit."""
    resp = send_from_directory(app.static_folder, "sw.js", mimetype="application/javascript")
    resp.headers["Cache-Control"] = "no-cache"
    resp.headers["Service-Worker-Allowed"] = "/"
    return resp


@app.route("/favicon.ico")
def favicon():
    # browsers ask for this at the root regardless of the <link> tags
    return redirect(url_for("static", filename="icons/favicon.ico"))


@app.route("/")
@login_required
def index():
    manager = is_manager()
    outside_viewer = is_outside_viewer()
    staff_name = session.get("staff_name")

    # Per-app access for a plain staff account, set from the Employees tab
    # (superuser only). A manager or the superuser bypasses this entirely -
    # it's for reining in what a regular staff account can open, not the
    # people running the place, so it's never even queried for them.
    access = {"can_access_cup_printing_app": True, "can_access_admin_app": False}
    if staff_name and not manager:
        cur = get_db().cursor()
        cur.execute(
            "SELECT can_access_cup_printing_app, can_access_admin_app FROM staff WHERE name=%s",
            (staff_name,),
        )
        row = cur.fetchone()
        if row:
            access = dict(row)

    # Cup Printing is open to everyone by default (drag, edit, delete - not
    # just viewing); an outside viewer keeps that same blanket access it's
    # always had. Admin (Collections/Expenses/Inventory/Notes) touches real
    # money, so unlike Cup Printing it defaults to off for everyone but a
    # manager, and is granted per-person rather than blanket.
    has_cup_printing_app = True if (manager or outside_viewer) else access["can_access_cup_printing_app"]
    view_only = is_coowner_viewer()
    has_office_app = True if (manager or view_only) else access["can_access_admin_app"]
    has_ops_app = is_owner()
    # Products (the price list and the public catalogue): the people who
    # maintain it - managers and the owners
    has_products_app = manager or is_owner()
    # Clients is its own module, shared by Cup Printing (who the orders are
    # for) and Admin (who the POs are owed by) - so anyone with either one
    # has it, and no separate permission to hand out.
    has_clients_app = has_cup_printing_app or has_office_app

    current_user = {
        "display_name": session.get("display_name"),
        "is_superuser": session.get("is_superuser"),
        "is_manager": manager,
        "is_outside_viewer": outside_viewer,
        "is_view_only": view_only,
        "cup_printing_read_only": cup_printing_read_only(),
        "can_view_payroll": can_view_payroll(),
        "has_cup_printing_app": has_cup_printing_app,
        "has_office_app": has_office_app,
        "has_ops_app": has_ops_app,
        "has_clients_app": has_clients_app,
        "has_products_app": has_products_app,
        # whether the app-switcher shows at all - no point offering it for
        # a single available app
        "has_app_switcher": has_cup_printing_app or has_office_app or has_ops_app or has_clients_app or has_products_app,
        "payroll_unlocked": payroll_unlocked(),
        # branch-wide figures (per-person day totals) - the people running
        # the place and the owners, not the team
        "sees_branch": manager or outside_viewer,
        "staff_name": staff_name,
    }
    return render_template(
        "index.html", staff=roster(), business_name=BUSINESS_NAME, current_user=current_user
    )


def normalize_employment(value):
    """Employment is one of two choices. Older records spell the second one
    "Part-time"; both spellings read as the same thing."""
    key = re.sub(r"[\s_-]+", " ", (value or "").strip()).lower()
    return {"permanent": "Permanent", "part time": "Part time"}.get(key)


STAFF_EDITABLE_FIELDS = {
    "full_name", "role", "employment", "target", "daily_rate", "monthly_salary", "pto_entitlement",
    "address", "phone", "email", "birthday", "start_date",
    "default_sss", "default_pagibig", "default_philhealth", "default_hmo",
    "sss_id", "pagibig_id", "philhealth_id", "hmo_id",
    "bank_name", "bank_account_name", "bank_account_number",
    "gets_13th_month",
}
STAFF_BOOLEAN_FIELDS = {"gets_13th_month"}
STAFF_SUPERUSER_ONLY_FIELDS = {"gets_13th_month"}
STAFF_NUMERIC_FIELDS = {
    "daily_rate", "monthly_salary", "default_sss", "default_pagibig", "default_philhealth", "default_hmo",
}
STAFF_INTEGER_FIELDS = {"target", "pto_entitlement"}


@app.route("/api/staff")
@hr_view_required
def api_staff_list():
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT staff.name, full_name, role, category, employment, target, daily_rate, monthly_salary, pto_entitlement,
                  address, phone, email, photo_filename, birthday, start_date,
                  default_sss, default_pagibig, default_philhealth, default_hmo,
                  sss_id, pagibig_id, philhealth_id, hmo_id,
                  bank_name, bank_account_name, bank_account_number,
                  staff.active, staff.archived_at,
                  staff.can_access_cup_printing_app, staff.can_access_admin_app, staff.can_edit_cup_printing,
                  staff.gets_13th_month,
                  COALESCE(app_users.login_enabled, FALSE) AS login_enabled,
                  (app_users.pin_hash IS NOT NULL) AS has_pin
           FROM staff
           LEFT JOIN app_users ON app_users.staff_name = staff.name
           ORDER BY staff.active DESC, staff.id"""
    )
    rows = []
    for r in cur.fetchall():
        row = dict(r)
        row["archived_at"] = row["archived_at"].isoformat() if row["archived_at"] else None
        rows.append(row)
    # same grouping as the schedule table, with leavers still last
    rank = {c: i for i, c in enumerate(CATEGORY_ORDER)}
    rows.sort(key=lambda r: (not r["active"], rank.get(r["category"], len(rank))))
    # a list, not the dict - jsonify sorts object keys, which would put
    # "machine" first and make Machine Operator the default choice
    categories = [{"value": value, "label": label} for value, label in STAFF_CATEGORIES.items()]
    return jsonify({"staff": rows, "categories": categories})


@app.route("/api/staff/new", methods=["POST"])
@manager_required
def api_staff_create():
    """Hire someone. `name` is the short label used as the schedule
    column header and in URLs, so it's constrained to letters, digits,
    spaces, hyphens and apostrophes, and has to be unique."""
    data = request.get_json(force=True)
    name = (data.get("name") or "").strip()
    # the form sends first and last name separately; the record keeps one
    # full_name (what payslips and the roster show), so they are joined here
    first_name = " ".join((data.get("first_name") or "").split())
    last_name = " ".join((data.get("last_name") or "").split())
    full_name = (
        f"{first_name} {last_name}".strip()
        if ("first_name" in data or "last_name" in data)
        else (data.get("full_name") or "").strip()
    )
    category = data.get("category")

    if not name:
        return jsonify({"status": "error", "message": "Nickname is required"}), 400
    if len(name) > 20:
        return jsonify({"status": "error", "message": "Nickname must be 20 characters or fewer"}), 400
    if not re.fullmatch(r"[A-Za-z0-9 '\-]+", name):
        return jsonify({"status": "error", "message": "Nickname can only use letters, numbers, spaces, - and '"}), 400
    # these are routes of their own (/api/staff/new, /api/staff/me), so a
    # person with either short name would be unreachable at /api/staff/<name>
    if name.lower() in ("new", "me"):
        return jsonify(
            {"status": "error", "message": f"'{name}' is reserved - pick a different nickname"}
        ), 400
    if category not in STAFF_CATEGORIES:
        return jsonify({"status": "error", "message": "Pick a valid category"}), 400
    if "first_name" in data or "last_name" in data:
        if not first_name:
            return jsonify({"status": "error", "message": "First name is required"}), 400
        if not last_name:
            return jsonify({"status": "error", "message": "Last name is required"}), 400
    if not full_name:
        return jsonify({"status": "error", "message": "Full name is required"}), 400
    employment = normalize_employment(data.get("employment") or "Permanent")
    if employment is None:
        return jsonify({"status": "error", "message": "Employment must be Permanent or Part time"}), 400

    db = get_db()
    cur = db.cursor()
    # case-insensitive uniqueness, and archived names still count - the
    # old row is what payroll history points at
    cur.execute("SELECT name, active FROM staff WHERE LOWER(name)=LOWER(%s)", (name,))
    existing = cur.fetchone()
    if existing:
        hint = " (archived - restore them instead)" if not existing["active"] else ""
        return jsonify({"status": "error", "message": f"'{existing['name']}' already exists{hint}"}), 400

    def _num(field):
        value = data.get(field)
        return float(value) if value not in (None, "") else None

    def _int(field):
        value = data.get(field)
        return int(value) if value not in (None, "") else None

    start_date = (data.get("start_date") or "").strip()
    if not start_date:
        return jsonify({"status": "error", "message": "Start date is required"}), 400
    try:
        date.fromisoformat(start_date)
    except ValueError:
        return jsonify({"status": "error", "message": "Start date isn't a valid date"}), 400
    birthday = (data.get("birthday") or "").strip()
    if not birthday:
        return jsonify({"status": "error", "message": "Birthday is required"}), 400
    try:
        date.fromisoformat(birthday)
    except ValueError:
        return jsonify({"status": "error", "message": "Birthday isn't a valid date"}), 400
    phone = (data.get("phone") or "").strip()
    if not phone:
        return jsonify({"status": "error", "message": "Phone is required"}), 400
    email = (data.get("email") or "").strip()
    if not email:
        return jsonify({"status": "error", "message": "Email is required"}), 400
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        return jsonify({"status": "error", "message": "Email doesn't look right"}), 400
    address = (data.get("address") or "").strip()
    if not address:
        return jsonify({"status": "error", "message": "Address is required"}), 400
    # the pay terms (rate, salary, target) are set on their card afterwards;
    # leave days start at the usual 5 unless the request says otherwise
    pto = 5 if "pto_entitlement" not in data else _int("pto_entitlement")

    cur.execute(
        """INSERT INTO staff (name, full_name, role, category, employment, target, daily_rate,
                              monthly_salary, pto_entitlement, start_date, birthday, phone, email, address, active)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,TRUE)""",
        (
            name,
            full_name,
            (data.get("role") or STAFF_CATEGORIES[category]).strip(),
            category,
            employment,
            _int("target"),
            _num("daily_rate"),
            _num("monthly_salary"),
            pto,
            start_date,
            birthday,
            phone,
            email,
            address,
        ),
    )
    record_audit(
        cur,
        "Added employee",
        name,
        {"full_name": full_name, "category": category, "daily_rate": _num("daily_rate"),
         "monthly_salary": _num("monthly_salary"), "target": _int("target")},
    )
    db.commit()
    return jsonify({"status": "ok", "name": name})


@app.route("/api/staff/<name>/archive", methods=["POST"])
@manager_required
def api_staff_archive(name):
    """Off-board someone: they stop being scheduled and disappear from
    the roster, but the row itself is never deleted - past schedules,
    payroll cutoffs and 13th month all still reference it. Shifts already
    generated for future dates are cleared, along with any leave request
    still awaiting a decision."""
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id, active, category FROM staff WHERE name=%s", (name,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400
    if not row["active"]:
        return jsonify({"status": "error", "message": f"{name} is already archived"}), 400
    if session.get("staff_name") == name:
        return jsonify({"status": "error", "message": "You can't archive your own account"}), 400
    # the last manager leaving would lock everyone but the superuser out
    # of payroll and this very page
    if row["category"] == "manager":
        cur.execute("SELECT COUNT(*) AS c FROM staff WHERE category='manager' AND active AND name <> %s", (name,))
        if cur.fetchone()["c"] == 0:
            return jsonify(
                {"status": "error", "message": "That's the only active manager - promote someone else first"}
            ), 400

    today = date.today().isoformat()
    cur.execute("DELETE FROM schedule WHERE staff_id=%s AND date > %s", (row["id"], today))
    cleared_shifts = cur.rowcount
    cur.execute("DELETE FROM leave_requests WHERE staff_id=%s AND status='pending'", (row["id"],))
    cleared_requests = cur.rowcount
    cur.execute("UPDATE staff SET active=FALSE, archived_at=NOW() WHERE id=%s", (row["id"],))
    # revoke the login too - an archived employee shouldn't be able to
    # sign in while their records are being kept for history
    cur.execute("UPDATE app_users SET login_enabled=FALSE WHERE staff_name=%s", (name,))
    record_audit(
        cur,
        "Archived employee",
        name,
        {"cleared_future_shifts": cleared_shifts, "cancelled_leave_requests": cleared_requests},
    )
    db.commit()
    return jsonify({"status": "ok", "cleared_shifts": cleared_shifts, "cleared_requests": cleared_requests})


@app.route("/api/staff/<name>/restore", methods=["POST"])
@manager_required
def api_staff_restore(name):
    """Un-archive someone (a rehire, or an archive done by mistake).
    Their login stays disabled until it's switched back on deliberately."""
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id, active FROM staff WHERE name=%s", (name,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400
    if row["active"]:
        return jsonify({"status": "error", "message": f"{name} is already active"}), 400
    cur.execute("UPDATE staff SET active=TRUE, archived_at=NULL WHERE id=%s", (row["id"],))
    record_audit(cur, "Restored employee", name)
    db.commit()
    return jsonify({"status": "ok"})


def _log_pay_change(cur, staff_id, name, old_pay, updates):
    """Changing the daily rate or monthly salary on the employee card also
    writes a line in their pay history (effective today - the Pay rate history
    box can move the date), so a raise never gets backdated over the year's 13th
    month. The first time, the pay they had before is saved too."""
    if "daily_rate" not in updates and "monthly_salary" not in updates:
        return

    def pay_of(daily, monthly):
        monthly = float(monthly or 0)
        return (0.0, monthly) if monthly else (float(daily or 0), 0.0)

    before = pay_of(old_pay["daily_rate"], old_pay["monthly_salary"])
    after = pay_of(updates.get("daily_rate", old_pay["daily_rate"]), updates.get("monthly_salary", old_pay["monthly_salary"]))
    if before == after or after == (0.0, 0.0):
        return

    cur.execute("SELECT COUNT(*) AS c FROM staff_pay_history WHERE staff_id=%s", (staff_id,))
    has_history = cur.fetchone()["c"] > 0
    today = date.today()
    effective = today
    if not has_history:
        if before != (0.0, 0.0):
            cur.execute(
                """INSERT INTO staff_pay_history (staff_id, effective_from, daily_rate, monthly_salary, note, created_by)
                   VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT (staff_id, effective_from) DO NOTHING""",
                (staff_id, date(today.year, 1, 1), before[0], before[1], "before the first change on record",
                 session.get("display_name")),
            )
        else:
            # first rate ever set for someone: it counts from the day they started
            start = (old_pay.get("start_date") or "").strip()
            try:
                effective = date.fromisoformat(start) if start else today
            except ValueError:
                effective = today
    cur.execute(
        """INSERT INTO staff_pay_history (staff_id, effective_from, daily_rate, monthly_salary, note, created_by)
           VALUES (%s,%s,%s,%s,%s,%s)
           ON CONFLICT (staff_id, effective_from) DO UPDATE
             SET daily_rate=EXCLUDED.daily_rate, monthly_salary=EXCLUDED.monthly_salary, note=EXCLUDED.note""",
        (staff_id, effective, after[0], after[1], "changed on the employee card", session.get("display_name")),
    )
    record_audit(cur, "Recorded pay change", name,
                 {"from": effective.isoformat(), "daily_rate": after[0], "monthly_salary": after[1]})


@app.route("/api/staff/<name>", methods=["POST"])
@manager_required
def api_staff_update(name):
    staff_by_name = roster_by_name()
    if name not in staff_by_name:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400

    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM staff WHERE name=%s", (name,))
    row = cur.fetchone()
    staff_id = row["id"]

    cur.execute("SELECT daily_rate, monthly_salary, start_date FROM staff WHERE id=%s", (staff_id,))
    old_pay = dict(cur.fetchone())

    updates = {}
    for field in STAFF_EDITABLE_FIELDS:
        if field not in data:
            continue
        # who gets a 13th month is a payroll decision: the superuser's alone
        if field in STAFF_SUPERUSER_ONLY_FIELDS and not session.get("is_superuser"):
            continue
        value = data[field]
        if field == "start_date":
            value = (value or "").strip()
            if value:
                try:
                    date.fromisoformat(value)
                except ValueError:
                    return jsonify({"status": "error", "message": "Start date isn't a valid date"}), 400
            updates[field] = value
        elif field == "employment":
            value = normalize_employment(value)
            if value is None:
                return jsonify({"status": "error", "message": "Employment must be Permanent or Part time"}), 400
            updates[field] = value
        elif field in STAFF_BOOLEAN_FIELDS:
            updates[field] = value is True or str(value).lower() in ("true", "1", "on", "yes")
        elif field in STAFF_INTEGER_FIELDS:
            updates[field] = int(value) if value not in (None, "") else None
        elif field in STAFF_NUMERIC_FIELDS:
            updates[field] = float(value) if value not in (None, "") else 0
        else:
            updates[field] = (value or "").strip()

    if updates:
        # capture the old values first so the audit entry can show what
        # actually changed rather than just "someone saved this card"
        columns = ", ".join(updates)
        cur.execute(f"SELECT {columns} FROM staff WHERE id=%s", (staff_id,))
        before = dict(cur.fetchone())
        changed = {f: {"from": before[f], "to": v} for f, v in updates.items() if before[f] != v}

        set_clause = ", ".join(f"{field}=%s" for field in updates)
        cur.execute(f"UPDATE staff SET {set_clause} WHERE id=%s", (*updates.values(), staff_id))
        if changed:
            record_audit(cur, "Updated employee", name, changed)
        _log_pay_change(cur, staff_id, name, old_pay, updates)
        db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/staff/<name>/rename", methods=["POST"])
@manager_required
def api_staff_rename(name):
    """Change someone's nickname - the short label on the schedule, the payroll
    and the login picker. Jomark and Clare can both do it. The nickname is also
    the key other rows point at (their login account), so it moves together in
    one transaction; the old nickname is kept so saved snapshots still match."""
    data = request.get_json(force=True)
    new = (data.get("name") or "").strip()
    if not new:
        return jsonify({"status": "error", "message": "Nickname is required"}), 400
    if len(new) > 20:
        return jsonify({"status": "error", "message": "Nickname must be 20 characters or fewer"}), 400
    if not re.fullmatch(r"[A-Za-z0-9 '\-]+", new):
        return jsonify({"status": "error", "message": "Nickname can only use letters, numbers, spaces, - and '"}), 400
    if new.lower() in ("new", "me"):
        return jsonify({"status": "error", "message": f"'{new}' is reserved - pick a different nickname"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM staff WHERE name=%s", (name,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400
    if new == name:
        return jsonify({"status": "ok", "name": name})

    cur.execute("SELECT name FROM staff WHERE LOWER(name)=LOWER(%s) AND id<>%s", (new, row["id"]))
    clash = cur.fetchone()
    if clash:
        return jsonify({"status": "error", "message": f"'{clash['name']}' is already someone's nickname"}), 400
    cur.execute(
        "SELECT 1 FROM app_users WHERE LOWER(display_name)=LOWER(%s) AND staff_name IS DISTINCT FROM %s",
        (new, name),
    )
    if cur.fetchone():
        return jsonify({"status": "error", "message": f"'{new}' is already used by a login account"}), 400

    cur.execute("SELECT id, display_name FROM app_users WHERE staff_name=%s", (name,))
    user = cur.fetchone()
    if user:
        # staff_name references staff(name): let go, rename, then point it back
        cur.execute("UPDATE app_users SET staff_name=NULL WHERE id=%s", (user["id"],))
    cur.execute("UPDATE staff SET name=%s WHERE id=%s", (new, row["id"]))
    if user:
        cur.execute(
            "UPDATE app_users SET staff_name=%s, display_name=CASE WHEN display_name=%s THEN %s ELSE display_name END "
            "WHERE id=%s",
            (new, name, new, user["id"]),
        )
    cur.execute("DELETE FROM staff_aliases WHERE old_name=%s", (new,))
    cur.execute(
        "INSERT INTO staff_aliases (old_name, staff_id) VALUES (%s,%s) "
        "ON CONFLICT (old_name) DO UPDATE SET staff_id=EXCLUDED.staff_id",
        (name, row["id"]),
    )
    record_audit(cur, "Renamed employee", new, {"from": name, "to": new})
    db.commit()
    # someone renaming themselves stays signed in
    if session.get("staff_name") == name:
        session["staff_name"] = new
    if session.get("display_name") == name:
        session["display_name"] = new
    return jsonify({"status": "ok", "name": new})


def _pay_history_json(cur, staff_id):
    cur.execute(
        "SELECT effective_from, daily_rate, monthly_salary, note FROM staff_pay_history WHERE staff_id=%s ORDER BY effective_from",
        (staff_id,),
    )
    return [
        {"effective_from": r["effective_from"].isoformat(), "daily_rate": float(r["daily_rate"]),
         "monthly_salary": float(r["monthly_salary"]), "note": r["note"] or ""}
        for r in cur.fetchall()
    ]


@app.route("/api/staff/<name>/pay-history")
@hr_view_required
def api_staff_pay_history(name):
    cur = get_db().cursor()
    cur.execute("SELECT id, daily_rate, monthly_salary FROM staff WHERE name=%s", (name,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400
    return jsonify({
        "history": _pay_history_json(cur, row["id"]),
        "current": {"daily_rate": float(row["daily_rate"] or 0), "monthly_salary": float(row["monthly_salary"] or 0)},
    })


@app.route("/api/staff/<name>/pay-history", methods=["POST"])
@superuser_required
def api_staff_pay_history_save(name):
    """Record base pay from a date (a raise, or a move from daily pay to a
    monthly salary). Saving a date that already has a row replaces it. Only the
    13th month reads this; the employee card's rate is what payroll cutoffs use."""
    data = request.get_json(force=True)
    try:
        effective = date.fromisoformat((data.get("effective_from") or "").strip())
    except ValueError:
        return jsonify({"status": "error", "message": "Pick the date this pay starts"}), 400
    try:
        daily = float(data.get("daily_rate") or 0)
        monthly = float(data.get("monthly_salary") or 0)
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Rates must be numbers"}), 400
    if daily < 0 or monthly < 0:
        return jsonify({"status": "error", "message": "Rates can't be negative"}), 400
    if not daily and not monthly:
        return jsonify({"status": "error", "message": "Enter a daily rate or a monthly salary"}), 400
    if daily and monthly:
        return jsonify({"status": "error", "message": "Enter a daily rate or a monthly salary, not both"}), 400
    note = (data.get("note") or "").strip() or None

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM staff WHERE name=%s", (name,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400
    cur.execute(
        """INSERT INTO staff_pay_history (staff_id, effective_from, daily_rate, monthly_salary, note, created_by)
           VALUES (%s,%s,%s,%s,%s,%s)
           ON CONFLICT (staff_id, effective_from) DO UPDATE
             SET daily_rate=EXCLUDED.daily_rate, monthly_salary=EXCLUDED.monthly_salary, note=EXCLUDED.note""",
        (row["id"], effective, daily, monthly, note, session.get("display_name")),
    )
    record_audit(cur, "Recorded pay change", name,
                 {"from": effective.isoformat(), "daily_rate": daily, "monthly_salary": monthly})
    db.commit()
    return jsonify({"status": "ok", "history": _pay_history_json(cur, row["id"])})


@app.route("/api/staff/<name>/pay-history/<day>", methods=["DELETE"])
@superuser_required
def api_staff_pay_history_delete(name, day):
    try:
        effective = date.fromisoformat(day)
    except ValueError:
        return jsonify({"status": "error", "message": "Invalid date"}), 400
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM staff WHERE name=%s", (name,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400
    cur.execute("DELETE FROM staff_pay_history WHERE staff_id=%s AND effective_from=%s", (row["id"], effective))
    if cur.rowcount:
        record_audit(cur, "Removed pay change", name, {"from": effective.isoformat()})
    db.commit()
    return jsonify({"status": "ok", "history": _pay_history_json(cur, row["id"])})


STAFF_ACCESS_FIELDS = ("can_access_cup_printing_app", "can_access_admin_app", "can_edit_cup_printing")


@app.route("/api/staff/<name>/access", methods=["POST"])
@superuser_required
def api_staff_access_update(name):
    """Which of the optional apps (Cup Printing, Admin) this staff account
    can open. Superuser-only, unlike the rest of the employee card: a
    manager bypasses these toggles entirely (see index()), so letting a
    manager edit them would just be editing a setting that doesn't apply
    to anyone who could reach the control."""
    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM staff WHERE name=%s", (name,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400
    staff_id = row["id"]

    updates = {f: bool(data[f]) for f in STAFF_ACCESS_FIELDS if f in data}
    if not updates:
        return jsonify({"status": "ok"})

    columns = ", ".join(updates)
    cur.execute(f"SELECT {columns} FROM staff WHERE id=%s", (staff_id,))
    before = dict(cur.fetchone())
    changed = {f: {"from": before[f], "to": v} for f, v in updates.items() if before[f] != v}

    set_clause = ", ".join(f"{f}=%s" for f in updates)
    cur.execute(f"UPDATE staff SET {set_clause} WHERE id=%s", (*updates.values(), staff_id))
    if changed:
        record_audit(cur, "Updated app access", name, changed)
    db.commit()
    return jsonify({"status": "ok"})


# What a staff member may see of their own record. An allow-list rather
# than a deny-list on purpose: a column added to `staff` later stays
# invisible here until someone deliberately adds it. Notably absent is
# `target` - monthly day targets are management information (see
# hide_targets) - along with anything about other people.
MY_DETAILS_FIELDS = (
    "full_name", "role", "employment", "birthday", "phone", "email", "address",
    "photo_filename", "daily_rate", "monthly_salary",
    "sss_id", "pagibig_id", "philhealth_id", "hmo_id",
    "default_sss", "default_pagibig", "default_philhealth", "default_hmo",
    "bank_name", "bank_account_name", "bank_account_number", "pto_entitlement",
)


@app.route("/api/staff/me")
@login_required
def api_my_details():
    """The logged-in staff member's own record, read-only.

    Not a filtered /api/staff: that route is manager-gated and returns
    everybody's addresses and bank accounts, so the whole team's details
    would be sitting in one person's browser."""
    staff_name = session.get("staff_name")
    if not staff_name:
        return jsonify({"status": "error", "message": "This account has no employee record"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute(
        f"SELECT id, name, {', '.join(MY_DETAILS_FIELDS)} FROM staff WHERE name=%s",
        (staff_name,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No employee record found"}), 404

    details = {f: row[f] for f in MY_DETAILS_FIELDS}
    details["name"] = row["name"]

    year = int(request.args.get("year") or date.today().year)
    entitlement = row["pto_entitlement"] or 0
    cur.execute(
        """SELECT date FROM schedule
           WHERE staff_id=%s AND shift_label='Paid Time Off' AND date LIKE %s ORDER BY date""",
        (row["id"], f"{year}-%"),
    )
    used_dates = [r["date"] for r in cur.fetchall()]

    return jsonify(
        {
            "details": details,
            "pto": {
                "year": year,
                "entitlement": entitlement,
                "used_count": len(used_dates),
                "available": entitlement - len(used_dates),
                "used_dates": used_dates,
            },
        }
    )


# What a staff member may change about themselves: how to reach them, and
# the account/ID numbers that only they can actually read off a card. Pay
# rates, targets, PTO entitlement and the contribution *amounts* stay
# manager-only - those are terms of employment and payroll deductions, not
# personal particulars, and letting someone edit their own deduction would
# let them edit their own net pay.
MY_SELF_EDITABLE_FIELDS = (
    "birthday", "phone", "email", "address",
    "sss_id", "pagibig_id", "philhealth_id", "hmo_id",
    "bank_name", "bank_account_name", "bank_account_number",
)


@app.route("/api/staff/me", methods=["POST"])
@login_required
def api_my_details_update():
    """Let the logged-in staff member correct their own particulars.

    Deliberately not routed through api_staff_update: that one is
    manager-gated and writes any field in STAFF_EDITABLE_FIELDS, so
    reusing it would mean one bad `name` in the payload editing somebody
    else - or one extra key editing a daily rate. This writes a fixed
    field list to a fixed row, the caller's own."""
    staff_name = session.get("staff_name")
    if not staff_name:
        return jsonify({"status": "error", "message": "This account has no employee record"}), 400

    data = request.get_json(force=True)
    updates = {}
    for field in MY_SELF_EDITABLE_FIELDS:
        if field in data:
            updates[field] = (data[field] or "").strip()

    birthday = updates.get("birthday")
    if birthday:
        try:
            date.fromisoformat(birthday)
        except ValueError:
            return jsonify({"status": "error", "message": "Birthday must be a real date."}), 400

    email = updates.get("email")
    if email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        return jsonify({"status": "error", "message": "That doesn't look like an email address."}), 400

    if not updates:
        return jsonify({"status": "ok"})

    db = get_db()
    cur = db.cursor()
    columns = ", ".join(updates)
    cur.execute(f"SELECT id, {columns} FROM staff WHERE name=%s", (staff_name,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No employee record found"}), 404

    changed = {f: {"from": row[f], "to": v} for f, v in updates.items() if (row[f] or "") != v}
    if changed:
        set_clause = ", ".join(f"{field}=%s" for field in updates)
        cur.execute(f"UPDATE staff SET {set_clause} WHERE id=%s", (*updates.values(), row["id"]))
        # same trail as a manager's edit - a bank account that changed the
        # week before payday should be traceable either way
        record_audit(cur, "Updated own details", staff_name, changed)
        db.commit()
    return jsonify({"status": "ok", "changed": sorted(changed)})


@app.route("/api/staff/<name>/advances")
@hr_view_required
def api_staff_advances(name):
    """This person's cash advance ledger and what's still outstanding."""
    if name not in roster_by_name():
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM staff WHERE name=%s", (name,))
    staff_id = cur.fetchone()["id"]

    cur.execute(
        "SELECT id, amount, date_granted, installment, note, created_by, created_at "
        "FROM cash_advances WHERE staff_id=%s ORDER BY date_granted DESC, id DESC",
        (staff_id,),
    )
    advances = [
        {
            "id": r["id"],
            "amount": round(float(r["amount"]), 2),
            "date_granted": r["date_granted"],
            "installment": round(float(r["installment"]), 2) if r["installment"] is not None else None,
            "note": r["note"],
            "created_by": r["created_by"],
            "created_at": r["created_at"].isoformat(),
        }
        for r in cur.fetchall()
    ]
    balance = cash_advance_balances(cur, [staff_id]).get(
        staff_id, {"granted": 0, "repaid": 0, "outstanding": 0}
    )
    return jsonify({"advances": advances, **balance})


@app.route("/api/staff/<name>/advances", methods=["POST"])
@manager_required
def api_create_advance(name):
    if name not in roster_by_name(include_archived=False):
        return jsonify({"status": "error", "message": "Unknown or archived staff member"}), 400

    data = request.get_json(force=True)
    try:
        amount = float(data.get("amount"))
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Enter an amount"}), 400
    if amount <= 0:
        return jsonify({"status": "error", "message": "Amount must be more than zero"}), 400

    date_granted = data.get("date_granted") or date.today().isoformat()
    try:
        date.fromisoformat(date_granted)
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Invalid date"}), 400

    installment = data.get("installment")
    if installment in (None, ""):
        installment = None
    else:
        try:
            installment = float(installment)
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "Invalid per-cutoff amount"}), 400
        if installment <= 0:
            return jsonify({"status": "error", "message": "Per-cutoff amount must be more than zero"}), 400
        if installment > amount:
            return jsonify({"status": "error", "message": "Per-cutoff amount can't exceed the advance itself"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM staff WHERE name=%s", (name,))
    staff_id = cur.fetchone()["id"]
    cur.execute(
        "INSERT INTO cash_advances (staff_id, amount, date_granted, installment, note, created_by) "
        "VALUES (%s,%s,%s,%s,%s,%s)",
        (staff_id, amount, date_granted, installment, (data.get("note") or "").strip() or None,
         session.get("display_name") or "Unknown"),
    )
    record_audit(
        cur, "Recorded cash advance", name,
        {"amount": amount, "date_granted": date_granted, "per_cutoff": installment},
    )
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/advances/<int:advance_id>", methods=["DELETE"])
@manager_required
def api_delete_advance(advance_id):
    """Removes an advance recorded by mistake. Repayments already withheld
    in payroll aren't touched - correct those on the cutoff itself."""
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT cash_advances.id, staff.name, amount, date_granted
           FROM cash_advances JOIN staff ON staff.id = cash_advances.staff_id
           WHERE cash_advances.id=%s""",
        (advance_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "Advance not found"}), 404

    cur.execute("DELETE FROM cash_advances WHERE id=%s", (advance_id,))
    record_audit(
        cur, "Deleted cash advance", row["name"],
        {"amount": round(float(row["amount"]), 2), "date_granted": row["date_granted"]},
    )
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/staff/<name>/pto")
@login_required
def api_staff_pto(name):
    """Paid Time Off balance for one calendar year. Used dates aren't a
    separate record - they're just this person's existing schedule rows
    with shift_label='Paid Time Off', so the balance always matches
    whatever's actually on the schedule."""
    staff_by_name = roster_by_name()
    if name not in staff_by_name:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400
    # a staff member may see their own balance (they need it to request
    # leave); everyone else's is for managers and co-owners
    if not (is_manager() or can_view_payroll()) and session.get("staff_name") != name:
        return jsonify({"status": "error", "message": "Not allowed"}), 403

    year = int(request.args.get("year") or date.today().year)

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id, pto_entitlement FROM staff WHERE name=%s", (name,))
    row = cur.fetchone()
    entitlement = row["pto_entitlement"] if row["pto_entitlement"] is not None else 0

    cur.execute(
        """SELECT date FROM schedule
           WHERE staff_id=%s AND shift_label='Paid Time Off' AND date LIKE %s
           ORDER BY date""",
        (row["id"], f"{year}-%"),
    )
    used_dates = [r["date"] for r in cur.fetchall()]

    return jsonify(
        {
            "year": year,
            "entitlement": entitlement,
            "used_count": len(used_dates),
            "available": entitlement - len(used_dates),
            "used_dates": used_dates,
        }
    )


# ---------------------------------------------------------------------------
# Leave requests
# ---------------------------------------------------------------------------
# Leave types a staff member can request. Paid Time Off draws down the
# yearly entitlement and lands on the schedule as a paid day; the other
# two just clear the shift (an unpaid day simply isn't a worked day, and
# sick days aren't a separate paid category here).
LEAVE_TYPES = {"Paid Time Off", "Unpaid Leave", "Sick Leave"}


def _leave_rows(cur, staff_name=None, status=None, limit=200):
    sql = """SELECT leave_requests.id, staff.name, staff.full_name, leave_requests.date,
                    leave_type, reason, status, requested_at, decided_by, decided_at, decision_note
             FROM leave_requests JOIN staff ON staff.id = leave_requests.staff_id"""
    clauses, params = [], []
    if staff_name:
        clauses.append("staff.name = %s")
        params.append(staff_name)
    if status:
        clauses.append("leave_requests.status = %s")
        params.append(status)
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    # pending first (that's the queue people act on), then most recent
    sql += " ORDER BY (leave_requests.status = 'pending') DESC, leave_requests.date DESC LIMIT %s"
    params.append(limit)

    cur.execute(sql, params)
    return [
        {
            "id": r["id"],
            "name": r["name"],
            "full_name": r["full_name"],
            "date": r["date"],
            "leave_type": r["leave_type"],
            "reason": r["reason"],
            "status": r["status"],
            "requested_at": r["requested_at"].isoformat(),
            "decided_by": r["decided_by"],
            "decided_at": r["decided_at"].isoformat() if r["decided_at"] else None,
            "decision_note": r["decision_note"],
        }
        for r in cur.fetchall()
    ]


@app.route("/api/leave/requests")
@login_required
def api_leave_requests():
    """Managers and co-owners see everyone's; a staff member sees only their own."""
    db = get_db()
    cur = db.cursor()
    if is_manager() or (not session.get("staff_name") and can_view_payroll()):
        staff_name = request.args.get("name") or None
    else:
        staff_name = session.get("staff_name")
        if not staff_name:
            return jsonify({"requests": [], "can_decide": False})
    return jsonify(
        {
            "requests": _leave_rows(cur, staff_name=staff_name, status=request.args.get("status") or None),
            "can_decide": is_manager(),
        }
    )


@app.route("/api/leave/request", methods=["POST"])
@login_required
def api_create_leave_request():
    data = request.get_json(force=True)
    staff_by_name = roster_by_name(include_archived=False)

    # a manager may file on someone's behalf (people do ask in person);
    # everyone else can only file for themselves
    name = (data.get("name") or session.get("staff_name") or "").strip()
    if not name:
        return jsonify({"status": "error", "message": "No staff member to file this for"}), 400
    if name not in staff_by_name:
        return jsonify({"status": "error", "message": "Unknown or archived staff member"}), 400
    if not is_manager() and session.get("staff_name") != name:
        return jsonify({"status": "error", "message": "You can only request leave for yourself"}), 403

    leave_type = data.get("leave_type")
    if leave_type not in LEAVE_TYPES:
        return jsonify({"status": "error", "message": "Pick a valid leave type"}), 400

    reason = (data.get("reason") or "").strip()

    raw_dates = data.get("dates") or []
    if not isinstance(raw_dates, list) or not raw_dates:
        return jsonify({"status": "error", "message": "Pick at least one date"}), 400
    try:
        dates = sorted({date.fromisoformat(d) for d in raw_dates})
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Invalid date"}), 400
    if len(dates) > 31:
        return jsonify({"status": "error", "message": "That's more than a month of leave in one request"}), 400

    today = date.today()
    past = [d for d in dates if d < today]
    if past:
        return jsonify({"status": "error", "message": f"{past[0].isoformat()} is in the past"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id, pto_entitlement FROM staff WHERE name=%s", (name,))
    staff_row = cur.fetchone()
    staff_id = staff_row["id"]

    # don't let the same day be requested twice while one is still open
    iso_dates = [d.isoformat() for d in dates]
    cur.execute(
        "SELECT date FROM leave_requests WHERE staff_id=%s AND date = ANY(%s) AND status IN ('pending','approved')",
        (staff_id, iso_dates),
    )
    clash = cur.fetchone()
    if clash:
        return jsonify(
            {"status": "error", "message": f"There's already a request for {clash['date']}"}
        ), 400

    if leave_type == "Paid Time Off":
        # entitlement is per calendar year, so check each year the request
        # touches separately; already-approved days are on the schedule
        # already, pending ones are not, so both are counted here
        entitlement = staff_row["pto_entitlement"] or 0
        for year in sorted({d.year for d in dates}):
            requested_this_year = len([d for d in dates if d.year == year])
            cur.execute(
                "SELECT COUNT(*) AS c FROM schedule WHERE staff_id=%s AND shift_label='Paid Time Off' AND date LIKE %s",
                (staff_id, f"{year}-%"),
            )
            used = cur.fetchone()["c"]
            cur.execute(
                "SELECT COUNT(*) AS c FROM leave_requests WHERE staff_id=%s AND status='pending' "
                "AND leave_type='Paid Time Off' AND date LIKE %s",
                (staff_id, f"{year}-%"),
            )
            pending = cur.fetchone()["c"]
            if used + pending + requested_this_year > entitlement:
                available = entitlement - used - pending
                return jsonify(
                    {
                        "status": "error",
                        "message": f"Only {max(0, available)} Paid Time Off day(s) left for {year} "
                        f"(entitlement {entitlement}, {used} used, {pending} already pending).",
                    }
                ), 400

    for d in dates:
        cur.execute(
            "INSERT INTO leave_requests (staff_id, date, leave_type, reason) VALUES (%s,%s,%s,%s)",
            (staff_id, d.isoformat(), leave_type, reason or None),
        )
    record_audit(
        cur,
        "Filed leave request",
        name,
        {"leave_type": leave_type, "dates": [d.isoformat() for d in dates]},
    )
    db.commit()
    return jsonify({"status": "ok", "created": len(dates)})


@app.route("/api/leave/request/<int:request_id>/decision", methods=["POST"])
@manager_required
def api_decide_leave_request(request_id):
    """Approve or deny a pending request. Approving is what actually
    changes the schedule: a Paid Time Off day is written in as a paid
    day, unpaid/sick days just clear whatever shift was there."""
    data = request.get_json(force=True)
    decision = data.get("status")
    if decision not in ("approved", "denied"):
        return jsonify({"status": "error", "message": "Decision must be approved or denied"}), 400
    note = (data.get("note") or "").strip() or None

    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT leave_requests.id, staff_id, staff.name, leave_requests.date, leave_type, leave_requests.status
           FROM leave_requests JOIN staff ON staff.id = leave_requests.staff_id
           WHERE leave_requests.id=%s""",
        (request_id,),
    )
    req = cur.fetchone()
    if req is None:
        return jsonify({"status": "error", "message": "Request not found"}), 404
    if req["status"] != "pending":
        return jsonify({"status": "error", "message": f"That request was already {req['status']}"}), 400

    cur.execute(
        "UPDATE leave_requests SET status=%s, decided_by=%s, decided_at=NOW(), decision_note=%s WHERE id=%s",
        (decision, session.get("display_name") or "Unknown", note, request_id),
    )

    if decision == "approved":
        d = date.fromisoformat(req["date"])
        cur.execute("DELETE FROM schedule WHERE staff_id=%s AND date=%s", (req["staff_id"], req["date"]))
        if req["leave_type"] == "Paid Time Off":
            cur.execute(
                "INSERT INTO schedule (staff_id, date, shift_label, time_range, detail) VALUES (%s,%s,%s,%s,%s)",
                (req["staff_id"], req["date"], "Paid Time Off", SHIFT_TIME_RANGES["Paid Time Off"], None),
            )
        record_schedule_edit(
            cur, d.year, d.month, f"Approved {req['name']}'s {req['leave_type'].lower()} on {d.strftime('%b')} {d.day}"
        )

    record_audit(
        cur,
        f"{decision.capitalize()} leave request",
        f"{req['name']} · {req['date']}",
        {"leave_type": req["leave_type"], "note": note},
    )
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/leave/request/<int:request_id>", methods=["DELETE"])
@login_required
def api_cancel_leave_request(request_id):
    """Withdraw a request that hasn't been decided yet. Own requests
    only, unless you're a manager."""
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT leave_requests.id, staff.name, leave_requests.status
           FROM leave_requests JOIN staff ON staff.id = leave_requests.staff_id
           WHERE leave_requests.id=%s""",
        (request_id,),
    )
    req = cur.fetchone()
    if req is None:
        return jsonify({"status": "error", "message": "Request not found"}), 404
    if not is_manager() and session.get("staff_name") != req["name"]:
        return jsonify({"status": "error", "message": "Not allowed"}), 403
    if req["status"] != "pending":
        return jsonify({"status": "error", "message": "Only pending requests can be withdrawn"}), 400

    cur.execute("DELETE FROM leave_requests WHERE id=%s", (request_id,))
    record_audit(cur, "Withdrew leave request", req["name"], {"request_id": request_id})
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/staff/<name>/photo", methods=["POST"])
@manager_required
def api_staff_photo(name):
    staff_by_name = roster_by_name()
    if name not in staff_by_name:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 400

    file = request.files.get("photo")
    if not file or not file.filename:
        return jsonify({"status": "error", "message": "No photo uploaded"}), 400

    ext = file.filename.rsplit(".", 1)[-1].lower() if "." in file.filename else ""
    if ext not in ALLOWED_PHOTO_EXTENSIONS:
        return jsonify({"status": "error", "message": "Photo must be a PNG, JPG, or WEBP image"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id, photo_filename FROM staff WHERE name=%s", (name,))
    row = cur.fetchone()

    filename = f"{name.lower()}.{ext}"
    filepath = os.path.join(UPLOAD_DIR, filename)

    # clean up an old photo saved under a different extension
    old_filename = row["photo_filename"]
    if old_filename and old_filename != filename:
        old_path = os.path.join(UPLOAD_DIR, old_filename)
        if os.path.exists(old_path):
            os.remove(old_path)

    file.save(filepath)
    cur.execute("UPDATE staff SET photo_filename=%s WHERE id=%s", (filename, row["id"]))
    record_audit(cur, "Updated photo", name)
    db.commit()
    return jsonify({"status": "ok", "photo_filename": filename})


# ---------------------------------------------------------------------------
# Cup printing - the print queue
# ---------------------------------------------------------------------------

# Ongoing first, deliberately: the queue is a "what is on the press right
# now" screen, so work already started outranks work not yet begun. Partial
# sits with it (started, part-delivered), then everything waiting, then
# what is finished.
PRINT_STATUSES = ("ongoing", "partial", "not_started", "done", "cancelled")
PRINT_OPEN_STATUSES = ("ongoing", "partial", "not_started")
PRINT_STATUS_RANK = {s: i for i, s in enumerate(PRINT_STATUSES)}


def _rollup_status(items):
    """One status for a whole order, from its lines.

    A card in the queue shows a single badge, so the mixed cases need a
    rule: anything already running makes the order Ongoing, a mix of done
    and not-yet makes it Partial, and only an all-done order is Done."""
    if not items:
        return "not_started"
    statuses = {i["status"] for i in items}
    if statuses == {"cancelled"}:
        return "cancelled"
    statuses.discard("cancelled")
    if not statuses:
        return "cancelled"
    if "ongoing" in statuses:
        return "ongoing"
    if "partial" in statuses:
        return "partial"
    if statuses == {"done"}:
        return "done"
    if "done" in statuses:
        return "partial"
    return "not_started"


def _attach_items_and_totals(orders):
    """Given order dicts (each with an 'id'), fetch their line items and
    fill in quantity/delivered/total/status. Shared by every place that
    lists print orders, so a paginated caller isn't stuck duplicating
    this to get the same shape.

    One query for the items rather than a join returning a row per cup:
    the item lists are small, and this keeps the order fields from being
    repeated once per line."""
    if not orders:
        return orders

    by_id = {}
    for o in orders:
        o["items"] = []
        o["order_date"] = o["order_date"].isoformat() if o["order_date"] else None
        o["due_date"] = o["due_date"].isoformat() if o["due_date"] else None
        o["scheduled_date"] = o["scheduled_date"].isoformat() if o["scheduled_date"] else None
        by_id[o["id"]] = o

    cur = get_db().cursor()
    cur.execute(
        """SELECT i.id, i.order_id, i.product_id, i.lid_product_id,
                  i.item_text, i.lid_text, i.ink_color, i.cup_color,
                  i.quantity, i.qty_delivered, i.unit_price, i.status, i.notes,
                  p.family, p.size, lp.family AS lid_family
           FROM print_order_items i
           LEFT JOIN print_products p ON p.id = i.product_id
           LEFT JOIN print_products lp ON lp.id = i.lid_product_id
           WHERE i.order_id = ANY(%s)
           ORDER BY i.id""",
        (list(by_id),),
    )
    rows = cur.fetchall()
    cur.execute(
        """SELECT l.item_id, l.lid_product_id, l.quantity, p.family
           FROM print_order_item_lids l
           LEFT JOIN print_products p ON p.id = l.lid_product_id
           WHERE l.item_id = ANY(%s)
           ORDER BY l.id""",
        ([r["id"] for r in rows],),
    )
    splits = {}
    for l in cur.fetchall():
        splits.setdefault(l["item_id"], []).append(
            {"lid_product_id": l["lid_product_id"], "label": l["family"] or "Lid", "quantity": l["quantity"]}
        )
    for r in rows:
        item = dict(r)
        # The catalogue name wins. The sheet wrote the same cup a dozen ways
        # - "D. Wall 8oz - Black", "DWall 8oz white", "D.Wall Black 8oz" -
        # and showing that back would defeat the point of mapping it. The
        # original text stays on the row for tracing, not for display.
        item["label"] = " ".join(x for x in (item["family"], item["size"]) if x) or item["item_text"]
        item["lid_label"] = item["lid_family"] or item["lid_text"]
        # every line carries its lids as a list: one entry for the usual single
        # lid, several when the order splits them ("150 strawless + 100 dome")
        item["lids"] = splits.get(item["id"]) or (
            [{"lid_product_id": item["lid_product_id"], "label": item["lid_label"], "quantity": item["quantity"]}]
            if item["lid_product_id"] or item["lid_text"] else []
        )
        item["lid_split"] = item["id"] in splits
        if item["lid_split"]:
            # the lids may cover fewer cups than the line (dine-in takes none)
            item["no_lid_qty"] = max(item["quantity"] - sum(l["quantity"] for l in item["lids"]), 0)
            parts = [f"{l['label']} ×{l['quantity']:,}" for l in item["lids"]]
            if item["no_lid_qty"]:
                parts.append(f"No lid ×{item['no_lid_qty']:,}")
            item["lid_label"] = " · ".join(parts)
        # do the money in Decimal, hand out floats: NUMERIC arrives as
        # Decimal, which jsonify will not serialise
        price = item["unit_price"] or 0
        item["amount"] = float(round(price * item["quantity"], 2))
        item["unit_price"] = float(price)
        by_id[item["order_id"]]["items"].append(item)

    for o in orders:
        o["quantity"] = sum(i["quantity"] for i in o["items"])
        o["delivered"] = sum(
            i["quantity"] if i["status"] == "done" else i["qty_delivered"] for i in o["items"]
        )
        o["total"] = round(sum(i["amount"] for i in o["items"]), 2)
        o["status"] = _rollup_status(o["items"])
    return orders


def print_order_people(cur):
    """Who can be named on an order as having placed it: the sales side of the
    roster (the manager included) and the owner."""
    cur.execute("SELECT name, category, role FROM staff WHERE active ORDER BY id")
    names = [r["name"] for r in cur.fetchall() if schedule_group(dict(r)) == "sales"]
    cur.execute(
        "SELECT display_name FROM app_users WHERE is_superuser AND staff_name IS NULL AND NOT full_access ORDER BY id LIMIT 1"
    )
    owner = cur.fetchone()
    if owner and owner["display_name"] not in names:
        names.append(owner["display_name"])
    return names


def _checked_person(people, value, current=None):
    """A cleaned who-placed value: blank means nobody yet. It has
    to be someone on the list - or whoever is already on the order, so an old
    order naming someone who has since left can still be saved."""
    value = (value or "").strip()
    if not value:
        return None
    if value in people or value == current:
        return value
    raise ValueError(f"'{value}' isn't someone who can be picked here.")


@app.route("/api/print/order-people")
@login_required
def api_print_order_people():
    return jsonify({"people": print_order_people(get_db().cursor())})


def _print_order_rows(where="", params=()):
    """Orders with their line items attached, in queue order (status rank,
    then date) - what the Board and Status board want. Cup Prints' own
    history is paginated separately (api_print_orders_history) since it
    wants newest-first over unbounded history rather than this queue
    order over the open set."""
    cur = get_db().cursor()
    cur.execute(
        f"""SELECT o.id, o.order_date, o.due_date, o.scheduled_date,
                   o.is_rush, o.needs_new_frame, o.is_draft,
                   o.is_paid, o.remarks, o.created_by, o.placed_by,
                   c.id AS client_id, c.name AS client_name, c.instagram, c.facebook,
                   c.logo_filename, (c.is_discounted OR EXISTS (SELECT 1 FROM print_client_discounts dd WHERE dd.client_id = c.id)) AS is_discounted
            FROM print_orders o
            JOIN print_clients c ON c.id = o.client_id
            {where}
            ORDER BY o.order_date ASC, o.id ASC""",
        params,
    )
    orders = [dict(r) for r in cur.fetchall()]
    if not orders:
        return []

    _attach_items_and_totals(orders)
    orders.sort(key=lambda o: (PRINT_STATUS_RANK.get(o["status"], 9), o["order_date"] or ""))
    return orders


@app.route("/api/print/orders")
@login_required
def api_print_orders():
    """The queue itself. `view` filters the same way the toolbar chips do.

    Everything is fetched once and filtered here rather than in SQL: the
    chips show a count each, so every view needs the whole set anyway, and
    "open" keys off the rolled-up status, which only exists once the lines
    are attached."""
    view = request.args.get("view", "open")
    every = _print_order_rows()

    tests = {
        "open": lambda o: o["status"] in PRINT_OPEN_STATUSES,
        "rush": lambda o: o["is_rush"],
        "frame": lambda o: o["needs_new_frame"],
        "unpaid": lambda o: not o["is_paid"],
        "all": lambda o: True,
    }
    keep = tests.get(view, tests["open"])

    return jsonify({
        "orders": [o for o in every if keep(o)],
        "counts": {name: sum(1 for o in every if t(o)) for name, t in tests.items()},
    })


@app.route("/api/print/orders/history")
@login_required
def api_print_orders_history():
    """Cup Prints' own paginated view over every order ever, newest first -
    deliberately separate from _print_order_rows()/api_print_orders above,
    which fetch the whole open-or-all set every time for the Board and
    Status board (fine there; those are naturally bounded by what's still
    open). This one is built to stay fast as the order history grows
    without bound.

    Paged by page number, so the page can show "51-100 of 415" and jump
    around. Filters (all optional, all combine): q (client name), date_from /
    date_to (order date), paid yes|no, logo yes|no (new logo/frame), status
    (an order with a cup line in that state), placed_by (a name, or "none")."""
    try:
        limit = min(max(int(request.args.get("limit", 50)), 1), 200)
    except ValueError:
        limit = 50
    try:
        page = max(int(request.args.get("page", 1)), 1)
    except ValueError:
        page = 1

    where_parts = []
    params = []
    q = (request.args.get("q") or "").strip()
    if q:
        where_parts.append("c.name ILIKE %s")
        params.append(f"%{q}%")
    for arg, op in (("date_from", ">="), ("date_to", "<=")):
        text = (request.args.get(arg) or "").strip()
        if text:
            try:
                day = datetime.strptime(text, "%Y-%m-%d").date()
            except ValueError:
                return jsonify({"message": "Dates must look like 2026-11-30."}), 400
            where_parts.append(f"o.order_date {op} %s")
            params.append(day)
    paid = (request.args.get("paid") or "").strip().lower()
    if paid in ("yes", "no"):
        where_parts.append("o.is_paid" if paid == "yes" else "NOT o.is_paid")
    logo = (request.args.get("logo") or "").strip().lower()
    if logo in ("yes", "no"):
        where_parts.append("o.needs_new_frame" if logo == "yes" else "NOT o.needs_new_frame")
    status = (request.args.get("status") or "").strip()
    if status in ("not_started", "ongoing", "done"):
        where_parts.append(
            "EXISTS (SELECT 1 FROM print_order_items si WHERE si.order_id = o.id AND si.status = %s)"
        )
        params.append(status)
    placed_by = (request.args.get("placed_by") or "").strip()
    if placed_by == "none":
        where_parts.append("(o.placed_by IS NULL OR o.placed_by = '')")
    elif placed_by:
        where_parts.append("o.placed_by = %s")
        params.append(placed_by)
    where_sql = ("WHERE " + " AND ".join(where_parts)) if where_parts else ""

    cur = get_db().cursor()
    cur.execute(
        f"""SELECT COUNT(*) AS n
            FROM print_orders o
            JOIN print_clients c ON c.id = o.client_id
            {where_sql}""",
        params,
    )
    total = cur.fetchone()["n"]
    # cups still waiting to be printed across everything these filters match
    # (not just this page): lines not yet done or cancelled, on real orders
    cur.execute(
        f"""SELECT COALESCE(SUM(i.quantity), 0) AS cups
            FROM print_orders o
            JOIN print_clients c ON c.id = o.client_id
            JOIN print_order_items i ON i.order_id = o.id
            {where_sql}{" AND" if where_sql else "WHERE"} NOT o.is_draft
              AND i.status IN ('not_started', 'ongoing')""",
        params,
    )
    cups_to_print = int(cur.fetchone()["cups"])
    pages = max((total + limit - 1) // limit, 1)
    page = min(page, pages)

    cur.execute(
        f"""SELECT o.id, o.order_date, o.due_date, o.scheduled_date,
                   o.is_rush, o.needs_new_frame, o.is_draft,
                   o.is_paid, o.remarks, o.created_by, o.placed_by,
                   c.id AS client_id, c.name AS client_name, c.instagram, c.facebook,
                   c.logo_filename, (c.is_discounted OR EXISTS (SELECT 1 FROM print_client_discounts dd WHERE dd.client_id = c.id)) AS is_discounted,
                   (SELECT COUNT(*) FROM print_orders o2 WHERE o2.client_id = o.client_id)
                     AS client_order_count
            FROM print_orders o
            JOIN print_clients c ON c.id = o.client_id
            {where_sql}
            ORDER BY o.order_date DESC, o.id DESC
            LIMIT %s OFFSET %s""",
        (*params, limit, (page - 1) * limit),
    )
    orders = [dict(r) for r in cur.fetchall()]
    _attach_items_and_totals(orders)
    return jsonify({"orders": orders, "total": total, "cups_to_print": cups_to_print,
                    "page": page, "pages": pages, "limit": limit})


def _priced_product_id(cur, product_id, cup_color):
    """The product whose prices a cup line uses. Blue and Orange Double Wall
    cost what the Double Wall BLUE cup costs; every other line is priced as
    the cup it names."""
    if not product_id or (cup_color or "").strip() not in DOUBLE_WALL_BLUE_PRICED:
        return product_id
    cur.execute(
        """SELECT b.id FROM print_products p
           JOIN print_products b ON b.family = %s AND b.size = p.size AND b.kind = p.kind AND b.is_active
           WHERE p.id = %s AND p.family = 'Double Wall'""",
        (DOUBLE_WALL_BLUE_FAMILY, product_id),
    )
    row = cur.fetchone()
    return row["id"] if row else product_id


def _line_split(cur, i, quantity):
    """The lid split a line asks for, as [(lid product id, lid name, quantity)],
    or None when every cup has the same lid or none (the usual case). A split
    is lids sharing part of the line's cups - 150 strawless and 100 dome on 250
    cups - and the lids may cover fewer cups than the line: dine-in orders
    often take no lid, so 200 lids on 250 cups leaves 50 without. They can
    never cover more. Raises ValueError with a message for the form."""
    entries = [l for l in (i.get("lids") or []) if l.get("lid_product_id")]
    if not entries:
        return None
    out, seen = [], set()
    for l in entries:
        lid_id = int(l["lid_product_id"])
        qty = int(l.get("quantity") or 0)
        if lid_id in seen:
            raise ValueError("The same lid is listed twice in a split - combine them into one.")
        if qty <= 0:
            raise ValueError("Each lid in a split needs a quantity.")
        seen.add(lid_id)
        cur.execute("SELECT family FROM print_products WHERE id=%s AND kind='lid'", (lid_id,))
        row = cur.fetchone()
        if row is None:
            raise ValueError("One of the lids in the split is not on the price list.")
        out.append((lid_id, row["family"], qty))
    total = sum(q for _, _, q in out)
    if total > quantity:
        raise ValueError(f"The lids add up to {total:,} but the line is only {quantity:,} cups.")
    if len(out) == 1 and total == quantity:
        return None   # one lid on every cup is just a plain lid
    return out


def _save_line_split(cur, item_id, split):
    """Replace a line's lid split. None (or a single lid) clears it."""
    cur.execute("DELETE FROM print_order_item_lids WHERE item_id=%s", (item_id,))
    for lid_id, _name, qty in split or ():
        cur.execute(
            "INSERT INTO print_order_item_lids (item_id, lid_product_id, quantity) VALUES (%s,%s,%s)",
            (item_id, lid_id, qty),
        )


def price_line(cur, product_id, lid_product_id, quantity, cup_color=None, split=None):
    """What one line costs: the print tier for its quantity, plus its lid.

    Worked out here rather than sent from the form - the price list is the
    only place a price should come from, and a number typed into a browser
    is not the price list. A Double Wall cup in Blue or Orange is priced as
    the Double Wall BLUE cup of the same size. With a lid split the print
    price still comes from the whole line's quantity (it is one print run),
    and each lid is priced for its own share; the result is the average per
    cup, so quantity x price stays the line's total."""
    total = 0.0
    product_id = _priced_product_id(cur, product_id, cup_color)
    if product_id:
        cur.execute(
            "SELECT print_only_1k, print_only_sub1k FROM print_product_prices WHERE product_id=%s",
            (product_id,),
        )
        row = cur.fetchone()
        if row:
            tier = row["print_only_1k"] if quantity >= 1000 else row["print_only_sub1k"]
            if tier is None:
                tier = row["print_only_sub1k"] if row["print_only_1k"] is None else row["print_only_1k"]
            total += float(tier or 0)
    def lid_price(lid_id):
        cur.execute("SELECT retail, wholesale FROM print_product_prices WHERE product_id=%s", (lid_id,))
        row = cur.fetchone()
        if not row:
            return 0.0
        return float(row["wholesale"] if row["wholesale"] is not None else (row["retail"] or 0))

    if split and quantity > 0:
        total += sum(lid_price(lid_id) * qty for lid_id, _name, qty in split) / quantity
    elif lid_product_id:
        total += lid_price(lid_product_id)
    return round(total, 2)


def _finalized_line_problem(items):
    """What stops these lines from being a finalized order, or None. A cup,
    a print colour and a quantity are required on every line; the lid isn't.
    A draft skips this entirely. An existing line the sheet import never
    matched to the price list has no product id but does carry its cup."""
    for n, i in enumerate(items, 1):
        has_cup = bool(i.get("product_id") or i.get("id") or (i.get("label") or "").strip())
        if not has_cup:
            return f"Line {n} needs a cup before the order can be finalized."
        if not (i.get("ink") or "").strip():
            return f"Line {n} needs a color before the order can be finalized."
        try:
            qty = int(i.get("quantity") or 0)
        except (TypeError, ValueError):
            qty = 0
        if qty <= 0:
            return f"Line {n} needs a quantity before the order can be finalized."
    return None


@app.route("/api/print/orders", methods=["POST"])
@login_required
def api_print_order_create():
    data = request.get_json(force=True)
    client_name = (data.get("client") or "").strip()
    if not client_name:
        return jsonify({"status": "error", "message": "Pick a client for this order."}), 400

    items = [i for i in (data.get("items") or []) if i.get("product_id") or (i.get("label") or "").strip()]
    if not items:
        return jsonify({"status": "error", "message": "An order needs at least one cup line."}), 400

    order_date = (data.get("order_date") or "").strip() or date.today().isoformat()
    try:
        date.fromisoformat(order_date)
        if data.get("due_date"):
            date.fromisoformat(data["due_date"])
    except ValueError:
        return jsonify({"status": "error", "message": "That date is not a real date."}), 400

    if not data.get("is_draft"):
        problem = _finalized_line_problem(items)
        if problem:
            return jsonify({"status": "error", "message": problem}), 400

    db = get_db()
    cur = db.cursor()
    try:
        splits = [_line_split(cur, i, int(i.get("quantity") or 0)) for i in items]
    except ValueError as exc:
        return jsonify({"status": "error", "message": str(exc)}), 400
    people = print_order_people(cur)
    try:
        placed_by = _checked_person(people, data.get("placed_by"))
    except ValueError as exc:
        return jsonify({"status": "error", "message": str(exc)}), 400
    if not placed_by:
        return jsonify({"status": "error", "message": "Pick who placed this order."}), 400
    # an unknown name creates the client rather than blocking the order -
    # the contact details get filled in from the client drawer afterwards
    cur.execute("SELECT id FROM print_clients WHERE LOWER(name)=LOWER(%s)", (client_name,))
    row = cur.fetchone()
    if row:
        client_id = row["id"]
    else:
        cur.execute("INSERT INTO print_clients (name) VALUES (%s) RETURNING id", (client_name,))
        client_id = cur.fetchone()["id"]

    cur.execute(
        """INSERT INTO print_orders
             (client_id, order_date, due_date, is_rush, needs_new_frame, is_paid, is_draft, remarks, created_by,
              placed_by)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
        (
            client_id, order_date, data.get("due_date") or None,
            bool(data.get("is_rush")), bool(data.get("needs_new_frame")),
            bool(data.get("is_paid")), bool(data.get("is_draft")),
            (data.get("remarks") or "").strip() or None,
            session.get("display_name"), placed_by,
        ),
    )
    order_id = cur.fetchone()["id"]

    for i, split in zip(items, splits):
        quantity = int(i.get("quantity") or 0)
        product_id = i.get("product_id") or None
        lid_product_id = i.get("lid_product_id") or None
        lid_text = (i.get("lid") or "").strip() or None
        if split:
            # the line's own lid columns hold the first lid, so anything that
            # only knows about one lid still shows something sensible
            lid_product_id, lid_text = split[0][0], split[0][1]
        unit = price_line(cur, product_id, lid_product_id, quantity, i.get("cup_color"), split)
        cur.execute(
            """INSERT INTO print_order_items
                 (order_id, product_id, lid_product_id, item_text, lid_text,
                  ink_color, cup_color, quantity, unit_price, status)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
            (
                order_id, product_id, lid_product_id,
                (i.get("label") or "").strip(),
                lid_text,
                (i.get("ink") or "").strip() or None,
                (i.get("cup_color") or "").strip() or None,
                quantity, unit,
                i["status"] if i.get("status") in PRINT_STATUSES else "not_started",
            ),
        )
        if split:
            _save_line_split(cur, cur.fetchone()["id"], split)

    record_audit(
        cur, "Created draft print order" if data.get("is_draft") else "Created print order", client_name,
        {"items": len(items), "cups": sum(int(i.get("quantity") or 0) for i in items)},
    )
    db.commit()
    return jsonify({"status": "ok", "id": order_id})


@app.route("/api/print/orders/<int:order_id>", methods=["POST"])
@login_required
def api_print_order_update(order_id):
    """Order-level edits: paid, rush, frame, draft, due date, remarks."""
    data = request.get_json(force=True)

    # Ink is deliberately not settable here: a single order can print
    # different colours on different cups, so it belongs to the line.
    fields = {}
    for key in ("is_paid", "is_rush", "needs_new_frame", "is_draft"):
        if key in data:
            fields[key] = bool(data[key])
    for key in ("remarks", "due_date", "scheduled_date"):
        if key in data:
            fields[key] = (data[key] or "").strip() or None

    for key in ("due_date", "scheduled_date"):
        if fields.get(key):
            try:
                date.fromisoformat(fields[key])
            except ValueError:
                return jsonify({"status": "error", "message": "That date is not a real date."}), 400

    who_keys = [k for k in ("placed_by",) if k in data]
    if not fields and not who_keys:
        return jsonify({"status": "ok"})

    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT o.id, c.name, o.placed_by FROM print_orders o
           JOIN print_clients c ON c.id = o.client_id WHERE o.id=%s""",
        (order_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "That order no longer exists."}), 404

    if who_keys:
        people = print_order_people(cur)
        for k in who_keys:
            try:
                fields[k] = _checked_person(people, data[k], row[k])
            except ValueError as exc:
                return jsonify({"status": "error", "message": str(exc)}), 400

    sets = ", ".join(f"{k}=%s" for k in fields)
    cur.execute(f"UPDATE print_orders SET {sets} WHERE id=%s", (*fields.values(), order_id))
    record_audit(cur, "Updated print order", row["name"], fields)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/print/orders/<int:order_id>/edit", methods=["POST"])
@login_required
def api_print_order_edit(order_id):
    """Save the whole order from the Edit form at once: the order's own
    fields plus its cup lines, which can be added to, changed or removed.

    A line that comes back with an id keeps its status and delivered count
    and is only repriced when its cup, lid or quantity changed - an old
    order keeps the price it was taken at. A line without an id is new; a
    line that doesn't come back at all was removed."""
    data = request.get_json(force=True)
    client_name = (data.get("client") or "").strip()
    if not client_name:
        return jsonify({"status": "error", "message": "Pick a client for this order."}), 400

    items = [
        i for i in (data.get("items") or [])
        if i.get("id") or i.get("product_id") or (i.get("label") or "").strip()
    ]
    if not items:
        return jsonify({"status": "error", "message": "An order needs at least one cup line."}), 400

    order_date = (data.get("order_date") or "").strip() or date.today().isoformat()
    try:
        date.fromisoformat(order_date)
        if data.get("due_date"):
            date.fromisoformat(data["due_date"])
    except ValueError:
        return jsonify({"status": "error", "message": "That date is not a real date."}), 400

    if not data.get("is_draft"):
        problem = _finalized_line_problem(items)
        if problem:
            return jsonify({"status": "error", "message": problem}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id, placed_by, is_draft FROM print_orders WHERE id=%s", (order_id,))
    current_order = cur.fetchone()
    if current_order is None:
        return jsonify({"status": "error", "message": "That order no longer exists."}), 404
    try:
        splits = [
            _line_split(cur, i, max(int(i.get("quantity") or 0), 0)) if i.get("product_id") else None
            for i in items
        ]
    except ValueError as exc:
        return jsonify({"status": "error", "message": str(exc)}), 400
    people = print_order_people(cur)
    try:
        placed_by = (_checked_person(people, data["placed_by"], current_order["placed_by"])
                     if "placed_by" in data else current_order["placed_by"])
    except ValueError as exc:
        return jsonify({"status": "error", "message": str(exc)}), 400
    # Required, but an old finished order that never had anyone recorded can
    # still be edited without inventing a name for it: the rule bites on new
    # orders, drafts, and any order that already names someone (so it can be
    # changed but not blanked).
    if not placed_by and (current_order["placed_by"] or current_order["is_draft"]):
        return jsonify({"status": "error", "message": "Pick who placed this order."}), 400

    cur.execute(
        """SELECT id, product_id, lid_product_id, quantity, qty_delivered, status, cup_color
           FROM print_order_items WHERE order_id=%s""",
        (order_id,),
    )
    existing = {r["id"]: dict(r) for r in cur.fetchall()}
    cur.execute(
        "SELECT item_id, lid_product_id, quantity FROM print_order_item_lids WHERE item_id = ANY(%s) ORDER BY id",
        (list(existing),),
    )
    old_splits = {}
    for r in cur.fetchall():
        old_splits.setdefault(r["item_id"], []).append((r["lid_product_id"], r["quantity"]))
    for i in items:
        if i.get("id") and int(i["id"]) not in existing:
            return jsonify({"status": "error", "message": "A cup line on this order changed - reopen it and try again."}), 409

    cur.execute("SELECT id FROM print_clients WHERE LOWER(name)=LOWER(%s)", (client_name,))
    row = cur.fetchone()
    if row:
        client_id = row["id"]
    else:
        cur.execute("INSERT INTO print_clients (name) VALUES (%s) RETURNING id", (client_name,))
        client_id = cur.fetchone()["id"]

    is_draft = bool(data.get("is_draft"))
    cur.execute(
        """UPDATE print_orders
           SET client_id=%s, order_date=%s, due_date=%s, is_rush=%s,
               needs_new_frame=%s, is_paid=%s, is_draft=%s, remarks=%s,
               placed_by=%s
           WHERE id=%s""",
        (
            client_id, order_date, data.get("due_date") or None,
            bool(data.get("is_rush")), bool(data.get("needs_new_frame")),
            bool(data.get("is_paid")), is_draft,
            (data.get("remarks") or "").strip() or None, placed_by, order_id,
        ),
    )

    kept = set()
    for i, split in zip(items, splits):
        quantity = max(int(i.get("quantity") or 0), 0)
        ink = (i.get("ink") or "").strip() or None
        cup_color = (i.get("cup_color") or "").strip() or None
        if i.get("id"):
            item_id = int(i["id"])
            kept.add(item_id)
            old = existing[item_id]
            fields = {"ink_color": ink, "cup_color": cup_color, "quantity": quantity}
            # a line the sheet import never matched to the price list comes
            # back without a product - it keeps whatever it already had
            if i.get("product_id"):
                fields["product_id"] = int(i["product_id"])
                fields["item_text"] = (i.get("label") or "").strip() or None
                fields["lid_product_id"] = i.get("lid_product_id") or None
                fields["lid_text"] = (i.get("lid") or "").strip() or None
                if split:
                    fields["lid_product_id"], fields["lid_text"] = split[0][0], split[0][1]
            if old["qty_delivered"] > quantity:
                fields["qty_delivered"] = quantity
                if old["status"] != "cancelled":
                    fields["status"] = "done" if quantity else "not_started"
            product_id = fields.get("product_id", old["product_id"])
            lid_product_id = fields.get("lid_product_id", old["lid_product_id"])
            # a colour change only reprices when it changes which prices apply
            # (Blue/Orange Double Wall), so a hand-set price survives a note edit
            new_sig = tuple((lid_id, q) for lid_id, _n, q in split) if split else None
            old_sig = tuple(old_splits.get(item_id, ())) or None
            if (_priced_product_id(cur, product_id, cup_color), lid_product_id, quantity, new_sig) != (
                _priced_product_id(cur, old["product_id"], old["cup_color"]),
                old["lid_product_id"], old["quantity"], old_sig,
            ):
                fields["unit_price"] = price_line(cur, product_id, lid_product_id, quantity, cup_color, split)
            sets = ", ".join(f"{k}=%s" for k in fields)
            cur.execute(f"UPDATE print_order_items SET {sets} WHERE id=%s", (*fields.values(), item_id))
            if split or item_id in old_splits:
                _save_line_split(cur, item_id, split)
        else:
            product_id = i.get("product_id") or None
            lid_product_id = i.get("lid_product_id") or None
            lid_text = (i.get("lid") or "").strip() or None
            if split:
                lid_product_id, lid_text = split[0][0], split[0][1]
            cur.execute(
                """INSERT INTO print_order_items
                     (order_id, product_id, lid_product_id, item_text, lid_text,
                      ink_color, cup_color, quantity, unit_price, status)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,'not_started') RETURNING id""",
                (
                    order_id, product_id, lid_product_id,
                    (i.get("label") or "").strip(),
                    lid_text,
                    ink, cup_color, quantity,
                    price_line(cur, product_id, lid_product_id, quantity, cup_color, split),
                ),
            )
            if split:
                _save_line_split(cur, cur.fetchone()["id"], split)

    removed = [item_id for item_id in existing if item_id not in kept]
    if removed:
        cur.execute("DELETE FROM print_order_items WHERE id = ANY(%s)", (removed,))

    record_audit(
        cur, "Edited draft print order" if is_draft else "Edited print order", client_name,
        {"order_id": order_id, "items": len(items), "removed": len(removed)},
    )
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/print/items/<int:item_id>", methods=["POST"])
@login_required
def api_print_item_update(item_id):
    """Edit one cup line: what it is, how many, what it costs, where it's up to."""
    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT i.id, i.quantity, i.qty_delivered, i.status, c.name
           FROM print_order_items i
           JOIN print_orders o ON o.id = i.order_id
           JOIN print_clients c ON c.id = o.client_id
           WHERE i.id=%s""",
        (item_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "That line no longer exists."}), 404

    fields = {}

    for key, column in (("label", "item_text"), ("lid", "lid_text"),
                        ("ink", "ink_color"), ("cup_color", "cup_color")):
        if key in data:
            fields[column] = (data[key] or "").strip() or None

    if fields.get("cup_color"):
        cur.execute(
            """SELECT p.family FROM print_order_items i
               JOIN print_products p ON p.id = i.product_id WHERE i.id=%s""",
            (item_id,),
        )
        prod = cur.fetchone()
        allowed = CUP_COLORS.get(prod["family"]) if prod else None
        if allowed and fields["cup_color"] not in allowed:
            return jsonify({
                "status": "error",
                "message": f"{prod['family']} comes in: " + ", ".join(allowed),
            }), 400

    if "label" in data and not fields.get("item_text"):
        return jsonify({"status": "error", "message": "A line needs a cup."}), 400

    # cup and lid are picked from the price list, so they arrive as ids
    for key in ("product_id", "lid_product_id"):
        if key in data:
            raw = data[key]
            if raw in (None, "", 0):
                if key == "product_id":
                    return jsonify({"status": "error", "message": "A line needs a cup."}), 400
                fields[key] = None
                continue
            cur.execute("SELECT id FROM print_products WHERE id=%s AND is_active", (int(raw),))
            if cur.fetchone() is None:
                return jsonify({"status": "error", "message": "That isn't on the price list."}), 400
            fields[key] = int(raw)

    # quantity is the awkward one: it can drop below what has already gone
    # out, so the delivered count follows it down rather than being left
    # describing an impossible delivery
    quantity = row["quantity"]
    if "quantity" in data:
        try:
            quantity = int(data["quantity"])
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "Quantity must be a whole number."}), 400
        if quantity < 0:
            return jsonify({"status": "error", "message": "Quantity can't be negative."}), 400
        fields["quantity"] = quantity
        if row["qty_delivered"] > quantity:
            fields["qty_delivered"] = quantity
            if row["status"] != "cancelled":
                fields["status"] = "done" if quantity else "not_started"

    if "unit_price" in data:
        try:
            price = float(data["unit_price"])
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "Price must be a number."}), 400
        if price < 0:
            return jsonify({"status": "error", "message": "Price can't be negative."}), 400
        fields["unit_price"] = round(price, 2)

    if "status" in data:
        if data["status"] not in PRINT_STATUSES:
            return jsonify({"status": "error", "message": "Unknown status."}), 400
        fields["status"] = data["status"]
        # a line marked done has gone out in full; one reset to not started
        # has not gone out at all
        if data["status"] == "done":
            fields["qty_delivered"] = quantity
        elif data["status"] == "not_started":
            fields["qty_delivered"] = 0

    if "qty_delivered" in data:
        delivered = int(data["qty_delivered"] or 0)
        if delivered < 0 or delivered > quantity:
            return jsonify({
                "status": "error",
                "message": "Delivered must be between 0 and " + str(quantity) + ".",
            }), 400
        fields["qty_delivered"] = delivered
        # keep the badge and the number in step so they never contradict
        if "status" not in data:
            if delivered == 0:
                fields["status"] = "not_started"
            elif delivered >= quantity:
                fields["status"] = "done"
            else:
                fields["status"] = "partial"

    if not fields:
        return jsonify({"status": "ok"})

    cur.execute(
        "SELECT lid_product_id, quantity FROM print_order_item_lids WHERE item_id=%s ORDER BY id",
        (item_id,),
    )
    line_split = [(r["lid_product_id"], None, r["quantity"]) for r in cur.fetchall()]
    if line_split and {"lid_product_id", "quantity"} & set(fields):
        return jsonify({
            "status": "error",
            "message": "This line splits its lids between cups - change the lids or quantity with Edit on the order.",
        }), 400

    # the price follows the cup, the lid and the quantity - crossing the
    # 1,000 line changes the tier, so a quantity edit reprices too
    if {"product_id", "lid_product_id", "quantity", "cup_color"} & set(fields):
        cur.execute(
            "SELECT product_id, lid_product_id, quantity, cup_color FROM print_order_items WHERE id=%s",
            (item_id,),
        )
        before = dict(cur.fetchone())
        current = dict(before)
        current.update({k: v for k, v in fields.items() if k in current})
        # a colour change alone reprices only when it switches the price
        # source (Blue/Orange Double Wall); otherwise a hand-set price stays
        colour_only = set(fields) & {"product_id", "lid_product_id", "quantity", "cup_color"} == {"cup_color"}
        if not colour_only or _priced_product_id(cur, current["product_id"], current["cup_color"]) != \
                _priced_product_id(cur, before["product_id"], before["cup_color"]):
            fields["unit_price"] = price_line(
                cur, current["product_id"], current["lid_product_id"], current["quantity"], current["cup_color"],
                line_split or None,
            )

    sets = ", ".join(f"{k}=%s" for k in fields)
    cur.execute(f"UPDATE print_order_items SET {sets} WHERE id=%s", (*fields.values(), item_id))
    record_audit(cur, "Updated print line", row["name"], fields)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/print/orders/<int:order_id>", methods=["DELETE"])
@login_required
def api_print_order_delete(order_id):
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT c.name FROM print_orders o
           JOIN print_clients c ON c.id = o.client_id WHERE o.id=%s""",
        (order_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "That order no longer exists."}), 404
    cur.execute("DELETE FROM print_orders WHERE id=%s", (order_id,))
    record_audit(cur, "Deleted print order", row["name"], {"order_id": order_id})
    db.commit()
    return jsonify({"status": "ok"})


# Which lids fit which cup. Confirmed with Jomark, and the reason the order
# form can offer a list instead of a free-text box: the rules live here, in
# one place, rather than in whoever is typing.
#
#   diameters  - the lid sizes that physically fit
#   no_hard    - the cup cannot take a hard lid whatever the diameter
#   only_hard  - the cup takes nothing but hard lids
#   only_black - a black cup is only offered black lids
LID_RULES = {
    "Double Wall":            {"diameters": ["90"]},
    "Double Wall BLUE":       {"diameters": ["90"]},
    "Paper Cup":              {"diameters": ["90"], "no_hard": True},
    "PET 95mm":               {"diameters": ["95"]},
    "PET 98mm":               {"diameters": ["98"]},
    "PET 98 Black - Thick":   {"diameters": ["98"], "only_black": True},
    "PET U 90 - Thick":       {"diameters": ["90"]},
    "PET U 90 Black  - Thick": {"diameters": ["90"], "only_black": True},
    "PPY":                    {"diameters": ["95"]},
    "PPU":                    {"diameters": ["95"]},
    "Dabba":                  {"diameters": ["Dabba"]},
}
# The cup stock itself comes in colours - distinct from the ink it is
# printed with. Double Wall is the one that does; everything else is a
# single colour and gets no picker.
CUP_COLORS = {
    "Double Wall": ["White", "Black", "Kraft (Brown)", "Red", "Grey", "Green", "Blue", "Orange"],
}
# Blue and Orange Double Wall are priced from the Double Wall BLUE rows of the
# price list (that family is not offered as a cup on the order form).
DOUBLE_WALL_BLUE_FAMILY = "Double Wall BLUE"
DOUBLE_WALL_BLUE_PRICED = ("Blue", "Orange")


# the 8oz Double Wall is the exception: 80mm, and hard lids only
LID_RULES_BY_SIZE = {
    ("Double Wall", "8oz"): {"diameters": ["80"], "only_hard": True},
    ("Double Wall BLUE", "8oz"): {"diameters": ["80"], "only_hard": True},
}


def _lid_fits(lid_name, rule):
    name = lid_name.strip()
    is_hard = "hard lid" in name.lower()
    if rule.get("no_hard") and is_hard:
        return False
    if rule.get("only_hard") and not is_hard:
        return False
    if rule.get("only_black") and "black" not in name.lower():
        return False
    for dia in rule["diameters"]:
        if dia == "Dabba":
            if name.lower().startswith("dabba"):
                return True
        elif name.startswith(dia + " "):
            return True
    return False


@app.route("/api/print/catalogue")
@login_required
def api_print_catalogue():
    """Cups, lids, and which lids go on which cup.

    The order form uses this to fill its dropdowns, so a cup or a lid can
    only ever be one of the things actually on the price list."""
    cur = get_db().cursor()
    cur.execute(
        """SELECT p.id, p.family, p.size, p.kind, p.moq,
                  pr.cost, pr.retail, pr.wholesale,
                  pr.print_only_1k, pr.print_only_sub1k
           FROM print_products p
           LEFT JOIN print_product_prices pr ON pr.product_id = p.id
           WHERE p.is_active
           ORDER BY p.kind DESC, p.family, p.size"""
    )
    cups, lids = [], []
    for r in cur.fetchall():
        row = dict(r)
        for money in PRINT_PRICE_FIELDS:
            row[money] = float(row[money]) if row[money] is not None else None
        row["label"] = f"{row['family']} {row['size']}".strip()
        (cups if row["kind"] == "cup" else lids).append(row)

    # cost is a manager-only figure even inside the admin app - it never
    # goes to a screen that could be shown to a client
    show_cost = bool(session.get("is_superuser"))
    if not show_cost:
        for row in cups + lids:
            row.pop("cost", None)

    fits = {}
    for cup in cups:
        rule = LID_RULES_BY_SIZE.get((cup["family"], cup["size"])) or LID_RULES.get(cup["family"])
        fits[str(cup["id"])] = (
            [l["id"] for l in lids if _lid_fits(l["family"], rule)] if rule else [l["id"] for l in lids]
        )

    # what each product is actually used for - a price list that cannot show
    # you the cups you print most is just a spreadsheet
    cur.execute(
        """SELECT product_id, COUNT(*) AS lines, COALESCE(SUM(quantity), 0) AS cups
           FROM print_order_items WHERE product_id IS NOT NULL GROUP BY product_id"""
    )
    usage = {str(r["product_id"]): {"lines": r["lines"], "cups": int(r["cups"])} for r in cur.fetchall()}
    cur.execute(
        """SELECT lid_product_id, COUNT(*) AS lines, COALESCE(SUM(quantity), 0) AS cups
           FROM print_order_items WHERE lid_product_id IS NOT NULL GROUP BY lid_product_id"""
    )
    for r in cur.fetchall():
        usage[str(r["lid_product_id"])] = {"lines": r["lines"], "cups": int(r["cups"])}

    colors = {}
    for cup in cups:
        options = CUP_COLORS.get(cup["family"])
        if options:
            colors[str(cup["id"])] = options

    # which product's prices a Double Wall cup uses for a colour that is
    # priced as something else: {cup id: {colour: product id}}
    price_as = {}
    blue_by_size = {c["size"]: c["id"] for c in cups if c["family"] == DOUBLE_WALL_BLUE_FAMILY}
    for cup in cups:
        if cup["family"] == "Double Wall" and cup["size"] in blue_by_size:
            price_as[str(cup["id"])] = {col: blue_by_size[cup["size"]] for col in DOUBLE_WALL_BLUE_PRICED}

    return jsonify({"cups": cups, "lids": lids, "fits": fits, "colors": colors, "price_as": price_as,
                    "usage": usage, "shows_cost": show_cost, "fees": print_fees(cur)})


# every price column on the grid, in one place so the catalogue, the edit
# route and the float conversion can't drift apart
PRINT_PRICE_FIELDS = ("cost", "retail", "wholesale", "print_only_1k", "print_only_sub1k")

# order-level charges that sit on top of the cups. Amounts live in
# print_settings so they can be changed from the Cup Pricing page.
PRINT_FEE_KEYS = ("rush_fee", "frame_fee")


def print_fees(cur):
    cur.execute("SELECT key, value FROM print_settings WHERE key = ANY(%s)", (list(PRINT_FEE_KEYS),))
    stored = {r["key"]: r["value"] for r in cur.fetchall()}
    fees = {}
    for key in PRINT_FEE_KEYS:
        try:
            fees[key] = float(stored[key]) if stored.get(key) not in (None, "") else None
        except ValueError:
            fees[key] = None
    return fees


@app.route("/api/print/fees", methods=["POST"])
@login_required
def api_print_fees_update():
    """Rush fee and new-frame fee: one flat amount each, added once per order."""
    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    changed = {}
    for key in PRINT_FEE_KEYS:
        if key not in data:
            continue
        raw = data[key]
        if raw in (None, ""):
            cur.execute("DELETE FROM print_settings WHERE key=%s", (key,))
            changed[key] = None
            continue
        try:
            value = round(float(raw), 2)
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "That fee isn't a number."}), 400
        if value < 0:
            return jsonify({"status": "error", "message": "A fee can't be negative."}), 400
        cur.execute(
            """INSERT INTO print_settings (key, value) VALUES (%s, %s)
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value""",
            (key, str(value)),
        )
        changed[key] = value
    if changed:
        record_audit(cur, "Updated print fees", "Cup Pricing", changed)
        db.commit()
    return jsonify({"status": "ok", "fees": print_fees(cur)})


@app.route("/api/print/products/<int:product_id>", methods=["POST"])
@login_required
def api_print_product_price_update(product_id):
    """Edit one price on the price list."""
    data = request.get_json(force=True)
    fields = {}
    for key in PRINT_PRICE_FIELDS:
        if key in data:
            raw = data[key]
            if raw in (None, ""):
                fields[key] = None
                continue
            try:
                value = round(float(raw), 2)
            except (TypeError, ValueError):
                return jsonify({"status": "error", "message": "That price isn't a number."}), 400
            if value < 0:
                return jsonify({"status": "error", "message": "A price can't be negative."}), 400
            fields[key] = value
    if "moq" in data:
        try:
            fields["moq"] = int(data["moq"]) if data["moq"] not in (None, "") else None
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "MOQ must be a whole number."}), 400

    if not fields:
        return jsonify({"status": "ok"})

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT family, size FROM print_products WHERE id=%s", (product_id,))
    prod = cur.fetchone()
    if prod is None:
        return jsonify({"status": "error", "message": "No such product"}), 404

    moq = fields.pop("moq", "absent")
    if moq != "absent":
        cur.execute("UPDATE print_products SET moq=%s WHERE id=%s", (moq, product_id))
    if fields:
        cols = ", ".join(f"{k}=%s" for k in fields)
        cur.execute(
            f"""INSERT INTO print_product_prices (product_id) VALUES (%s)
                ON CONFLICT (product_id) DO NOTHING""",
            (product_id,),
        )
        cur.execute(f"UPDATE print_product_prices SET {cols} WHERE product_id=%s",
                    (*fields.values(), product_id))

    record_audit(cur, "Updated print price",
                 f"{prod['family']} {prod['size']}".strip(), fields)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/print/clients")
@login_required
def api_print_clients():
    """Every client. `with_totals` adds the figures the Clients page shows."""
    cur = get_db().cursor()
    cur.execute(
        """SELECT c.id, c.name, c.instagram, c.facebook, c.phone, c.email,
                  c.contact_person, c.is_discounted, c.logo_filename,
                  COUNT(DISTINCT o.id) AS order_count,
                  COALESCE(SUM(i.quantity), 0) AS cups,
                  COALESCE(SUM(CASE WHEN o.is_paid THEN 0
                                    ELSE i.quantity * i.unit_price END), 0) AS owed
           FROM print_clients c
           LEFT JOIN print_orders o ON o.client_id = c.id
           LEFT JOIN print_order_items i ON i.order_id = o.id
           GROUP BY c.id ORDER BY c.name"""
    )
    clients = []
    for r in cur.fetchall():
        row = dict(r)
        row["owed"] = float(row["owed"] or 0)
        clients.append(row)
    return jsonify({"clients": clients})


# StoreHub has written the Time column two ways over the months: 10/28/2026 10:19
# (month first) and 2026-10-28 10:19 (ISO). Both are read; a day-first date is
# not accepted because 03/04/2026 would be ambiguous.
_STOREHUB_TIME_FORMATS = ("%m/%d/%Y %H:%M", "%m/%d/%Y %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%dT%H:%M:%S")


def _storehub_time(text):
    """A StoreHub Time cell -> datetime, or ValueError saying what it couldn't read."""
    text = (text or "").strip()
    for fmt in _STOREHUB_TIME_FORMATS:
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            continue
    raise ValueError(f"Couldn't read the date '{text}'.")


def _client_key(name):
    """A client name reduced to what identifies it: case, spacing, punctuation
    and "&" vs "and" all ignored, so "Brew Star" finds "Brewstar" instead of
    creating a second client."""
    return re.sub(r"[^a-z0-9]", "", (name or "").lower().replace("&", "and"))


# words that say what kind of business it is, not which one: "Tigers Cafe" and
# "Tigers" are the same client, "Tigers Cafe" and "Lion Cafe" are not
_NAME_NOISE = {"cafe", "caffe", "coffee", "shop", "the", "and", "co", "inc", "corp", "company", "store", "resto", "restaurant"}


def _client_core(name):
    toks = re.findall(r"[a-z0-9]+", (name or "").lower().replace("&", " and "))
    return [t for t in toks if t not in _NAME_NOISE] or toks


def _similar_clients(name, clients):
    """Existing clients whose name could be this one, best first, as
    (score, client, confident). Score 1.0 means the names say the same thing
    once noise words, spacing and word order are ignored ("Tigers Cafe,NCF"
    and "NCF Tigers"). Below that it is a suggestion: one name starting the
    other, one holding all the other's words, or a close spelling.

    `confident` separates the suggestions worth defaulting to from the ones
    only worth showing: a near-identical spelling ("Tacozilla"/"Takozilla"),
    or the shorter name's words all inside the longer one where what the
    longer adds is a short tag ("Ms. Vera") or the shorter is its distinctive
    leading word ("Molino"/"Molino Uno"). A short or trailing overlap
    ("Brew & Co"/"Baryo Brew") is not."""
    core = _client_core(name)
    squash = "".join(core)
    words = set(core)
    found = []
    for c in clients:
        if not squash or not c["squash"]:
            continue
        if squash == c["squash"] or words == c["words"]:
            found.append((1.0, c, True))
            continue
        (short, short_core), (long_, long_core) = sorted(
            ((squash, core), (c["squash"], c["core"])), key=lambda x: len(x[0])
        )
        ratio = SequenceMatcher(None, squash, c["squash"]).ratio()
        inside = set(short_core) <= set(long_core)
        prefix = len(short) >= 4 and long_.startswith(short)
        subset = len(short) >= 4 and inside
        score = max(ratio, 0.85 if (prefix or subset) else 0.0)
        if score < 0.82:
            continue
        extras = set(long_core) - set(short_core)
        leading = long_core[: len(short_core)] == short_core
        # one name is the other plus a few letters ("Unplug"/"Unplugged")
        stem = prefix and len(short) >= 6 and len(long_) - len(short) <= 3
        confident = ratio >= 0.86 or stem or (
            inside
            and ((bool(extras) and all(len(w) <= 3 for w in extras)) or (leading and max(map(len, short_core)) >= 6))
        )
        found.append((score, c, confident))
    found.sort(key=lambda f: -f[0])
    return found


def _storehub_receipts(text):
    """A StoreHub "Transactions" export -> one dict per receipt that names a
    customer. Same file the Monthly Sales import reads; this is the other
    half of it - who the receipt was for rather than what the day took.

    A return is stored negative so a client's total nets it off. Receipts
    with no customer (walk-ins) are only counted, never stored. The same
    receipt can repeat on several rows in some exports; the first wins."""
    rows = list(csv.reader(io.StringIO(text)))
    header = rows[0] if rows else []
    if "Time" not in header or "Total" not in header or "Is_Cancelled" not in header or "Receipt Number" not in header:
        raise ValueError("That doesn't look like a StoreHub transactions export.")
    idx = {}
    for i, h in enumerate(header):  # "Employee" appears twice - the first one is the cashier
        idx.setdefault(h, i)

    def cell(r, name):
        i = idx.get(name)
        return r[i].strip() if i is not None and i < len(r) else ""

    def num(r, name):
        v = cell(r, name)
        try:
            return float(v) if v else 0.0
        except ValueError:
            return 0.0

    seen = set()
    receipts, blank, total_rows = [], 0, 0
    for r in rows[1:]:
        if not r or not cell(r, "Time"):
            continue
        number = cell(r, "Receipt Number")
        if not number or number in seen:
            continue
        seen.add(number)
        total_rows += 1
        when = _storehub_time(cell(r, "Time"))
        customer = " ".join(cell(r, "Customer").split())
        if not customer:
            blank += 1
            continue
        kind = cell(r, "Transaction Type") or "Sale"
        total = num(r, "Total")
        receipts.append({
            "receipt": number,
            "time": when,
            "type": kind,
            "original": cell(r, "Original Sale Receipt Number") or None,
            "customer": customer,
            "amount": round(-total if kind.lower() == "return" else total, 2),
            "discount": round(num(r, "Discount"), 2),
            "cash": round(num(r, "Cash"), 2),
            "gcash": round(num(r, "GCash"), 2),
            "bank": round(num(r, "BPI") + num(r, "Credit Card") + num(r, "Debit Card") + num(r, "Check"), 2),
            "po": round(num(r, "P.O."), 2),
            "own_use": bool(num(r, "MPD Usage") or num(r, "Usage (Deleted)")),
            "cancelled": cell(r, "Is_Cancelled") == "True",
            "cashier": cell(r, "Employee") or None,
            "notes": cell(r, "Notes") or None,
            "store": cell(r, "Store") or None,
        })
    return {"receipts": receipts, "blank": blank, "total": total_rows}


def _import_client_receipts(cur, receipts, apply, choices=None):
    """File StoreHub receipts under the clients their Customer column names.
    Shared by the Clients import and Monthly Sales' import, so the same file
    fills both. Does not commit - the caller does.

    A customer is matched, in order, by exact name (spacing, case and
    punctuation ignored), by a learned alias, and by a name that says the
    same thing once noise words and word order are ignored. Anything looser
    is only a suggestion, and does nothing until `choices` confirms it:
    choices maps a customer's key to "new" (make a client), "skip", or an
    existing client's id. A confirmed id is remembered as an alias. With no
    choices (Monthly Sales' import, which has nobody to ask) unmatched
    customers are skipped."""
    choices = choices or {}
    cur.execute("SELECT id, name FROM print_clients")
    clients = []
    by_key = {}
    for r in cur.fetchall():
        c = dict(r)
        core = _client_core(c["name"])
        c["squash"], c["words"], c["core"] = "".join(core), set(core), core
        clients.append(c)
        by_key[_client_key(c["name"])] = c
    by_id = {c["id"]: c for c in clients}
    cur.execute("SELECT alias_key, client_id FROM client_aliases")
    for r in cur.fetchall():
        if r["alias_key"] not in by_key and r["client_id"] in by_id:
            by_key[r["alias_key"]] = by_id[r["client_id"]]

    # one decision per distinct customer spelling, not per receipt
    resolved = {}  # key -> {"client": c|None, "how": exact|alias|similar|None, "suggest": c|None}
    for r in receipts:
        key = _client_key(r["customer"])
        if key in resolved:
            continue
        client = by_key.get(key)
        how = "exact" if client and key == _client_key(client["name"]) else ("alias" if client else None)
        suggest = None
        if client is None:
            near = _similar_clients(r["customer"], clients)
            if near and near[0][0] == 1.0 and (len(near) == 1 or near[1][0] < 1.0):
                client, how = near[0][1], "similar"
            elif near:
                suggest = {"id": near[0][1]["id"], "name": near[0][1]["name"], "confident": near[0][2]}
        resolved[key] = {"client": client, "how": how, "suggest": suggest}

    cur.execute(
        "SELECT receipt_number, client_id, amount, is_cancelled FROM client_transactions WHERE receipt_number = ANY(%s)",
        ([r["receipt"] for r in receipts],),
    )
    existing = {r["receipt_number"]: dict(r) for r in cur.fetchall()}

    matched, unmatched = {}, {}
    counts = {"new": 0, "update": 0, "same": 0, "cancelled": 0, "returns": 0}
    for r in receipts:
        key = _client_key(r["customer"])
        res = resolved[key]
        client = res["client"]
        if client:
            entry = matched.setdefault(client["id"], {"name": client["name"], "id": client["id"],
                                                      "receipts": 0, "net": 0.0, "variants": set()})
            if " ".join(r["customer"].split()).lower() != " ".join(client["name"].split()).lower():
                entry["variants"].add(r["customer"])
        else:
            entry = unmatched.setdefault(key, {"key": key, "name": r["customer"], "id": None, "receipts": 0, "net": 0.0,
                                               "suggestion": res["suggest"]})
        entry["receipts"] += 1
        if not r["cancelled"]:
            entry["net"] += r["amount"]
        else:
            counts["cancelled"] += 1
        if r["type"].lower() == "return":
            counts["returns"] += 1
        if client:
            old = existing.get(r["receipt"])
            if old is None:
                counts["new"] += 1
            elif (old["client_id"] == client["id"] and abs(float(old["amount"]) - r["amount"]) < 0.005
                  and old["is_cancelled"] == r["cancelled"]):
                counts["same"] += 1
            else:
                counts["update"] += 1

    stored = created_clients = learned = 0
    if apply:
        target = {key: res["client"] for key, res in resolved.items() if res["client"]}
        for key, u in unmatched.items():
            choice = choices.get(key)
            if choice == "new":
                cur.execute("INSERT INTO print_clients (name) VALUES (%s) ON CONFLICT (name) DO NOTHING RETURNING id",
                            (u["name"],))
                row = cur.fetchone()
                if row is None:
                    cur.execute("SELECT id FROM print_clients WHERE name=%s", (u["name"],))
                    row = cur.fetchone()
                else:
                    created_clients += 1
                target[key] = {"id": row["id"], "name": u["name"]}
            elif isinstance(choice, int) and choice in by_id:
                target[key] = by_id[choice]
                # a confirmed match is remembered: next time it needs no asking
                cur.execute(
                    """INSERT INTO client_aliases (alias_key, client_id, alias_text) VALUES (%s,%s,%s)
                       ON CONFLICT (alias_key) DO UPDATE SET client_id=EXCLUDED.client_id""",
                    (key, choice, u["name"]),
                )
                learned += 1
        for r in receipts:
            client = target.get(_client_key(r["customer"]))
            if client is None:
                continue
            cur.execute(
                """INSERT INTO client_transactions
                     (receipt_number, client_id, txn_time, txn_type, original_receipt, amount, discount,
                      cash, gcash, bank, po, own_use, is_cancelled, cashier, customer_text, notes, store, imported_by)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                   ON CONFLICT (receipt_number) DO UPDATE SET
                     client_id=EXCLUDED.client_id, txn_time=EXCLUDED.txn_time, txn_type=EXCLUDED.txn_type,
                     original_receipt=EXCLUDED.original_receipt, amount=EXCLUDED.amount, discount=EXCLUDED.discount,
                     cash=EXCLUDED.cash, gcash=EXCLUDED.gcash, bank=EXCLUDED.bank, po=EXCLUDED.po,
                     own_use=EXCLUDED.own_use, is_cancelled=EXCLUDED.is_cancelled, cashier=EXCLUDED.cashier,
                     customer_text=EXCLUDED.customer_text, notes=EXCLUDED.notes, store=EXCLUDED.store""",
                (r["receipt"], client["id"], r["time"], r["type"], r["original"], r["amount"], r["discount"],
                 r["cash"], r["gcash"], r["bank"], r["po"], r["own_use"], r["cancelled"], r["cashier"],
                 r["customer"], r["notes"], r["store"], session.get("display_name")),
            )
            stored += 1

    times = [r["time"] for r in receipts]
    for m in matched.values():
        m["variants"] = sorted(m["variants"])
    return {
        "stored": stored, "created_clients": created_clients, "learned": learned,
        "date_from": min(times).date().isoformat(), "date_to": max(times).date().isoformat(),
        "counts": counts,
        "matched": sorted(matched.values(), key=lambda e: -e["net"]),
        "unmatched": sorted(unmatched.values(), key=lambda e: -e["net"]),
    }


@app.route("/api/print/clients/storehub", methods=["POST"])
@login_required
def api_print_clients_storehub():
    """Store a StoreHub export's receipts against the clients they name -
    and nothing else: Monthly Sales is not touched from here. Without
    apply=1 it only reports what would happen. `choices` says what to do with
    each customer that matched no client - make it one, file it under an
    existing client, or leave it out - since the export also holds
    first-name-only walk-ins that shouldn't become clients unasked.
    Importing the same receipts again changes nothing."""
    upload = request.files.get("file")
    if upload is None:
        return jsonify({"status": "error", "message": "Choose the StoreHub CSV first."}), 400
    try:
        parsed = _storehub_receipts(upload.read().decode("utf-8-sig"))
    except (UnicodeDecodeError, ValueError) as exc:
        return jsonify({"status": "error", "message": str(exc)}), 400
    if not parsed["receipts"]:
        return jsonify({"status": "error", "message": "None of the receipts in that file name a customer."}), 400
    apply = request.form.get("apply") == "1"
    choices = {}
    try:
        for key, value in (json.loads(request.form.get("choices") or "{}")).items():
            choices[_client_key(key)] = value if value in ("new", "skip") else int(value)
    except (TypeError, ValueError, AttributeError):
        choices = {}

    db = get_db()
    cur = db.cursor()
    result = _import_client_receipts(cur, parsed["receipts"], apply, choices)
    if apply:
        record_audit(
            cur, "Imported StoreHub client transactions", f"{result['date_from']} to {result['date_to']}",
            {"stored": result["stored"], "new_clients": result["created_clients"], "learned": result["learned"]},
        )
        db.commit()
    return jsonify({
        "status": "ok", "applied": apply, "rows": parsed["total"], "blank_customer": parsed["blank"], **result,
    })


SALE_SOURCES = {"cup": "Cup order", "store": "Store receipt", "po": "Collections PO"}


def _match_sales(entries):
    """Find the same sale recorded in more than one place, for one client.

    A cup order, a StoreHub receipt and a Collections PO can all be the one
    sale: a PO is rung up on the till with the P.O. tender, and a printed job
    can be rung up when it is paid for. Records are the same sale when the
    amounts agree to the centavo-ish (50 centavos) and the dates are close:
      PO and store receipt   within 3 days (in practice nearly always the same day)
      cup order and either   within 7 days
    Each record pairs with at most one other, closest dates first.

    Marks the duplicate with entry["dup"] so it can be left out of every
    total. Which one survives follows the richest record: cup order, then
    store receipt, then PO. Returns the matches as dicts, for showing."""
    def pairs(a_list, b_list, window):
        cand = []
        for i, a in enumerate(a_list):
            for j, b in enumerate(b_list):
                gap = abs((a["date"] - b["date"]).days)
                diff = abs(a["total"] - b["total"])
                if gap <= window and diff <= 0.5:
                    cand.append((gap, diff, i, j))
        cand.sort()
        used_a, used_b, out = set(), set(), []
        for gap, _, i, j in cand:
            if i in used_a or j in used_b:
                continue
            used_a.add(i)
            used_b.add(j)
            out.append((a_list[i], b_list[j], gap))
        return out

    live = [e for e in entries if e["total"] > 0]
    cups = [e for e in live if e["src"] == "cup"]
    stores = [e for e in live if e["src"] == "store"]
    pos = [e for e in live if e["src"] == "po"]

    matches = []

    def link(keep, drop, gap):
        drop["dup"] = True
        matches.append({"kept": keep["src"], "dropped": drop["src"], "amount": round(drop["total"], 2),
                        "date": drop["date"].isoformat(), "gap": gap})

    for cup, store, gap in pairs(cups, stores, 7):
        link(cup, store, gap)
    # a PO is matched to one record: the closest receipt or cup order not already claimed by another PO
    claimed = set()
    cand = []
    for i, po in enumerate(pos):
        for gap, diff, kind, rec in (
            [(abs((po["date"] - r["date"]).days), abs(po["total"] - r["total"]), "store", r) for r in stores]
            + [(abs((po["date"] - r["date"]).days), abs(po["total"] - r["total"]), "cup", r) for r in cups]
        ):
            if gap <= (3 if kind == "store" else 7) and diff <= 0.5:
                cand.append((gap, diff, 0 if kind == "store" else 1, i, id(rec), rec))
    cand.sort(key=lambda c: c[:5])
    used_po = set()
    for gap, _, _, i, rid, rec in cand:
        if i in used_po or rid in claimed:
            continue
        used_po.add(i)
        claimed.add(rid)
        link(rec, pos[i], gap)
    return matches


@app.route("/api/print/dashboard")
@login_required
def api_print_dashboard():
    """The Cup Printing dashboard. Two different questions, kept apart:

    - how much we PRINTED: the daily printed-cup totals entered for payroll
      (cup_counts) - the real output, whatever was ordered;
    - how much was ORDERED, what is still in the queue, and what the orders
      are made of: print orders and their lines.

    Drafts and cancelled lines never count. Only cup counts, never money or
    anyone's pay, so it needs no more access than the rest of Cup Printing."""
    cur = get_db().cursor()
    today = date.today()

    def month_back(n):
        y, m = today.year, today.month - n
        while m <= 0:
            y, m = y - 1, m + 12
        return y, m

    months = {month_back(n): {"month": "%04d-%02d" % month_back(n), "printed": 0, "print_days": 0, "ordered": 0, "orders": 0,
                              "delivered": 0, "estimated": False}
              for n in range(11, -1, -1)}

    # ---- printed: one total per day
    cur.execute("SELECT date, quantity FROM cup_counts WHERE quantity > 0 ORDER BY date")
    daily = {}
    for r in cur.fetchall():
        try:
            d = date.fromisoformat(r["date"])
        except (TypeError, ValueError):
            continue
        daily[d] = r["quantity"]
        m = months.get((d.year, d.month))
        if m:
            m["printed"] += r["quantity"]
            m["print_days"] += 1

    last_30 = [{"date": (today - timedelta(days=n)).isoformat(), "qty": daily.get(today - timedelta(days=n), 0)}
               for n in range(29, -1, -1)]
    last_30_days = [x["qty"] for x in last_30 if x["qty"] > 0]
    weekday = []
    ninety = [(d, q) for d, q in daily.items() if d >= today - timedelta(days=90)]
    for wd, name in enumerate(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]):
        qs = [q for d, q in ninety if d.weekday() == wd]
        weekday.append({"day": name, "avg": round(sum(qs) / len(qs)) if qs else 0, "days": len(qs)})
    best = max(daily.items(), key=lambda kv: kv[1]) if daily else None

    # ---- ordered: every live (non-draft, non-cancelled) line
    cur.execute(
        """SELECT o.id AS order_id, o.client_id, c.name AS client, o.order_date, o.is_rush, o.needs_new_frame,
                  i.quantity, i.qty_delivered, i.status, i.ink_color, i.lid_product_id, i.lid_text,
                  COALESCE(NULLIF(TRIM(CONCAT_WS(' ', p.family, p.size)), ''), i.item_text) AS label
           FROM print_orders o
           JOIN print_clients c ON c.id = o.client_id
           JOIN print_order_items i ON i.order_id = o.id
           LEFT JOIN print_products p ON p.id = i.product_id
           WHERE NOT o.is_draft AND i.status <> 'cancelled'"""
    )
    lines = [dict(r) for r in cur.fetchall()]

    seen_orders = {}
    for l in lines:
        key = (l["order_date"].year, l["order_date"].month)
        if key in months:
            months[key]["ordered"] += l["quantity"]
            # what came out of the machines for that order: all of it once done
            months[key]["delivered"] += l["quantity"] if l["status"] == "done" else (l["qty_delivered"] or 0)
            seen_orders.setdefault(key, set()).add(l["order_id"])
    for key, ids in seen_orders.items():
        months[key]["orders"] = len(ids)
    # Before daily counts were kept there is no printed total, so a month
    # without one is taken as what its orders delivered - an estimate, and
    # marked as one so it is not read as a counted figure.
    for m in months.values():
        if m["print_days"] == 0:
            m["printed"] = m["delivered"]
            m["estimated"] = m["delivered"] > 0

    # what is still to do: lines not finished
    open_lines = [l for l in lines if l["status"] in ("not_started", "ongoing", "partial")]
    open_orders = {l["order_id"]: l for l in open_lines}
    queue_cups = sum(max(0, l["quantity"] - (l["qty_delivered"] or 0)) for l in open_lines)
    oldest = min((l["order_date"] for l in open_lines), default=None)

    def top(rows, keyfn, n):
        agg = {}
        for l in rows:
            k = keyfn(l)
            if not k:
                continue
            agg[k] = agg.get(k, 0) + l["quantity"]
        total = sum(agg.values()) or 1
        return [{"label": k, "cups": v, "share": round(v / total * 100)}
                for k, v in sorted(agg.items(), key=lambda kv: -kv[1])[:n]]

    recent = [l for l in lines if l["order_date"] >= today - timedelta(days=90)]
    year = [l for l in lines if l["order_date"] >= today - timedelta(days=365)]
    clients = {}
    for l in year:
        c = clients.setdefault(l["client_id"], {"id": l["client_id"], "name": l["client"], "cups": 0, "orders": set()})
        c["cups"] += l["quantity"]
        c["orders"].add(l["order_id"])
    top_clients = sorted(clients.values(), key=lambda c: -c["cups"])[:6]

    this_m, last_m = months[month_back(0)], months[month_back(1)]
    return jsonify({
        "months": list(months.values()),
        "totals": {
            "printed_this_month": this_m["printed"], "print_days_this_month": this_m["print_days"],
            "printed_last_month": last_m["printed"],
            "ordered_this_month": this_m["ordered"], "orders_this_month": this_m["orders"],
            "ordered_last_month": last_m["ordered"],
            "avg_daily_30": round(sum(last_30_days) / len(last_30_days)) if last_30_days else 0,
            "best_day": {"date": best[0].isoformat(), "qty": best[1]} if best else None,
            "printed_12": sum(m["printed"] for m in months.values()),
            "printed_12_estimated": sum(m["printed"] for m in months.values() if m["estimated"]),
            "ordered_12": sum(m["ordered"] for m in months.values()),
            "queue_cups": queue_cups, "queue_lines": len(open_lines), "queue_orders": len(open_orders),
            "oldest_open_days": (today - oldest).days if oldest else None,
            "rush_open": len({l["order_id"] for l in open_lines if l["is_rush"]}),
            "frame_open": len({l["order_id"] for l in open_lines if l["needs_new_frame"]}),
            "lid_rate": round(sum(1 for l in recent if l["lid_product_id"] or l["lid_text"]) / len(recent) * 100) if recent else None,
            "has_counts": bool(daily),
        },
        "daily": last_30,
        "weekday": weekday,
        "products": top(recent, lambda l: l["label"], 8),
        "inks": top(recent, lambda l: " ".join((l["ink_color"] or "").split()).title(), 6),
        "lids": top([l for l in recent if l["lid_text"] or l["lid_product_id"]], lambda l: (l["lid_text"] or "").strip() or "Lid", 5),
        "clients": [{"id": c["id"], "name": c["name"], "cups": c["cups"], "orders": len(c["orders"])} for c in top_clients],
    })


@app.route("/api/print/clients/dashboard")
@login_required
def api_print_clients_dashboard():
    """Everything the Clients dashboard shows, worked out over every client
    and order at once - the paginated client list can't answer "who are our
    best customers" because it only ever holds a page of them.

    Sales are cup orders plus the StoreHub receipts filed under the client,
    plus Collections POs for someone who may see Collections - each kept apart
    so a bar can show where a client's money comes from. The same sale is
    often recorded in more than one of them, so matching records (see
    _match_sales) are counted once. What is still owed is cup orders only
    (store receipts are paid at the counter), the same data the Clients list's
    Owed column uses. Drafts, cancelled lines and cancelled receipts never
    count: none is business that happened."""
    cur = get_db().cursor()
    cur.execute(
        """SELECT c.id, c.name, c.logo_filename, c.is_discounted,
                  (COALESCE(NULLIF(c.phone, ''), NULLIF(c.email, ''), NULLIF(c.instagram, ''),
                            NULLIF(c.facebook, ''), NULLIF(c.primary_contact, ''),
                            NULLIF(c.contact_person, '')) IS NOT NULL) AS has_contact
           FROM print_clients c"""
    )
    clients = {r["id"]: dict(r) for r in cur.fetchall()}

    cur.execute(
        """SELECT o.id, o.client_id, o.order_date, o.is_paid,
                  COALESCE(SUM(CASE WHEN i.status = 'cancelled' THEN 0
                                    ELSE i.quantity * i.unit_price END), 0) AS total
           FROM print_orders o
           LEFT JOIN print_order_items i ON i.order_id = o.id
           WHERE NOT o.is_draft
           GROUP BY o.id"""
    )
    by_client = {}
    for r in cur.fetchall():
        by_client.setdefault(r["client_id"], []).append(
            {"date": r["order_date"], "paid": r["is_paid"], "total": float(r["total"] or 0), "src": "cup"}
        )
    cur.execute(
        """SELECT client_id, txn_time::date AS d, amount FROM client_transactions WHERE NOT is_cancelled"""
    )
    for r in cur.fetchall():
        by_client.setdefault(r["client_id"], []).append(
            {"date": r["d"], "paid": True, "total": float(r["amount"] or 0), "src": "store"}
        )

    includes_pos = user_has_office_app()
    if includes_pos:
        cur.execute("SELECT client_id, po_date, amount FROM purchase_orders")
        for r in cur.fetchall():
            by_client.setdefault(r["client_id"], []).append(
                {"date": r["po_date"], "paid": True, "total": float(r["amount"] or 0), "src": "po"}
            )

    # the same sale in two places counts once
    overlap = {"count": 0, "amount": 0.0, "list": []}
    pair_counts = {}
    for cid, entries in by_client.items():
        if cid not in clients:
            continue
        for m in _match_sales(entries):
            overlap["count"] += 1
            overlap["amount"] += m["amount"]
            key = f"{m['kept']}+{m['dropped']}"
            pair_counts[key] = pair_counts.get(key, 0) + 1
            overlap["list"].append({**m, "client": clients[cid]["name"], "client_id": cid})
        by_client[cid] = [e for e in entries if not e.get("dup")]
    overlap["amount"] = round(overlap["amount"], 2)
    overlap["pairs"] = pair_counts
    overlap["list"].sort(key=lambda m: m["date"], reverse=True)
    overlap["list"] = overlap["list"][:12]

    today = date.today()
    year_ago = today - timedelta(days=365)
    this_month = (today.year, today.month)

    def month_back(n):
        y, m = today.year, today.month - n
        while m <= 0:
            y, m = y - 1, m + 12
        return (y, m)

    months = {month_back(n): {"month": "%04d-%02d" % month_back(n), "active": 0, "new": 0, "orders": 0, "value": 0.0}
              for n in range(5, -1, -1)}

    ordering = active_90 = lapsed = repeat = new_this_month = 0
    value_12 = cup_12 = store_12 = po_12 = 0.0
    orders_12 = 0
    rows = []
    reorder = []
    unpaid_by_client = {}
    for cid, orders in by_client.items():
        if cid not in clients or not orders:
            continue
        orders.sort(key=lambda o: o["date"])
        ordering += 1
        first, last = orders[0]["date"], orders[-1]["date"]
        since = (today - last).days
        if since <= 90:
            active_90 += 1
        else:
            lapsed += 1
        if len(orders) >= 2:
            repeat += 1
        if (first.year, first.month) == this_month:
            new_this_month += 1

        lifetime = sum(o["total"] for o in orders)
        cup12 = sum(o["total"] for o in orders if o["date"] >= year_ago and o["src"] == "cup")
        store12 = sum(o["total"] for o in orders if o["date"] >= year_ago and o["src"] == "store")
        po12 = sum(o["total"] for o in orders if o["date"] >= year_ago and o["src"] == "po")
        v12 = cup12 + store12 + po12
        n12 = sum(1 for o in orders if o["date"] >= year_ago)
        value_12 += v12
        cup_12 += cup12
        store_12 += store12
        po_12 += po12
        orders_12 += n12
        rows.append({"id": cid, "name": clients[cid]["name"], "logo_filename": clients[cid]["logo_filename"],
                     "value_12": round(v12, 2), "cup_12": round(cup12, 2), "store_12": round(store12, 2),
                     "po_12": round(po12, 2), "orders_12": n12})

        seen_months = set()
        for o in orders:
            key = (o["date"].year, o["date"].month)
            if key in months:
                months[key]["orders"] += 1
                months[key]["value"] += o["total"]
                if key not in seen_months:
                    seen_months.add(key)
                    months[key]["active"] += 1
        fkey = (first.year, first.month)
        if fkey in months:
            months[fkey]["new"] += 1

        # a client with a rhythm (3+ orders) who has gone well past it
        if len(orders) >= 3:
            gap = (last - first).days / (len(orders) - 1)
            if gap >= 3 and 1.5 * gap < since <= 365:
                reorder.append({
                    "id": cid, "name": clients[cid]["name"], "logo_filename": clients[cid]["logo_filename"],
                    "orders": len(orders), "typical_gap_days": round(gap), "days_since": since,
                    "last_order": last.isoformat(), "lifetime_value": round(lifetime, 2),
                })

        for o in orders:
            if not o["paid"] and o["total"] > 0:
                u = unpaid_by_client.setdefault(cid, {"amount": 0.0, "orders": 0, "oldest": o["date"]})
                u["amount"] += o["total"]
                u["orders"] += 1
                u["oldest"] = min(u["oldest"], o["date"])

    rows.sort(key=lambda r: r["value_12"], reverse=True)
    top = [r for r in rows if r["value_12"] > 0][:8]
    top5_value = sum(r["value_12"] for r in rows[:5])

    reorder.sort(key=lambda r: r["lifetime_value"], reverse=True)

    unpaid = [
        {"id": cid, "name": clients[cid]["name"], "amount": round(u["amount"], 2), "orders": u["orders"],
         "oldest_days": (today - u["oldest"]).days}
        for cid, u in unpaid_by_client.items() if cid in clients
    ]
    unpaid.sort(key=lambda u: u["amount"], reverse=True)

    ordering_ids = [cid for cid in by_client if cid in clients]
    return jsonify({
        "totals": {
            "clients": len(clients),
            "ordering": ordering,
            "never_ordered": len(clients) - ordering,
            "active_90": active_90,
            "lapsed": lapsed,
            "new_this_month": new_this_month,
            "repeat_rate": round(repeat / ordering * 100) if ordering else None,
            "avg_order_value": round(value_12 / orders_12, 2) if orders_12 else None,
            "value_12": round(value_12, 2),
            "cup_12": round(cup_12, 2),
            "store_12": round(store_12, 2),
            "po_12": round(po_12, 2),
            "orders_12": orders_12,
            "top5_share": round(top5_value / value_12 * 100) if value_12 else None,
            "unpaid_total": round(sum(u["amount"] for u in unpaid), 2),
            "unpaid_orders": sum(u["orders"] for u in unpaid),
            "with_contact": sum(1 for cid in ordering_ids if clients[cid]["has_contact"]),
            "with_logo": sum(1 for cid in ordering_ids if clients[cid]["logo_filename"]),
            "discounted": sum(1 for c in clients.values() if c["is_discounted"]),
        },
        "months": [{**m, "value": round(m["value"], 2)} for m in months.values()],
        "includes_pos": includes_pos,
        "overlap": overlap,
        "top": top,
        "reorder": reorder[:8],
        "reorder_count": len(reorder),
        "unpaid": unpaid[:6],
    })


# Everything the Clients page shows per client, in one place so the rows, the
# filter counts and the totals can never disagree. Cup sales leave out drafts
# and cancelled lines (neither is business that happened); store purchases are
# the StoreHub receipts filed under the client, net of returns.
CLIENTS_PAGE_CTE = """
WITH ord AS (
    SELECT o.client_id, o.id, o.order_date, o.is_paid,
           COALESCE(SUM(i.quantity) FILTER (WHERE i.status <> 'cancelled'), 0) AS cups,
           COALESCE(SUM(i.quantity * i.unit_price) FILTER (WHERE i.status <> 'cancelled'), 0) AS total
    FROM print_orders o
    LEFT JOIN print_order_items i ON i.order_id = o.id
    WHERE NOT o.is_draft
    GROUP BY o.id
), oc AS (
    SELECT client_id, COUNT(*) AS orders, SUM(cups) AS cups,
           COALESCE(SUM(total) FILTER (WHERE order_date >= CURRENT_DATE - 365), 0) AS value_12,
           COALESCE(SUM(total) FILTER (WHERE NOT is_paid), 0) AS owed,
           MIN(order_date) AS first_order, MAX(order_date) AS last_order
    FROM ord GROUP BY client_id
), st AS (
    SELECT client_id,
           COUNT(*) FILTER (WHERE NOT is_cancelled) AS store_receipts,
           COALESCE(SUM(amount) FILTER (WHERE NOT is_cancelled), 0) AS store_net,
           (MAX(txn_time) FILTER (WHERE NOT is_cancelled))::date AS last_store
    FROM client_transactions GROUP BY client_id
), base AS (
    SELECT c.id, c.name, c.instagram, c.facebook, c.phone, c.email,
           COALESCE(c.primary_contact, c.contact_person) AS primary_contact,
           c.is_discounted, c.logo_filename,
           COALESCE(oc.orders, 0) AS order_count, COALESCE(oc.cups, 0) AS cups,
           COALESCE(oc.value_12, 0) AS value_12, COALESCE(oc.owed, 0) AS owed,
           oc.first_order, oc.last_order,
           COALESCE(st.store_receipts, 0) AS store_receipts, COALESCE(st.store_net, 0) AS store_net,
           st.last_store, GREATEST(oc.last_order, st.last_store) AS last_activity
    FROM print_clients c
    LEFT JOIN oc ON oc.client_id = c.id
    LEFT JOIN st ON st.client_id = c.id
)
"""

# a client's standing, by what they last did - an order or a store purchase
CLIENTS_PAGE_FILTERS = {
    "all": "TRUE",
    "active": "last_activity >= CURRENT_DATE - 90",
    "quiet": "last_activity < CURRENT_DATE - 90",
    "owing": "owed > 0",
    "new": "first_order >= CURRENT_DATE - 30",
    "never": "last_activity IS NULL",
}
CLIENTS_PAGE_SORTS = {
    "name": "LOWER(name)",
    "orders": "order_count",
    "sales": "value_12",
    "store": "store_net",
    "last": "last_activity",
    "owed": "owed",
}


@app.route("/api/print/clients/page")
@login_required
def api_print_clients_page():
    """The Clients tab's table: paginated, searchable, filterable and
    sortable on the server, so it stays fast as the list grows. A separate
    route from api_print_clients, which the order form's client picker needs
    the whole list from."""
    try:
        per_page = min(max(int(request.args.get("per_page", 25)), 5), 100)
        page = max(int(request.args.get("page", 1)), 1)
    except ValueError:
        per_page, page = 25, 1
    q = (request.args.get("q") or "").strip()
    flt = request.args.get("filter", "all")
    if flt not in CLIENTS_PAGE_FILTERS:
        flt = "all"
    sort = request.args.get("sort", "name")
    if sort not in CLIENTS_PAGE_SORTS:
        sort = "name"
    direction = "DESC" if request.args.get("dir") == "desc" else "ASC"

    where_q, params = "TRUE", []
    if q:
        where_q = "name ILIKE %s"
        params.append(f"%{q}%")

    cur = get_db().cursor()
    # chip counts follow the search, not the filter: they say how many each
    # chip would show
    cur.execute(
        CLIENTS_PAGE_CTE
        + "SELECT "
        + ", ".join(f"COUNT(*) FILTER (WHERE {cond}) AS {name}" for name, cond in CLIENTS_PAGE_FILTERS.items())
        + f", COALESCE(SUM(owed), 0) AS owed, COALESCE(SUM(value_12), 0) AS value_12,"
        + f" COALESCE(SUM(store_net), 0) AS store_net FROM base WHERE {where_q}",
        params,
    )
    agg = dict(cur.fetchone())
    totals = {k: float(agg.pop(k) or 0) for k in ("owed", "value_12", "store_net")}
    counts = agg
    total = counts[flt]

    pages = max((total + per_page - 1) // per_page, 1)
    page = min(page, pages)
    cur.execute(
        CLIENTS_PAGE_CTE
        + f"SELECT * FROM base WHERE {where_q} AND {CLIENTS_PAGE_FILTERS[flt]} "
        + f"ORDER BY {CLIENTS_PAGE_SORTS[sort]} {direction} NULLS LAST, LOWER(name) "
        + "LIMIT %s OFFSET %s",
        (*params, per_page, (page - 1) * per_page),
    )
    rows = []
    for r in cur.fetchall():
        row = dict(r)
        for k in ("owed", "value_12", "store_net"):
            row[k] = float(row[k] or 0)
        for k in ("first_order", "last_order", "last_store", "last_activity"):
            row[k] = row[k].isoformat() if row[k] else None
        rows.append(row)
    return jsonify({
        "clients": rows, "total": total, "page": page, "per_page": per_page, "pages": pages,
        "counts": counts, "totals": totals,
    })


@app.route("/api/print/clients/<int:client_id>")
@login_required
def api_print_client(client_id):
    """One client, with everything the queue drawer shows."""
    cur = get_db().cursor()
    cur.execute("SELECT * FROM print_clients WHERE id=%s", (client_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such client"}), 404
    client = dict(row)
    client["created_at"] = client["created_at"].isoformat() if client.get("created_at") else None
    # contact_person predates primary_contact/secondary_contact and is
    # never backfilled - fall back to it here so an old client's contact
    # name keeps showing until someone actually edits the new field.
    client["primary_contact"] = client.get("primary_contact") or client.get("contact_person")

    cur.execute(
        """SELECT o.id, o.order_date, o.is_paid,
                  COALESCE(SUM(i.quantity), 0) AS cups,
                  COALESCE(SUM(i.quantity * i.unit_price), 0) AS total
           FROM print_orders o
           LEFT JOIN print_order_items i ON i.order_id = o.id
           WHERE o.client_id = %s
           GROUP BY o.id ORDER BY o.order_date DESC, o.id DESC LIMIT 30""",
        (client_id,),
    )
    history = []
    for r in cur.fetchall():
        h = dict(r)
        h["order_date"] = h["order_date"].isoformat() if h["order_date"] else None
        h["total"] = float(h["total"] or 0)
        history.append(h)

    cur.execute(
        """SELECT COUNT(DISTINCT o.id) AS orders,
                  COALESCE(SUM(i.quantity), 0) AS cups,
                  COALESCE(SUM(CASE WHEN o.is_paid THEN 0 ELSE i.quantity * i.unit_price END), 0) AS owed,
                  COALESCE(SUM(i.quantity * i.unit_price) FILTER (WHERE i.status <> 'cancelled'), 0) AS value
           FROM print_orders o
           LEFT JOIN print_order_items i ON i.order_id = o.id
           WHERE o.client_id = %s""",
        (client_id,),
    )
    totals = dict(cur.fetchone())
    totals["owed"] = float(totals["owed"] or 0)
    totals["value"] = float(totals["value"] or 0)

    cur.execute(
        """SELECT cp.price, cp.note, p.family, p.size
           FROM print_client_prices cp
           JOIN print_products p ON p.id = cp.product_id
           WHERE cp.client_id = %s ORDER BY p.family, p.size""",
        (client_id,),
    )
    deals = []
    for r in cur.fetchall():
        d = dict(r)
        d["price"] = float(d["price"] or 0)
        deals.append(d)

    cur.execute(
        "SELECT id, item, discount, product_id, includes_lid, lid_product_id FROM print_client_discounts WHERE client_id=%s ORDER BY id",
        (client_id,),
    )
    discounts = [dict(r) for r in cur.fetchall()]

    cur.execute(
        """SELECT COUNT(*) FILTER (WHERE NOT is_cancelled) AS receipts,
                  COALESCE(SUM(amount) FILTER (WHERE NOT is_cancelled), 0) AS net,
                  MAX(txn_time) FILTER (WHERE NOT is_cancelled) AS last_time
           FROM client_transactions WHERE client_id=%s""",
        (client_id,),
    )
    srow = dict(cur.fetchone())
    cur.execute(
        """SELECT receipt_number, txn_time, txn_type, amount, cash, gcash, bank, po, own_use, is_cancelled, notes
           FROM client_transactions WHERE client_id=%s ORDER BY txn_time DESC, id DESC LIMIT 40""",
        (client_id,),
    )
    recent = []
    for r in cur.fetchall():
        t = dict(r)
        pays = {k: float(t.pop(k) or 0) for k in ("cash", "gcash", "bank", "po")}
        t["method"] = max(pays, key=pays.get) if any(pays.values()) else None
        t["txn_time"] = t["txn_time"].isoformat()
        t["amount"] = float(t["amount"])
        recent.append(t)
    cur.execute(
        """SELECT date_trunc('month', txn_time)::date AS m, SUM(amount) AS net
           FROM client_transactions
           WHERE client_id=%s AND NOT is_cancelled
             AND txn_time >= date_trunc('month', NOW()) - INTERVAL '5 months'
           GROUP BY 1""",
        (client_id,),
    )
    by_month = {r["m"].strftime("%Y-%m"): float(r["net"]) for r in cur.fetchall()}
    today = date.today()
    months = []
    for n in range(5, -1, -1):
        y, m = today.year, today.month - n
        while m <= 0:
            y, m = y - 1, m + 12
        key = "%04d-%02d" % (y, m)
        months.append({"month": key, "net": by_month.get(key, 0.0)})
    net = float(srow["net"] or 0)
    store = {
        "receipts": srow["receipts"],
        "net": net,
        "average": round(net / srow["receipts"], 2) if srow["receipts"] else 0,
        "last": srow["last_time"].isoformat() if srow["last_time"] else None,
        "months": months,
        "recent": recent,
    }

    return jsonify({"client": client, "totals": totals, "history": history, "deals": deals, "discounts": discounts,
                    "store": store})


@app.route("/api/print/clients/<int:client_id>/logo", methods=["POST"])
@login_required
def api_print_client_logo(client_id):
    """A client's logo - the thing we print, so it identifies them faster
    than their name does."""
    file = request.files.get("logo")
    if not file or not file.filename:
        return jsonify({"status": "error", "message": "No logo uploaded"}), 400

    ext = file.filename.rsplit(".", 1)[-1].lower() if "." in file.filename else ""
    if ext not in ALLOWED_PHOTO_EXTENSIONS:
        return jsonify({"status": "error", "message": "Logo must be a PNG, JPG or WEBP image"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id, name, logo_filename FROM print_clients WHERE id=%s", (client_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such client"}), 404

    # keyed on the id, not the name, so renaming a client keeps its logo
    filename = f"client-{client_id}.{ext}"
    if row["logo_filename"] and row["logo_filename"] != filename:
        old = os.path.join(UPLOAD_DIR, row["logo_filename"])
        if os.path.exists(old):
            os.remove(old)

    file.save(os.path.join(UPLOAD_DIR, filename))
    cur.execute("UPDATE print_clients SET logo_filename=%s WHERE id=%s", (filename, client_id))
    record_audit(cur, "Updated print client", row["name"], {"logo": filename})
    db.commit()
    return jsonify({"status": "ok", "logo_filename": filename})


@app.route("/api/print/clients/<int:client_id>/logo", methods=["DELETE"])
@login_required
def api_print_client_logo_delete(client_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name, logo_filename FROM print_clients WHERE id=%s", (client_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such client"}), 404
    if row["logo_filename"]:
        path = os.path.join(UPLOAD_DIR, row["logo_filename"])
        if os.path.exists(path):
            os.remove(path)
    cur.execute("UPDATE print_clients SET logo_filename=NULL WHERE id=%s", (client_id,))
    record_audit(cur, "Updated print client", row["name"], {"logo": None})
    db.commit()
    return jsonify({"status": "ok"})


PRINT_CLIENT_FIELDS = (
    "name", "primary_contact", "secondary_contact", "phone", "email", "instagram", "facebook",
    "trade_name", "tax_id", "notes", "status",
)


@app.route("/api/print/clients/<int:client_id>", methods=["POST"])
@login_required
def api_print_client_update(client_id):
    """Contact details, edited from the drawer in the queue."""
    data = request.get_json(force=True)
    updates = {}
    for field in PRINT_CLIENT_FIELDS:
        if field in data:
            updates[field] = (data[field] or "").strip() or None
    if "is_discounted" in data:
        updates["is_discounted"] = bool(data["is_discounted"])

    if "name" in updates:
        if not updates["name"]:
            return jsonify({"status": "error", "message": "A client needs a name."}), 400
        cur_check = get_db().cursor()
        cur_check.execute(
            "SELECT id FROM print_clients WHERE LOWER(name)=LOWER(%s) AND id<>%s",
            (updates["name"], client_id),
        )
        if cur_check.fetchone():
            return jsonify({
                "status": "error",
                "message": f"There is already a client called {updates['name']}.",
            }), 400
    if not updates:
        return jsonify({"status": "ok"})

    db = get_db()
    cur = db.cursor()
    columns = ", ".join(updates)
    cur.execute(f"SELECT name, {columns} FROM print_clients WHERE id=%s", (client_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such client"}), 404

    changed = {f: {"from": row[f], "to": v} for f, v in updates.items() if row[f] != v}
    if changed:
        sets = ", ".join(f"{f}=%s" for f in updates)
        cur.execute(f"UPDATE print_clients SET {sets} WHERE id=%s", (*updates.values(), client_id))
        record_audit(cur, "Updated print client", row["name"], changed)
        db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/print/clients", methods=["POST"])
@login_required
def api_print_client_create():
    """A client on its own, with no order attached - for clients who don't
    buy cups (Collections' "+ New PO" needs a client to already exist, and
    an order is the only other thing that used to create one)."""
    data = request.get_json(force=True)
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"status": "error", "message": "A client needs a name."}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM print_clients WHERE LOWER(name)=LOWER(%s)", (name,))
    if cur.fetchone():
        return jsonify({"status": "error", "message": f"There is already a client called {name}."}), 400

    fields = {"name": name}
    for field in PRINT_CLIENT_FIELDS:
        if field != "name" and field in data:
            fields[field] = (data[field] or "").strip() or None

    columns = ", ".join(fields)
    placeholders = ", ".join(["%s"] * len(fields))
    cur.execute(
        f"INSERT INTO print_clients ({columns}) VALUES ({placeholders}) RETURNING id",
        tuple(fields.values()),
    )
    client_id = cur.fetchone()["id"]
    record_audit(cur, "Added print client", name, fields)
    db.commit()
    return jsonify({"status": "ok", "id": client_id})


@app.route("/api/print/clients/<int:client_id>/merge", methods=["POST"])
@superuser_required
def api_print_client_merge(client_id):
    """Fold a duplicate client into another: every order, collection,
    agreed price, discount and payment moves to the client kept, details the
    kept client is missing are copied over, and the duplicate is removed."""
    data = request.get_json(force=True)
    try:
        into_id = int(data.get("into_id"))
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Pick the client to keep."}), 400
    if into_id == client_id:
        return jsonify({"status": "error", "message": "That is the same client."}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT * FROM print_clients WHERE id=%s", (client_id,))
    dup = cur.fetchone()
    cur.execute("SELECT * FROM print_clients WHERE id=%s", (into_id,))
    keep = cur.fetchone()
    if dup is None or keep is None:
        return jsonify({"status": "error", "message": "No such client."}), 404

    moved = {}
    # a price agreed for the same product on both sides: the kept client's wins
    cur.execute(
        """DELETE FROM print_client_prices WHERE client_id=%s AND product_id IN
             (SELECT product_id FROM print_client_prices WHERE client_id=%s)""",
        (client_id, into_id),
    )
    for table in ("print_client_prices", "print_client_discounts", "print_orders", "print_payments", "purchase_orders",
                  "client_transactions"):
        cur.execute(f"UPDATE {table} SET client_id=%s WHERE client_id=%s", (into_id, client_id))
        moved[table] = cur.rowcount

    fill = {}
    for field in ("primary_contact", "secondary_contact", "phone", "email", "instagram", "facebook",
                  "trade_name", "tax_id", "logo_filename", "notes"):
        if not keep.get(field) and dup.get(field):
            fill[field] = dup[field]
    if dup.get("is_discounted") and not keep.get("is_discounted"):
        fill["is_discounted"] = True
    if fill:
        sets = ", ".join(f"{f}=%s" for f in fill)
        cur.execute(f"UPDATE print_clients SET {sets} WHERE id=%s", (*fill.values(), into_id))

    # remember the duplicate's name (and any it had learned) for the next import
    cur.execute("UPDATE client_aliases SET client_id=%s WHERE client_id=%s", (into_id, client_id))
    dup_key = _client_key(dup["name"])
    if dup_key and dup_key != _client_key(keep["name"]):
        cur.execute(
            """INSERT INTO client_aliases (alias_key, client_id, alias_text) VALUES (%s,%s,%s)
               ON CONFLICT (alias_key) DO UPDATE SET client_id=EXCLUDED.client_id""",
            (dup_key, into_id, dup["name"]),
        )
    cur.execute("DELETE FROM print_clients WHERE id=%s", (client_id,))
    record_audit(cur, "Merged clients", f"{dup['name']} into {keep['name']}", {"moved": moved, "copied": list(fill)})
    db.commit()
    return jsonify({"status": "ok", "kept": keep["name"], "moved": moved})


def _discount_link(cur, data):
    """The optional price-list link on a discount row, validated. Returns a
    dict of only the keys the request actually sent, so an edit that is just
    a text change never wipes a link that was set elsewhere."""
    link = {}
    if "product_id" in data:
        raw = data["product_id"]
        if raw in (None, ""):
            link["product_id"] = None
            link["includes_lid"] = False
            link["lid_product_id"] = None
        else:
            cur.execute("SELECT 1 FROM print_products WHERE id=%s", (raw,))
            if cur.fetchone() is None:
                raise ValueError("That item isn't on the price list.")
            link["product_id"] = int(raw)
    if "includes_lid" in data and link.get("product_id", 1) is not None:
        link["includes_lid"] = bool(data["includes_lid"])
    if "lid_product_id" in data and link.get("product_id", 1) is not None:
        raw = data["lid_product_id"]
        if raw in (None, ""):
            link["lid_product_id"] = None
        else:
            cur.execute("SELECT 1 FROM print_products WHERE id=%s AND kind='lid'", (raw,))
            if cur.fetchone() is None:
                raise ValueError("That lid isn't on the price list.")
            link["lid_product_id"] = int(raw)
            link["includes_lid"] = True
    if link.get("includes_lid") is False:
        link["lid_product_id"] = None
    return link


@app.route("/api/print/clients/<int:client_id>/discounts")
@login_required
def api_print_client_discount_list(client_id):
    """One client's special prices with their price-list links - what a quote
    reads to price an order for them."""
    cur = get_db().cursor()
    cur.execute(
        """SELECT id, item, discount, product_id, includes_lid, lid_product_id
           FROM print_client_discounts WHERE client_id=%s ORDER BY id""",
        (client_id,),
    )
    return jsonify({"discounts": [dict(r) for r in cur.fetchall()]})


@app.route("/api/print/clients/<int:client_id>/discounts", methods=["POST"])
@login_required
def api_print_client_discount_create(client_id):
    """One row of the client's discount table. Item and discount are typed in
    by staff; the price-list link is optional, and only a linked row is used
    when a quote is priced."""
    data = request.get_json(force=True)
    item = (data.get("item") or "").strip()
    discount = (data.get("discount") or "").strip()
    if not item or not discount:
        return jsonify({"status": "error", "message": "Both an item and a discount are needed."}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name FROM print_clients WHERE id=%s", (client_id,))
    client_row = cur.fetchone()
    if client_row is None:
        return jsonify({"status": "error", "message": "No such client"}), 404
    try:
        link = _discount_link(cur, data)
    except ValueError as err:
        return jsonify({"status": "error", "message": str(err)}), 400

    cols = ["client_id", "item", "discount", *link]
    cur.execute(
        f"INSERT INTO print_client_discounts ({', '.join(cols)}) VALUES ({', '.join(['%s'] * len(cols))}) RETURNING id",
        (client_id, item, discount, *link.values()),
    )
    discount_id = cur.fetchone()["id"]
    record_audit(cur, "Added client discount", client_row["name"], {"item": item, "discount": discount, **link})
    db.commit()
    return jsonify({"status": "ok", "id": discount_id})


@app.route("/api/print/clients/<int:client_id>/discounts/<int:discount_id>", methods=["POST"])
@login_required
def api_print_client_discount_update(client_id, discount_id):
    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    cur.execute(
        "SELECT c.name, d.item, d.discount FROM print_client_discounts d JOIN print_clients c ON c.id = d.client_id "
        "WHERE d.id=%s AND d.client_id=%s",
        (discount_id, client_id),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such discount"}), 404

    fields = {}
    if "item" in data or "discount" in data:
        item = (data.get("item", row["item"]) or "").strip()
        discount = (data.get("discount", row["discount"]) or "").strip()
        if not item or not discount:
            return jsonify({"status": "error", "message": "Both an item and a discount are needed."}), 400
        fields["item"], fields["discount"] = item, discount
    try:
        fields.update(_discount_link(cur, data))
    except ValueError as err:
        return jsonify({"status": "error", "message": str(err)}), 400
    if not fields:
        return jsonify({"status": "ok"})

    cur.execute(
        f"UPDATE print_client_discounts SET {', '.join(f'{k}=%s' for k in fields)} WHERE id=%s",
        (*fields.values(), discount_id),
    )
    record_audit(cur, "Updated client discount", row["name"], fields)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/print/clients/<int:client_id>/discounts/<int:discount_id>", methods=["DELETE"])
@login_required
def api_print_client_discount_delete(client_id, discount_id):
    db = get_db()
    cur = db.cursor()
    cur.execute(
        "SELECT c.name, d.item FROM print_client_discounts d JOIN print_clients c ON c.id = d.client_id "
        "WHERE d.id=%s AND d.client_id=%s",
        (discount_id, client_id),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such discount"}), 404

    cur.execute("DELETE FROM print_client_discounts WHERE id=%s", (discount_id,))
    record_audit(cur, "Removed client discount", row["name"], {"item": row["item"]})
    db.commit()
    return jsonify({"status": "ok"})


# ---------------------------------------------------------------------------
# Admin app - Collections, Expenses, Inventory, Notes. Back-office
# record-keeping that isn't payroll and isn't a print job. Open to
# everyone, like Cup Printing: @login_required only, no PIN lock. Routes
# live under /api/office/... rather than /api/admin/... because that
# prefix already belongs to superuser user-management and inherits the
# payroll PIN lock via PAYROLL_LOCKED_PREFIXES.
# ---------------------------------------------------------------------------

PO_TERMS_DAYS = (15, 30, 45, 60)


def _parse_po_terms(raw):
    """(terms_days, error). Blank or "No terms" is None, not an error."""
    if raw in (None, "", 0, "0", "none"):
        return None, False
    try:
        days = int(raw)
    except (TypeError, ValueError):
        return None, True
    return (days, False) if days in PO_TERMS_DAYS else (None, True)


def _po_due_date(po_date, terms_days):
    """po_date + terms, as an ISO string; None when the PO has no terms."""
    if not po_date or not terms_days:
        return None
    return (po_date + timedelta(days=terms_days)).isoformat()


def _po_row(cur, po_id):
    cur.execute(
        """SELECT po.id, po.client_id, po.po_date, po.amount, po.remarks, po.terms_days,
                  COALESCE(pay.collected, 0) AS collected, pay.last_paid_date
           FROM purchase_orders po
           LEFT JOIN (
               SELECT purchase_order_id, SUM(amount) AS collected, MAX(paid_date) AS last_paid_date
               FROM purchase_order_payments GROUP BY purchase_order_id
           ) pay ON pay.purchase_order_id = po.id
           WHERE po.id=%s""",
        (po_id,),
    )
    row = cur.fetchone()
    if row is None:
        return None
    po = dict(row)
    po["due_date"] = _po_due_date(po["po_date"], po["terms_days"])
    po["po_date"] = po["po_date"].isoformat() if po["po_date"] else None
    po["last_paid_date"] = po["last_paid_date"].isoformat() if po["last_paid_date"] else None
    po["amount"] = float(po["amount"] or 0)
    po["collected"] = float(po["collected"] or 0)
    po["balance"] = round(po["amount"] - po["collected"], 2)
    cur.execute(
        """SELECT id, paid_date, amount, note, created_by FROM purchase_order_payments
           WHERE purchase_order_id=%s ORDER BY paid_date, id""",
        (po_id,),
    )
    po["payments"] = [
        {
            "id": p["id"],
            "paid_date": p["paid_date"].isoformat(),
            "amount": float(p["amount"]),
            "note": p["note"],
            "created_by": p["created_by"],
        }
        for p in cur.fetchall()
    ]
    return po


@app.route("/api/office/purchase-orders/clients")
@login_required
def api_purchase_order_clients():
    """Every client with at least one PO, and where their balance stands.
    Deliberately independent of print_orders/print_order_items - a PO is
    what was actually invoiced, entered by hand, not the internal
    job-tracking total Cup Printing keeps for the press."""
    cur = get_db().cursor()
    cur.execute(
        """SELECT c.id, c.name, c.logo_filename,
                  COUNT(po.id) AS po_count,
                  COALESCE(SUM(po.amount), 0) AS invoiced,
                  COALESCE(SUM(pay.collected), 0) AS collected
           FROM print_clients c
           JOIN purchase_orders po ON po.client_id = c.id
           LEFT JOIN (
               SELECT purchase_order_id, SUM(amount) AS collected
               FROM purchase_order_payments GROUP BY purchase_order_id
           ) pay ON pay.purchase_order_id = po.id
           GROUP BY c.id
           ORDER BY c.name"""
    )
    clients = []
    for r in cur.fetchall():
        row = dict(r)
        row["invoiced"] = float(row["invoiced"] or 0)
        row["collected"] = float(row["collected"] or 0)
        row["balance"] = round(row["invoiced"] - row["collected"], 2)
        clients.append(row)
    return jsonify({"clients": clients})


@app.route("/api/office/purchase-orders")
@login_required
def api_purchase_orders_list():
    """Every PO, flat, newest first - the "All POs" view (as opposed to
    grouped by client), so a date can be scanned without opening a
    client's drawer."""
    cur = get_db().cursor()
    cur.execute(
        """SELECT po.id, po.client_id, c.name AS client_name, po.po_date, po.amount, po.remarks,
                  po.terms_days,
                  COALESCE(pay.collected, 0) AS collected, pay.last_paid_date
           FROM purchase_orders po
           JOIN print_clients c ON c.id = po.client_id
           LEFT JOIN (
               SELECT purchase_order_id, SUM(amount) AS collected, MAX(paid_date) AS last_paid_date
               FROM purchase_order_payments GROUP BY purchase_order_id
           ) pay ON pay.purchase_order_id = po.id
           ORDER BY po.po_date DESC, po.id DESC"""
    )
    pos = []
    for r in cur.fetchall():
        po = dict(r)
        po["due_date"] = _po_due_date(po["po_date"], po["terms_days"])
        po["po_date"] = po["po_date"].isoformat() if po["po_date"] else None
        po["last_paid_date"] = po["last_paid_date"].isoformat() if po["last_paid_date"] else None
        po["amount"] = float(po["amount"] or 0)
        po["collected"] = float(po["collected"] or 0)
        po["balance"] = round(po["amount"] - po["collected"], 2)
        po["payments"] = []
        pos.append(po)

    by_id = {po["id"]: po for po in pos}
    cur.execute("SELECT purchase_order_id, paid_date, amount FROM purchase_order_payments ORDER BY paid_date, id")
    for p in cur.fetchall():
        if p["purchase_order_id"] in by_id:
            by_id[p["purchase_order_id"]]["payments"].append(
                {"paid_date": p["paid_date"].isoformat(), "amount": float(p["amount"])}
            )
    return jsonify({"pos": pos})


@app.route("/api/office/purchase-orders/clients/<int:client_id>")
@login_required
def api_purchase_order_client(client_id):
    """One client's PO ledger, for the Collections drawer."""
    cur = get_db().cursor()
    cur.execute("SELECT id, name, logo_filename FROM print_clients WHERE id=%s", (client_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such client"}), 404
    client = dict(row)

    cur.execute("SELECT id FROM purchase_orders WHERE client_id=%s ORDER BY po_date DESC, id DESC", (client_id,))
    pos = [_po_row(cur, r["id"]) for r in cur.fetchall()]

    invoiced = round(sum(po["amount"] for po in pos), 2)
    collected = round(sum(po["collected"] for po in pos), 2)
    return jsonify({
        "client": client,
        "pos": pos,
        "totals": {
            "invoiced": invoiced, "collected": collected,
            "balance": round(invoiced - collected, 2),
        },
    })


@app.route("/api/office/purchase-orders", methods=["POST"])
@login_required
def api_purchase_order_create():
    data = request.get_json(force=True)
    client_id = data.get("client_id")
    if not client_id:
        return jsonify({"status": "error", "message": "Pick a client"}), 400
    try:
        amount = float(data.get("amount"))
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Enter an amount"}), 400
    if amount <= 0:
        return jsonify({"status": "error", "message": "Amount must be more than zero"}), 400

    po_date = (data.get("po_date") or "").strip() or date.today().isoformat()
    try:
        date.fromisoformat(po_date)
    except ValueError:
        return jsonify({"status": "error", "message": "That date is not a real date."}), 400

    # blank / "No terms" is a real choice: the PO simply has no due date
    terms_days, bad_terms = _parse_po_terms(data.get("terms_days"))
    if bad_terms:
        return jsonify({"status": "error", "message": "Terms must be No terms, or 15, 30, 45 or 60 days."}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name FROM print_clients WHERE id=%s", (client_id,))
    client = cur.fetchone()
    if client is None:
        return jsonify({"status": "error", "message": "No such client"}), 404

    cur.execute(
        """INSERT INTO purchase_orders (client_id, po_date, amount, terms_days, remarks, created_by)
           VALUES (%s,%s,%s,%s,%s,%s) RETURNING id""",
        (client_id, po_date, amount, terms_days, (data.get("remarks") or "").strip() or None,
         session.get("display_name") or "Unknown"),
    )
    po_id = cur.fetchone()["id"]
    record_audit(cur, "Added a purchase order", client["name"], {"amount": amount, "po_date": po_date, "terms_days": terms_days})
    db.commit()
    return jsonify({"status": "ok", "id": po_id})


PURCHASE_ORDER_FIELDS = ("po_date", "amount", "remarks", "terms_days")


@app.route("/api/office/purchase-orders/<int:po_id>", methods=["POST"])
@login_required
def api_purchase_order_update(po_id):
    data = request.get_json(force=True)
    updates = {}
    for field in PURCHASE_ORDER_FIELDS:
        if field in data:
            updates[field] = data[field]
    if "amount" in updates:
        try:
            updates["amount"] = float(updates["amount"])
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "Enter an amount"}), 400
        if updates["amount"] <= 0:
            return jsonify({"status": "error", "message": "Amount must be more than zero"}), 400
    if "po_date" in updates:
        try:
            date.fromisoformat(updates["po_date"])
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "That date is not a real date."}), 400
    if "remarks" in updates:
        updates["remarks"] = (updates["remarks"] or "").strip() or None
    if "terms_days" in updates:
        updates["terms_days"], bad_terms = _parse_po_terms(updates["terms_days"])
        if bad_terms:
            return jsonify({"status": "error", "message": "Terms must be No terms, or 15, 30, 45 or 60 days."}), 400
    if not updates:
        return jsonify({"status": "ok"})

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM purchase_orders WHERE id=%s", (po_id,))
    if cur.fetchone() is None:
        return jsonify({"status": "error", "message": "No such purchase order"}), 404
    sets = ", ".join(f"{f}=%s" for f in updates)
    cur.execute(f"UPDATE purchase_orders SET {sets} WHERE id=%s", (*updates.values(), po_id))
    record_audit(cur, "Updated a purchase order", str(po_id), updates)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/office/purchase-orders/<int:po_id>", methods=["DELETE"])
@login_required
def api_purchase_order_delete(po_id):
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT po.amount, c.name AS client_name
           FROM purchase_orders po JOIN print_clients c ON c.id = po.client_id
           WHERE po.id=%s""",
        (po_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such purchase order"}), 404
    cur.execute("DELETE FROM purchase_orders WHERE id=%s", (po_id,))  # cascades its payments
    record_audit(cur, "Deleted a purchase order", row["client_name"], {"amount": float(row["amount"])})
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/office/purchase-orders/<int:po_id>/payments", methods=["POST"])
@login_required
def api_purchase_order_payment_create(po_id):
    data = request.get_json(force=True)
    try:
        amount = float(data.get("amount"))
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Enter an amount"}), 400
    if amount <= 0:
        return jsonify({"status": "error", "message": "Amount must be more than zero"}), 400

    paid_date = (data.get("paid_date") or "").strip() or date.today().isoformat()
    try:
        date.fromisoformat(paid_date)
    except ValueError:
        return jsonify({"status": "error", "message": "That date is not a real date."}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT po.id, c.name AS client_name FROM purchase_orders po
           JOIN print_clients c ON c.id = po.client_id WHERE po.id=%s""",
        (po_id,),
    )
    po = cur.fetchone()
    if po is None:
        return jsonify({"status": "error", "message": "No such purchase order"}), 404

    cur.execute(
        """INSERT INTO purchase_order_payments (purchase_order_id, paid_date, amount, note, created_by)
           VALUES (%s,%s,%s,%s,%s) RETURNING id""",
        (po_id, paid_date, amount, (data.get("note") or "").strip() or None,
         session.get("display_name") or "Unknown"),
    )
    payment_id = cur.fetchone()["id"]
    record_audit(cur, "Logged a PO payment", po["client_name"], {"amount": amount, "paid_date": paid_date})
    db.commit()
    return jsonify({"status": "ok", "id": payment_id})


@app.route("/api/office/purchase-order-payments/<int:payment_id>", methods=["POST"])
@login_required
def api_purchase_order_payment_update(payment_id):
    """Correct a payment that was keyed in wrong: its amount, date or note."""
    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT p.amount, p.paid_date, p.note, c.name AS client_name
           FROM purchase_order_payments p
           JOIN purchase_orders po ON po.id = p.purchase_order_id
           JOIN print_clients c ON c.id = po.client_id
           WHERE p.id=%s""",
        (payment_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such payment"}), 404

    updates = {}
    if "amount" in data:
        try:
            amount = round(float(data["amount"]), 2)
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "Enter an amount"}), 400
        if amount <= 0:
            return jsonify({"status": "error", "message": "Amount must be more than zero"}), 400
        updates["amount"] = amount
    if "paid_date" in data:
        paid_date = (data["paid_date"] or "").strip()
        try:
            date.fromisoformat(paid_date)
        except ValueError:
            return jsonify({"status": "error", "message": "That date is not a real date."}), 400
        updates["paid_date"] = paid_date
    if "note" in data:
        updates["note"] = (data["note"] or "").strip() or None
    if not updates:
        return jsonify({"status": "ok"})

    old = {"amount": float(row["amount"]), "paid_date": row["paid_date"].isoformat(), "note": row["note"]}
    changes = {k: {"from": old[k], "to": v} for k, v in updates.items() if old[k] != v}
    if changes:
        sets = ", ".join(f"{f}=%s" for f in updates)
        cur.execute(f"UPDATE purchase_order_payments SET {sets} WHERE id=%s", (*updates.values(), payment_id))
        record_audit(cur, "Edited a PO payment", row["client_name"], changes)
        db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/office/purchase-order-payments/<int:payment_id>", methods=["DELETE"])
@login_required
def api_purchase_order_payment_delete(payment_id):
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT p.amount, p.paid_date, c.name AS client_name
           FROM purchase_order_payments p
           JOIN purchase_orders po ON po.id = p.purchase_order_id
           JOIN print_clients c ON c.id = po.client_id
           WHERE p.id=%s""",
        (payment_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such payment"}), 404
    cur.execute("DELETE FROM purchase_order_payments WHERE id=%s", (payment_id,))
    record_audit(cur, "Removed a PO payment", row["client_name"],
                 {"amount": float(row["amount"]), "paid_date": row["paid_date"].isoformat()})
    db.commit()
    return jsonify({"status": "ok"})


OFFICE_EXPENSE_REQUIRED = {"item": "Item", "category": "Category", "paid_by": "Paid by"}
OFFICE_EXPENSE_FIELDS = ("expense_date", "item", "category", "description", "amount", "paid_by", "note", "expense_type")
EXPENSE_TYPES = ("operating", "capital")


@app.route("/api/office/expenses")
@login_required
def api_office_expenses():
    month = request.args.get("month")  # YYYY-MM
    cur = get_db().cursor()
    if month:
        cur.execute(
            """SELECT * FROM office_expenses WHERE to_char(expense_date, 'YYYY-MM')=%s
               ORDER BY expense_date DESC, id DESC""",
            (month,),
        )
    else:
        cur.execute("SELECT * FROM office_expenses ORDER BY expense_date DESC, id DESC")
    expenses = []
    for r in cur.fetchall():
        e = dict(r)
        e["expense_date"] = e["expense_date"].isoformat() if e["expense_date"] else None
        e["amount"] = float(e["amount"] or 0)
        e["created_at"] = e["created_at"].isoformat() if e["created_at"] else None
        expenses.append(e)
    return jsonify({"expenses": expenses})


@app.route("/api/office/expenses", methods=["POST"])
@login_required
def api_office_expense_create():
    data = request.get_json(force=True)
    try:
        amount = float(data.get("amount"))
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Enter an amount"}), 400
    if amount <= 0:
        return jsonify({"status": "error", "message": "Amount must be more than zero"}), 400
    expense_date = (data.get("expense_date") or "").strip() or date.today().isoformat()
    try:
        date.fromisoformat(expense_date)
    except ValueError:
        return jsonify({"status": "error", "message": "That date is not a real date."}), 400
    for field, label in OFFICE_EXPENSE_REQUIRED.items():
        if not (data.get(field) or "").strip():
            return jsonify({"status": "error", "message": f"{label} is required."}), 400
    expense_type = (data.get("expense_type") or "operating").strip()
    if expense_type not in EXPENSE_TYPES:
        return jsonify({"status": "error", "message": "Type must be operating or capital."}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute(
        """INSERT INTO office_expenses
             (expense_date, item, category, description, amount, paid_by, note, expense_type, created_by)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
        (
            expense_date,
            data["item"].strip(),
            (data.get("category") or "").strip() or None,
            (data.get("description") or "").strip() or None,
            amount,
            (data.get("paid_by") or "").strip() or None,
            (data.get("note") or "").strip() or None,
            expense_type,
            session.get("display_name") or "Unknown",
        ),
    )
    expense_id = cur.fetchone()["id"]
    record_audit(cur, "Added an expense", data["item"].strip(), {"amount": amount})
    db.commit()
    return jsonify({"status": "ok", "id": expense_id})


@app.route("/api/office/expenses/<int:expense_id>", methods=["POST"])
@login_required
def api_office_expense_update(expense_id):
    data = request.get_json(force=True)
    updates = {}
    for field in OFFICE_EXPENSE_FIELDS:
        if field in data:
            updates[field] = data[field]
    if "amount" in updates:
        try:
            updates["amount"] = float(updates["amount"])
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "Enter an amount"}), 400
        if updates["amount"] <= 0:
            return jsonify({"status": "error", "message": "Amount must be more than zero"}), 400
    if "expense_date" in updates:
        try:
            date.fromisoformat(updates["expense_date"])
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "That date is not a real date."}), 400
    for field in ("item", "category", "description", "paid_by", "note"):
        if field in updates:
            updates[field] = (updates[field] or "").strip() or None
    for field, label in OFFICE_EXPENSE_REQUIRED.items():
        if field in updates and not updates[field]:
            return jsonify({"status": "error", "message": f"{label} is required."}), 400
    if "expense_type" in updates and updates["expense_type"] not in EXPENSE_TYPES:
        return jsonify({"status": "error", "message": "Type must be operating or capital."}), 400
    if not updates:
        return jsonify({"status": "ok"})

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM office_expenses WHERE id=%s", (expense_id,))
    if cur.fetchone() is None:
        return jsonify({"status": "error", "message": "No such expense"}), 404
    sets = ", ".join(f"{f}=%s" for f in updates)
    cur.execute(f"UPDATE office_expenses SET {sets} WHERE id=%s", (*updates.values(), expense_id))
    record_audit(cur, "Updated an expense", str(expense_id), updates)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/office/expenses/<int:expense_id>", methods=["DELETE"])
@superuser_required
def api_office_expense_delete(expense_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT item, description FROM office_expenses WHERE id=%s", (expense_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such expense"}), 404
    cur.execute("DELETE FROM office_expenses WHERE id=%s", (expense_id,))
    record_audit(cur, "Deleted an expense", row["item"] or row["description"] or str(expense_id))
    db.commit()
    return jsonify({"status": "ok"})


OFFICE_INVENTORY_FIELDS = ("name", "unit", "low_stock_at", "note")


@app.route("/api/office/inventory")
@login_required
def api_office_inventory():
    cur = get_db().cursor()
    cur.execute("SELECT * FROM office_inventory_items ORDER BY name")
    items = []
    for r in cur.fetchall():
        i = dict(r)
        i["quantity"] = float(i["quantity"] or 0)
        i["low_stock_at"] = float(i["low_stock_at"]) if i["low_stock_at"] is not None else None
        i["updated_at"] = i["updated_at"].isoformat() if i["updated_at"] else None
        items.append(i)
    return jsonify({"items": items})


@app.route("/api/office/discounts")
@login_required
def api_office_discounts():
    """Every client's special prices in one list - the same rows the client
    drawer edits (print_client_discounts), just not scoped to one client."""
    cur = get_db().cursor()
    cur.execute(
        """SELECT d.id, d.client_id, c.name AS client_name, d.item, d.discount,
                  d.product_id, d.includes_lid, d.lid_product_id
           FROM print_client_discounts d
           JOIN print_clients c ON c.id = d.client_id
           ORDER BY LOWER(c.name), d.id"""
    )
    return jsonify({"discounts": [dict(r) for r in cur.fetchall()]})


@app.route("/api/office/inventory", methods=["POST"])
@login_required
def api_office_inventory_create():
    data = request.get_json(force=True)
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"status": "error", "message": "Enter an item name"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM office_inventory_items WHERE LOWER(name)=LOWER(%s)", (name,))
    if cur.fetchone():
        return jsonify({"status": "error", "message": f"{name} is already on the list"}), 400

    try:
        quantity = float(data.get("quantity") or 0)
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Enter a starting quantity"}), 400
    try:
        low_stock_at = float(data["low_stock_at"]) if data.get("low_stock_at") not in (None, "") else None
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Enter a valid low-stock threshold"}), 400

    cur.execute(
        """INSERT INTO office_inventory_items (name, unit, quantity, low_stock_at, note)
           VALUES (%s,%s,%s,%s,%s) RETURNING id""",
        (name, (data.get("unit") or "").strip() or None, quantity, low_stock_at,
         (data.get("note") or "").strip() or None),
    )
    item_id = cur.fetchone()["id"]
    record_audit(cur, "Added an inventory item", name, {"quantity": quantity})
    db.commit()
    return jsonify({"status": "ok", "id": item_id})


@app.route("/api/office/inventory/<int:item_id>", methods=["POST"])
@login_required
def api_office_inventory_update(item_id):
    data = request.get_json(force=True)
    updates = {}
    for field in OFFICE_INVENTORY_FIELDS:
        if field in data:
            updates[field] = data[field]
    if "name" in updates:
        updates["name"] = (updates["name"] or "").strip()
        if not updates["name"]:
            return jsonify({"status": "error", "message": "Enter an item name"}), 400
    for f in ("unit", "note"):
        if f in updates:
            updates[f] = (updates[f] or "").strip() or None
    if "low_stock_at" in updates:
        try:
            updates["low_stock_at"] = (
                float(updates["low_stock_at"]) if updates["low_stock_at"] not in (None, "") else None
            )
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "Enter a valid low-stock threshold"}), 400
    if not updates:
        return jsonify({"status": "ok"})

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM office_inventory_items WHERE id=%s", (item_id,))
    if cur.fetchone() is None:
        return jsonify({"status": "error", "message": "No such item"}), 404
    sets = ", ".join(f"{f}=%s" for f in updates)
    cur.execute(
        f"UPDATE office_inventory_items SET {sets}, updated_at=NOW() WHERE id=%s",
        (*updates.values(), item_id),
    )
    record_audit(cur, "Updated an inventory item", updates.get("name", str(item_id)), updates)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/office/inventory/<int:item_id>/adjust", methods=["POST"])
@login_required
def api_office_inventory_adjust(item_id):
    data = request.get_json(force=True)
    try:
        delta = float(data.get("delta"))
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Enter an amount to adjust by"}), 400
    if delta == 0:
        return jsonify({"status": "error", "message": "That adjustment is zero"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name, quantity FROM office_inventory_items WHERE id=%s", (item_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such item"}), 404
    new_quantity = float(row["quantity"] or 0) + delta
    if new_quantity < 0:
        return jsonify({"status": "error", "message": "That would take the count below zero"}), 400

    cur.execute(
        "UPDATE office_inventory_items SET quantity=%s, updated_at=NOW() WHERE id=%s",
        (new_quantity, item_id),
    )
    cur.execute(
        """INSERT INTO office_inventory_adjustments (item_id, delta, reason, created_by)
           VALUES (%s,%s,%s,%s)""",
        (item_id, delta, (data.get("reason") or "").strip() or None, session.get("display_name") or "Unknown"),
    )
    record_audit(cur, "Adjusted inventory", row["name"], {"delta": delta, "new_quantity": new_quantity})
    db.commit()
    return jsonify({"status": "ok", "quantity": new_quantity})


@app.route("/api/office/inventory/<int:item_id>", methods=["DELETE"])
@login_required
def api_office_inventory_delete(item_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name FROM office_inventory_items WHERE id=%s", (item_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such item"}), 404
    cur.execute("DELETE FROM office_inventory_items WHERE id=%s", (item_id,))
    record_audit(cur, "Deleted an inventory item", row["name"])
    db.commit()
    return jsonify({"status": "ok"})


ALLOWED_NOTE_ATTACHMENT_EXTENSIONS = ALLOWED_PHOTO_EXTENSIONS | {"pdf", "doc", "docx", "xls", "xlsx", "txt"}


@app.route("/api/office/notes")
@login_required
def api_office_notes():
    cur = get_db().cursor()
    cur.execute("SELECT * FROM office_notes ORDER BY updated_at DESC")
    notes = []
    for r in cur.fetchall():
        n = dict(r)
        n["created_at"] = n["created_at"].isoformat() if n["created_at"] else None
        n["updated_at"] = n["updated_at"].isoformat() if n["updated_at"] else None
        notes.append(n)
    return jsonify({"notes": notes})


@app.route("/api/office/notes", methods=["POST"])
@login_required
def api_office_note_create():
    data = request.get_json(force=True)
    title = (data.get("title") or "").strip()
    if not title:
        return jsonify({"status": "error", "message": "Enter a title"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute(
        """INSERT INTO office_notes (title, body, created_by)
           VALUES (%s,%s,%s) RETURNING id""",
        (title, (data.get("body") or "").strip() or None, session.get("display_name") or "Unknown"),
    )
    note_id = cur.fetchone()["id"]
    record_audit(cur, "Added a note", title)
    db.commit()
    return jsonify({"status": "ok", "id": note_id})


@app.route("/api/office/notes/<int:note_id>", methods=["POST"])
@login_required
def api_office_note_update(note_id):
    data = request.get_json(force=True)
    updates = {}
    if "title" in data:
        title = (data["title"] or "").strip()
        if not title:
            return jsonify({"status": "error", "message": "Enter a title"}), 400
        updates["title"] = title
    if "body" in data:
        updates["body"] = (data["body"] or "").strip() or None
    if not updates:
        return jsonify({"status": "ok"})

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM office_notes WHERE id=%s", (note_id,))
    if cur.fetchone() is None:
        return jsonify({"status": "error", "message": "No such note"}), 404
    sets = ", ".join(f"{f}=%s" for f in updates)
    cur.execute(
        f"UPDATE office_notes SET {sets}, updated_at=NOW() WHERE id=%s",
        (*updates.values(), note_id),
    )
    record_audit(cur, "Updated a note", updates.get("title", str(note_id)))
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/office/notes/<int:note_id>", methods=["DELETE"])
@login_required
def api_office_note_delete(note_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT title, attachment_filename FROM office_notes WHERE id=%s", (note_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such note"}), 404
    if row["attachment_filename"]:
        path = os.path.join(UPLOAD_DIR, row["attachment_filename"])
        if os.path.exists(path):
            os.remove(path)
    cur.execute("DELETE FROM office_notes WHERE id=%s", (note_id,))
    record_audit(cur, "Deleted a note", row["title"])
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/office/notes/<int:note_id>/attachment", methods=["POST"])
@login_required
def api_office_note_attachment(note_id):
    file = request.files.get("file")
    if not file or not file.filename:
        return jsonify({"status": "error", "message": "No file uploaded"}), 400
    ext = file.filename.rsplit(".", 1)[-1].lower() if "." in file.filename else ""
    if ext not in ALLOWED_NOTE_ATTACHMENT_EXTENSIONS:
        return jsonify({"status": "error", "message": "That file type isn't allowed"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT title, attachment_filename FROM office_notes WHERE id=%s", (note_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such note"}), 404

    filename = f"note-{note_id}.{ext}"
    if row["attachment_filename"] and row["attachment_filename"] != filename:
        old = os.path.join(UPLOAD_DIR, row["attachment_filename"])
        if os.path.exists(old):
            os.remove(old)
    file.save(os.path.join(UPLOAD_DIR, filename))
    cur.execute(
        "UPDATE office_notes SET attachment_filename=%s, updated_at=NOW() WHERE id=%s",
        (filename, note_id),
    )
    record_audit(cur, "Attached a file", row["title"], {"file": filename})
    db.commit()
    return jsonify({"status": "ok", "attachment_filename": filename})


@app.route("/api/office/notes/<int:note_id>/attachment", methods=["DELETE"])
@login_required
def api_office_note_attachment_delete(note_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT title, attachment_filename FROM office_notes WHERE id=%s", (note_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such note"}), 404
    if row["attachment_filename"]:
        path = os.path.join(UPLOAD_DIR, row["attachment_filename"])
        if os.path.exists(path):
            os.remove(path)
    cur.execute(
        "UPDATE office_notes SET attachment_filename=NULL, updated_at=NOW() WHERE id=%s",
        (note_id,),
    )
    record_audit(cur, "Removed an attachment", row["title"])
    db.commit()
    return jsonify({"status": "ok"})


# ---------------------------------------------------------------------------
# Operations app - the owners' books: daily sales, monthly operating costs,
# supplier purchase orders and the roll-up reports built from them. Visible
# to the superuser and co-owners only (is_owner); co-owners can read but
# never write, so every GET is owner_required and every write is
# superuser_required. Routes live under /api/ops/.
# ---------------------------------------------------------------------------

OPS_SALES_NUMBERS = ("sales", "gross_profit", "cash", "gcash", "bank", "po", "own_use")
OPS_OPEX_FIELDS = (
    "rent", "salary", "electric", "water", "internet", "rent_tax_bookkeeper", "govt_contribution", "misc",
)
OPS_METER_FIELDS = ("meter_before", "meter_after", "rate")
_OPS_OPEX_TOTAL_SQL = " + ".join(f"COALESCE({f}, 0)" for f in OPS_OPEX_FIELDS)


def _ops_num(value, label, blank_ok=False):
    if value is None or (isinstance(value, str) and not value.strip()):
        if blank_ok:
            return None
        raise ValueError(f"{label} needs a number.")
    try:
        return round(float(value), 2)
    except (TypeError, ValueError):
        raise ValueError(f"{label} needs a number.")


def _ops_date(value, label, blank_ok=False):
    value = (value or "").strip() if isinstance(value, str) or value is None else str(value)
    if not value:
        if blank_ok:
            return None
        raise ValueError(f"{label} needs a date.")
    try:
        date.fromisoformat(value)
    except ValueError:
        raise ValueError(f"{label} is not a real date.")
    return value


def _ops_error(exc, status=400):
    return jsonify({"status": "error", "message": str(exc)}), status


def _ops_years_and_year(data_years):
    """The years a page offers, and the one it opens on. Years with data are
    always there; so is the current year even before its first entry, and
    from December the coming year too, so the new year is ready to fill in
    the moment the old one ends. It opens on the current year unless ?year=
    asks for another."""
    today = date.today()
    years = set(data_years) | {today.year}
    if today.month == 12:
        years.add(today.year + 1)
    try:
        year = int(request.args.get("year"))
    except (TypeError, ValueError):
        year = today.year
    years.add(year)
    return sorted(years, reverse=True), year


def _ops_money_row(row, keys):
    out = dict(row)
    for k in keys:
        if k in out and out[k] is not None:
            out[k] = float(out[k])
    return out


@app.route("/api/ops/sales")
@owner_required
def api_ops_sales():
    cur = get_db().cursor()
    cur.execute(
        """SELECT DISTINCT y FROM (
               SELECT EXTRACT(YEAR FROM sale_date)::int AS y FROM ops_sales_days
               UNION SELECT year AS y FROM ops_monthly_opex) t
           ORDER BY y DESC"""
    )
    years, year = _ops_years_and_year([r["y"] for r in cur.fetchall()])

    cur.execute(
        """SELECT id, sale_date, sales, gross_profit, cash, gcash, bank, po, own_use, collected_date, note
           FROM ops_sales_days WHERE EXTRACT(YEAR FROM sale_date) = %s
           ORDER BY sale_date""",
        (year,),
    )
    days = []
    for r in cur.fetchall():
        d = _ops_money_row(r, OPS_SALES_NUMBERS)
        d["sale_date"] = d["sale_date"].isoformat()
        d["collected_date"] = d["collected_date"].isoformat() if d["collected_date"] else None
        days.append(d)

    cur.execute(
        f"SELECT month, ({_OPS_OPEX_TOTAL_SQL}) AS total FROM ops_monthly_opex WHERE year = %s",
        (year,),
    )
    opex = {r["month"]: float(r["total"] or 0) for r in cur.fetchall()}
    return jsonify({"year": year, "years": years, "days": days, "opex": opex})


@app.route("/api/ops/sales", methods=["POST"])
@superuser_required
def api_ops_sales_create():
    data = request.get_json(force=True)
    values = {}
    try:
        sale_date = _ops_date(data.get("sale_date"), "Date")
        # the page lists every day of the month up front, so the first thing
        # typed into an empty day creates it with that value already in
        for f in OPS_SALES_NUMBERS:
            if f in data:
                values[f] = _ops_num(data[f], f.replace("_", " ").capitalize(), blank_ok=True) or 0
        if "collected_date" in data:
            values["collected_date"] = _ops_date(data["collected_date"], "Collected date", blank_ok=True)
    except ValueError as exc:
        return _ops_error(exc)
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT 1 FROM ops_sales_days WHERE sale_date=%s", (sale_date,))
    if cur.fetchone():
        return _ops_error("That day already has an entry.")
    columns = ", ".join(["sale_date", *values])
    placeholders = ", ".join(["%s"] * (1 + len(values)))
    cur.execute(
        f"INSERT INTO ops_sales_days ({columns}) VALUES ({placeholders}) RETURNING id",
        (sale_date, *values.values()),
    )
    new_id = cur.fetchone()["id"]
    record_audit(cur, "Added a sales day", sale_date)
    db.commit()
    return jsonify({"status": "ok", "id": new_id})


@app.route("/api/ops/sales/bulk", methods=["POST"])
@superuser_required
def api_ops_sales_bulk():
    """Load many days at once (the spreadsheet import). A day that already
    has an entry is left exactly as it is, never overwritten, so running
    the same load twice is harmless."""
    data = request.get_json(force=True)
    days = data.get("days") or []
    if not isinstance(days, list) or not days:
        return _ops_error("Nothing to import.")
    parsed = []
    try:
        for i, d in enumerate(days, 1):
            row = {"sale_date": _ops_date(d.get("sale_date"), f"Row {i} date")}
            for f in OPS_SALES_NUMBERS:
                row[f] = _ops_num(d.get(f), f"Row {i} {f}", blank_ok=True) or 0
            row["collected_date"] = _ops_date(d.get("collected_date"), f"Row {i} collected date", blank_ok=True)
            row["note"] = (d.get("note") or "").strip() or None
            parsed.append(row)
    except ValueError as exc:
        return _ops_error(exc)

    db = get_db()
    cur = db.cursor()
    created = skipped = 0
    for r in parsed:
        cur.execute(
            """INSERT INTO ops_sales_days
                 (sale_date, sales, gross_profit, cash, gcash, bank, po, own_use, collected_date, note)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
               ON CONFLICT (sale_date) DO NOTHING""",
            (r["sale_date"], r["sales"], r["gross_profit"], r["cash"], r["gcash"], r["bank"], r["po"], r["own_use"],
             r["collected_date"], r["note"]),
        )
        if cur.rowcount:
            created += 1
        else:
            skipped += 1
    record_audit(
        cur, "Imported sales days", f"{parsed[0]['sale_date']} to {parsed[-1]['sale_date']}",
        {"created": created, "skipped": skipped},
    )
    db.commit()
    return jsonify({"status": "ok", "created": created, "skipped": skipped})


_STOREHUB_DAY_FORMATS = ("%Y-%m-%d", "%m/%d/%Y", "%Y/%m/%d")


def _storehub_parse_daily_summary(rows):
    """StoreHub's "Sales over time" export: one row per day with the day's
    totals, no receipts. It carries the day's Sales (net of returns) and its
    Gross Profit, but nothing about how it was paid or what was own use, so
    those days come back flagged `summary` and the importer leaves the payment
    columns alone."""
    header = [h.strip() for h in rows[0]]
    idx = {h: i for i, h in enumerate(header)}
    sales_col = "Net Sales (PHP)" if "Net Sales (PHP)" in idx else "Total Sales (PHP)"

    def num(r, name):
        i = idx.get(name)
        v = r[i].strip().replace(",", "") if i is not None and i < len(r) else ""
        try:
            return float(v) if v else 0.0
        except ValueError:
            return 0.0

    out = []
    seen = set()
    for r in rows[1:]:
        if not r or not r[0].strip():
            continue
        text = r[0].strip()
        day = None
        for fmt in _STOREHUB_DAY_FORMATS:
            try:
                day = datetime.strptime(text, fmt).date().isoformat()
                break
            except ValueError:
                continue
        if day is None:
            raise ValueError(f"Couldn't read the date '{text}'.")
        if day in seen:
            raise ValueError(f"{day} is in the file twice.")
        seen.add(day)
        out.append({
            "date": day,
            "summary": True,
            "receipts": int(num(r, "Total Transactions")),
            "sales": round(num(r, sales_col), 2),
            "gross_profit": round(num(r, "Gross Profit (PHP)"), 2),
            "discounts": round(num(r, "Total Discount (PHP)"), 2),
            "cash": None, "gcash": None, "bank": None, "po": None, "own_use": None,
        })
    return sorted(out, key=lambda d: d["date"])


def _storehub_parse(text):
    """One StoreHub "Transactions" export -> one figure set per day.
    (A "Sales over time" export is read too - see _storehub_parse_daily_summary.)

    Sales is the receipt Total (already net of discounts), own-use receipts
    (MPD Usage) included - that is how the books have always counted it.
    Own use is also reported on its own, since nobody pays for it. Cancelled
    receipts are left out. Payments go to the matching column: Cash, GCash, BPI as Bank, P.O. as
    PO; a card or cheque counts as Bank, since that is where it lands."""
    rows = list(csv.reader(io.StringIO(text)))
    header = rows[0] if rows else []
    if "Date / Time" in [h.strip() for h in header] and (
        "Total Sales (PHP)" in header or "Net Sales (PHP)" in header
    ):
        return _storehub_parse_daily_summary(rows)
    if "Time" not in header or "Total" not in header or "Is_Cancelled" not in header:
        raise ValueError("That doesn't look like a StoreHub export (a Transactions or a Sales over time file).")
    idx = {}
    for i, h in enumerate(header):  # "Employee" appears twice - the first one is the cashier
        idx.setdefault(h, i)

    def num(r, name):
        i = idx.get(name)
        v = r[i].strip() if i is not None and i < len(r) else ""
        try:
            return float(v) if v else 0.0
        except ValueError:
            return 0.0

    days = {}
    for r in rows[1:]:
        if not r or not r[idx["Time"]].strip():
            continue
        day = _storehub_time(r[idx["Time"]]).date().isoformat()
        d = days.setdefault(
            day,
            {"date": day, "receipts": 0, "sales": 0.0, "cash": 0.0, "gcash": 0.0, "bank": 0.0, "po": 0.0,
             "card_cheque": 0.0, "discounts": 0.0, "own_use": 0.0, "own_use_receipts": 0, "cancelled": 0, "cancelled_amount": 0.0},
        )
        total = num(r, "Total")
        if r[idx["Is_Cancelled"]].strip() == "True":
            d["cancelled"] += 1
            d["cancelled_amount"] += total
            continue
        if num(r, "MPD Usage") or num(r, "Usage (Deleted)"):
            d["own_use"] += total
            d["own_use_receipts"] += 1
        d["receipts"] += 1
        d["sales"] += total
        d["discounts"] += num(r, "Discount")
        d["cash"] += num(r, "Cash")
        d["gcash"] += num(r, "GCash")
        d["bank"] += num(r, "BPI")
        d["po"] += num(r, "P.O.")
        d["card_cheque"] += num(r, "Credit Card") + num(r, "Debit Card") + num(r, "Check")
    out = []
    for day in sorted(days):
        d = days[day]
        d["bank"] += d["card_cheque"]
        out.append({k: (round(v, 2) if isinstance(v, float) else v) for k, v in d.items()})
    return out


@app.route("/api/ops/sales/storehub", methods=["POST"])
@superuser_required
def api_ops_sales_storehub():
    """Fill Monthly Sales from a StoreHub export. Without apply=1 it only
    reports what would change. A day already in the table has its Sales,
    payment split and Own Use replaced by the POS figures; its Gross Profit, collected
    date and note are never touched (the export carries no cost data)."""
    upload = request.files.get("file")
    if upload is None:
        return _ops_error("Choose the StoreHub CSV first.")
    try:
        text = upload.read().decode("utf-8-sig")
        parsed = _storehub_parse(text)
    except (UnicodeDecodeError, ValueError) as exc:
        return _ops_error(exc)
    if not parsed:
        return _ops_error("There are no transactions in that file.")
    apply = request.form.get("apply") == "1"

    db = get_db()
    cur = db.cursor()
    changed = 0
    for d in parsed:
        cur.execute(
            "SELECT id, sales, cash, gcash, bank, po, own_use, gross_profit FROM ops_sales_days WHERE sale_date=%s",
            (d["date"],),
        )
        row = cur.fetchone()
        if d.get("summary"):
            # a daily-totals file: Sales, plus Gross Profit where the day has none yet.
            # Cash, GCash, Bank, PO and Own Use are not in it, so they are never touched.
            gp = d["gross_profit"]
            fills_gp = bool(gp) and (row is None or not float(row["gross_profit"] or 0))
            d["fills_gp"] = fills_gp
            if row is None:
                d["status"] = "new"
            else:
                d["was"] = {k: float(row[k]) for k in ("sales", "cash", "gcash", "bank", "po", "own_use")}
                same = abs(float(row["sales"]) - d["sales"]) < 0.005 and not fills_gp
                d["status"] = "same" if same else "update"
            if apply and d["status"] != "same":
                if row is None:
                    cur.execute(
                        "INSERT INTO ops_sales_days (sale_date, sales, gross_profit) VALUES (%s,%s,%s)",
                        (d["date"], d["sales"], gp),
                    )
                else:
                    cur.execute(
                        "UPDATE ops_sales_days SET sales=%s, gross_profit=CASE WHEN %s THEN %s ELSE gross_profit END, "
                        "updated_at=NOW() WHERE id=%s",
                        (d["sales"], fills_gp, gp, row["id"]),
                    )
                changed += 1
            continue
        new_vals = (d["sales"], d["cash"], d["gcash"], d["bank"], d["po"], d["own_use"])
        if row is None:
            d["status"] = "new"
        else:
            old_vals = tuple(float(row[k]) for k in ("sales", "cash", "gcash", "bank", "po", "own_use"))
            d["was"] = {"sales": old_vals[0], "cash": old_vals[1], "gcash": old_vals[2], "bank": old_vals[3], "po": old_vals[4], "own_use": old_vals[5]}
            d["status"] = "same" if all(abs(a - b) < 0.005 for a, b in zip(old_vals, new_vals)) else "update"
        if apply and d["status"] != "same":
            if row is None:
                cur.execute(
                    "INSERT INTO ops_sales_days (sale_date, sales, cash, gcash, bank, po, own_use) VALUES (%s,%s,%s,%s,%s,%s,%s)",
                    (d["date"], *new_vals),
                )
            else:
                cur.execute(
                    "UPDATE ops_sales_days SET sales=%s, cash=%s, gcash=%s, bank=%s, po=%s, own_use=%s, updated_at=NOW() WHERE id=%s",
                    (*new_vals, row["id"]),
                )
            changed += 1

    # The same file also says who each receipt was for, so it is filed under
    # the clients too. Only clients that already exist: this import has no
    # way to ask which new names should become clients - that is what the
    # Clients tab's own import is for.
    clients_part = None
    try:
        receipts = _storehub_receipts(text)["receipts"]
        if receipts:
            clients_part = _import_client_receipts(cur, receipts, apply)
    except ValueError:
        pass  # an export without receipt numbers: sales still import

    if apply:
        record_audit(
            cur, "Imported StoreHub sales", f"{parsed[0]['date']} to {parsed[-1]['date']}",
            {"days": len(parsed), "changed": changed,
             "client_receipts": clients_part["stored"] if clients_part else 0},
        )
        db.commit()
    if clients_part:
        clients_part = {
            "stored": clients_part["stored"],
            "counts": clients_part["counts"],
            "clients": len(clients_part["matched"]),
            "skipped_customers": len(clients_part["unmatched"]),
            "skipped_receipts": sum(u["receipts"] for u in clients_part["unmatched"]),
        }
    return jsonify({"status": "ok", "applied": apply, "changed": changed, "days": parsed, "clients": clients_part})


@app.route("/api/ops/sales/<int:day_id>", methods=["POST"])
@superuser_required
def api_ops_sales_update(day_id):
    data = request.get_json(force=True)
    updates = {}
    try:
        for f in OPS_SALES_NUMBERS:
            if f in data:
                updates[f] = _ops_num(data[f], f.replace("_", " ").capitalize(), blank_ok=True) or 0
        if "collected_date" in data:
            updates["collected_date"] = _ops_date(data["collected_date"], "Collected date", blank_ok=True)
        if "sale_date" in data:
            updates["sale_date"] = _ops_date(data["sale_date"], "Date")
        if "note" in data:
            updates["note"] = (data["note"] or "").strip() or None
    except ValueError as exc:
        return _ops_error(exc)
    if not updates:
        return jsonify({"status": "ok"})
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT sale_date FROM ops_sales_days WHERE id=%s", (day_id,))
    row = cur.fetchone()
    if row is None:
        return _ops_error("No such day.", 404)
    if "sale_date" in updates:
        cur.execute("SELECT 1 FROM ops_sales_days WHERE sale_date=%s AND id<>%s", (updates["sale_date"], day_id))
        if cur.fetchone():
            return _ops_error("That day already has an entry.")
    sets = ", ".join(f"{f}=%s" for f in updates)
    cur.execute(
        f"UPDATE ops_sales_days SET {sets}, updated_at=NOW() WHERE id=%s", (*updates.values(), day_id)
    )
    record_audit(cur, "Updated a sales day", row["sale_date"].isoformat(), updates)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/ops/sales/<int:day_id>", methods=["DELETE"])
@superuser_required
def api_ops_sales_delete(day_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT sale_date FROM ops_sales_days WHERE id=%s", (day_id,))
    row = cur.fetchone()
    if row is None:
        return _ops_error("No such day.", 404)
    cur.execute("DELETE FROM ops_sales_days WHERE id=%s", (day_id,))
    record_audit(cur, "Deleted a sales day", row["sale_date"].isoformat())
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/ops/monthly-opex")
@owner_required
def api_ops_monthly_opex():
    cur = get_db().cursor()
    cur.execute(
        """SELECT DISTINCT y FROM (
               SELECT year AS y FROM ops_monthly_opex
               UNION SELECT EXTRACT(YEAR FROM sale_date)::int FROM ops_sales_days) t
           ORDER BY y DESC"""
    )
    years, year = _ops_years_and_year([r["y"] for r in cur.fetchall()])

    months = {m: {"month": m} for m in range(1, 13)}
    cur.execute("SELECT * FROM ops_monthly_opex WHERE year=%s", (year,))
    for r in cur.fetchall():
        months[r["month"]].update(_ops_money_row(r, OPS_OPEX_FIELDS))
    cur.execute("SELECT * FROM ops_electric_readings WHERE year=%s", (year,))
    for r in cur.fetchall():
        months[r["month"]].update(_ops_money_row(r, OPS_METER_FIELDS))
    # January has no month before it on this page, so it starts from where
    # last December's meter ended
    cur.execute("SELECT meter_after FROM ops_electric_readings WHERE year=%s AND month=12", (year - 1,))
    prev = cur.fetchone()
    carry_after = float(prev["meter_after"]) if prev and prev["meter_after"] is not None else None
    return jsonify({"year": year, "years": years, "months": list(months.values()), "carry_after": carry_after})


@app.route("/api/ops/monthly-opex", methods=["POST"])
@superuser_required
def api_ops_monthly_opex_set():
    data = request.get_json(force=True)
    field = data.get("field")
    try:
        year, month = int(data.get("year")), int(data.get("month"))
        if field not in OPS_OPEX_FIELDS or not 1 <= month <= 12:
            raise ValueError("Unknown cell.")
        value = _ops_num(data.get("value"), field.replace("_", " ").capitalize(), blank_ok=True)
    except (TypeError, ValueError) as exc:
        return _ops_error(exc)
    db = get_db()
    cur = db.cursor()
    cur.execute(
        f"""INSERT INTO ops_monthly_opex (year, month, {field}) VALUES (%s,%s,%s)
            ON CONFLICT (year, month) DO UPDATE SET {field}=EXCLUDED.{field}, updated_at=NOW()""",
        (year, month, value),
    )
    record_audit(cur, "Updated monthly OpEx", f"{year}-{month:02d}", {field: value})
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/ops/monthly-opex/bulk", methods=["POST"])
@superuser_required
def api_ops_monthly_opex_bulk():
    """Load many months of costs and meter readings at once (the spreadsheet
    import). It only fills cells that are still blank - anything already
    entered is kept - and, unlike the single-cell electric route, takes the
    Electric figure exactly as given instead of recomputing it."""
    data = request.get_json(force=True)
    rows = data.get("rows") or []
    if not isinstance(rows, list) or not rows:
        return _ops_error("Nothing to import.")
    parsed = []
    try:
        for i, r in enumerate(rows, 1):
            year, month = int(r.get("year")), int(r.get("month"))
            if not 1 <= month <= 12:
                raise ValueError(f"Row {i} has a bad month.")
            cost = {f: _ops_num(r.get(f), f"Row {i} {f}", blank_ok=True) for f in OPS_OPEX_FIELDS}
            meter = {f: _ops_num(r.get(f), f"Row {i} {f}", blank_ok=True) for f in OPS_METER_FIELDS}
            parsed.append((year, month, cost, meter))
    except (TypeError, ValueError) as exc:
        return _ops_error(exc)

    db = get_db()
    cur = db.cursor()
    cols = ", ".join(OPS_OPEX_FIELDS)
    marks = ", ".join(["%s"] * len(OPS_OPEX_FIELDS))
    keep = ", ".join(f"{f}=COALESCE(ops_monthly_opex.{f}, EXCLUDED.{f})" for f in OPS_OPEX_FIELDS)
    mcols = ", ".join(OPS_METER_FIELDS)
    mmarks = ", ".join(["%s"] * len(OPS_METER_FIELDS))
    mkeep = ", ".join(f"{f}=COALESCE(ops_electric_readings.{f}, EXCLUDED.{f})" for f in OPS_METER_FIELDS)
    for year, month, cost, meter in parsed:
        if any(v is not None for v in cost.values()):
            cur.execute(
                f"""INSERT INTO ops_monthly_opex (year, month, {cols}) VALUES (%s,%s,{marks})
                    ON CONFLICT (year, month) DO UPDATE SET {keep}, updated_at=NOW()""",
                (year, month, *[cost[f] for f in OPS_OPEX_FIELDS]),
            )
        if any(v is not None for v in meter.values()):
            cur.execute(
                f"""INSERT INTO ops_electric_readings (year, month, {mcols}) VALUES (%s,%s,{mmarks})
                    ON CONFLICT (year, month) DO UPDATE SET {mkeep}""",
                (year, month, *[meter[f] for f in OPS_METER_FIELDS]),
            )
    record_audit(
        cur, "Imported monthly OpEx",
        f"{parsed[0][0]}-{parsed[0][1]:02d} to {parsed[-1][0]}-{parsed[-1][1]:02d}",
        {"months": len(parsed)},
    )
    db.commit()
    return jsonify({"status": "ok", "months": len(parsed)})


@app.route("/api/ops/electric", methods=["POST"])
@superuser_required
def api_ops_electric_set():
    """Sub-meter readings. Once before, after and rate are all in, the
    month's Electric figure is set to (after - before) x rate - the same
    sum the sheet does - and can still be overtyped afterwards. A month with
    no "before" of its own starts from the month before's "after" (December's
    for January), so the readings run on from year to year."""
    data = request.get_json(force=True)
    field = data.get("field")
    try:
        year, month = int(data.get("year")), int(data.get("month"))
        if field not in OPS_METER_FIELDS or not 1 <= month <= 12:
            raise ValueError("Unknown cell.")
        value = _ops_num(data.get("value"), field.replace("_", " ").capitalize(), blank_ok=True)
    except (TypeError, ValueError) as exc:
        return _ops_error(exc)
    db = get_db()
    cur = db.cursor()
    cur.execute(
        f"""INSERT INTO ops_electric_readings (year, month, {field}) VALUES (%s,%s,%s)
            ON CONFLICT (year, month) DO UPDATE SET {field}=EXCLUDED.{field}""",
        (year, month, value),
    )
    cur.execute("SELECT * FROM ops_electric_readings WHERE year=%s AND month=%s", (year, month))
    r = cur.fetchone()
    before = r["meter_before"]
    if before is None:
        prev_year, prev_month = (year - 1, 12) if month == 1 else (year, month - 1)
        cur.execute(
            "SELECT meter_after FROM ops_electric_readings WHERE year=%s AND month=%s", (prev_year, prev_month)
        )
        prev = cur.fetchone()
        before = prev["meter_after"] if prev else None
    electric = None
    if before is not None and r["meter_after"] is not None and r["rate"] is not None:
        electric = round((float(r["meter_after"]) - float(before)) * float(r["rate"]), 2)
        cur.execute(
            """INSERT INTO ops_monthly_opex (year, month, electric) VALUES (%s,%s,%s)
               ON CONFLICT (year, month) DO UPDATE SET electric=EXCLUDED.electric, updated_at=NOW()""",
            (year, month, electric),
        )
    record_audit(cur, "Updated electric reading", f"{year}-{month:02d}", {field: value})
    db.commit()
    return jsonify({"status": "ok", "electric": electric})


@app.route("/api/ops/suppliers")
@owner_required
def api_ops_suppliers():
    cur = get_db().cursor()
    cur.execute(
        """SELECT s.id, s.name, s.location, s.product, s.terms, s.contact_person, s.contact_number,
                  COALESCE((SELECT SUM(amount) FROM ops_purchase_orders WHERE supplier_id = s.id), 0) AS ordered,
                  COALESCE((SELECT SUM(p.amount) FROM ops_po_payments p
                            JOIN ops_purchase_orders po ON po.id = p.po_id
                            WHERE po.supplier_id = s.id), 0) AS paid
           FROM ops_suppliers s ORDER BY LOWER(s.name)"""
    )
    suppliers = []
    for r in cur.fetchall():
        d = _ops_money_row(r, ("ordered", "paid"))
        d["balance"] = round(d["ordered"] - d["paid"], 2)
        suppliers.append(d)
    return jsonify({"suppliers": suppliers})


@app.route("/api/ops/suppliers", methods=["POST"])
@superuser_required
def api_ops_supplier_create():
    data = request.get_json(force=True)
    name = (data.get("name") or "").strip()
    if not name:
        return _ops_error("A supplier needs a name.")
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT 1 FROM ops_suppliers WHERE LOWER(name)=LOWER(%s)", (name,))
    if cur.fetchone():
        return _ops_error(f"There is already a supplier called {name}.")
    cur.execute(
        "INSERT INTO ops_suppliers (name, location, product, terms, contact_person, contact_number) "
        "VALUES (%s,%s,%s,%s,%s,%s) RETURNING id",
        (
            name, (data.get("location") or "").strip() or None, (data.get("product") or "").strip() or None,
            (data.get("terms") or "").strip() or None,
            (data.get("contact_person") or "").strip() or None, (data.get("contact_number") or "").strip() or None,
        ),
    )
    new_id = cur.fetchone()["id"]
    record_audit(cur, "Added a supplier", name)
    db.commit()
    return jsonify({"status": "ok", "id": new_id})


@app.route("/api/ops/suppliers/<int:supplier_id>", methods=["POST"])
@superuser_required
def api_ops_supplier_update(supplier_id):
    data = request.get_json(force=True)
    updates = {
        f: (data[f] or "").strip() or None
        for f in ("name", "location", "product", "terms", "contact_person", "contact_number")
        if f in data
    }
    if "name" in updates and not updates["name"]:
        return _ops_error("A supplier needs a name.")
    if not updates:
        return jsonify({"status": "ok"})
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name FROM ops_suppliers WHERE id=%s", (supplier_id,))
    row = cur.fetchone()
    if row is None:
        return _ops_error("No such supplier.", 404)
    if "name" in updates:
        cur.execute(
            "SELECT 1 FROM ops_suppliers WHERE LOWER(name)=LOWER(%s) AND id<>%s", (updates["name"], supplier_id)
        )
        if cur.fetchone():
            return _ops_error(f"There is already a supplier called {updates['name']}.")
    sets = ", ".join(f"{f}=%s" for f in updates)
    cur.execute(f"UPDATE ops_suppliers SET {sets} WHERE id=%s", (*updates.values(), supplier_id))
    record_audit(cur, "Updated a supplier", row["name"], updates)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/ops/suppliers/<int:supplier_id>", methods=["DELETE"])
@superuser_required
def api_ops_supplier_delete(supplier_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name FROM ops_suppliers WHERE id=%s", (supplier_id,))
    row = cur.fetchone()
    if row is None:
        return _ops_error("No such supplier.", 404)
    cur.execute("SELECT COUNT(*) AS n FROM ops_purchase_orders WHERE supplier_id=%s", (supplier_id,))
    if cur.fetchone()["n"]:
        return _ops_error("That supplier has purchase orders, so it can't be deleted.", 409)
    cur.execute("DELETE FROM ops_suppliers WHERE id=%s", (supplier_id,))
    record_audit(cur, "Deleted a supplier", row["name"])
    db.commit()
    return jsonify({"status": "ok"})


def _ops_supplier_id(cur, name):
    """Id for a supplier typed by name; an unknown name creates it, same as
    a client typed into a PO does."""
    name = (name or "").strip()
    if not name:
        raise ValueError("Pick a supplier.")
    cur.execute("SELECT id FROM ops_suppliers WHERE LOWER(name)=LOWER(%s)", (name,))
    row = cur.fetchone()
    if row:
        return row["id"]
    cur.execute("INSERT INTO ops_suppliers (name) VALUES (%s) RETURNING id", (name,))
    return cur.fetchone()["id"]


@app.route("/api/ops/purchase-orders")
@owner_required
def api_ops_purchase_orders():
    cur = get_db().cursor()
    cur.execute(
        "SELECT DISTINCT EXTRACT(YEAR FROM order_date)::int AS y FROM ops_purchase_orders ORDER BY y DESC"
    )
    years, year = _ops_years_and_year([r["y"] for r in cur.fetchall()])

    cur.execute(
        """SELECT po.id, po.txn_no, po.order_date, po.supplier_id, s.name AS supplier,
                  po.description, po.boxes, po.delivery_date, po.amount, po.updated_at
           FROM ops_purchase_orders po JOIN ops_suppliers s ON s.id = po.supplier_id
           WHERE EXTRACT(YEAR FROM po.order_date) = %s
           ORDER BY po.order_date, po.txn_no""",
        (year,),
    )
    pos = []
    for r in cur.fetchall():
        p = _ops_money_row(r, ("amount",))
        p["order_date"] = p["order_date"].isoformat()
        p["delivery_date"] = p["delivery_date"].isoformat() if p["delivery_date"] else None
        p["updated_at"] = p["updated_at"].isoformat() if p["updated_at"] else None
        p["payments"] = []
        pos.append(p)
    by_id = {p["id"]: p for p in pos}
    if by_id:
        cur.execute(
            "SELECT id, po_id, pay_date, amount, note FROM ops_po_payments WHERE po_id = ANY(%s) ORDER BY pay_date, id",
            (list(by_id),),
        )
        for r in cur.fetchall():
            by_id[r["po_id"]]["payments"].append(
                {"id": r["id"], "pay_date": r["pay_date"].isoformat(), "amount": float(r["amount"]), "note": r["note"]}
            )
    monthly = {}
    for p in pos:
        p["paid"] = round(sum(x["amount"] for x in p["payments"]), 2)
        p["balance"] = round(p["amount"] - p["paid"], 2)
        p["status"] = "Paid" if p["balance"] <= 0 else ("Partial" if p["paid"] > 0 else "Open")
        m = int(p["order_date"][5:7])
        monthly[m] = round(monthly.get(m, 0) + p["amount"], 2)
    return jsonify(
        {
            "year": year,
            "years": years,
            "pos": pos,
            "monthly": monthly,
            "total_purchase": round(sum(p["amount"] for p in pos), 2),
            "total_payments": round(sum(p["paid"] for p in pos), 2),
        }
    )


@app.route("/api/ops/purchase-orders", methods=["POST"])
@superuser_required
def api_ops_po_create():
    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    try:
        order_date = _ops_date(data.get("order_date"), "Order date")
        amount = _ops_num(data.get("amount"), "Amount")
        if amount <= 0:
            raise ValueError("Amount must be more than zero.")
        supplier_id = _ops_supplier_id(cur, data.get("supplier"))
    except ValueError as exc:
        return _ops_error(exc)
    txn_no = (data.get("txn_no") or "").strip()
    if not txn_no:
        prefix = f"{order_date[:4]}-"
        cur.execute(
            "SELECT txn_no FROM ops_purchase_orders WHERE txn_no LIKE %s ORDER BY txn_no DESC LIMIT 1",
            (prefix + "%",),
        )
        last = cur.fetchone()
        try:
            n = int(last["txn_no"].split("-")[-1]) + 1 if last else 1
        except ValueError:
            n = 1
        txn_no = f"{prefix}{n:04d}"
    cur.execute("SELECT 1 FROM ops_purchase_orders WHERE txn_no=%s", (txn_no,))
    if cur.fetchone():
        return _ops_error(f"Transaction {txn_no} already exists.")
    cur.execute(
        """INSERT INTO ops_purchase_orders (txn_no, order_date, supplier_id, amount, description)
           VALUES (%s,%s,%s,%s,%s) RETURNING id""",
        (txn_no, order_date, supplier_id, amount, (data.get("description") or "").strip() or None),
    )
    new_id = cur.fetchone()["id"]
    # settled when ordered (the usual case), or a part paid up front
    paid_amount = amount if data.get("paid") else None
    if paid_amount is None and str(data.get("paid_amount") or "").strip():
        try:
            paid_amount = _ops_num(data.get("paid_amount"), "Amount paid")
            if not 0 < paid_amount <= amount:
                raise ValueError("Amount paid must be more than zero and no more than the order.")
        except ValueError as exc:
            db.rollback()
            return _ops_error(exc)
    if paid_amount:
        try:
            paid_date = _ops_date(data.get("paid_date"), "Payment date", blank_ok=True) or order_date
        except ValueError as exc:
            db.rollback()
            return _ops_error(exc)
        cur.execute(
            "INSERT INTO ops_po_payments (po_id, pay_date, amount, note) VALUES (%s,%s,%s,%s)",
            (new_id, paid_date, paid_amount, "Paid on order" if data.get("paid") else None),
        )
    record_audit(cur, "Added a purchase order", txn_no, {"amount": amount})
    db.commit()
    return jsonify({"status": "ok", "id": new_id, "txn_no": txn_no})


@app.route("/api/ops/purchase-orders/<int:po_id>", methods=["POST"])
@superuser_required
def api_ops_po_update(po_id):
    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT txn_no FROM ops_purchase_orders WHERE id=%s", (po_id,))
    row = cur.fetchone()
    if row is None:
        return _ops_error("No such purchase order.", 404)
    updates = {}
    try:
        if "order_date" in data:
            updates["order_date"] = _ops_date(data["order_date"], "Order date")
        if "amount" in data:
            updates["amount"] = _ops_num(data["amount"], "Amount")
            if updates["amount"] <= 0:
                raise ValueError("Amount must be more than zero.")
        if "supplier" in data:
            updates["supplier_id"] = _ops_supplier_id(cur, data["supplier"])
        if "description" in data:
            updates["description"] = (data["description"] or "").strip() or None
        if "boxes" in data:
            raw = data["boxes"]
            updates["boxes"] = int(raw) if str(raw or "").strip() else None
        if "delivery_date" in data:
            updates["delivery_date"] = _ops_date(data["delivery_date"], "Delivery date", blank_ok=True)
        if "txn_no" in data:
            txn_no = (data["txn_no"] or "").strip()
            if not txn_no:
                raise ValueError("A purchase order needs a transaction number.")
            cur.execute("SELECT 1 FROM ops_purchase_orders WHERE txn_no=%s AND id<>%s", (txn_no, po_id))
            if cur.fetchone():
                raise ValueError(f"Transaction {txn_no} already exists.")
            updates["txn_no"] = txn_no
    except ValueError as exc:
        return _ops_error(exc)
    if not updates:
        return jsonify({"status": "ok"})
    sets = ", ".join(f"{f}=%s" for f in updates)
    cur.execute(f"UPDATE ops_purchase_orders SET {sets}, updated_at=NOW() WHERE id=%s", (*updates.values(), po_id))
    record_audit(cur, "Updated a purchase order", row["txn_no"], updates)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/ops/purchase-orders/<int:po_id>", methods=["DELETE"])
@superuser_required
def api_ops_po_delete(po_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT txn_no FROM ops_purchase_orders WHERE id=%s", (po_id,))
    row = cur.fetchone()
    if row is None:
        return _ops_error("No such purchase order.", 404)
    cur.execute("DELETE FROM ops_purchase_orders WHERE id=%s", (po_id,))
    record_audit(cur, "Deleted a purchase order", row["txn_no"])
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/ops/purchase-orders/<int:po_id>/payments", methods=["POST"])
@superuser_required
def api_ops_po_payment_create(po_id):
    data = request.get_json(force=True)
    try:
        pay_date = _ops_date(data.get("pay_date"), "Payment date")
        amount = _ops_num(data.get("amount"), "Amount")
        if amount <= 0:
            raise ValueError("Amount must be more than zero.")
    except ValueError as exc:
        return _ops_error(exc)
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT txn_no FROM ops_purchase_orders WHERE id=%s", (po_id,))
    row = cur.fetchone()
    if row is None:
        return _ops_error("No such purchase order.", 404)
    cur.execute(
        "INSERT INTO ops_po_payments (po_id, pay_date, amount, note) VALUES (%s,%s,%s,%s) RETURNING id",
        (po_id, pay_date, amount, (data.get("note") or "").strip() or None),
    )
    new_id = cur.fetchone()["id"]
    cur.execute("UPDATE ops_purchase_orders SET updated_at=NOW() WHERE id=%s", (po_id,))
    record_audit(cur, "Logged a PO payment", row["txn_no"], {"amount": amount})
    db.commit()
    return jsonify({"status": "ok", "id": new_id})


@app.route("/api/ops/suppliers/<int:supplier_id>/pay", methods=["POST"])
@superuser_required
def api_ops_supplier_pay(supplier_id):
    """One payment to a supplier, applied to its unpaid purchase orders
    oldest first and split into one payment row per PO. This is how a lump
    sum against several POs gets recorded without doing the arithmetic by
    hand; a payment can never exceed what is still owed."""
    data = request.get_json(force=True)
    try:
        pay_date = _ops_date(data.get("pay_date"), "Payment date")
        amount = _ops_num(data.get("amount"), "Amount")
        if amount <= 0:
            raise ValueError("Amount must be more than zero.")
    except ValueError as exc:
        return _ops_error(exc)
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name FROM ops_suppliers WHERE id=%s", (supplier_id,))
    supplier = cur.fetchone()
    if supplier is None:
        return _ops_error("No such supplier.", 404)
    cur.execute(
        """SELECT po.id, po.txn_no, po.amount - COALESCE(SUM(p.amount), 0) AS balance
           FROM ops_purchase_orders po LEFT JOIN ops_po_payments p ON p.po_id = po.id
           WHERE po.supplier_id = %s
           GROUP BY po.id ORDER BY po.order_date, po.txn_no""",
        (supplier_id,),
    )
    open_pos = [(r["id"], r["txn_no"], float(r["balance"])) for r in cur.fetchall() if r["balance"] > 0]
    owed = round(sum(b for _, _, b in open_pos), 2)
    if amount > owed + 0.005:
        return _ops_error(f"{supplier['name']} is only owed {owed:,.2f}.")
    left = amount
    applied = []
    for po_id, txn_no, balance in open_pos:
        if left <= 0.004:
            break
        part = round(min(left, balance), 2)
        cur.execute(
            "INSERT INTO ops_po_payments (po_id, pay_date, amount, note) VALUES (%s,%s,%s,%s)",
            (po_id, pay_date, part, "Applied oldest first"),
        )
        cur.execute("UPDATE ops_purchase_orders SET updated_at=NOW() WHERE id=%s", (po_id,))
        applied.append({"txn_no": txn_no, "amount": part})
        left = round(left - part, 2)
    record_audit(cur, "Paid a supplier", supplier["name"], {"amount": amount, "applied_to": applied})
    db.commit()
    return jsonify({"status": "ok", "applied": applied})


@app.route("/api/ops/purchase-orders/bulk", methods=["POST"])
@superuser_required
def api_ops_po_bulk():
    """Load many purchase orders at once (the spreadsheet import). A
    transaction number that already exists is skipped, never overwritten.
    `dry_run` reports what would happen without saving anything."""
    data = request.get_json(force=True)
    pos = data.get("pos") or []
    dry_run = bool(data.get("dry_run"))
    if not isinstance(pos, list) or not pos:
        return _ops_error("Nothing to import.")
    db = get_db()
    cur = db.cursor()
    created = skipped = payments = 0
    new_suppliers = set()
    cur.execute("SELECT LOWER(name) AS n FROM ops_suppliers")
    known = {r["n"] for r in cur.fetchall()}
    try:
        for i, po in enumerate(pos, 1):
            txn_no = (po.get("txn_no") or "").strip()
            if not txn_no:
                raise ValueError(f"Row {i} has no transaction number.")
            order_date = _ops_date(po.get("order_date"), f"Row {i} order date")
            amount = _ops_num(po.get("amount"), f"Row {i} amount")
            delivery = _ops_date(po.get("delivery_date"), f"Row {i} delivery date", blank_ok=True)
            boxes = int(po["boxes"]) if str(po.get("boxes") or "").strip() else None
            cur.execute("SELECT 1 FROM ops_purchase_orders WHERE txn_no=%s", (txn_no,))
            if cur.fetchone():
                skipped += 1
                continue
            name = (po.get("supplier") or "").strip()
            if not name:
                raise ValueError(f"Row {i} has no supplier.")
            if name.lower() not in known:
                new_suppliers.add(name)
                known.add(name.lower())
            supplier_id = _ops_supplier_id(cur, name)
            cur.execute(
                """INSERT INTO ops_purchase_orders
                     (txn_no, order_date, supplier_id, amount, description, boxes, delivery_date)
                   VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
                (txn_no, order_date, supplier_id, amount, (po.get("description") or "").strip() or None, boxes, delivery),
            )
            po_id = cur.fetchone()["id"]
            created += 1
            for pay in po.get("payments") or []:
                cur.execute(
                    "INSERT INTO ops_po_payments (po_id, pay_date, amount, note) VALUES (%s,%s,%s,%s)",
                    (
                        po_id, _ops_date(pay.get("pay_date"), f"Row {i} payment date"),
                        _ops_num(pay.get("amount"), f"Row {i} payment"), (pay.get("note") or "").strip() or None,
                    ),
                )
                payments += 1
    except (ValueError, TypeError) as exc:
        db.rollback()
        return _ops_error(exc)
    if dry_run:
        db.rollback()
    else:
        record_audit(cur, "Imported purchase orders", f"{created} orders", {"payments": payments, "skipped": skipped})
        db.commit()
    return jsonify(
        {
            "status": "ok", "dry_run": dry_run, "created": created, "skipped": skipped,
            "payments": payments, "new_suppliers": sorted(new_suppliers),
        }
    )


@app.route("/api/ops/po-payments/<int:payment_id>", methods=["POST"])
@superuser_required
def api_ops_po_payment_update(payment_id):
    data = request.get_json(force=True)
    updates = {}
    try:
        if "pay_date" in data:
            updates["pay_date"] = _ops_date(data["pay_date"], "Payment date")
        if "amount" in data:
            updates["amount"] = _ops_num(data["amount"], "Amount")
            if updates["amount"] <= 0:
                raise ValueError("Amount must be more than zero.")
    except ValueError as exc:
        return _ops_error(exc)
    if not updates:
        return jsonify({"status": "ok"})
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT po.id AS po_id, po.txn_no FROM ops_po_payments p
           JOIN ops_purchase_orders po ON po.id = p.po_id WHERE p.id=%s""",
        (payment_id,),
    )
    row = cur.fetchone()
    if row is None:
        return _ops_error("No such payment.", 404)
    sets = ", ".join(f"{f}=%s" for f in updates)
    cur.execute(f"UPDATE ops_po_payments SET {sets} WHERE id=%s", (*updates.values(), payment_id))
    cur.execute("UPDATE ops_purchase_orders SET updated_at=NOW() WHERE id=%s", (row["po_id"],))
    record_audit(cur, "Updated a PO payment", row["txn_no"], updates)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/ops/po-payments/<int:payment_id>", methods=["DELETE"])
@superuser_required
def api_ops_po_payment_delete(payment_id):
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT po.id AS po_id, po.txn_no FROM ops_po_payments p
           JOIN ops_purchase_orders po ON po.id = p.po_id WHERE p.id=%s""",
        (payment_id,),
    )
    row = cur.fetchone()
    if row is None:
        return _ops_error("No such payment.", 404)
    cur.execute("DELETE FROM ops_po_payments WHERE id=%s", (payment_id,))
    cur.execute("UPDATE ops_purchase_orders SET updated_at=NOW() WHERE id=%s", (row["po_id"],))
    record_audit(cur, "Deleted a PO payment", row["txn_no"])
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/ops/operating-expenses")
@owner_required
def api_ops_operating_expenses():
    """The Admin Expenses list (office_expenses), read-only here - it is one
    table shared by both apps, edited from Admin."""
    kind = request.args.get("type") or "operating"
    if kind not in (*EXPENSE_TYPES, "all"):
        kind = "operating"
    cur = get_db().cursor()
    cur.execute(
        "SELECT DISTINCT EXTRACT(YEAR FROM expense_date)::int AS y FROM office_expenses ORDER BY y DESC"
    )
    years, year = _ops_years_and_year([r["y"] for r in cur.fetchall()])
    cur.execute(
        """SELECT id, expense_date, item, category, description, amount, paid_by, note, expense_type
           FROM office_expenses WHERE EXTRACT(YEAR FROM expense_date) = %s
             AND (%s = 'all' OR expense_type = %s)
           ORDER BY expense_date, id""",
        (year, kind, kind),
    )
    expenses = []
    for r in cur.fetchall():
        e = _ops_money_row(r, ("amount",))
        e["expense_date"] = e["expense_date"].isoformat()
        expenses.append(e)
    return jsonify(
        {
            "year": year,
            "years": years,
            "expenses": expenses,
            "total": round(sum(e["amount"] for e in expenses), 2),
        }
    )


@app.route("/api/ops/expenses/bulk", methods=["POST"])
@superuser_required
def api_ops_expenses_bulk():
    """Load many expenses at once (the spreadsheet import). A row that
    already exists - same date, item and amount - is skipped, so running a
    load twice is harmless. `dry_run` reports without saving."""
    data = request.get_json(force=True)
    rows = data.get("expenses") or []
    dry_run = bool(data.get("dry_run"))
    if not isinstance(rows, list) or not rows:
        return _ops_error("Nothing to import.")
    db = get_db()
    cur = db.cursor()
    created = skipped = 0
    try:
        for i, r in enumerate(rows, 1):
            expense_date = _ops_date(r.get("expense_date"), f"Row {i} date")
            amount = _ops_num(r.get("amount"), f"Row {i} amount")
            item = (r.get("item") or "").strip()
            kind = (r.get("expense_type") or "operating").strip()
            if not item or amount <= 0 or kind not in EXPENSE_TYPES:
                raise ValueError(f"Row {i} needs an item, an amount above zero and a valid type.")
            cur.execute(
                "SELECT 1 FROM office_expenses WHERE expense_date=%s AND item=%s AND amount=%s",
                (expense_date, item, amount),
            )
            if cur.fetchone():
                skipped += 1
                continue
            cur.execute(
                """INSERT INTO office_expenses
                     (expense_date, item, category, amount, paid_by, note, expense_type, created_by)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,%s)""",
                (
                    expense_date, item, (r.get("category") or "").strip() or None, amount,
                    (r.get("paid_by") or "").strip() or None, (r.get("note") or "").strip() or None,
                    kind, session.get("display_name") or "Unknown",
                ),
            )
            created += 1
    except (ValueError, TypeError) as exc:
        db.rollback()
        return _ops_error(exc)
    if dry_run:
        db.rollback()
    else:
        record_audit(cur, "Imported expenses", f"{created} rows", {"skipped": skipped})
        db.commit()
    return jsonify({"status": "ok", "dry_run": dry_run, "created": created, "skipped": skipped})


# ---------------------------------------------------------------------------
# Depreciation - straight line, starting the month after the purchase.
# Renovation is spread over the one-year lease; the rest over their usual lives.
# ---------------------------------------------------------------------------
CAPITAL_LIFE_MONTHS = {"Renovation": 12, "Equipment": 60, "Furniture & fixtures": 60, "Signage": 36}
CAPITAL_FALLBACK_LIFE_MONTHS = 60


def _asset_life_months(category, life_months):
    return life_months or CAPITAL_LIFE_MONTHS.get(category or "", CAPITAL_FALLBACK_LIFE_MONTHS)


def _asset_start(expense_date):
    """First day of the month after the purchase."""
    y, m = expense_date.year, expense_date.month + 1
    if m == 13:
        y, m = y + 1, 1
    return date(y, m, 1)


def _asset_schedule(cost, salvage, life_months, start):
    """{year: depreciation charge}. Whole months, an even slice each; the
    last year takes whatever rounding leaves so the total is exactly
    cost - salvage."""
    base = max(float(cost) - float(salvage), 0.0)
    months_by_year = {}
    y, m = start.year, start.month
    for _ in range(life_months):
        months_by_year[y] = months_by_year.get(y, 0) + 1
        m += 1
        if m == 13:
            y, m = y + 1, 1
    years = sorted(months_by_year)
    amounts, running = {}, 0.0
    for yy in years[:-1]:
        amounts[yy] = round(base * months_by_year[yy] / life_months, 2)
        running += amounts[yy]
    amounts[years[-1]] = round(base - running, 2)
    return amounts


def _capital_assets(cur):
    cur.execute(
        """SELECT id, expense_date, item, category, amount, life_months, salvage_value
           FROM office_expenses WHERE expense_type = 'capital' ORDER BY expense_date, id"""
    )
    assets = []
    for r in cur.fetchall():
        life = _asset_life_months(r["category"], r["life_months"])
        start = _asset_start(r["expense_date"])
        cost, salvage = float(r["amount"]), float(r["salvage_value"] or 0)
        assets.append(
            {
                "id": r["id"], "expense_date": r["expense_date"], "item": r["item"], "category": r["category"],
                "cost": cost, "salvage": salvage, "life_months": life, "life_is_default": r["life_months"] is None,
                "start": start, "schedule": _asset_schedule(cost, salvage, life, start),
            }
        )
    return assets


@app.route("/api/ops/assets")
@owner_required
def api_ops_assets():
    """The asset register for a year: every capital purchase made up to that
    year, with what it costs the year in depreciation, what has been written
    off so far and what is left on the books at year end."""
    cur = get_db().cursor()
    cur.execute(
        "SELECT DISTINCT EXTRACT(YEAR FROM expense_date)::int AS y FROM office_expenses WHERE expense_type='capital' ORDER BY y DESC"
    )
    years, year = _ops_years_and_year([r["y"] for r in cur.fetchall()])
    rows = []
    for a in _capital_assets(cur):
        if a["expense_date"].year > year:
            continue
        accumulated = round(sum(v for yy, v in a["schedule"].items() if yy <= year), 2)
        last_year = max(a["schedule"])
        rows.append(
            {
                "id": a["id"], "expense_date": a["expense_date"].isoformat(), "item": a["item"], "category": a["category"],
                "cost": a["cost"], "salvage": a["salvage"], "life_months": a["life_months"],
                "life_is_default": a["life_is_default"], "starts": a["start"].isoformat(),
                "ends_year": last_year, "dep_year": a["schedule"].get(year, 0.0),
                "accumulated": accumulated, "book_value": round(a["cost"] - accumulated, 2),
            }
        )
    totals = {
        "cost": round(sum(r["cost"] for r in rows), 2),
        "dep_year": round(sum(r["dep_year"] for r in rows), 2),
        "accumulated": round(sum(r["accumulated"] for r in rows), 2),
        "book_value": round(sum(r["book_value"] for r in rows), 2),
        "bought_in_year": round(sum(r["cost"] for r in rows if r["expense_date"].startswith(str(year))), 2),
    }
    return jsonify({"year": year, "years": years, "assets": rows, "totals": totals})


@app.route("/api/ops/assets/<int:asset_id>", methods=["POST"])
@superuser_required
def api_ops_asset_update(asset_id):
    """Change how long an asset lasts (in years; blank goes back to the
    category's usual life) or what it is worth at the end."""
    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT item, amount FROM office_expenses WHERE id=%s AND expense_type='capital'", (asset_id,))
    row = cur.fetchone()
    if row is None:
        return _ops_error("No such asset.", 404)
    updates = {}
    try:
        if "life_years" in data:
            raw = data["life_years"]
            if raw is None or not str(raw).strip():
                updates["life_months"] = None
            else:
                months = round(float(raw) * 12)
                if not 1 <= months <= 600:
                    raise ValueError("Life must be between one month and fifty years.")
                updates["life_months"] = months
        if "salvage_value" in data:
            salvage = _ops_num(data["salvage_value"], "Salvage value", blank_ok=True) or 0
            if salvage < 0 or salvage >= float(row["amount"]):
                raise ValueError("Salvage value must be less than the cost.")
            updates["salvage_value"] = salvage
    except (ValueError, TypeError) as exc:
        return _ops_error(exc)
    if not updates:
        return jsonify({"status": "ok"})
    sets = ", ".join(f"{f}=%s" for f in updates)
    cur.execute(f"UPDATE office_expenses SET {sets} WHERE id=%s", (*updates.values(), asset_id))
    record_audit(cur, "Updated asset depreciation", row["item"], updates)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/ops/master")
@owner_required
def api_ops_master():
    """The roll-up reports, all computed: revenue by month, quarterly and
    the annual income statement. COGS is Sales - Gross Profit."""
    cur = get_db().cursor()
    cur.execute(
        """SELECT EXTRACT(YEAR FROM sale_date)::int AS year, EXTRACT(MONTH FROM sale_date)::int AS month,
                  SUM(sales) AS sales, SUM(gross_profit) AS gross_profit
           FROM ops_sales_days GROUP BY 1, 2"""
    )
    cells = {(r["year"], r["month"]): {"sales": float(r["sales"] or 0), "gross_profit": float(r["gross_profit"] or 0)} for r in cur.fetchall()}
    cur.execute(f"SELECT year, month, ({_OPS_OPEX_TOTAL_SQL}) AS total FROM ops_monthly_opex")
    # a month whose cells were all cleared back to blank isn't a month with costs
    opex = {(r["year"], r["month"]): float(r["total"]) for r in cur.fetchall() if r["total"]}
    cur.execute(
        "SELECT EXTRACT(YEAR FROM expense_date)::int AS year, SUM(amount) AS total FROM office_expenses GROUP BY 1"
    )
    asset_opex = {r["year"]: float(r["total"] or 0) for r in cur.fetchall()}
    cur.execute(
        """SELECT EXTRACT(YEAR FROM expense_date)::int AS year, SUM(amount) AS total
           FROM office_expenses WHERE expense_type = 'operating' GROUP BY 1"""
    )
    operating_exp = {r["year"]: float(r["total"] or 0) for r in cur.fetchall()}
    depreciation = {}
    for a in _capital_assets(cur):
        for yy, v in a["schedule"].items():
            depreciation[yy] = round(depreciation.get(yy, 0.0) + v, 2)

    def figures(sales, gp, ox):
        return {
            "sales": round(sales, 2),
            "gross_profit": round(gp, 2),
            "opex": round(ox, 2),
            "op_profit": round(gp - ox, 2),
        }

    keys = sorted(set(cells) | set(opex))
    months = []
    quarters = {}
    years = {}
    for (y, m) in keys:
        c = cells.get((y, m), {"sales": 0.0, "gross_profit": 0.0})
        ox = opex.get((y, m), 0.0)
        months.append({"year": y, "month": m, **figures(c["sales"], c["gross_profit"], ox)})
        for bucket, key in ((quarters, (y, (m - 1) // 3 + 1)), (years, y)):
            b = bucket.setdefault(key, [0.0, 0.0, 0.0])
            b[0] += c["sales"]
            b[1] += c["gross_profit"]
            b[2] += ox
    quarterly = [
        {"year": y, "quarter": q, **figures(*v)} for (y, q), v in sorted(quarters.items())
    ]
    annual = []
    for y, (s, gp, ox) in sorted(years.items()):
        cogs = s - gp
        ass = asset_opex.get(y, 0.0)
        annual.append(
            {
                "year": y,
                "sales": round(s, 2),
                "gross_profit": round(gp, 2),
                "cogs": round(cogs, 2),
                "opex": round(ox, 2),
                "opex_asset": round(ass, 2),
                "net_profit": round(s - cogs - ox - ass, 2),
                # the same year with the capital items spread over their lives
                "depreciation": round(depreciation.get(y, 0.0), 2),
                "net_profit_after_dep": round(s - cogs - ox - operating_exp.get(y, 0.0) - depreciation.get(y, 0.0), 2),
            }
        )
    return jsonify({"months": months, "quarterly": quarterly, "annual": annual})


@app.route("/api/generate", methods=["POST"])
@superuser_required
def api_generate():
    data = request.get_json(force=True)
    year = int(data.get("year"))
    month = int(data.get("month"))
    try:
        counts = generate_schedule(year, month)
    except ScheduleGenerationError as exc:
        return jsonify({"status": "error", "message": str(exc)}), 400
    db = get_db()
    cur = db.cursor()
    record_schedule_edit(cur, year, month, "Generated")
    record_audit(cur, "Generated schedule", f"{year}-{month:02d}", {"days_per_person": counts})
    db.commit()
    return jsonify({"status": "ok", "counts": counts})


def record_audit(cur, action, target=None, details=None):
    """Append one line to the audit trail. Caller commits, so the entry
    lives or dies with the change it describes.

    `action` is a short verb phrase ("Updated employee", "Saved payroll"),
    `target` is what it happened to (a staff name, a month, a pay date),
    and `details` is free-form JSON - typically {"before": ..., "after": ...}
    for edits, so a wrong number can be traced back to what it was."""
    cur.execute(
        "INSERT INTO audit_log (actor, action, target, details) VALUES (%s,%s,%s,%s)",
        (
            session.get("display_name") or "Unknown",
            action,
            target,
            Json(details) if details is not None else None,
        ),
    )


def record_schedule_edit(cur, year, month, action):
    """Stamp who last changed this month's schedule and how. Caller
    commits - this always runs inside the same transaction as the edit
    itself, so the stamp can't outlive a rolled-back change."""
    cur.execute(
        """INSERT INTO schedule_edits (year, month, edited_by, action, edited_at)
           VALUES (%s,%s,%s,%s,NOW())
           ON CONFLICT (year, month) DO UPDATE SET
             edited_by=excluded.edited_by, action=excluded.action, edited_at=excluded.edited_at""",
        (year, month, session.get("display_name") or "Unknown", action),
    )


def fetch_schedule_edit(cur, year, month):
    cur.execute("SELECT edited_by, action, edited_at FROM schedule_edits WHERE year=%s AND month=%s", (year, month))
    row = cur.fetchone()
    if row is None:
        return None
    return {"by": row["edited_by"], "action": row["action"], "at": row["edited_at"].isoformat()}


# ---------------------------------------------------------------------------
# Dashboard
# ---------------------------------------------------------------------------
def current_cutoff(today):
    """The pay period today falls in, matching the Payroll tab's default:
    the 10th payout covers the 25th to the 9th, the 25th covers the 10th
    to the 24th. Returns (start, end, pay_date)."""
    year, month = today.year, today.month
    if today.day <= 9:
        payday = 10
    elif today.day <= 24:
        payday = 25
    else:
        payday = 10
        month += 1
        if month > 12:
            month, year = 1, year + 1
    return payroll_period_range(year, month, payday)


def _dashboard_manager(db, today, include_money=True, can_decide=True):
    """Everything the branch view needs: who's in today, what's waiting on
    a decision, where the cutoff stands, and anything worth a second look.

    include_money=False drops the cutoff figures and the cash-advance
    lines, so an outside viewer without payroll access still gets the
    at-a-glance branch view with no salary data in the payload at all."""
    cur = db.cursor()

    cur.execute(
        """SELECT staff.name, staff.category, schedule.shift_label, schedule.time_range
           FROM schedule JOIN staff ON staff.id = schedule.staff_id
           WHERE schedule.date = %s ORDER BY staff.id""",
        (today.isoformat(),),
    )
    on_duty = [
        {"name": r["name"], "category": r["category"], "label": r["shift_label"], "time_range": r["time_range"]}
        for r in cur.fetchall()
    ]
    working = {e["name"] for e in on_duty}
    roster = fetch_roster(cur)
    off_today = [s["name"] for s in roster if s["name"] not in working]

    pending = _leave_rows(cur, status="pending", limit=5)

    cutoff = None
    if include_money:
        start, end, pay_date = current_cutoff(today)
        payroll = compute_payroll(db, start, end, pay_date)
        cur.execute("SELECT COUNT(*) AS c FROM payroll_extras WHERE pay_date=%s", (pay_date.isoformat(),))
        cutoff = {
            "start": start.isoformat(),
            "end": end.isoformat(),
            "pay_date": pay_date.isoformat(),
            "net_total": round(sum(p["net_pay"] for p in payroll["staff"]), 2),
            "saved": cur.fetchone()["c"] > 0,
            "days_left": max(0, (end - today).days),
        }

    # --- anything worth a second look -------------------------------
    # The over/under-target lines quote the targets themselves, so they're
    # manager-only for the same reason the numbers are.
    attention = []
    show_targets = is_manager()
    month_start = today.replace(day=1)
    month_end = date(today.year, today.month, calendar.monthrange(today.year, today.month)[1])
    cur.execute(
        """SELECT staff.name, COUNT(*) AS days FROM schedule JOIN staff ON staff.id = schedule.staff_id
           WHERE schedule.date BETWEEN %s AND %s GROUP BY staff.name""",
        (month_start.isoformat(), month_end.isoformat()),
    )
    days_by_name = {r["name"]: r["days"] for r in cur.fetchall()}
    for s in roster if show_targets else []:
        target = s["target"]
        if not target:
            continue
        worked = days_by_name.get(s["name"], 0)
        # only flag a real gap, not the day-either-way the generator
        # openly trades away against the 6-day rest cap
        if worked > target + 1:
            attention.append({"tone": "warn", "text": f"{s['name']} is {worked - target} days over their {target}-day target"})
        elif worked < target - 1:
            attention.append({"tone": "warn", "text": f"{s['name']} is {target - worked} days under their {target}-day target"})

    balances = cash_advance_balances(cur) if include_money else {}
    if balances:
        cur.execute("SELECT id, name FROM staff")
        name_by_id = {r["id"]: r["name"] for r in cur.fetchall()}
        for staff_id, bal in balances.items():
            if bal["outstanding"] > 0:
                attention.append(
                    {"tone": "money", "text": f"{name_by_id.get(staff_id, '?')} has ₱{bal['outstanding']:,.2f} cash advance outstanding"}
                )

    next_month = month_end + timedelta(days=1)
    next_month_end = date(next_month.year, next_month.month, calendar.monthrange(next_month.year, next_month.month)[1])
    cur.execute(
        "SELECT COUNT(*) AS c FROM schedule WHERE date BETWEEN %s AND %s",
        (next_month.isoformat(), next_month_end.isoformat()),
    )
    if cur.fetchone()["c"] == 0:
        attention.append({"tone": "info", "text": f"{next_month.strftime('%B')} schedule not generated yet"})

    return {
        "on_duty": on_duty,
        "off_today": off_today,
        "pending_leave": pending,
        "can_decide": can_decide,
        "cutoff": cutoff,
        "attention": attention,
        "roster": hide_targets(roster),
        "days_by_name": days_by_name,
    }


def _dashboard_staff(db, staff_name, today):
    """The one question a staff member opens the app to answer - when am I
    next in - plus how the month is tracking."""
    cur = db.cursor()
    cur.execute("SELECT id, full_name, target, pto_entitlement FROM staff WHERE name=%s", (staff_name,))
    row = cur.fetchone()
    if row is None:
        return None
    staff_id = row["id"]

    week_end = today + timedelta(days=6)
    cur.execute(
        "SELECT date, shift_label, time_range FROM schedule WHERE staff_id=%s AND date BETWEEN %s AND %s ORDER BY date",
        (staff_id, today.isoformat(), week_end.isoformat()),
    )
    shifts = {r["date"]: r for r in cur.fetchall()}

    upcoming = []
    for i in range(7):
        d = today + timedelta(days=i)
        entry = shifts.get(d.isoformat())
        upcoming.append(
            {
                "date": d.isoformat(),
                "weekday_short": d.strftime("%a").upper(),
                "day_num": d.day,
                "month_short": d.strftime("%b").upper(),
                "label": entry["shift_label"] if entry else "Off",
                "time_range": entry["time_range"] if entry else None,
            }
        )

    next_shift = next((u for u in upcoming if u["label"] != "Off"), None)
    if next_shift:
        days_away = (date.fromisoformat(next_shift["date"]) - today).days
        next_shift = {
            **next_shift,
            "when": "Today" if days_away == 0 else "Tomorrow" if days_away == 1
            else date.fromisoformat(next_shift["date"]).strftime("%A"),
        }

    month_start = today.replace(day=1)
    month_end = date(today.year, today.month, calendar.monthrange(today.year, today.month)[1])
    cur.execute(
        "SELECT COUNT(*) AS c FROM schedule WHERE staff_id=%s AND date BETWEEN %s AND %s",
        (staff_id, month_start.isoformat(), month_end.isoformat()),
    )
    days_worked = cur.fetchone()["c"]

    entitlement = row["pto_entitlement"] or 0
    cur.execute(
        "SELECT COUNT(*) AS c FROM schedule WHERE staff_id=%s AND shift_label='Paid Time Off' AND date LIKE %s",
        (staff_id, f"{today.year}-%"),
    )
    pto_used = cur.fetchone()["c"]

    return {
        "full_name": row["full_name"],
        "next_shift": next_shift,
        "upcoming": upcoming,
        "days_worked": days_worked,
        # even their own target is management information - the card just
        # reads "21 days" for staff
        "target": row["target"] if is_manager() else None,
        "pto_entitlement": entitlement,
        "pto_available": entitlement - pto_used,
    }


@app.route("/api/dashboard")
@login_required
def api_dashboard():
    today = date.today()
    db = get_db()
    # managers run the branch; outside viewers (co-owners) get the same
    # at-a-glance view read-only, with money gated separately
    show_branch = is_manager() or is_outside_viewer()
    payload = {
        "today": today.isoformat(),
        # built by hand rather than strftime("%-d") - that's a glibc
        # extension and this runs on Windows locally, Linux on Fly
        "today_label": f"{today.strftime('%A')}, {today.day} {today.strftime('%B %Y')}",
        "is_manager": is_manager(),
        "manager": _dashboard_manager(
            db, today, include_money=can_view_payroll(), can_decide=is_manager()
        ) if show_branch else None,
        "staff": _dashboard_staff(db, session["staff_name"], today) if session.get("staff_name") else None,
    }
    return jsonify(payload)


# ---------------------------------------------------------------------------
# Admin - login accounts for people who aren't staff
# ---------------------------------------------------------------------------
def _outside_account_rows(cur):
    cur.execute(
        """SELECT id, display_name, login_enabled, can_view_payroll, full_access, note, created_at,
                  (pin_hash IS NOT NULL) AS has_pin, locked_until
           FROM app_users
           WHERE staff_name IS NULL AND (NOT is_superuser OR full_access)
           ORDER BY display_name"""
    )
    return [
        {
            "id": r["id"],
            "display_name": r["display_name"],
            "login_enabled": r["login_enabled"],
            "can_view_payroll": r["can_view_payroll"],
            "full_access": r["full_access"],
            "note": r["note"],
            "has_pin": r["has_pin"],
            "locked": bool(r["locked_until"] and r["locked_until"] > datetime.now()),
            "created_at": r["created_at"].isoformat(),
        }
        for r in cur.fetchall()
    ]


@app.route("/api/admin/users")
@superuser_required
def api_admin_users():
    return jsonify({"users": _outside_account_rows(get_db().cursor())})


@app.route("/api/admin/users", methods=["POST"])
@superuser_required
def api_admin_create_user():
    """Creates a read-only account for someone who isn't on the payroll.
    Deliberately cannot create another superuser or link to a staff
    record - staff logins are managed from their Employees card."""
    data = request.get_json(force=True)
    display_name = (data.get("display_name") or "").strip()
    pin = data.get("pin") or ""

    if not display_name:
        return jsonify({"status": "error", "message": "Name is required"}), 400
    if len(display_name) > 40:
        return jsonify({"status": "error", "message": "Name must be 40 characters or fewer"}), 400
    if len(pin) < 4:
        return jsonify({"status": "error", "message": "PIN must be at least 4 characters"}), 400

    db = get_db()
    cur = db.cursor()
    # the login page lists people by display name, so two accounts sharing
    # one would be indistinguishable at the point of signing in
    cur.execute("SELECT 1 FROM app_users WHERE LOWER(display_name)=LOWER(%s)", (display_name,))
    if cur.fetchone():
        return jsonify({"status": "error", "message": f"There's already an account named '{display_name}'"}), 400

    can_view_payroll_flag = bool(data.get("can_view_payroll"))
    cur.execute(
        """INSERT INTO app_users (staff_name, display_name, is_superuser, login_enabled, pin_hash,
                                  can_view_payroll, note)
           VALUES (NULL, %s, FALSE, TRUE, %s, %s, %s)""",
        (display_name, generate_password_hash(pin), can_view_payroll_flag, (data.get("note") or "").strip() or None),
    )
    record_audit(cur, "Added outside account", display_name, {"can_view_payroll": can_view_payroll_flag})
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/admin/users/<int:user_id>", methods=["POST"])
@superuser_required
def api_admin_update_user(user_id):
    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    cur.execute(
        "SELECT id, display_name, login_enabled, can_view_payroll, full_access FROM app_users "
        "WHERE id=%s AND staff_name IS NULL AND (NOT is_superuser OR full_access)",
        (user_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "Account not found"}), 404

    changes = {}
    if "login_enabled" in data:
        value = bool(data["login_enabled"])
        if value != row["login_enabled"]:
            changes["login_enabled"] = {"from": row["login_enabled"], "to": value}
        cur.execute("UPDATE app_users SET login_enabled=%s WHERE id=%s", (value, user_id))
    if "can_view_payroll" in data:
        value = bool(data["can_view_payroll"])
        if value != row["can_view_payroll"]:
            changes["can_view_payroll"] = {"from": row["can_view_payroll"], "to": value}
        cur.execute("UPDATE app_users SET can_view_payroll=%s WHERE id=%s", (value, user_id))
    if "full_access" in data:
        value = bool(data["full_access"])
        if value != row["full_access"]:
            if user_id == session.get("user_id"):
                return jsonify({"status": "error", "message": "You can't change your own access."}), 400
            changes["full_access"] = {"from": row["full_access"], "to": value}
            cur.execute("UPDATE app_users SET full_access=%s, is_superuser=%s WHERE id=%s", (value, value, user_id))
    if "note" in data:
        cur.execute("UPDATE app_users SET note=%s WHERE id=%s", ((data.get("note") or "").strip() or None, user_id))

    pin = data.get("pin")
    if pin:
        if len(pin) < 4:
            return jsonify({"status": "error", "message": "PIN must be at least 4 characters"}), 400
        # resetting the PIN also clears a lockout - that's usually why
        # you're resetting it
        cur.execute(
            "UPDATE app_users SET pin_hash=%s, failed_attempts=0, locked_until=NULL WHERE id=%s",
            (generate_password_hash(pin), user_id),
        )
        changes["pin_changed"] = True

    if changes:
        record_audit(cur, "Updated outside account", row["display_name"], changes)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/admin/users/<int:user_id>", methods=["DELETE"])
@superuser_required
def api_admin_delete_user(user_id):
    db = get_db()
    cur = db.cursor()
    cur.execute(
        "SELECT display_name FROM app_users WHERE id=%s AND staff_name IS NULL AND (NOT is_superuser OR full_access)",
        (user_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "Account not found"}), 404
    if user_id == session.get("user_id"):
        return jsonify({"status": "error", "message": "You can't remove your own account."}), 400
    cur.execute("DELETE FROM app_users WHERE id=%s", (user_id,))
    record_audit(cur, "Deleted outside account", row["display_name"])
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/audit-log")
@superuser_required
def api_audit_log():
    """Reverse-chronological change history. Superuser only: it spans
    everyone's pay figures and login changes, including the managers'."""
    limit = min(int(request.args.get("limit") or 100), 500)
    actor = request.args.get("actor") or None
    search = request.args.get("q") or None

    sql = "SELECT id, at, actor, action, target, details FROM audit_log"
    clauses, params = [], []
    if actor:
        clauses.append("actor = %s")
        params.append(actor)
    if search:
        clauses.append("(action ILIKE %s OR target ILIKE %s)")
        params.extend([f"%{search}%", f"%{search}%"])
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += " ORDER BY at DESC, id DESC LIMIT %s"
    params.append(limit)

    db = get_db()
    cur = db.cursor()
    cur.execute(sql, params)
    entries = [
        {
            "id": r["id"],
            "at": r["at"].isoformat(),
            "actor": r["actor"],
            "action": r["action"],
            "target": r["target"],
            "details": r["details"],
        }
        for r in cur.fetchall()
    ]
    cur.execute("SELECT DISTINCT actor FROM audit_log ORDER BY actor")
    return jsonify({"entries": entries, "actors": [r["actor"] for r in cur.fetchall()]})


@app.route("/api/schedule/snapshots")
@login_required
def api_list_snapshots():
    year = int(request.args.get("year"))
    month = int(request.args.get("month"))
    db = get_db()
    cur = db.cursor()
    cur.execute(
        "SELECT id, label, created_at FROM schedule_snapshots WHERE year=%s AND month=%s ORDER BY created_at DESC",
        (year, month),
    )
    snapshots = [{"id": r["id"], "label": r["label"], "created_at": r["created_at"].isoformat()} for r in cur.fetchall()]
    return jsonify({"snapshots": snapshots})


@app.route("/api/schedule/snapshot", methods=["POST"])
@superuser_required
def api_create_snapshot():
    data = request.get_json(force=True)
    year = int(data.get("year"))
    month = int(data.get("month"))
    first_day = date(year, month, 1)
    last_day = date(year, month, calendar.monthrange(year, month)[1])

    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT staff.name, schedule.date, schedule.shift_label, schedule.time_range, schedule.detail
           FROM schedule JOIN staff ON schedule.staff_id = staff.id
           WHERE schedule.date BETWEEN %s AND %s
           ORDER BY schedule.date""",
        (first_day.isoformat(), last_day.isoformat()),
    )
    rows = [dict(r) for r in cur.fetchall()]
    if not rows:
        return jsonify({"status": "error", "message": "Nothing to snapshot - that month has no saved schedule yet"}), 400

    label = datetime.now().strftime("snapshot-%m-%d-%Y-%H-%M-%S")
    cur.execute(
        "INSERT INTO schedule_snapshots (year, month, label, data) VALUES (%s,%s,%s,%s) RETURNING id, label, created_at",
        (year, month, label, Json(rows)),
    )
    result = cur.fetchone()
    record_audit(cur, "Saved snapshot", f"{year}-{month:02d}", {"label": result["label"]})
    db.commit()
    return jsonify({"status": "ok", "id": result["id"], "label": result["label"]})


@app.route("/api/schedule/snapshot/<int:snapshot_id>/restore", methods=["POST"])
@superuser_required
def api_restore_snapshot(snapshot_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT year, month, data FROM schedule_snapshots WHERE id=%s", (snapshot_id,))
    snap = cur.fetchone()
    if snap is None:
        return jsonify({"status": "error", "message": "Snapshot not found"}), 404

    year, month, rows = snap["year"], snap["month"], snap["data"]
    first_day = date(year, month, 1)
    last_day = date(year, month, calendar.monthrange(year, month)[1])

    cur.execute("SELECT id, name FROM staff")
    staff_id_by_name = {r["name"]: r["id"] for r in cur.fetchall()}
    cur.execute("SELECT old_name, staff_id FROM staff_aliases")
    for r in cur.fetchall():
        staff_id_by_name.setdefault(r["old_name"], r["staff_id"])  # a current nickname always wins

    cur.execute("DELETE FROM schedule WHERE date BETWEEN %s AND %s", (first_day.isoformat(), last_day.isoformat()))
    for row in rows:
        staff_id = staff_id_by_name.get(row["name"])
        if staff_id is None:
            continue  # staff member no longer exists - skip their entry
        cur.execute(
            "INSERT INTO schedule (staff_id, date, shift_label, time_range, detail) VALUES (%s,%s,%s,%s,%s)",
            (staff_id, row["date"], row["shift_label"], row["time_range"], row["detail"]),
        )
    record_schedule_edit(cur, year, month, "Restored a snapshot")
    record_audit(cur, "Restored snapshot", f"{year}-{month:02d}", {"snapshot_id": snapshot_id})
    db.commit()
    return jsonify({"status": "ok", "year": year, "month": month})


@app.route("/api/schedule/entry", methods=["POST"])
@manager_required
def api_update_entry():
    """Manually reassign a single person's shift on a single day (e.g. via
    the edit dropdown in the table). label="Off" clears the assignment."""
    data = request.get_json(force=True)
    name = data.get("name")
    date_str = data.get("date")
    label = data.get("label")

    staff_by_name = roster_by_name(include_archived=False)
    if name not in staff_by_name:
        return jsonify({"status": "error", "message": "Unknown or archived staff member"}), 400

    try:
        entry_date = date.fromisoformat(date_str)
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Invalid date"}), 400

    # the printing side gets the machine shifts whatever category they were
    # filed under (someone entered as sales staff with a Machine Operator title)
    category = "machine" if schedule_group(staff_by_name[name]) == "printing" else staff_by_name[name]["category"]
    valid_labels = EDITABLE_OPTIONS.get(category, ["Off"])
    if label not in valid_labels:
        return jsonify({"status": "error", "message": f"'{label}' isn't valid for {name}"}), 400

    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id FROM staff WHERE name=%s", (name,))
    staff_id = cur.fetchone()["id"]

    cur.execute("SELECT shift_label FROM schedule WHERE staff_id=%s AND date=%s", (staff_id, date_str))
    prev_row = cur.fetchone()
    previous_label = prev_row["shift_label"] if prev_row else "Off"

    cur.execute("DELETE FROM schedule WHERE staff_id=%s AND date=%s", (staff_id, date_str))
    time_range = None
    if label != "Off":
        time_range = SHIFT_TIME_RANGES[label]
        cur.execute(
            "INSERT INTO schedule (staff_id, date, shift_label, time_range, detail) VALUES (%s,%s,%s,%s,%s)",
            (staff_id, date_str, label, time_range, None),
        )
    action = f"Edited {name}'s {entry_date.strftime('%b')} {entry_date.day} shift"
    record_schedule_edit(cur, entry_date.year, entry_date.month, action)
    record_audit(cur, "Edited shift", f"{name} · {date_str}", {"from": previous_label, "to": label})
    db.commit()
    return jsonify({"status": "ok", "label": label, "time_range": time_range})


@app.route("/api/schedule")
@login_required
def api_schedule():
    year = int(request.args.get("year"))
    month = int(request.args.get("month"))
    db = get_db()
    month_roster = group_for_schedule(roster_for_month(db, year, month))
    names = [s["name"] for s in month_roster]
    days = fetch_schedule_days(db, year, month, names)
    staff_counts = compute_staff_counts(days, names)
    return jsonify(
        {
            "days": days,
            "staff_counts": staff_counts,
            "staff": hide_targets(month_roster),
            "last_edited": fetch_schedule_edit(db.cursor(), year, month),
        }
    )


@app.route("/api/has-schedule")
@login_required
def api_has_schedule():
    year = int(request.args.get("year"))
    month = int(request.args.get("month"))
    first_day = date(year, month, 1)
    last_day_num = calendar.monthrange(year, month)[1]
    last_day = date(year, month, last_day_num)
    db = get_db()
    cur = db.cursor()
    cur.execute(
        "SELECT COUNT(*) as c FROM schedule WHERE date BETWEEN %s AND %s",
        (first_day.isoformat(), last_day.isoformat()),
    )
    exists = cur.fetchone()["c"] > 0
    return jsonify({"exists": exists})


@app.route("/api/payroll")
@payroll_view_required
def api_payroll():
    year = int(request.args.get("year"))
    month = int(request.args.get("month"))
    payday = int(request.args.get("payday"))
    if payday not in (10, 25):
        return jsonify({"status": "error", "message": "payday must be 10 or 25"}), 400
    start, end, pay_date = payroll_period_range(year, month, payday)
    db = get_db()
    return jsonify(compute_payroll(db, start, end, pay_date))


@app.route("/api/payroll/bank/<name>")
@payroll_view_required
def api_payroll_bank(name):
    """One person's bank details, for the button beside their name on the
    payroll table. Fetched on click rather than carried in the payroll
    payload, so the details only travel when someone asks for them."""
    cur = get_db().cursor()
    cur.execute(
        """SELECT name, full_name, bank_name, bank_account_name, bank_account_number
           FROM staff WHERE name=%s""",
        (name,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "Unknown staff member"}), 404
    return jsonify(dict(row))


@app.route("/api/payroll/cup-quota", methods=["POST"])
@superuser_required
def api_payroll_cup_quota_set():
    """Set the daily cup quota from a date onward. Days before that date keep
    the quota they had, so a bonus already paid doesn't change."""
    data = request.get_json(force=True)
    try:
        quota = int(str(data.get("quota")).strip().replace(",", ""))
        if not 0 <= quota <= 1_000_000:
            raise ValueError
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Quota needs to be a whole number of cups."}), 400
    effective_from = (data.get("effective_from") or "").strip()
    try:
        date.fromisoformat(effective_from)
    except ValueError:
        return jsonify({"status": "error", "message": "Pick the date the new quota starts."}), 400
    db = get_db()
    cur = db.cursor()
    before = cup_quota_on(fetch_cup_quota_changes(cur), effective_from)
    cur.execute(
        """INSERT INTO cup_quota_changes (effective_from, quota, set_by) VALUES (%s,%s,%s)
           ON CONFLICT (effective_from) DO UPDATE SET quota=EXCLUDED.quota, set_by=EXCLUDED.set_by, set_at=NOW()""",
        (effective_from, quota, session.get("display_name") or "Unknown"),
    )
    record_audit(cur, "Set cup quota", f"from {effective_from}", {"quota": {"from": before, "to": quota}})
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/payroll/cup-settings", methods=["POST"])
@superuser_required
def api_payroll_cup_settings_set():
    """The Cup bonus settings popup: the daily quota and each operator's Printer
    and Checker rate, all from one date onward, saved together or not at all.
    Anything left out (or sent as it already is) is not touched, and days before
    the date keep the settings they had."""
    data = request.get_json(force=True)
    effective_from = (data.get("effective_from") or "").strip()
    try:
        date.fromisoformat(effective_from)
    except ValueError:
        return jsonify({"status": "error", "message": "Pick the date these changes start."}), 400

    quota = None
    if str(data.get("quota", "")).strip() != "":
        try:
            quota = int(str(data.get("quota")).strip().replace(",", ""))
            if not 0 <= quota <= 1_000_000:
                raise ValueError
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "Quota needs to be a whole number of cups."}), 400

    roster_now = roster_by_name(False)
    rate_rows = []
    for item in data.get("rates") or []:
        person = roster_now.get(item.get("name"))
        if person is None or schedule_group(person) != "printing":
            return jsonify({"status": "error", "message": "Pick a machine operator."}), 400
        try:
            rate_rows.append((person, _cup_rate_value(item.get("printer"), "Printer"), _cup_rate_value(item.get("checker"), "Checker")))
        except ValueError as exc:
            return jsonify({"status": "error", "message": f"{person['name']}: {exc}"}), 400

    db = get_db()
    cur = db.cursor()
    who = session.get("display_name") or "Unknown"
    changes = {}
    if quota is not None:
        before = cup_quota_on(fetch_cup_quota_changes(cur), effective_from)
        if before != quota:
            cur.execute(
                """INSERT INTO cup_quota_changes (effective_from, quota, set_by) VALUES (%s,%s,%s)
                   ON CONFLICT (effective_from) DO UPDATE SET quota=EXCLUDED.quota, set_by=EXCLUDED.set_by, set_at=NOW()""",
                (effective_from, quota, who),
            )
            changes["quota"] = {"from": before, "to": quota}
    rates_before = fetch_cup_rate_changes(cur)
    for person, printer, checker in rate_rows:
        was = (
            cup_rate_on(rates_before, person["id"], effective_from, "Printer"),
            cup_rate_on(rates_before, person["id"], effective_from, "Checker"),
        )
        if was == (printer, checker):
            continue
        cur.execute(
            """INSERT INTO cup_rate_changes (staff_id, effective_from, printer_rate, checker_rate, set_by)
               VALUES (%s,%s,%s,%s,%s)
               ON CONFLICT (staff_id, effective_from) DO UPDATE SET
                 printer_rate=EXCLUDED.printer_rate, checker_rate=EXCLUDED.checker_rate,
                 set_by=EXCLUDED.set_by, set_at=NOW()""",
            (person["id"], effective_from, printer, checker, who),
        )
        changes[person["name"]] = {"printer": {"from": was[0], "to": printer}, "checker": {"from": was[1], "to": checker}}
    if changes:
        record_audit(cur, "Set cup bonus settings", f"from {effective_from}", changes)
    db.commit()
    return jsonify({"status": "ok", "changed": bool(changes)})


@app.route("/api/payroll/cup-quota/<effective_from>", methods=["DELETE"])
@superuser_required
def api_payroll_cup_quota_delete(effective_from):
    """Take a quota change back out, so those days use the quota before it."""
    try:
        date.fromisoformat(effective_from)
    except ValueError:
        return jsonify({"status": "error", "message": "That is not a date."}), 400
    db = get_db()
    cur = db.cursor()
    cur.execute("DELETE FROM cup_quota_changes WHERE effective_from=%s RETURNING quota", (effective_from,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such quota change."}), 404
    record_audit(cur, "Removed a cup quota change", f"from {effective_from}", {"quota": row["quota"]})
    db.commit()
    return jsonify({"status": "ok"})


def _cup_rate_value(raw, label):
    try:
        value = round(float(str(raw).strip()), 3)
    except (TypeError, ValueError):
        raise ValueError(f"{label} rate needs to be an amount per cup, like 0.15.")
    if not 0 <= value <= 100:
        raise ValueError(f"{label} rate looks wrong - it is pesos per cup.")
    return value


@app.route("/api/payroll/cup-rate", methods=["POST"])
@superuser_required
def api_payroll_cup_rate_set():
    """Set one operator's Printer and Checker bonus per cup from a date
    onward. Cutoffs before that date keep the rates they had."""
    data = request.get_json(force=True)
    try:
        printer = _cup_rate_value(data.get("printer"), "Printer")
        checker = _cup_rate_value(data.get("checker"), "Checker")
        effective_from = (data.get("effective_from") or "").strip()
        date.fromisoformat(effective_from)
    except ValueError as exc:
        message = str(exc) if "rate" in str(exc) else "Pick the date the new rates start."
        return jsonify({"status": "error", "message": message}), 400
    person = roster_by_name(False).get(data.get("name"))
    if person is None or schedule_group(person) != "printing":
        return jsonify({"status": "error", "message": "Pick a machine operator."}), 400
    db = get_db()
    cur = db.cursor()
    before = fetch_cup_rate_changes(cur)
    was = (cup_rate_on(before, person["id"], effective_from, "Printer"), cup_rate_on(before, person["id"], effective_from, "Checker"))
    cur.execute(
        """INSERT INTO cup_rate_changes (staff_id, effective_from, printer_rate, checker_rate, set_by)
           VALUES (%s,%s,%s,%s,%s)
           ON CONFLICT (staff_id, effective_from) DO UPDATE SET
             printer_rate=EXCLUDED.printer_rate, checker_rate=EXCLUDED.checker_rate,
             set_by=EXCLUDED.set_by, set_at=NOW()""",
        (person["id"], effective_from, printer, checker, session.get("display_name") or "Unknown"),
    )
    record_audit(
        cur, "Set cup bonus rates", f"{person['name']} from {effective_from}",
        {"printer": {"from": was[0], "to": printer}, "checker": {"from": was[1], "to": checker}},
    )
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/payroll/cup-rate/<name>/<effective_from>", methods=["DELETE"])
@superuser_required
def api_payroll_cup_rate_delete(name, effective_from):
    """Take a rate change back out, so those days use the rates before it."""
    try:
        date.fromisoformat(effective_from)
    except ValueError:
        return jsonify({"status": "error", "message": "That is not a date."}), 400
    person = roster_by_name().get(name)
    if person is None:
        return jsonify({"status": "error", "message": "No such person."}), 404
    db = get_db()
    cur = db.cursor()
    cur.execute(
        "DELETE FROM cup_rate_changes WHERE staff_id=%s AND effective_from=%s RETURNING printer_rate, checker_rate",
        (person["id"], effective_from),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such rate change."}), 404
    record_audit(
        cur, "Removed a cup bonus rate change", f"{name} from {effective_from}",
        {"printer": float(row["printer_rate"]), "checker": float(row["checker_rate"])},
    )
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/schedule/holiday-staffing")
@manager_required
def api_holiday_staffing_preview():
    """What putting the upcoming holidays on the skeleton crew would change in
    schedules that already exist. Only holidays from today on; nothing is
    written."""
    cur = get_db().cursor()
    today = date.today()
    plans = plan_holiday_staffing(cur, today, today + timedelta(days=200))
    return jsonify({"plans": plans})


@app.route("/api/schedule/holiday-staffing", methods=["POST"])
@manager_required
def api_holiday_staffing_apply():
    """Apply the skeleton crew to the holidays on `dates` (or all upcoming
    ones). A snapshot of each affected month is saved first, so the schedule
    can be restored from the Snapshots menu."""
    data = request.get_json(force=True) or {}
    db = get_db()
    cur = db.cursor()
    today = date.today()
    plans = plan_holiday_staffing(cur, today, today + timedelta(days=200))
    wanted = data.get("dates")
    if wanted:
        plans = [p for p in plans if p["date"] in wanted]
    if not plans:
        return jsonify({"status": "ok", "applied": 0})

    months = sorted({(int(p["date"][:4]), int(p["date"][5:7])) for p in plans})
    for year, month in months:
        first = date(year, month, 1)
        last = date(year, month, calendar.monthrange(year, month)[1])
        cur.execute(
            """SELECT staff.name, schedule.date, schedule.shift_label, schedule.time_range, schedule.detail
               FROM schedule JOIN staff ON schedule.staff_id = staff.id
               WHERE schedule.date BETWEEN %s AND %s ORDER BY schedule.date""",
            (first.isoformat(), last.isoformat()),
        )
        rows = [dict(r) for r in cur.fetchall()]
        cur.execute(
            "INSERT INTO schedule_snapshots (year, month, label, data) VALUES (%s,%s,%s,%s)",
            (year, month, datetime.now().strftime("before-holiday-staffing-%m-%d-%Y-%H-%M-%S"), Json(rows)),
        )
    apply_holiday_staffing(cur, plans)
    for year, month in months:
        record_schedule_edit(cur, year, month, "Applied holiday staffing")
    record_audit(
        cur, "Applied holiday staffing", ", ".join(p["date"] for p in plans),
        {p["date"]: {"off": [r["name"] for r in p["remove"]], "on": [a["name"] for a in p["add"]],
                     "changed": [c["name"] for c in p["change"]]} for p in plans},
    )
    db.commit()
    return jsonify({"status": "ok", "applied": len(plans)})


def _holiday_row(r):
    return {"date": r["date"].isoformat(), "name": r["name"], "type": r["type"], "set_by": r["set_by"],
            "weekday": r["date"].strftime("%A")}


@app.route("/api/payroll/holidays")
@payroll_view_required
def api_holidays():
    """One year's holidays, with the holiday pay switch and start date."""
    try:
        year = int(request.args.get("year") or date.today().year)
    except ValueError:
        year = date.today().year
    cur = get_db().cursor()
    cur.execute("SELECT date, name, type, set_by FROM holidays WHERE date BETWEEN %s AND %s ORDER BY date",
                (date(year, 1, 1), date(year, 12, 31)))
    rows = [_holiday_row(r) for r in cur.fetchall()]
    cur.execute("SELECT 1 FROM holiday_seeded_years WHERE year=%s", (year,))
    seeded = cur.fetchone() is not None
    st = holiday_settings(cur)
    return jsonify({
        "year": year, "holidays": rows, "seeded": seeded,
        "enabled": st["enabled"], "pay_from": st["pay_from"].isoformat(), "pay_unworked": st["pay_unworked"],
    })


@app.route("/api/payroll/holidays", methods=["POST"])
@superuser_required
def api_holiday_save():
    """Add a holiday, or change one that is already on that date."""
    data = request.get_json(force=True)
    name = (data.get("name") or "").strip()
    kind = data.get("type")
    try:
        day = date.fromisoformat((data.get("date") or "").strip())
    except ValueError:
        return jsonify({"status": "error", "message": "Pick the date."}), 400
    if not name:
        return jsonify({"status": "error", "message": "Give the holiday a name."}), 400
    if kind not in ("regular", "special"):
        return jsonify({"status": "error", "message": "Choose regular holiday or special non-working day."}), 400
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name, type FROM holidays WHERE date=%s", (day,))
    before = cur.fetchone()
    cur.execute(
        """INSERT INTO holidays (date, name, type, set_by) VALUES (%s,%s,%s,%s)
           ON CONFLICT (date) DO UPDATE SET name=EXCLUDED.name, type=EXCLUDED.type, set_by=EXCLUDED.set_by""",
        (day, name, kind, session.get("display_name") or "Unknown"),
    )
    record_audit(cur, "Changed a holiday" if before else "Added a holiday", f"{name} - {day.isoformat()}",
                 {"type": {"from": before["type"], "to": kind} if before else kind})
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/payroll/holidays/<day>", methods=["DELETE"])
@superuser_required
def api_holiday_delete(day):
    try:
        d = date.fromisoformat(day)
    except ValueError:
        return jsonify({"status": "error", "message": "That is not a date."}), 400
    db = get_db()
    cur = db.cursor()
    cur.execute("DELETE FROM holidays WHERE date=%s RETURNING name, type", (d,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No holiday on that date."}), 404
    record_audit(cur, "Removed a holiday", f"{row['name']} - {day}", {"type": row["type"]})
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/payroll/holidays/seed", methods=["POST"])
@superuser_required
def api_holidays_seed():
    """Add a year's standard holidays - only the ones not already there."""
    try:
        year = int((request.get_json(force=True) or {}).get("year"))
        if not 2020 <= year <= 2100:
            raise ValueError
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Pick a year."}), 400
    db = get_db()
    cur = db.cursor()
    added = seed_standard_holidays(cur, year, session.get("display_name") or "standard list")
    record_audit(cur, "Added the standard holidays", str(year), {"added": added})
    db.commit()
    return jsonify({"status": "ok", "added": added})


@app.route("/api/payroll/holidays/settings", methods=["POST"])
@superuser_required
def api_holiday_settings():
    """The holiday pay switch, and the date it starts from. Cutoffs before that
    date are never changed by holidays."""
    data = request.get_json(force=True)
    db = get_db()
    cur = db.cursor()
    before = holiday_settings(cur)
    changes = {}
    if "enabled" in data:
        enabled = bool(data["enabled"])
        cur.execute(
            "INSERT INTO payroll_settings (key, value) VALUES ('holiday_pay_enabled', %s) "
            "ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", ("1" if enabled else "0",))
        changes["enabled"] = {"from": before["enabled"], "to": enabled}
    if "pay_unworked" in data:
        pay_unworked = bool(data["pay_unworked"])
        cur.execute(
            "INSERT INTO payroll_settings (key, value) VALUES ('holiday_pay_unworked', %s) "
            "ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", ("1" if pay_unworked else "0",))
        changes["pay_unworked"] = {"from": before["pay_unworked"], "to": pay_unworked}
    if "pay_from" in data:
        try:
            pay_from = date.fromisoformat((data["pay_from"] or "").strip())
        except ValueError:
            return jsonify({"status": "error", "message": "Pick the date holiday pay starts."}), 400
        cur.execute(
            "INSERT INTO payroll_settings (key, value) VALUES ('holiday_pay_from', %s) "
            "ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", (pay_from.isoformat(),))
        changes["pay_from"] = {"from": before["pay_from"].isoformat(), "to": pay_from.isoformat()}
    if changes:
        record_audit(cur, "Changed holiday pay settings", None, changes)
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/payroll/mine")
@login_required
def api_my_payroll():
    """One staff member's own figures for a cutoff, and nobody else's.

    Deliberately not a filtered view of /api/payroll: that route is
    manager-gated and returns the whole team, so reusing it would mean
    trusting the client to discard the rest. Here the other rows never
    leave the server."""
    staff_name = session.get("staff_name")
    if not staff_name:
        # the superuser and outside viewers have no payslip of their own
        return jsonify({"status": "error", "message": "This account has no payroll record"}), 400

    payday = int(request.args.get("payday") or 10)
    if payday not in (10, 25):
        return jsonify({"status": "error", "message": "payday must be 10 or 25"}), 400
    year = int(request.args.get("year") or date.today().year)
    month = int(request.args.get("month") or date.today().month)

    start, end, pay_date = payroll_period_range(year, month, payday)
    db = get_db()
    payroll = compute_payroll(db, start, end, pay_date)
    row = next((p for p in payroll["staff"] if p["name"] == staff_name), None)
    if row is None:
        return jsonify({"status": "error", "message": "No payroll record found"}), 404

    cur = db.cursor()
    cur.execute(
        """SELECT COUNT(*) AS c FROM payroll_extras
           JOIN staff ON staff.id = payroll_extras.staff_id
           WHERE pay_date=%s AND staff.name=%s""",
        (pay_date.isoformat(), staff_name),
    )
    return jsonify(
        {
            "period_start": start.isoformat(),
            "period_end": end.isoformat(),
            "pay_date": pay_date.isoformat(),
            # until the cutoff is saved these are a running estimate, and
            # the view says so rather than implying a final figure
            "final": cur.fetchone()["c"] > 0,
            "ot_rate": OT_HOURLY_RATE,
            "row": row,
        }
    )


@app.route("/api/payroll/13th-month")
@payroll_view_required
def api_thirteenth_month():
    year = int(request.args.get("year") or date.today().year)
    db = get_db()
    return jsonify(compute_thirteenth_month(db, year))


def _save_cup_day_shifts(cur, days):
    """Replace the shifts of each day sent: [{date, shifts: [{shift_no,
    quantity, printers: [name], checkers: [name]}]}]. An empty shifts list
    puts a day back on the original rule. Only machine operators can be
    named, and nobody can be both Printer and Checker in the same shift.
    Returns {date: summary} of what changed, for the audit trail."""
    summary = {}
    machine = {s["name"]: s["id"] for s in roster(False) if schedule_group(s) == "printing"}
    for day in days:
        d_iso = day.get("date")
        try:
            date.fromisoformat(d_iso)
        except (TypeError, ValueError):
            continue
        shifts = day.get("shifts") or []
        if len(shifts) > 3:
            raise ValueError("A day can have at most 3 shifts.")
        cur.execute("DELETE FROM cup_day_shifts WHERE date=%s", (d_iso,))  # cascades the names
        if not shifts:
            summary[d_iso] = "back to the schedule's roles"
            continue
        total = 0
        parts = []
        for n, sh in enumerate(shifts, 1):
            qty = max(0, int(sh.get("quantity") or 0))
            printers = list(dict.fromkeys(sh.get("printers") or []))
            checkers = list(dict.fromkeys(sh.get("checkers") or []))
            if set(printers) & set(checkers):
                raise ValueError("Someone can't be both Printer and Checker in the same shift.")
            for name in printers + checkers:
                if name not in machine:
                    raise ValueError(f"{name} isn't a machine operator.")
            cur.execute("INSERT INTO cup_day_shifts (date, shift_no, quantity) VALUES (%s,%s,%s)", (d_iso, n, qty))
            for name in printers:
                cur.execute(
                    "INSERT INTO cup_day_shift_staff (date, shift_no, staff_id, role) VALUES (%s,%s,%s,'Printer')",
                    (d_iso, n, machine[name]),
                )
            for name in checkers:
                cur.execute(
                    "INSERT INTO cup_day_shift_staff (date, shift_no, staff_id, role) VALUES (%s,%s,%s,'Checker')",
                    (d_iso, n, machine[name]),
                )
            total += qty
            parts.append({"shift": n, "cups": qty, "printers": printers, "checkers": checkers})
        # the day's total keeps cup_counts in step, for anything that reads it
        cur.execute(
            "INSERT INTO cup_counts (date, quantity) VALUES (%s, %s) "
            "ON CONFLICT(date) DO UPDATE SET quantity=excluded.quantity",
            (d_iso, total),
        )
        summary[d_iso] = parts
    return summary


@app.route("/api/payroll/save", methods=["POST"])
@superuser_required
def api_payroll_save():
    data = request.get_json(force=True)
    pay_date = data.get("pay_date")
    try:
        date.fromisoformat(pay_date)
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "Invalid pay_date"}), 400

    db = get_db()
    cur = db.cursor()

    # snapshot the figures already saved for this cutoff so the audit
    # entry can show which numbers moved - payroll is the place where
    # "who changed this and what was it before?" actually matters
    cur.execute(
        """SELECT staff.name, ot_hours, undertime_hours, sss, pagibig, philhealth, hmo,
                  error_deduction, cash_advance, manual_bonus, christmas_bonus, thirteenth_month
           FROM payroll_extras JOIN staff ON staff.id = payroll_extras.staff_id
           WHERE pay_date=%s""",
        (pay_date,),
    )
    before_by_name = {r["name"]: {k: v for k, v in dict(r).items() if k != "name"} for r in cur.fetchall()}

    for row in data.get("cup_counts", []):
        cur.execute(
            "INSERT INTO cup_counts (date, quantity) VALUES (%s, %s) "
            "ON CONFLICT(date) DO UPDATE SET quantity=excluded.quantity",
            (row.get("date"), int(row.get("quantity") or 0)),
        )

    try:
        shift_days = _save_cup_day_shifts(cur, data.get("cup_shifts") or [])
    except ValueError as exc:
        db.rollback()
        return jsonify({"status": "error", "message": str(exc)}), 400

    PAYROLL_FIELDS = (
        "ot_hours", "undertime_hours", "sss", "pagibig", "philhealth", "hmo",
        "error_deduction", "cash_advance", "manual_bonus", "christmas_bonus", "thirteenth_month",
    )
    changes = {}

    staff_by_name = roster_by_name()
    for row in data.get("staff", []):
        name = row.get("name")
        if name not in staff_by_name:
            continue

        before = before_by_name.get(name, {f: 0 for f in PAYROLL_FIELDS})
        person_changes = {}
        for field in PAYROLL_FIELDS:
            if field not in row:  # not sent: left as it is
                continue
            was, now = float(before.get(field) or 0), float(row.get(field) or 0)
            if was != now:
                person_changes[field] = {"from": was, "to": now}
        if person_changes:
            changes[name] = person_changes

        cur.execute("SELECT id FROM staff WHERE name=%s", (name,))
        staff_id = cur.fetchone()["id"]
        # blank / not sent = nothing entered, so the payroll keeps working it out
        raw_13th = row.get("thirteenth_month")
        thirteenth_value = None if raw_13th in (None, "") else max(0.0, float(raw_13th))
        # overtime is entered in its own popup, by day; only touch the saved
        # figure when a caller really sends one
        ot_set = "ot_hours=excluded.ot_hours, " if "ot_hours" in row else ""
        # the Christmas bonus column is only on the screen when it is ticked, so
        # a save that doesn't send it leaves the saved figure alone
        xmas_set = "christmas_bonus=excluded.christmas_bonus, " if "christmas_bonus" in row else ""
        cur.execute(
            f"""INSERT INTO payroll_extras (staff_id, pay_date, ot_hours, undertime_hours, sss, pagibig, philhealth, hmo, error_deduction, cash_advance, manual_bonus, christmas_bonus, thirteenth_month)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
               ON CONFLICT(staff_id, pay_date) DO UPDATE SET
                 {ot_set}{xmas_set}undertime_hours=excluded.undertime_hours,
                 sss=excluded.sss, pagibig=excluded.pagibig,
                 philhealth=excluded.philhealth, hmo=excluded.hmo, error_deduction=excluded.error_deduction,
                 cash_advance=excluded.cash_advance, manual_bonus=excluded.manual_bonus,
                 thirteenth_month=excluded.thirteenth_month""",
            (
                staff_id,
                pay_date,
                float(row.get("ot_hours") or 0),
                max(0.0, float(row.get("undertime_hours") or 0)),
                float(row.get("sss") or 0),
                float(row.get("pagibig") or 0),
                float(row.get("philhealth") or 0),
                float(row.get("hmo") or 0),
                float(row.get("error_deduction") or 0),
                float(row.get("cash_advance") or 0),
                float(row.get("manual_bonus") or 0),
                max(0.0, float(row.get("christmas_bonus") or 0)),
                thirteenth_value,
            ),
        )

    if shift_days:
        changes["cup_shifts"] = shift_days
    record_audit(
        cur,
        "Saved payroll",
        f"pay date {pay_date}",
        changes or {"note": "no figures changed"},
    )
    db.commit()
    return jsonify({"status": "ok"})


@app.route("/api/payroll/overtime", methods=["POST"])
@superuser_required
def api_payroll_overtime_save():
    """Save overtime for a cutoff, a day at a time. `people` is
    [{name, entries: [{date, hours}]}]; each person sent has their overtime for
    this pay date replaced by exactly those entries (none = no overtime). A date
    may be left blank for hours that have no day. Hours entered the old way - one
    figure for the cutoff - are cleared for anyone saved here, so what is on the
    screen is the only overtime there is."""
    data = request.get_json(force=True)
    try:
        pay_date = date.fromisoformat((data.get("pay_date") or "").strip())
        if pay_date.day not in (10, 25):
            raise ValueError
    except ValueError:
        return jsonify({"status": "error", "message": "That isn't a payroll date."}), 400
    start, end, _ = payroll_period_range(pay_date.year, pay_date.month, pay_date.day)

    roster_now = roster_by_name(False)
    parsed = []
    for item in data.get("people") or []:
        person = roster_now.get(item.get("name"))
        if person is None:
            continue
        entries = []
        for e in item.get("entries") or []:
            try:
                hours = round(float(str(e.get("hours")).strip() or 0), 2)
            except ValueError:
                return jsonify({"status": "error", "message": f"{person['name']}: hours need to be a number."}), 400
            if hours <= 0:
                continue  # an empty row is just dropped
            if hours > 24:
                return jsonify({"status": "error", "message": f"{person['name']}: {hours:g} hours in a day is too many."}), 400
            work = (e.get("date") or "").strip() or None
            if work:
                try:
                    day = date.fromisoformat(work)
                except ValueError:
                    return jsonify({"status": "error", "message": f"{person['name']}: {work} isn't a date."}), 400
                if not start <= day <= end:
                    return jsonify({
                        "status": "error",
                        "message": f"{person['name']}: {day:%b} {day.day} is outside this cutoff ({start:%b} {start.day} to {end:%b} {end.day}).",
                    }), 400
            entries.append((work, hours))
        entries.sort(key=lambda x: (x[0] or "9999-99-99", x[1]))
        parsed.append((person, entries))

    db = get_db()
    cur = db.cursor()
    who = session.get("display_name") or "Unknown"
    iso = pay_date.isoformat()
    changes, out = {}, []
    for person, entries in parsed:
        cur.execute("SELECT id FROM staff WHERE name=%s", (person["name"],))
        staff_id = cur.fetchone()["id"]
        cur.execute("SELECT COALESCE(SUM(hours), 0) AS h, COUNT(*) AS n FROM payroll_overtime WHERE staff_id=%s AND pay_date=%s", (staff_id, iso))
        was = cur.fetchone()
        was_hours = float(was["h"]) if was["n"] else 0.0
        if not was["n"]:
            cur.execute("SELECT ot_hours FROM payroll_extras WHERE staff_id=%s AND pay_date=%s", (staff_id, iso))
            legacy = cur.fetchone()
            was_hours = float(legacy["ot_hours"] or 0) if legacy else 0.0
        cur.execute("DELETE FROM payroll_overtime WHERE staff_id=%s AND pay_date=%s", (staff_id, iso))
        for work, hours in entries:
            cur.execute(
                "INSERT INTO payroll_overtime (staff_id, pay_date, work_date, hours, created_by) VALUES (%s,%s,%s,%s,%s)",
                (staff_id, iso, work, hours, who),
            )
        cur.execute("UPDATE payroll_extras SET ot_hours=0 WHERE staff_id=%s AND pay_date=%s", (staff_id, iso))
        total = round(sum(h for _, h in entries), 2)
        if round(was_hours, 2) != total or was["n"] != len(entries):
            changes[person["name"]] = {"overtime hours": {"from": round(was_hours, 2), "to": total}, "days": len(entries)}
        out.append({"name": person["name"], "ot_hours": total, "entries": [{"date": w, "hours": h} for w, h in entries]})
    if changes:
        record_audit(cur, "Saved overtime", f"pay date {iso}", changes)
    db.commit()
    return jsonify({"status": "ok", "people": out})


def _freeze_cutoff_extras(cur, payroll, pay_date):
    """Closing a cutoff ("Payroll credited") writes down the figures on screen
    for everyone who has none saved, so a later change to somebody's standing
    SSS amount, or to the schedule behind a 13th month figure, cannot move a
    cutoff that has been paid. Figures already saved are left as they are,
    except a 13th month that was still being worked out."""
    iso = pay_date.isoformat()
    cur.execute("SELECT staff_id FROM payroll_extras WHERE pay_date=%s", (iso,))
    have = {r["staff_id"] for r in cur.fetchall()}
    cur.execute("SELECT id, name FROM staff WHERE active")
    ids = {r["name"]: r["id"] for r in cur.fetchall()}
    applies = payroll.get("thirteenth_month_applies")
    for p in payroll["staff"]:
        sid = ids.get(p["name"])
        if sid is None:
            continue
        thirteenth = p["thirteenth_month"] if applies else None
        if sid in have:
            if applies:
                cur.execute(
                    "UPDATE payroll_extras SET thirteenth_month=%s WHERE staff_id=%s AND pay_date=%s AND thirteenth_month IS NULL",
                    (thirteenth, sid, iso),
                )
            continue
        cur.execute(
            """INSERT INTO payroll_extras (staff_id, pay_date, ot_hours, undertime_hours, sss, pagibig, philhealth, hmo,
                                           error_deduction, cash_advance, manual_bonus, christmas_bonus, thirteenth_month)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
            (sid, iso, p["ot_hours"], p["undertime_hours"], p["sss"], p["pagibig"], p["philhealth"], p["hmo"],
             p["error_deduction"], p["cash_advance"], p["manual_bonus"], p.get("christmas_bonus") or 0, thirteenth),
        )


def _payroll_cutoff_from_request(data):
    year, month, payday = int(data.get("year")), int(data.get("month")), int(data.get("payday"))
    if payday not in (10, 25) or not 1 <= month <= 12:
        raise ValueError("That isn't a real payroll cutoff.")
    return (year, month, payday, *payroll_period_range(year, month, payday))


@app.route("/api/payroll/credited")
@payroll_view_required
def api_payroll_credited_state():
    try:
        year, month, payday, start, end, pay_date = _payroll_cutoff_from_request(request.args)
    except (TypeError, ValueError) as exc:
        return jsonify({"status": "error", "message": str(exc)}), 400
    cur = get_db().cursor()
    cur.execute("SELECT total, credited_at, credited_by FROM payroll_credits WHERE pay_date=%s", (pay_date,))
    row = cur.fetchone()
    return jsonify(
        {
            "credited": row is not None,
            "total": float(row["total"]) if row else None,
            "credited_at": row["credited_at"].isoformat() if row else None,
            "credited_by": row["credited_by"] if row else None,
        }
    )


@app.route("/api/payroll/credited", methods=["POST"])
@superuser_required
def api_payroll_credited():
    """"Payroll credited": this cutoff's total net pay is what went into
    people's accounts, so it counts toward Salary in Monthly OpEx. A month's
    Salary is the total of every credited cutoff paid in that month (the
    10th and the 25th). Pressing it again after a correction refreshes the
    figure. `dry_run` reports the effect without saving anything."""
    data = request.get_json(force=True)
    try:
        year, month, payday, start, end, pay_date = _payroll_cutoff_from_request(data)
    except (TypeError, ValueError) as exc:
        return jsonify({"status": "error", "message": str(exc)}), 400
    dry_run = bool(data.get("dry_run"))

    db = get_db()
    cur = db.cursor()
    payroll = compute_payroll(db, start, end, pay_date)
    total = round(sum(p["net_pay"] for p in payroll["staff"]), 2)

    cur.execute(
        "SELECT COALESCE(SUM(total), 0) AS t FROM payroll_credits "
        "WHERE EXTRACT(YEAR FROM pay_date)=%s AND EXTRACT(MONTH FROM pay_date)=%s AND pay_date<>%s",
        (year, month, pay_date),
    )
    month_salary = round(float(cur.fetchone()["t"]) + total, 2)
    cur.execute("SELECT salary FROM ops_monthly_opex WHERE year=%s AND month=%s", (year, month))
    existing = cur.fetchone()
    current_salary = float(existing["salary"]) if existing and existing["salary"] is not None else None

    if dry_run:
        return jsonify({"status": "ok", "dry_run": True, "total": total, "month_salary": month_salary, "current_salary": current_salary})

    _freeze_cutoff_extras(cur, payroll, pay_date)
    cur.execute(
        """INSERT INTO payroll_credits (pay_date, total, credited_by) VALUES (%s,%s,%s)
           ON CONFLICT (pay_date) DO UPDATE SET total=EXCLUDED.total, credited_at=NOW(), credited_by=EXCLUDED.credited_by""",
        (pay_date, total, session.get("display_name")),
    )
    cur.execute(
        """INSERT INTO ops_monthly_opex (year, month, salary) VALUES (%s,%s,%s)
           ON CONFLICT (year, month) DO UPDATE SET salary=EXCLUDED.salary, updated_at=NOW()""",
        (year, month, month_salary),
    )
    record_audit(
        cur, "Payroll credited", f"pay date {pay_date}",
        {"cutoff_total": total, "salary_for_month": month_salary, "was": current_salary},
    )
    db.commit()
    return jsonify({"status": "ok", "total": total, "month_salary": month_salary, "current_salary": current_salary})


@app.route("/api/payroll/pdf")
@superuser_required
def api_payroll_pdf():
    year = int(request.args.get("year"))
    month = int(request.args.get("month"))
    payday = int(request.args.get("payday"))
    if payday not in (10, 25):
        return jsonify({"status": "error", "message": "payday must be 10 or 25"}), 400
    start, end, pay_date = payroll_period_range(year, month, payday)
    db = get_db()
    payroll = compute_payroll(db, start, end, pay_date)

    from payroll_pdf import build_payroll_pdf

    period_label = f"{start.strftime('%b %d')} - {end.strftime('%b %d, %Y')}"
    pay_date_label = pay_date.strftime("%B %d, %Y")
    pdf_bytes = build_payroll_pdf(BUSINESS_NAME, period_label, pay_date_label, payroll["staff"], OT_HOURLY_RATE)

    from flask import Response

    filename = f"payslips-{pay_date.isoformat()}.pdf"
    return Response(
        pdf_bytes,
        mimetype="application/pdf",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )


def _chunk_days_for_pdf(days, year, month, chunk_size=PDF_DAYS_PER_PAGE, max_chunk_size=PDF_MAX_DAYS_PER_PAGE):
    """Split days into print-page chunks. Precomputes each day's
    entries_by_name (so the template can do a plain dict lookup per
    staff member) and a human-readable date-range label per chunk.

    A trailing chunk that would otherwise be tiny (e.g. day 31 alone)
    is merged into the previous page instead, up to max_chunk_size."""
    chunks = []
    i, n = 0, len(days)
    while i < n:
        size = n - i if n - i <= max_chunk_size else chunk_size
        chunk_days = days[i : i + size]
        i += size
        for d in chunk_days:
            d["entries_by_name"] = {e["name"]: e for e in d["entries"]}
        first_date = date(year, month, chunk_days[0]["day_num"])
        last_date = date(year, month, chunk_days[-1]["day_num"])
        if first_date == last_date:
            range_label = first_date.strftime("%b %d, %Y")
        else:
            range_label = f"{first_date.strftime('%b %d')} - {last_date.strftime('%b %d, %Y')}"
        chunks.append({"days": chunk_days, "range_label": range_label})
    return chunks


@app.route("/api/schedule/pdf")
@login_required
def api_schedule_pdf():
    year = int(request.args.get("year"))
    month = int(request.args.get("month"))
    db = get_db()
    month_roster = group_for_schedule(roster_for_month(db, year, month))
    days = fetch_schedule_days(db, year, month, [s["name"] for s in month_roster])

    month_name = date(year, month, 1).strftime("%B %Y")
    day_chunks = _chunk_days_for_pdf(days, year, month)

    html = render_template(
        "print_schedule.html",
        business_name=BUSINESS_NAME,
        month_name=month_name,
        staff=month_roster,
        staff_groups=schedule_group_runs(month_roster),
        day_chunks=day_chunks,
        chip_classes=CHIP_CLASSES,
    )

    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": PDF_VIEWPORT_WIDTH, "height": PDF_VIEWPORT_HEIGHT})
        page.set_content(html, wait_until="networkidle")
        page.emulate_media(media="screen")  # sidesteps print stylesheet quirks (e.g. background suppression)
        page.wait_for_timeout(200)
        pdf_bytes = page.pdf(
            format="A4",
            landscape=True,
            print_background=True,
            scale=PDF_SCALE,
            margin={"top": "0mm", "bottom": "0mm", "left": "0mm", "right": "0mm"},
        )
        browser.close()

    from flask import Response

    filename = f"duty-roster-{year}-{month:02d}.pdf"
    return Response(
        pdf_bytes,
        mimetype="application/pdf",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )

# ---------------------------------------------------------------------------
# Products - the price list, and the catalogue clients browse at /shop.
#
# One source of truth: the staff screens write these tables and /shop reads
# them, so a change here is what a client sees next time they open the page.
# Costs and suppliers sit in catalog_costs, which only the superuser's
# screens read; /shop selects from the other three tables and nothing else.
# ---------------------------------------------------------------------------

CATALOG_STATUSES = ("", "new", "repriced", "incoming", "shelfed")
CATALOG_PUBLIC_BADGES = ("new", "incoming")  # the others are for the team
CATALOG_UNIT_TYPES = ("Pcs", "Pack (pcs)", "Bundle (pcs)", "Box", "Roll", "Meter", "Kilo", "Bag", "Set")
CATALOG_SETTING_DEFAULTS = {
    "show_box_prices": "1",
    "show_sku": "0",
    "intro": "Pick a category, then swipe through our products to see sizes, colors and prices.",
    "contact_url": "",
    "contact_label": "Message us",
    "contact_phone": "",
}
PRODUCT_PHOTO_MAX_PX = 900


def products_required(view):
    """The people who maintain the price list: managers and the owners.
    Co-owners stay view-only through the app-wide guard on writes."""

    @wraps(view)
    @login_required
    def wrapped(*args, **kwargs):
        if not (is_manager() or is_owner()):
            return jsonify({"status": "error", "message": "Not allowed"}), 403
        return view(*args, **kwargs)

    return wrapped


def _num_or_none(value, label):
    """A blank box means "not set"; anything else must be a number >= 0."""
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    try:
        number = float(str(value).replace(",", "").strip())
    except ValueError:
        raise ValueError(f"{label} must be a number.")
    if number < 0:
        raise ValueError(f"{label} can't be negative.")
    return round(number, 2)


def _catalog_touch(cur):
    """Stamp the catalogue as changed, so /shop (in any worker) knows to
    rebuild. A DB stamp rather than an in-memory flag: the app runs more
    than one worker, and a flag only reaches the one that saw the edit."""
    cur.execute(
        """INSERT INTO catalog_settings (key, value) VALUES ('version', %s)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value""",
        (secrets.token_hex(6),),
    )


def _catalog_settings(cur):
    out = dict(CATALOG_SETTING_DEFAULTS)
    cur.execute("SELECT key, value FROM catalog_settings WHERE key <> 'version'")
    for r in cur.fetchall():
        if r["key"] in out:
            out[r["key"]] = r["value"] if r["value"] is not None else ""
    return out


def _photo_url(row_photo, updated_at):
    if not row_photo:
        return None
    stamp = int(updated_at.timestamp()) if updated_at else 0
    return f"/static/uploads/{row_photo}?v={stamp}"


def _variant_json(r, with_costs):
    v = {
        "id": r["id"], "family_id": r["family_id"], "name": r["name"], "sku": r["sku"] or "",
        "product": r.get("product") or "", "sub": r.get("sub") or "", "sort_order": r.get("sort_order") or 0,
        "unit_price": float(r["unit_price"]) if r.get("unit_price") is not None else None,
        "size": r["size"] or "", "color": r["color"] or "", "note": r["note"] or "",
        "unit_type": r["unit_type"] or "", "qty_per_unit": float(r["qty_per_unit"]) if r["qty_per_unit"] is not None else None,
        "qty_per_box": float(r["qty_per_box"]) if r["qty_per_box"] is not None else None,
        "price": float(r["price"]) if r["price"] is not None else None,
        "box_price": float(r["box_price"]) if r["box_price"] is not None else None,
        "min_qty": float(r["min_qty"]) if r["min_qty"] is not None else None,
        "status": r["status"] or "", "is_visible": r["is_visible"],
        "photo": _photo_url(r.get("photo_filename"), r.get("updated_at")),
    }
    if with_costs:
        v["supplier"] = r.get("supplier") or ""
        v["unit_cost"] = float(r["unit_cost"]) if r.get("unit_cost") is not None else None
    return v


@app.route("/api/products")
@products_required
def api_products_list():
    cur = get_db().cursor()
    costs = bool(session.get("is_superuser"))
    cur.execute(
        """SELECT id, name, section, description, photo_filename, is_visible, sort_order, updated_at
           FROM catalog_families ORDER BY sort_order, id"""
    )
    families = [dict(r) for r in cur.fetchall()]
    by_id = {}
    for f in families:
        f["photo"] = _photo_url(f.pop("photo_filename"), f["updated_at"])
        f["updated_at"] = f["updated_at"].isoformat() if f["updated_at"] else None
        f["variants"] = []
        by_id[f["id"]] = f
    cost_cols = ", c.supplier, c.unit_cost" if costs else ""
    cost_join = "LEFT JOIN catalog_costs c ON c.variant_id = v.id" if costs else ""
    cur.execute(
        f"""SELECT v.*{cost_cols} FROM catalog_variants v {cost_join}
            ORDER BY v.sort_order, v.id"""
    )
    for r in cur.fetchall():
        if r["family_id"] in by_id:
            by_id[r["family_id"]]["variants"].append(_variant_json(dict(r), costs))
    cur.execute("SELECT name, photo_filename, updated_at FROM catalog_categories WHERE photo_filename IS NOT NULL")
    category_photos = {r["name"]: _photo_url(r["photo_filename"], r["updated_at"]) for r in cur.fetchall()}
    return jsonify({
        "families": families,
        "category_photos": category_photos,
        "settings": _catalog_settings(cur),
        "can_see_costs": costs,
        "can_import": costs,
        "unit_types": list(CATALOG_UNIT_TYPES),
    })


def _next_sort(cur, table):
    cur.execute(f"SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM {table}")
    return cur.fetchone()["n"]


def _clean_variant(data, qty=None):
    """Validated variant columns from a request body. Only keys that were
    sent are returned, so a partial update leaves the rest alone.

    The selling price is never stored from outside: it is Unit Price x Qty
    Per Unit, worked out after every save. A request that sends a pack
    `price` anyway (the add-product form does) is turned into the unit price
    that gives it; `qty` is the quantity to divide by when the request does
    not carry its own."""
    out = {}
    for key in ("name", "sku", "size", "color", "note", "unit_type", "product", "sub"):
        if key in data:
            out[key] = (data.get(key) or "").strip() or None
    if "name" in out and not out["name"]:
        raise ValueError("A product needs a name.")
    for key, label in (("qty_per_unit", "Qty per unit"), ("qty_per_box", "Qty per box"),
                       ("box_price", "Box price"), ("min_qty", "Minimum qty")):
        if key in data:
            out[key] = _num_or_none(data.get(key), label)
    if "unit_price" in data:
        value = _num_or_none(data.get("unit_price"), "Unit price")
        out["unit_price"] = None if value is None else round(float(str(data.get("unit_price")).replace(",", "")), 4)
    elif "price" in data:
        price = _num_or_none(data.get("price"), "Price")
        per = out.get("qty_per_unit") or qty or 1
        out["unit_price"] = None if price is None else round(price / per, 4)
    if "status" in data:
        status = (data.get("status") or "").strip().lower()
        if status not in CATALOG_STATUSES:
            raise ValueError("Unknown status.")
        out["status"] = status
    if "is_visible" in data:
        out["is_visible"] = bool(data.get("is_visible"))
    return out


def _recompute_price(cur, variant_id):
    """Price = Unit Price x Qty Per Unit, the same rule as the sheet's Price
    column. Done in SQL after every write so a change to either number can
    never leave the price behind."""
    cur.execute(
        """UPDATE catalog_variants
           SET price = ROUND(unit_price * COALESCE(NULLIF(qty_per_unit, 0), 1), 2)
           WHERE id = %s""",
        (variant_id,),
    )


def _save_cost(cur, variant_id, data):
    """Supplier and unit cost - only ever from the superuser."""
    if not session.get("is_superuser") or not ("supplier" in data or "unit_cost" in data):
        return
    # only what was sent changes: setting the cost must not blank the supplier
    cur.execute("SELECT supplier, unit_cost FROM catalog_costs WHERE variant_id=%s", (variant_id,))
    had = cur.fetchone() or {}
    supplier = ((data.get("supplier") or "").strip() or None) if "supplier" in data else had.get("supplier")
    unit_cost = _num_or_none(data.get("unit_cost"), "Unit cost") if "unit_cost" in data else had.get("unit_cost")
    cur.execute(
        """INSERT INTO catalog_costs (variant_id, supplier, unit_cost) VALUES (%s,%s,%s)
           ON CONFLICT (variant_id) DO UPDATE SET supplier = EXCLUDED.supplier, unit_cost = EXCLUDED.unit_cost""",
        (variant_id, supplier, unit_cost),
    )


def _insert_variant(cur, family_id, clean, data):
    cols = {"name": clean.get("name"), "sku": None, "size": None, "color": None, "note": None, "unit_type": None,
            "product": None, "sub": None, "qty_per_unit": None, "qty_per_box": None, "unit_price": None,
            "box_price": None, "min_qty": None, "status": "", "is_visible": True}
    cols.update(clean)
    cur.execute(
        """INSERT INTO catalog_variants
             (family_id, name, sku, size, color, note, unit_type, product, sub, qty_per_unit, qty_per_box,
              unit_price, box_price, min_qty, status, is_visible, sort_order)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
        (family_id, cols["name"], cols["sku"], cols["size"], cols["color"], cols["note"], cols["unit_type"],
         cols["product"], cols["sub"], cols["qty_per_unit"], cols["qty_per_box"], cols["unit_price"],
         cols["box_price"], cols["min_qty"], cols["status"], cols["is_visible"], _next_sort(cur, "catalog_variants")),
    )
    variant_id = cur.fetchone()["id"]
    _recompute_price(cur, variant_id)
    _save_cost(cur, variant_id, data)
    return variant_id


@app.route("/api/products/families", methods=["POST"])
@products_required
def api_product_family_create():
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    section = (data.get("section") or "").strip() or "Others"
    if not name:
        return jsonify({"status": "error", "message": "Give the product a name."}), 400
    variant = dict(data.get("variant") or {})
    variant["name"] = (variant.get("name") or "").strip() or name
    db = get_db()
    cur = db.cursor()
    try:
        clean = _clean_variant(variant)
        cur.execute(
            """INSERT INTO catalog_families (name, section, description, is_visible, sort_order)
               VALUES (%s,%s,%s,%s,%s) RETURNING id""",
            (name, section, (data.get("description") or "").strip() or None,
             bool(data.get("is_visible", True)), _next_sort(cur, "catalog_families")),
        )
        family_id = cur.fetchone()["id"]
        _insert_variant(cur, family_id, clean, variant)
    except ValueError as err:
        db.rollback()
        return jsonify({"status": "error", "message": str(err)}), 400
    _catalog_touch(cur)
    record_audit(cur, "Added product", name, {"section": section})
    db.commit()
    return jsonify({"status": "ok", "id": family_id})


@app.route("/api/products/families/<int:family_id>", methods=["POST"])
@products_required
def api_product_family_update(family_id):
    data = request.get_json(silent=True) or {}
    sets, params = [], []
    for key in ("name", "section", "description"):
        if key in data:
            value = (data.get(key) or "").strip()
            if key in ("name", "section") and not value:
                return jsonify({"status": "error", "message": f"A product needs a {key}."}), 400
            sets.append(f"{key}=%s")
            params.append(value or None)
    if "is_visible" in data:
        sets.append("is_visible=%s")
        params.append(bool(data.get("is_visible")))
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name FROM catalog_families WHERE id=%s", (family_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such product."}), 404
    if sets:
        cur.execute(f"UPDATE catalog_families SET {', '.join(sets)}, updated_at=NOW() WHERE id=%s", (*params, family_id))
        _catalog_touch(cur)
        record_audit(cur, "Edited product", row["name"], {k: data.get(k) for k in ("name", "section", "description", "is_visible") if k in data})
    db.commit()
    return jsonify({"status": "ok"})


def _drop_family_photo(photo_filename):
    if photo_filename:
        path = os.path.join(UPLOAD_DIR, photo_filename)
        if os.path.exists(path):
            os.remove(path)


@app.route("/api/products/families/<int:family_id>", methods=["DELETE"])
@products_required
def api_product_family_delete(family_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name, photo_filename FROM catalog_families WHERE id=%s", (family_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such product."}), 404
    cur.execute("SELECT photo_filename FROM catalog_variants WHERE family_id=%s AND photo_filename IS NOT NULL", (family_id,))
    option_photos = [r["photo_filename"] for r in cur.fetchall()]
    cur.execute("DELETE FROM catalog_families WHERE id=%s", (family_id,))
    _catalog_touch(cur)
    record_audit(cur, "Deleted product", row["name"])
    db.commit()
    _drop_family_photo(row["photo_filename"])
    for fn in option_photos:
        _drop_family_photo(fn)
    return jsonify({"status": "ok"})


def _store_catalog_photo(file, stem):
    """Shrink an uploaded picture to web size and save it as <stem>.jpg.
    Returns (filename, None), or (None, (json, status)) when it can't be used."""
    if not file or not file.filename:
        return None, (jsonify({"status": "error", "message": "No photo uploaded."}), 400)
    ext = file.filename.rsplit(".", 1)[-1].lower() if "." in file.filename else ""
    if ext not in ALLOWED_PHOTO_EXTENSIONS:
        return None, (jsonify({"status": "error", "message": "Photo must be a PNG, JPG or WEBP image."}), 400)
    filename = f"{stem}.jpg"
    path = os.path.join(UPLOAD_DIR, filename)
    try:
        # a phone photo is several MB; the catalogue wants a few dozen KB
        from PIL import Image, ImageOps

        img = ImageOps.exif_transpose(Image.open(file.stream))
        img.thumbnail((PRODUCT_PHOTO_MAX_PX, PRODUCT_PHOTO_MAX_PX))
        if img.mode in ("RGBA", "LA", "P"):
            background = Image.new("RGB", img.size, (255, 255, 255))
            rgba = img.convert("RGBA")
            background.paste(rgba, mask=rgba.split()[-1])
            img = background
        else:
            img = img.convert("RGB")
        img.save(path, "JPEG", quality=82, optimize=True)
    except ImportError:
        filename = f"{stem}.{ext}"
        path = os.path.join(UPLOAD_DIR, filename)
        file.stream.seek(0)
        file.save(path)
    except Exception:
        return None, (jsonify({"status": "error", "message": "That file couldn't be read as an image."}), 400)
    return filename, None


@app.route("/api/products/families/<int:family_id>/photo", methods=["POST"])
@products_required
def api_product_photo_upload(family_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name, photo_filename FROM catalog_families WHERE id=%s", (family_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such product."}), 404
    filename, err = _store_catalog_photo(request.files.get("photo"), f"catalog-{family_id}")
    if err:
        return err
    if row["photo_filename"] and row["photo_filename"] != filename:
        _drop_family_photo(row["photo_filename"])
    cur.execute("UPDATE catalog_families SET photo_filename=%s, updated_at=NOW() WHERE id=%s", (filename, family_id))
    _catalog_touch(cur)
    record_audit(cur, "Updated product photo", row["name"])
    db.commit()
    cur.execute("SELECT photo_filename, updated_at FROM catalog_families WHERE id=%s", (family_id,))
    r = cur.fetchone()
    return jsonify({"status": "ok", "photo": _photo_url(r["photo_filename"], r["updated_at"])})


@app.route("/api/products/variants/<int:variant_id>/photo", methods=["POST"])
@products_required
def api_product_variant_photo_upload(variant_id):
    """A picture of one size or color - sizes often look different, so an
    option can have its own photo instead of the product's."""
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT v.name, v.photo_filename, f.name AS family_name FROM catalog_variants v
           JOIN catalog_families f ON f.id = v.family_id WHERE v.id=%s""",
        (variant_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such option."}), 404
    filename, err = _store_catalog_photo(request.files.get("photo"), f"catalog-v{variant_id}")
    if err:
        return err
    if row["photo_filename"] and row["photo_filename"] != filename:
        _drop_family_photo(row["photo_filename"])
    cur.execute("UPDATE catalog_variants SET photo_filename=%s, updated_at=NOW() WHERE id=%s", (filename, variant_id))
    _catalog_touch(cur)
    record_audit(cur, "Updated product option photo", f"{row['family_name']} - {row['name']}")
    db.commit()
    cur.execute("SELECT photo_filename, updated_at FROM catalog_variants WHERE id=%s", (variant_id,))
    r = cur.fetchone()
    return jsonify({"status": "ok", "photo": _photo_url(r["photo_filename"], r["updated_at"])})


@app.route("/api/products/variants/<int:variant_id>/photo", methods=["DELETE"])
@products_required
def api_product_variant_photo_delete(variant_id):
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT v.name, v.photo_filename, f.name AS family_name FROM catalog_variants v
           JOIN catalog_families f ON f.id = v.family_id WHERE v.id=%s""",
        (variant_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such option."}), 404
    cur.execute("UPDATE catalog_variants SET photo_filename=NULL, updated_at=NOW() WHERE id=%s", (variant_id,))
    _catalog_touch(cur)
    record_audit(cur, "Removed product option photo", f"{row['family_name']} - {row['name']}")
    db.commit()
    _drop_family_photo(row["photo_filename"])
    return jsonify({"status": "ok"})


@app.route("/api/products/categories/photo", methods=["POST"])
@products_required
def api_product_category_photo_upload():
    """The picture on a category's card on the catalog's home page."""
    name = (request.form.get("name") or "").strip()
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT 1 FROM catalog_families WHERE section=%s LIMIT 1", (name,))
    if not name or cur.fetchone() is None:
        return jsonify({"status": "error", "message": "No such category."}), 404
    cur.execute(
        """INSERT INTO catalog_categories (name) VALUES (%s)
           ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id, photo_filename""",
        (name,),
    )
    row = cur.fetchone()
    filename, err = _store_catalog_photo(request.files.get("photo"), f"catalog-cat-{row['id']}")
    if err:
        db.rollback()
        return err
    if row["photo_filename"] and row["photo_filename"] != filename:
        _drop_family_photo(row["photo_filename"])
    cur.execute("UPDATE catalog_categories SET photo_filename=%s, updated_at=NOW() WHERE id=%s", (filename, row["id"]))
    _catalog_touch(cur)
    record_audit(cur, "Updated category photo", name)
    db.commit()
    cur.execute("SELECT photo_filename, updated_at FROM catalog_categories WHERE id=%s", (row["id"],))
    r = cur.fetchone()
    return jsonify({"status": "ok", "photo": _photo_url(r["photo_filename"], r["updated_at"])})


@app.route("/api/products/categories/photo", methods=["DELETE"])
@products_required
def api_product_category_photo_delete():
    name = ((request.get_json(silent=True) or {}).get("name") or "").strip()
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id, photo_filename FROM catalog_categories WHERE name=%s", (name,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "ok"})
    cur.execute("UPDATE catalog_categories SET photo_filename=NULL, updated_at=NOW() WHERE id=%s", (row["id"],))
    _catalog_touch(cur)
    record_audit(cur, "Removed category photo", name)
    db.commit()
    _drop_family_photo(row["photo_filename"])
    return jsonify({"status": "ok"})


@app.route("/api/products/families/<int:family_id>/photo", methods=["DELETE"])
@products_required
def api_product_photo_delete(family_id):
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name, photo_filename FROM catalog_families WHERE id=%s", (family_id,))
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such product."}), 404
    cur.execute("UPDATE catalog_families SET photo_filename=NULL, updated_at=NOW() WHERE id=%s", (family_id,))
    _catalog_touch(cur)
    record_audit(cur, "Removed product photo", row["name"])
    db.commit()
    _drop_family_photo(row["photo_filename"])
    return jsonify({"status": "ok"})


@app.route("/api/products/families/<int:family_id>/variants", methods=["POST"])
@products_required
def api_product_variant_create(family_id):
    data = request.get_json(silent=True) or {}
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT name FROM catalog_families WHERE id=%s", (family_id,))
    fam = cur.fetchone()
    if fam is None:
        return jsonify({"status": "error", "message": "No such product."}), 404
    data = dict(data)
    data["name"] = (data.get("name") or "").strip() or fam["name"]
    try:
        clean = _clean_variant(data)
        variant_id = _insert_variant(cur, family_id, clean, data)
    except ValueError as err:
        db.rollback()
        return jsonify({"status": "error", "message": str(err)}), 400
    cur.execute("UPDATE catalog_families SET updated_at=NOW() WHERE id=%s", (family_id,))
    _catalog_touch(cur)
    record_audit(cur, "Added product option", f"{fam['name']} - {clean['name']}", {"price": clean.get("price")})
    db.commit()
    return jsonify({"status": "ok", "id": variant_id})


@app.route("/api/products/variants/<int:variant_id>", methods=["POST"])
@products_required
def api_product_variant_update(variant_id):
    data = request.get_json(silent=True) or {}
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT v.*, f.name AS family_name FROM catalog_variants v
           JOIN catalog_families f ON f.id = v.family_id WHERE v.id=%s""",
        (variant_id,),
    )
    old = cur.fetchone()
    if old is None:
        return jsonify({"status": "error", "message": "No such option."}), 404
    try:
        clean = _clean_variant(data, qty=float(old["qty_per_unit"]) if old["qty_per_unit"] else None)
    except ValueError as err:
        return jsonify({"status": "error", "message": str(err)}), 400
    if clean:
        sets = ", ".join(f"{k}=%s" for k in clean)
        cur.execute(f"UPDATE catalog_variants SET {sets}, updated_at=NOW() WHERE id=%s", (*clean.values(), variant_id))
    _recompute_price(cur, variant_id)
    cur.execute("SELECT unit_cost FROM catalog_costs WHERE variant_id=%s", (variant_id,))
    old_cost_row = cur.fetchone()
    old_cost = float(old_cost_row["unit_cost"]) if old_cost_row and old_cost_row["unit_cost"] is not None else None
    try:
        _save_cost(cur, variant_id, data)
    except ValueError as err:
        db.rollback()
        return jsonify({"status": "error", "message": str(err)}), 400
    cur.execute("UPDATE catalog_families SET updated_at=NOW() WHERE id=%s", (old["family_id"],))
    _catalog_touch(cur)

    costs = bool(session.get("is_superuser"))
    cost_cols = ", c.supplier, c.unit_cost" if costs else ""
    cost_join = "LEFT JOIN catalog_costs c ON c.variant_id = v.id" if costs else ""
    cur.execute(f"SELECT v.*{cost_cols} FROM catalog_variants v {cost_join} WHERE v.id=%s", (variant_id,))
    new = cur.fetchone()

    target = f"{old['family_name']} - {old['name']}"
    as_float = lambda x: float(x) if x is not None else None
    price_changes = {k: {"before": as_float(old[k]), "after": as_float(new[k])}
                     for k in ("price", "unit_price", "box_price") if as_float(old[k]) != as_float(new[k])}
    if price_changes:
        record_audit(cur, "Changed product price", target, price_changes)
    # the per-option history shown in the popup (one stamp for the whole save)
    cur.execute("SELECT unit_cost FROM catalog_costs WHERE variant_id=%s", (variant_id,))
    new_cost_row = cur.fetchone()
    new_cost = float(new_cost_row["unit_cost"]) if new_cost_row and new_cost_row["unit_cost"] is not None else None
    history = [(k, v["before"], v["after"]) for k, v in price_changes.items()]
    if old_cost != new_cost:
        history.append(("unit_cost", old_cost, new_cost))
    if history:
        cur.execute("SELECT NOW() AS t")
        stamp = cur.fetchone()["t"]
        for field, before, after in history:
            cur.execute(
                """INSERT INTO catalog_price_history (variant_id, field, old_value, new_value, changed_by, changed_at)
                   VALUES (%s,%s,%s,%s,%s,%s)""",
                (variant_id, field, before, after, session.get("display_name") or "Unknown", stamp),
            )
    other = [k for k in clean if k not in ("unit_price", "box_price")]
    if other:
        record_audit(cur, "Edited product option", target, {k: clean[k] for k in other})
    db.commit()
    return jsonify({"status": "ok", "variant": _variant_json(dict(new), costs)})


@app.route("/api/products/variants/<int:variant_id>/history")
@products_required
def api_product_variant_history(variant_id):
    """Every change to this option's prices, newest first. Cost changes are
    private, so only the superuser gets them."""
    cur = get_db().cursor()
    cur.execute("SELECT 1 FROM catalog_variants WHERE id=%s", (variant_id,))
    if cur.fetchone() is None:
        return jsonify({"status": "error", "message": "No such option."}), 404
    fields = ["unit_price", "price", "box_price"] + (["unit_cost"] if session.get("is_superuser") else [])
    cur.execute(
        """SELECT field, old_value, new_value, changed_by, changed_at FROM catalog_price_history
           WHERE variant_id=%s AND field = ANY(%s) ORDER BY changed_at DESC, id""",
        (variant_id, fields),
    )
    events = []
    for r in cur.fetchall():
        if not events or events[-1]["_at"] != r["changed_at"] or events[-1]["by"] != r["changed_by"]:
            events.append({"_at": r["changed_at"], "at": r["changed_at"].isoformat(), "by": r["changed_by"], "changes": []})
        events[-1]["changes"].append({
            "field": r["field"],
            "old": float(r["old_value"]) if r["old_value"] is not None else None,
            "new": float(r["new_value"]) if r["new_value"] is not None else None,
        })
    for e in events:
        e.pop("_at")
    return jsonify({"status": "ok", "events": events})


def _drop_family_if_empty(cur, family_id):
    cur.execute("SELECT COUNT(*) AS c FROM catalog_variants WHERE family_id=%s", (family_id,))
    if cur.fetchone()["c"]:
        return None
    cur.execute("DELETE FROM catalog_families WHERE id=%s RETURNING photo_filename", (family_id,))
    row = cur.fetchone()
    return row["photo_filename"] if row else None


@app.route("/api/products/variants/<int:variant_id>", methods=["DELETE"])
@products_required
def api_product_variant_delete(variant_id):
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT v.name, v.family_id, v.photo_filename, f.name AS family_name FROM catalog_variants v
           JOIN catalog_families f ON f.id = v.family_id WHERE v.id=%s""",
        (variant_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such option."}), 404
    cur.execute("DELETE FROM catalog_variants WHERE id=%s", (variant_id,))
    leftover_photo = _drop_family_if_empty(cur, row["family_id"])
    _catalog_touch(cur)
    record_audit(cur, "Deleted product option", f"{row['family_name']} - {row['name']}")
    db.commit()
    _drop_family_photo(leftover_photo)
    _drop_family_photo(row["photo_filename"])
    return jsonify({"status": "ok"})


@app.route("/api/products/variants/<int:variant_id>/move", methods=["POST"])
@products_required
def api_product_variant_move(variant_id):
    """Put an option under another product, or - with no target - break it out
    into a product of its own. This is how a wrong grouping from the import is
    put right."""
    data = request.get_json(silent=True) or {}
    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT v.name, v.family_id, f.name AS family_name, f.section FROM catalog_variants v
           JOIN catalog_families f ON f.id = v.family_id WHERE v.id=%s""",
        (variant_id,),
    )
    row = cur.fetchone()
    if row is None:
        return jsonify({"status": "error", "message": "No such option."}), 404
    target = data.get("family_id")
    if target:
        cur.execute("SELECT id, name FROM catalog_families WHERE id=%s", (target,))
        dest = cur.fetchone()
        if dest is None:
            return jsonify({"status": "error", "message": "No such product to move it to."}), 404
        new_id, new_name = dest["id"], dest["name"]
    else:
        new_name = (data.get("name") or row["name"]).strip()
        section = (data.get("section") or "").strip() or row["section"]
        if section != row["section"]:
            cur.execute("SELECT COUNT(*) AS c FROM catalog_variants WHERE family_id=%s", (row["family_id"],))
            if cur.fetchone()["c"] == 1:
                # the only option of its product: the product itself changes category
                cur.execute("UPDATE catalog_families SET section=%s, updated_at=NOW() WHERE id=%s", (section, row["family_id"]))
                _catalog_touch(cur)
                record_audit(cur, "Changed product category", f"{row['family_name']} - {row['name']}", {"from": row["section"], "to": section})
                db.commit()
                return jsonify({"status": "ok", "id": row["family_id"]})
        cur.execute(
            "INSERT INTO catalog_families (name, section, sort_order) VALUES (%s,%s,%s) RETURNING id",
            (new_name, section, _next_sort(cur, "catalog_families")),
        )
        new_id = cur.fetchone()["id"]
    if new_id == row["family_id"]:
        return jsonify({"status": "ok", "id": new_id})
    cur.execute("UPDATE catalog_variants SET family_id=%s, updated_at=NOW() WHERE id=%s", (new_id, variant_id))
    cur.execute("UPDATE catalog_families SET updated_at=NOW() WHERE id IN (%s,%s)", (new_id, row["family_id"]))
    leftover_photo = _drop_family_if_empty(cur, row["family_id"])
    _catalog_touch(cur)
    record_audit(cur, "Moved product option", f"{row['family_name']} - {row['name']}", {"to": new_name, "category": section if not target else None})
    db.commit()
    _drop_family_photo(leftover_photo)
    return jsonify({"status": "ok", "id": new_id})


@app.route("/api/products/families/<int:family_id>/merge", methods=["POST"])
@products_required
def api_product_family_merge(family_id):
    """Fold every option of one product into another (two cards that should
    have been one)."""
    data = request.get_json(silent=True) or {}
    target = data.get("into")
    db = get_db()
    cur = db.cursor()
    cur.execute("SELECT id, name, photo_filename FROM catalog_families WHERE id IN (%s,%s)", (family_id, target or 0))
    found = {r["id"]: r for r in cur.fetchall()}
    if family_id not in found or not target or int(target) not in found or int(target) == family_id:
        return jsonify({"status": "error", "message": "Pick a different product to merge into."}), 400
    src, dest = found[family_id], found[int(target)]
    cur.execute("UPDATE catalog_variants SET family_id=%s, updated_at=NOW() WHERE family_id=%s", (dest["id"], src["id"]))
    cur.execute("DELETE FROM catalog_families WHERE id=%s", (src["id"],))
    cur.execute("UPDATE catalog_families SET updated_at=NOW() WHERE id=%s", (dest["id"],))
    _catalog_touch(cur)
    record_audit(cur, "Merged products", src["name"], {"into": dest["name"]})
    db.commit()
    _drop_family_photo(src["photo_filename"])
    return jsonify({"status": "ok", "id": dest["id"]})


@app.route("/api/products/sections/rename", methods=["POST"])
@products_required
def api_product_section_rename():
    data = request.get_json(silent=True) or {}
    old, new = (data.get("old") or "").strip(), (data.get("new") or "").strip()
    if not old or not new:
        return jsonify({"status": "error", "message": "Give the category a name."}), 400
    db = get_db()
    cur = db.cursor()
    cur.execute("UPDATE catalog_families SET section=%s, updated_at=NOW() WHERE section=%s", (new, old))
    count = cur.rowcount
    leftover_photo = None
    cur.execute("SELECT id, photo_filename FROM catalog_categories WHERE name=%s", (old,))
    old_cat = cur.fetchone()
    if old_cat:
        cur.execute("SELECT id, photo_filename FROM catalog_categories WHERE name=%s", (new,))
        new_cat = cur.fetchone()
        if new_cat is None:
            cur.execute("UPDATE catalog_categories SET name=%s, updated_at=NOW() WHERE id=%s", (new, old_cat["id"]))
        else:
            # merging into a category that exists: keep its picture unless it has none
            if not new_cat["photo_filename"] and old_cat["photo_filename"]:
                cur.execute("UPDATE catalog_categories SET photo_filename=%s, updated_at=NOW() WHERE id=%s", (old_cat["photo_filename"], new_cat["id"]))
            else:
                leftover_photo = old_cat["photo_filename"]
            cur.execute("DELETE FROM catalog_categories WHERE id=%s", (old_cat["id"],))
    _catalog_touch(cur)
    record_audit(cur, "Renamed product category", old, {"to": new, "products": count})
    db.commit()
    _drop_family_photo(leftover_photo)
    return jsonify({"status": "ok", "count": count})


@app.route("/api/products/settings", methods=["POST"])
@products_required
def api_product_settings():
    data = request.get_json(silent=True) or {}
    clean = {}
    for key in CATALOG_SETTING_DEFAULTS:
        if key not in data:
            continue
        value = data[key]
        if key in ("show_box_prices", "show_sku"):
            clean[key] = "1" if value in (True, "1", 1, "true") else "0"
        else:
            value = (str(value) if value is not None else "").strip()
            if key == "contact_url" and value and not re.match(r"^https?://", value, re.I):
                return jsonify({"status": "error", "message": "The contact link must start with https://"}), 400
            clean[key] = value[:600]
    db = get_db()
    cur = db.cursor()
    for key, value in clean.items():
        cur.execute(
            """INSERT INTO catalog_settings (key, value) VALUES (%s,%s)
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value""",
            (key, value),
        )
    _catalog_touch(cur)
    record_audit(cur, "Changed catalog settings", None, clean)
    db.commit()
    return jsonify({"status": "ok", "settings": _catalog_settings(cur)})


@app.route("/api/products/import", methods=["POST"])
@superuser_required
def api_products_import():
    """Load the price-list CSV. Safe to run again: it only adds options that
    are not already in Products (matched on category + name) and never
    overwrites one that is, so edits made here are not undone. Without
    commit=1 it only reports what it would do."""
    import catalog_import

    file = request.files.get("file")
    if not file or not file.filename:
        return jsonify({"status": "error", "message": "Choose the price list CSV first."}), 400
    parsed = catalog_import.parse_price_list(catalog_import.decode(file.read()))
    rows = parsed["rows"]
    if not rows:
        return jsonify({"status": "error", "message": (parsed["warnings"] or ["Nothing to import."])[0]}), 400
    commit = request.form.get("commit") == "1"

    db = get_db()
    cur = db.cursor()
    cur.execute(
        """SELECT f.id AS family_id, f.name AS family_name, f.section, v.name AS variant_name
           FROM catalog_families f LEFT JOIN catalog_variants v ON v.family_id = f.id"""
    )
    families, have = {}, set()
    for r in cur.fetchall():
        families.setdefault((r["section"].lower(), r["family_name"].lower()), r["family_id"])
        if r["variant_name"]:
            have.add((r["section"].lower(), r["variant_name"].lower()))

    new_families, added, skipped = set(), 0, 0
    sort_f, sort_v = _next_sort(cur, "catalog_families"), _next_sort(cur, "catalog_variants")
    for row in rows:
        section = row["section"]
        if (section.lower(), row["name"].lower()) in have:
            skipped += 1
            continue
        fkey = (section.lower(), row["family"].lower())
        added += 1
        if fkey not in families:
            new_families.add(fkey)
            if commit:
                cur.execute(
                    "INSERT INTO catalog_families (name, section, sort_order) VALUES (%s,%s,%s) RETURNING id",
                    (row["family"], section, sort_f),
                )
                families[fkey] = cur.fetchone()["id"]
                sort_f += 1
            else:
                families[fkey] = -1
        have.add((section.lower(), row["name"].lower()))
        if commit:
            cur.execute(
                """INSERT INTO catalog_variants
                     (family_id, name, sku, size, color, note, unit_type, product, sub, qty_per_unit, qty_per_box,
                      unit_price, price, box_price, min_qty, status, sort_order)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
                (families[fkey], row["name"], row["sku"] or None, row["size"] or None, row["color"] or None,
                 row["note"] or None, row["unit_type"] or None, row["product"] or None, row["sub"] or None,
                 row["qty_per_unit"], row["qty_per_box"], row["unit_price"], row["price"], row["box_price"],
                 row["min_qty"], row["status"], sort_v),
            )
            sort_v += 1
            if row["supplier"] or row["unit_cost"] is not None:
                cur.execute(
                    "INSERT INTO catalog_costs (variant_id, supplier, unit_cost) VALUES (%s,%s,%s)",
                    (cur.fetchone()["id"], row["supplier"] or None, row["unit_cost"]),
                )
    summary = {
        "rows_in_file": len(rows), "new_options": added, "already_there": skipped,
        "new_products": len(new_families), "warnings": parsed["warnings"],
    }
    if commit:
        _catalog_touch(cur)
        record_audit(cur, "Imported price list", file.filename, {k: v for k, v in summary.items() if k != "warnings"})
        db.commit()
    return jsonify({"status": "ok", "committed": commit, **summary})


# --- what a client sees ----------------------------------------------------

def _shop_data(cur):
    """Everything /shop shows, and nothing else: visible products, their
    visible options, selling prices. Costs are never selected."""
    settings = _catalog_settings(cur)
    show_box = settings["show_box_prices"] == "1"
    show_sku = settings["show_sku"] == "1"
    cur.execute(
        """SELECT id, name, section, description, photo_filename, updated_at
           FROM catalog_families WHERE is_visible ORDER BY sort_order, id"""
    )
    fams = {}
    for r in cur.fetchall():
        fams[r["id"]] = {
            "id": r["id"], "name": r["name"], "section": r["section"], "description": r["description"] or "",
            "photo": _photo_url(r["photo_filename"], r["updated_at"]), "variants": [],
        }
    cur.execute(
        """SELECT id, family_id, name, sku, size, color, note, unit_type, qty_per_unit, qty_per_box, price,
                  box_price, min_qty, status, photo_filename, updated_at
           FROM catalog_variants WHERE is_visible ORDER BY sort_order, id"""
    )
    for r in cur.fetchall():
        fam = fams.get(r["family_id"])
        if fam is None:
            continue
        fam["variants"].append({
            "id": r["id"], "name": r["name"], "sku": (r["sku"] or "") if show_sku else "",
            "size": r["size"] or "", "color": r["color"] or "", "note": r["note"] or "",
            "unit": r["unit_type"] or "",
            "per_unit": float(r["qty_per_unit"]) if r["qty_per_unit"] is not None else None,
            "per_box": float(r["qty_per_box"]) if r["qty_per_box"] is not None else None,
            "price": float(r["price"]) if r["price"] is not None else None,
            "box_price": float(r["box_price"]) if (show_box and r["box_price"] is not None) else None,
            "moq": float(r["min_qty"]) if r["min_qty"] is not None else None,
            "status": r["status"] if r["status"] in CATALOG_PUBLIC_BADGES else "",
            "photo": _photo_url(r["photo_filename"], r["updated_at"]),
        })
    cur.execute("SELECT name, photo_filename, updated_at FROM catalog_categories WHERE photo_filename IS NOT NULL")
    category_photos = {r["name"]: _photo_url(r["photo_filename"], r["updated_at"]) for r in cur.fetchall()}
    return {
        "families": [f for f in fams.values() if f["variants"]],
        "category_photos": category_photos,
        "contact": {"url": settings["contact_url"], "label": settings["contact_label"], "phone": settings["contact_phone"]},
        "intro": settings["intro"],
        "show_box_prices": show_box,
    }


_SHOP_CACHE = {"version": None, "data": None}


@app.route("/shop")
def shop_page():
    """The public catalogue: no login, read-only, nothing from the session.
    Rebuilt only when the version stamp changes, and answered with a 304 when
    the browser already has that version."""
    cur = get_db().cursor()
    cur.execute("SELECT value FROM catalog_settings WHERE key='version'")
    row = cur.fetchone()
    version = (row["value"] if row else None) or "0"
    if request.if_none_match.contains(version):
        resp = app.response_class(status=304)
        resp.set_etag(version)
        resp.headers["Cache-Control"] = "no-cache"
        return resp
    if _SHOP_CACHE["version"] != version or _SHOP_CACHE["data"] is None:
        _SHOP_CACHE["data"] = _shop_data(cur)
        _SHOP_CACHE["version"] = version
    resp = app.make_response(render_template("shop.html", data=_SHOP_CACHE["data"], business_name=BUSINESS_NAME))
    resp.set_etag(version)
    resp.headers["Cache-Control"] = "no-cache"
    return resp



init_db()

if __name__ == "__main__":
    if DEV_AUTO_LOGIN:
        print(
            f"\n{'!' * 60}\n"
            f"DEV_AUTO_LOGIN is on - every request is signed in as {DEV_AUTO_LOGIN!r}\n"
            f"and the payroll PIN is skipped. Local debug only; unset it in\n"
            f".env before doing anything that matters.\n"
            f"{'!' * 60}\n",
            flush=True,
        )
    app.run(debug=True, port=int(os.environ.get("PORT", 5000)))
