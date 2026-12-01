#!/usr/bin/env python3
"""Read or write an app's App Store metadata via the App Store Connect API.

The sibling asc_submit_release.py only ever writes "What's New" — everything
else on the product page (description, keywords, subtitle, promo text, the
support/marketing URLs, and the App Review contact / demo account / notes) had
to be typed into App Store Connect by hand. This script closes that gap so a
chat can edit the listing the same way it ships a build.

Two modes:

  DRY_RUN=true   print every current value and change nothing. Run this first —
                 it names the app, the version and the app-info record that a
                 write would land on, so nobody edits the wrong app.
  DRY_RUN=false  patch only the fields that were actually supplied. An empty
                 env var means "leave it alone"; to CLEAR a field pass the
                 literal string "" through FIELDS_JSON (e.g. {"subtitle": ""}).

Fields live on three different ASC resources and this routes them for you:

  appStoreVersionLocalizations  description, keywords, whatsNew,
                                promotionalText, supportUrl, marketingUrl
  appInfoLocalizations          name, subtitle, privacyPolicyUrl,
                                privacyPolicyText
  appStoreReviewDetails         contactFirstName, contactLastName,
                                contactPhone, contactEmail, demoAccountName,
                                demoAccountPassword, demoAccountRequired, notes

The version-level and app-info-level fields are written to EVERY localization
the app has (these apps are en-US only; if that ever changes, pass LOCALE).

THE SUBMISSION SETTINGS NO LISTING FIELD COVERS (FIELDS_JSON only):
"contentRightsDeclaration", "copyright", "primaryCategory" (e.g. LIFESTYLE),
"ageRating" (an object of Apple's 26 questions — AGE_BOOL / AGE_LEVEL),
"price": "free" and "availability": "all". A dry run makes the reads a write
needs and says what it would set; a price or availability already set is left
alone, and a paid price is never replaced. "unavailableIn": ["CHN"] takes the
app off sale in the territories named (Apple's three-letter ids) and touches
no other. CHN is why it exists: a new app that is available in China mainland
cannot be submitted (measured 2026-11-30; the start date reported for the
rule, 2026-11-16, is from a developer's reading of Apple's release notes and
the trade press, not Apple's China page) until two China compliance declarations
are answered on App Store Connect's App Compliance page — nothing in the API
answers them (the submit is refused 409 ...compliance.form...
NEW_APP_SUBMISSION_BLOCK), and an app that draws with AI would need a Chinese
model filing to answer them truthfully.

SCREENSHOTS (FIELDS_JSON only): "screenshots" is a list of https urls of PNG
or JPEG files, in the order the App Store should show them; they are grouped
by their pixel size, so one list can carry more than one iPhone size. It may
instead be an object naming each group itself: {"<placement group>": [urls]}.
They go through Apple's App Asset Library (upload each image once, then place
it on the version) — the set-based appScreenshots resources are marked
deprecated in Apple's reference (read 2026-11-30). "screenshotsVia": "sets"
uses those older resources instead, should the library refuse. Either way the
screenshots a group already shows are REPLACED by the ones given. A dry run
downloads and measures every file, reads what the version shows now and says
what it would upload; it writes nothing. The urls are printed in this PUBLIC
log, and Apple's upload urls are never printed.

COPYING THE REVIEW CONTACT FROM ANOTHER APP: FIELDS_JSON may carry
"copyContactFrom": "<bundle id>". The contact name, phone and email are then
read from that app's App Review details and written here, so a phone number
never has to travel through a workflow input — inputs are printed in this
PUBLIC repo's Actions logs, and the values copied are printed redacted.
A contact field passed explicitly wins over the copied one.

Only a version in an editable state can be changed. After a rejection the
version goes to REJECTED / METADATA_REJECTED / DEVELOPER_REJECTED, all of which
are editable — so this is exactly the tool for reworking a listing that failed
review, then re-running asc_submit_release.py to send it back.

Env: ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8 (base64), APP_BUNDLE_ID,
     DRY_RUN, VERSION_STRING (optional — blank picks the editable version),
     LOCALE (optional — blank means every localization),
     FIELDS_JSON (optional — a JSON object of any field names above),
     plus DESCRIPTION, KEYWORDS, SUBTITLE, PROMOTIONAL_TEXT, WHATS_NEW,
     REVIEW_NOTES as convenience env vars for the six most-edited fields.
"""
import hashlib
import json
import os
import struct
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from setup_internal_testing import token, api  # reuse the JWT + API helpers

BASE_V2 = "https://api.appstoreconnect.apple.com/v2"  # availability lives on v2

# field -> (resource, max length or None). Apple enforces these too, but it
# answers with a generic 409, so check here and say which field is too long.
VERSION_FIELDS = {
    "description": 4000,
    "keywords": 100,
    "whatsNew": 4000,
    "promotionalText": 170,
    "supportUrl": 255,
    "marketingUrl": 255,
}
APP_INFO_FIELDS = {
    "name": 30,
    "subtitle": 30,
    "privacyPolicyUrl": 255,
    "privacyPolicyText": None,
}
REVIEW_FIELDS = {
    "contactFirstName": None,
    "contactLastName": None,
    "contactPhone": None,
    "contactEmail": None,
    "demoAccountName": None,
    "demoAccountPassword": None,
    "demoAccountRequired": None,   # boolean
    "notes": 4000,
}
BOOL_FIELDS = {"demoAccountRequired"}
CONTACT_FIELDS = ("contactFirstName", "contactLastName", "contactPhone", "contactEmail")
COPY_KEY = "copyContactFrom"   # FIELDS_JSON only — see the docstring
SHOTS_KEY = "screenshots"      # FIELDS_JSON only — see the docstring
SHOTS_VIA_KEY = "screenshotsVia"
SHOTS_VIA = ("library", "sets")
SHOTS_MAX = 10                 # Apple's limit per device size
# Pixel size -> the display type of the deprecated set-based resources, for
# "screenshotsVia": "sets" (Apple's screenshot specifications, read 2026-11-30).
SET_TYPES = {(1260, 2736): "APP_IPHONE_67", (1290, 2796): "APP_IPHONE_67",
             (1320, 2868): "APP_IPHONE_67",
             (1284, 2778): "APP_IPHONE_65", (1242, 2688): "APP_IPHONE_65",
             (1179, 2556): "APP_IPHONE_61", (1206, 2622): "APP_IPHONE_61"}

# The submission settings no listing field covers, FIELDS_JSON only — each
# lives on its own resource, see setup(). Price takes only "free" and
# availability only "all": the two answers a first release here needs.
SETUP_FIELDS = ("contentRightsDeclaration", "copyright", "primaryCategory",
                "ageRating", "price", "availability", "unavailableIn")
CONTENT_RIGHTS = {"DOES_NOT_USE_THIRD_PARTY_CONTENT", "USES_THIRD_PARTY_CONTENT"}
# Apple's 26 age-rating questions, by the kind of answer each takes (Apple's
# reference, AgeRatingDeclarationUpdateRequest, read 2026-11-30). There were
# 24 until Apple added datingAndRelationships and sharedLocation, both yes/no,
# some time after 2026-10-30 — the dry run's "N of M questions answered" line
# counts whatever Apple's declaration holds, so a new one shows there first.
# The other six attributes are overrides and optional fields — AGE_NOT_ANSWERS
# below.
AGE_BOOL = {"advertising", "ageAssurance", "datingAndRelationships", "gambling",
            "healthOrWellnessTopics", "lootBox", "messagingAndChat", "parentalControls",
            "sharedLocation", "socialMedia", "socialMediaAgeRestricted",
            "unrestrictedWebAccess", "userGeneratedContent"}
AGE_LEVEL = {"alcoholTobaccoOrDrugUseOrReferences", "contests", "gamblingSimulated",
             "gunsOrOtherWeapons", "horrorOrFearThemes", "matureOrSuggestiveThemes",
             "medicalOrTreatmentInformation", "profanityOrCrudeHumor",
             "sexualContentGraphicAndNudity", "sexualContentOrNudity",
             "violenceCartoonOrFantasy", "violenceRealistic",
             "violenceRealisticProlongedGraphicOrSadistic"}
LEVELS = {"NONE", "INFREQUENT_OR_MILD", "FREQUENT_OR_INTENSE", "INFREQUENT", "FREQUENT"}

# The states in which Apple lets metadata be edited. A rejection lands in one
# of the three *REJECTED ones, which is why a rework needs no new version.
EDITABLE = {
    "PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED", "REJECTED",
    "METADATA_REJECTED", "INVALID_BINARY", "WAITING_FOR_REVIEW",
    "REPLACED_WITH_NEW_INFO", "DEVELOPER_REMOVED_FROM_SALE",
}

# The convenience env vars, mapped onto their real field names.
ENV_FIELDS = {
    "DESCRIPTION": "description",
    "KEYWORDS": "keywords",
    "SUBTITLE": "subtitle",
    "PROMOTIONAL_TEXT": "promotionalText",
    "WHATS_NEW": "whatsNew",
    "REVIEW_NOTES": "notes",
}


def die(msg):
    print(f"::error::{msg}")
    sys.exit(1)


def collect_fields():
    """Gather the requested edits. FIELDS_JSON wins over the named env vars,
    so a caller can clear a field ("") that an env var can't express."""
    fields = {}
    for env_name, field in ENV_FIELDS.items():
        val = os.environ.get(env_name, "")
        if val.strip():
            fields[field] = val
    raw = os.environ.get("FIELDS_JSON", "").strip()
    if raw:
        try:
            extra = json.loads(raw)
        except json.JSONDecodeError as e:
            die(f"FIELDS_JSON is not valid JSON: {e}")
        if not isinstance(extra, dict):
            die("FIELDS_JSON must be a JSON object, e.g. {\"subtitle\": \"…\"}")
        fields.update(extra)

    known = {**VERSION_FIELDS, **APP_INFO_FIELDS, **REVIEW_FIELDS}
    for name, val in fields.items():
        if name == COPY_KEY:
            if not isinstance(val, str) or not val.strip():
                die(f"{COPY_KEY} must be a bundle id, e.g. com.sageryza.secretlyawitch")
            continue
        if name in SETUP_FIELDS:
            check_setup(name, val)
            continue
        if name == SHOTS_KEY:
            check_shots(val)
            continue
        if name == SHOTS_VIA_KEY:
            if val not in SHOTS_VIA:
                die(f"{SHOTS_VIA_KEY} takes one of {', '.join(SHOTS_VIA)}")
            continue
        if name not in known:
            die(f"unknown field '{name}' — known fields: "
                f"{', '.join(sorted(known) + sorted(SETUP_FIELDS) + [SHOTS_KEY, SHOTS_VIA_KEY])}")
        if name in BOOL_FIELDS:
            continue
        if not isinstance(val, str):
            die(f"field '{name}' must be a string (got {type(val).__name__})")
        cap = known[name]
        if cap and len(val) > cap:
            die(f"field '{name}' is {len(val)} chars, Apple's limit is {cap}")
    return fields


def check_setup(name, val):
    """Validate one submission setting before anything touches the API."""
    if name == "contentRightsDeclaration":
        if val not in CONTENT_RIGHTS:
            die(f"contentRightsDeclaration must be one of {', '.join(sorted(CONTENT_RIGHTS))}")
    elif name == "copyright":
        if not isinstance(val, str) or not val.strip():
            die("copyright must be text, e.g. \"2026 Sage Ryza\"")
    elif name == "primaryCategory":
        if not isinstance(val, str) or not val or not all(c.isupper() or c == "_" for c in val):
            die("primaryCategory must be Apple's category id, e.g. LIFESTYLE")
    elif name == "ageRating":
        if not isinstance(val, dict) or not val:
            die("ageRating must be an object of answers, e.g. {\"gambling\": false}")
        for k, v in val.items():
            if k in AGE_BOOL:
                if not isinstance(v, bool):
                    die(f"ageRating.{k} takes true or false")
            elif k in AGE_LEVEL:
                if v not in LEVELS:
                    die(f"ageRating.{k} takes one of {', '.join(sorted(LEVELS))}")
            else:
                die(f"ageRating.{k} is not one of Apple's {len(AGE_BOOL | AGE_LEVEL)} questions")
    elif name == "price":
        if val != "free":
            die("price takes only \"free\" — set a paid price in App Store Connect")
    elif name == "availability":
        if val != "all":
            die("availability takes only \"all\" — pick territories in App Store Connect")
    elif name == "unavailableIn":
        if (not isinstance(val, list) or not val or not all(
                isinstance(t, str) and len(t) == 3 and t.isalpha() and t.isupper() for t in val)):
            die("unavailableIn must be a list of Apple's territory ids, e.g. [\"CHN\"]")


def setup(app, ver, info, fields, dry):
    """The submission settings no listing field covers: content rights,
    copyright, the primary category, the age-rating answers, a free price and
    availability. A dry run makes the reads a write needs (the declaration,
    the free price point, the territories) and says what it would set; only a
    real run writes. A price or availability already set is left alone."""
    print("\n--- submission settings ---")
    verb = "would set" if dry else "set"

    def write(method, path, body, what):
        if dry:
            return
        st, d = api(method, path, tok, body)
        if st not in (200, 201, 204):
            die(f"{what}: {apple_error(st, d)}")

    def get(path, what):
        st, d = api("GET", path, tok)
        if st == 200 and isinstance(d, dict):
            return d
        if st == 404:
            return None
        die(f"{what}: {apple_error(st, d)}")

    if "contentRightsDeclaration" in fields:
        v = fields["contentRightsDeclaration"]
        write("PATCH", f"/apps/{app['id']}", {"data": {
            "type": "apps", "id": app["id"],
            "attributes": {"contentRightsDeclaration": v}}}, "content rights")
        print(f"  {verb} content rights: {v}")

    if "copyright" in fields:
        v = fields["copyright"]
        write("PATCH", f"/appStoreVersions/{ver['id']}", {"data": {
            "type": "appStoreVersions", "id": ver["id"],
            "attributes": {"copyright": v}}}, "copyright")
        print(f"  {verb} copyright: {v}")

    if "primaryCategory" in fields:
        v = fields["primaryCategory"]
        write("PATCH", f"/appInfos/{info['id']}", {"data": {
            "type": "appInfos", "id": info["id"],
            "relationships": {"primaryCategory": {
                "data": {"type": "appCategories", "id": v}}}}}, "primary category")
        print(f"  {verb} primary category: {v}")

    if "ageRating" in fields:
        answers = fields["ageRating"]
        d = get(f"/appInfos/{info['id']}/ageRatingDeclaration", "age rating")
        decl = (d or {}).get("data")
        if not decl:
            die("age rating: the app info has no declaration to answer")
        write("PATCH", f"/ageRatingDeclarations/{decl['id']}", {"data": {
            "type": "ageRatingDeclarations", "id": decl["id"],
            "attributes": answers}}, "age rating")
        had = {k for k, v in (decl.get("attributes") or {}).items() if v is not None}
        left = sorted((AGE_BOOL | AGE_LEVEL) - set(answers) - had)
        print(f"  {verb} age rating: {len(answers)} answers"
              + (f"; still unanswered: {', '.join(left)}" if left
                 else f"; all {len(AGE_BOOL | AGE_LEVEL)} questions answered"))

    if "price" in fields:   # "free" — check_setup takes nothing else
        d = get(f"/apps/{app['id']}/appPriceSchedule", "price")
        now = []
        if d and d.get("data"):
            # Apple answers a schedule for every app (its id is the app's, read
            # 2026-10-30); one with no price set answers 404 on its manual
            # prices, which get() hands back as None.
            m = get(f"/appPriceSchedules/{d['data']['id']}/manualPrices"
                    "?include=appPricePoint&limit=50", "price")
            now = [(i.get("attributes") or {}).get("customerPrice")
                   for i in (m or {}).get("included") or []
                   if i.get("type") == "appPricePoints"]
            if now and not all(_is_zero(p) for p in now):
                die(f"price: the app already has a price ({', '.join(map(str, now))}) "
                    "— change it in App Store Connect")
            if (m or {}).get("data") and not now:
                die("price: the app has prices whose price points Apple did not list "
                    "— look at Pricing in App Store Connect")
        if now:
            print("  price: already free, left alone")
        else:   # no schedule, or a schedule with no price in it yet
            free, url = None, f"/apps/{app['id']}/appPricePoints?filter[territory]=USA&limit=200"
            for _ in range(10):   # the USA list is a few pages; free is usually first
                page = get(url, "price points") or {}
                free = next((p for p in page.get("data") or []
                             if _is_zero((p.get("attributes") or {}).get("customerPrice"))), None)
                url = (page.get("links") or {}).get("next")
                if free or not url:
                    break
            if not free:
                die("price: no free price point in the USA list")
            write("POST", "/appPriceSchedules", {
                "data": {"type": "appPriceSchedules", "relationships": {
                    "app": {"data": {"type": "apps", "id": app["id"]}},
                    "baseTerritory": {"data": {"type": "territories", "id": "USA"}},
                    "manualPrices": {"data": [{"type": "appPrices", "id": "${price}"}]}}},
                "included": [{"type": "appPrices", "id": "${price}",
                              "attributes": {"startDate": None},
                              "relationships": {"appPricePoint": {
                                  "data": {"type": "appPricePoints", "id": free["id"]}}}}]},
                "price")
            print(f"  {verb} price: free (price point {free['id']}, base territory USA)")

    if "availability" in fields:   # "all"
        d = get(f"/apps/{app['id']}/appAvailabilityV2", "availability")
        if d and d.get("data"):
            print("  availability: already set, left alone")
        else:
            ids, url = [], "/territories?limit=200"
            for _ in range(10):
                page = get(url, "territories") or {}
                ids += [t["id"] for t in page.get("data") or []]
                url = (page.get("links") or {}).get("next")
                if not url:
                    break
            if not ids:
                die("availability: Apple listed no territories")
            write("POST", BASE_V2 + "/appAvailabilities", {
                "data": {"type": "appAvailabilities",
                         "attributes": {"availableInNewTerritories": True},
                         "relationships": {
                             "app": {"data": {"type": "apps", "id": app["id"]}},
                             "territoryAvailabilities": {"data": [
                                 {"type": "territoryAvailabilities", "id": f"${{t-{i}}}"}
                                 for i in ids]}}},
                "included": [{"type": "territoryAvailabilities", "id": f"${{t-{i}}}",
                              "attributes": {"available": True},
                              "relationships": {"territory": {
                                  "data": {"type": "territories", "id": i}}}}
                             for i in ids]}, "availability")
            print(f"  {verb} availability: all {len(ids)} territories, and new ones as Apple adds them")

    if "unavailableIn" in fields:
        want = fields["unavailableIn"]
        d = get(f"/apps/{app['id']}/appAvailabilityV2", "availability")
        av = (d or {}).get("data")
        if not av:
            if dry and "availability" in fields:
                print(f"  would take off sale in: {', '.join(want)} (once availability is set)")
            else:
                die("unavailableIn: the app has no availability yet — pass \"availability\": \"all\" with it")
        else:
            rows, url = [], BASE_V2 + (f"/appAvailabilities/{av['id']}/territoryAvailabilities"
                                       "?limit=200&include=territory")
            for _ in range(10):
                page = get(url, "territory availabilities") or {}
                rows += page.get("data") or []
                url = (page.get("links") or {}).get("next")
                if not url:
                    break
            by = {_territory_of(r): r for r in rows}
            # Every territory is looked up before any is switched off, so a
            # wrong id in the list stops the run with nothing changed.
            missing = [t for t in want if t not in by]
            if missing:
                die(f"unavailableIn: the app's availability has no territory {', '.join(missing)}")
            for t in want:
                row = by[t]
                if (row.get("attributes") or {}).get("available") is False:
                    print(f"  {t}: already off sale, left alone")
                    continue
                write("PATCH", f"/territoryAvailabilities/{row['id']}", {"data": {
                    "type": "territoryAvailabilities", "id": row["id"],
                    "attributes": {"available": False}}}, f"take off sale in {t}")
                print(f"  {'would take' if dry else 'took'} off sale in: {t}")


def _territory_of(row):
    """The territory a territoryAvailability is for: its relationship when
    Apple includes one, else read out of the id, which is base64 JSON that
    carries it as "t" (the price point ids are built the same way)."""
    t = (((row.get("relationships") or {}).get("territory") or {}).get("data") or {}).get("id")
    if t:
        return t
    try:
        import base64
        raw = row.get("id") or ""
        return json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))).get("t")
    except Exception:
        return None


def _unset(err):
    """A 404 on a price or availability read means nothing is set yet (the
    schedule and the availability exist only once set; a schedule with no
    price answers 404 on its prices). Any other refusal is said as it is."""
    return "(unset)" if not err or err.startswith("404") else err


def _is_zero(price):
    try:
        return float(price) == 0
    except (TypeError, ValueError):
        return False


# ---------------------------------------------------------------- screenshots

def check_shots(val):
    """Validate FIELDS_JSON "screenshots" before anything touches the API."""
    lists = list(val.values()) if isinstance(val, dict) else [val]
    if not lists or (isinstance(val, dict) and not all(
            isinstance(k, str) and k.strip() for k in val)):
        die(f"{SHOTS_KEY} must be a list of https urls, or {{\"<group>\": [urls]}}")
    for urls in lists:
        if not isinstance(urls, list) or not urls:
            die(f"{SHOTS_KEY} must be a list of https urls, or {{\"<group>\": [urls]}}")
        for u in urls:
            if not isinstance(u, str) or not u.startswith("https://"):
                die(f"{SHOTS_KEY}: every entry must be an https url")
        if isinstance(val, dict) and len(urls) > SHOTS_MAX:
            die(f"{SHOTS_KEY}: {len(urls)} in one group, Apple's limit is {SHOTS_MAX}")


def fetch_bytes(url):
    """One screenshot file, downloaded whole (they are a megabyte or two)."""
    req = urllib.request.Request(url, headers={"User-Agent": "asc-metadata"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def put_part(op, chunk):
    """One of Apple's upload operations: its own method, url and headers, no
    JWT. The url is a time-limited secret — it is never printed."""
    req = urllib.request.Request(op["url"], data=chunk, method=op.get("method") or "PUT")
    for h in op.get("requestHeaders") or []:
        req.add_header(h["name"], h["value"])
    with urllib.request.urlopen(req, timeout=180) as r:
        return r.status


def image_info(data):
    """(width, height, has_alpha, extension, mime) of a PNG or JPEG, read off
    its own header; None for anything else."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR" and len(data) > 26:
        w, h = struct.unpack(">II", data[16:24])
        alpha = data[25] in (4, 6)
        i = 8                      # a tRNS chunk anywhere before the picture data
        while not alpha and i + 8 <= len(data):
            size, kind = struct.unpack(">I", data[i:i + 4])[0], data[i + 4:i + 8]
            if kind == b"IDAT":
                break
            alpha = kind == b"tRNS"
            i += 12 + size
        return w, h, alpha, ".png", "image/png"
    if data[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            if marker == 0xFF:         # a fill byte before the marker
                i += 1
                continue
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                i += 2
                continue
            size = struct.unpack(">H", data[i + 2:i + 4])[0]
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                h, w = struct.unpack(">HH", data[i + 5:i + 9])
                return w, h, False, ".jpg", "image/jpeg"
            i += 2 + size
    return None


def load_shots(urls):
    """Download and measure every file. A file that is not a PNG or JPEG, or
    that has transparency (Apple refuses it), stops the run before any write."""
    shots = []
    for n, u in enumerate(urls, 1):
        try:
            data = fetch_bytes(u)
        except Exception as e:
            die(f"{SHOTS_KEY}: could not download file {n} ({type(e).__name__})")
        info = image_info(data)
        if not info:
            die(f"{SHOTS_KEY}: file {n} is not a PNG or JPEG")
        w, h, alpha, ext, mime = info
        if alpha:
            die(f"{SHOTS_KEY}: file {n} has an alpha channel or transparency, which Apple refuses")
        md5 = hashlib.md5(data).hexdigest()
        shots.append({"n": n, "data": data, "w": w, "h": h, "md5": md5, "mime": mime,
                      "name": f"screenshot-{w}x{h}-{md5[:12]}{ext}"})
    return shots


def upload_parts(shot, ops, what):
    for op in ops or []:
        off, length = int(op.get("offset") or 0), int(op.get("length") or 0)
        try:
            st = put_part(op, shot["data"][off:off + length])
        except urllib.error.HTTPError as e:
            die(f"{what}: Apple's storage answered {e.code} for file {shot['n']}")
        except Exception as e:
            die(f"{what}: upload of file {shot['n']} failed ({type(e).__name__})")
        if st not in (200, 201, 204):
            die(f"{what}: Apple's storage answered {st} for file {shot['n']}")


def paged(path, what, soft=False):
    """Every item of a list read, following Apple's next links."""
    out, url = [], path
    for _ in range(20):
        st, d = api("GET", url, tok)
        if st != 200 or not isinstance(d, dict):
            if soft:
                return None, apple_error(st, d)
            die(f"{what}: {apple_error(st, d)}")
        out += d.get("data") or []
        url = (d.get("links") or {}).get("next")
        if not url:
            break
    return (out, None) if soft else out


def must(method, path, body, what, ok=(200, 201, 204)):
    st, d = api(method, path, tok, body)
    if st not in ok:
        detail = ""
        errs = d.get("errors") if isinstance(d, dict) else None
        if isinstance(errs, list) and errs and isinstance(errs[0], dict):
            detail = f" — {errs[0].get('detail') or errs[0].get('title') or ''}"
        die(f"{what}: {apple_error(st, d)}{detail}")
    return d if isinstance(d, dict) else {}


def spec_of(ref, shot):
    """The image specification whose exact size this file has and that a
    screenshot placement takes (appAssetLibraryRefData.imageSpecs)."""
    for sp in ref.get("imageSpecs") or []:
        d = sp.get("dimensions") or {}
        if (d.get("minWidth", 0) <= shot["w"] <= d.get("maxWidth", 0)
                and d.get("minHeight", 0) <= shot["h"] <= d.get("maxHeight", 0)
                and "APP_SCREENSHOT" in (sp.get("compatiblePlacementTypes") or [])):
            return sp
    return None


def screenshot_type(ref):
    """The APP_SCREENSHOT entry of the reference data's placementTypes."""
    pts = ref.get("placementTypes")
    if isinstance(pts, dict):
        return pts.get("APP_SCREENSHOT")
    for pt in pts or []:
        if isinstance(pt, dict) and "APP_SCREENSHOT" in [v for v in pt.values() if isinstance(v, str)]:
            return pt
    return None


def groups_of(ref, spec_id):
    """The placement groups whose screenshot slot takes this specification:
    placementTypes (placementTypeId APP_SCREENSHOT) → specMappings
    (placementGroupId, specs) → the group whose specs hold it."""
    pt = screenshot_type(ref) or {}
    maps = pt.get("specMappings")
    items = list(maps.items()) if isinstance(maps, dict) else [(None, m) for m in maps or []]
    out = []
    for key, m in items:
        specs = m.get("specs") if isinstance(m, dict) else m
        ids = [(x.get("specId") or x.get("id")) if isinstance(x, dict) else x for x in specs or []]
        if spec_id not in ids:
            continue
        # Apple's reference names it placementGroupId (AppAssetLibraryRefDatum
        # .Attributes.PlacementTypes.SpecMappings); the rest are a net.
        gid = key or next((m.get(k) for k in ("placementGroupId", "placementGroup",
                                              "placementProfileGroup", "groupId",
                                              "group", "id", "name")
                           if isinstance(m.get(k), str)), None)
        if gid and gid not in out:
            out.append(gid)
    return out


def group_shots(val, via, ref):
    """{group: [shots]} in the order given. A plain list is grouped by pixel
    size — the library's own reference data names the group, the set-based
    road has the SET_TYPES table."""
    if isinstance(val, dict):
        return {g.strip(): load_shots(urls) for g, urls in val.items()}
    groups = {}
    for shot in load_shots(val):
        if via == "sets":
            g = SET_TYPES.get((shot["w"], shot["h"]))
            if not g:
                die(f"{SHOTS_KEY}: file {shot['n']} is {shot['w']}x{shot['h']}, "
                    "not a size this script knows a display type for")
        else:
            sp = spec_of(ref, shot)
            if not sp:
                die(f"{SHOTS_KEY}: file {shot['n']} is {shot['w']}x{shot['h']}, "
                    "which no screenshot specification of Apple's takes")
            found = groups_of(ref, sp.get("specId"))
            if len(found) != 1:
                print("  the reference data's screenshot entry, for a look: "
                      + json.dumps(screenshot_type(ref))[:3000])
                die(f"{SHOTS_KEY}: file {shot['n']} ({shot['w']}x{shot['h']}, spec "
                    f"{sp.get('shortName')}) fits {len(found)} placement groups "
                    f"({', '.join(found) or 'none'}) — name the group: "
                    f"{{\"<group>\": [urls]}}")
            g = found[0]
            shot["spec"] = sp.get("shortName")
        groups.setdefault(g, []).append(shot)
    for g, shots in groups.items():
        if len(shots) > SHOTS_MAX:
            die(f"{SHOTS_KEY}: {len(shots)} for {g}, Apple's limit is {SHOTS_MAX}")
    return groups


def say_plan(groups):
    for g, shots in groups.items():
        print(f"  {g}: {len(shots)} file(s)")
        for sh in shots:
            print(f"    {sh['n']}. {sh['w']}x{sh['h']}, {len(sh['data']) / 1e6:.1f} MB"
                  + (f", spec {sh['spec']}" if sh.get("spec") else ""))


def wait_for(ids, path, read, good, bad, what):
    """Poll Apple's processing of each uploaded file until all are done."""
    left, end = dict(ids), time.time() + 600
    while left:
        for key, rid in list(left.items()):
            d = must("GET", path.format(rid), None, what, ok=(200,))
            state, detail = read((d.get("data") or {}).get("attributes") or {})
            if state in good:
                left.pop(key)
            elif state in bad:
                die(f"{what}: Apple could not process file {key} ({state}) {json.dumps(detail)[:600]}")
        if left:
            if time.time() > end:
                die(f"{what}: Apple was still processing {len(left)} file(s) after 10 minutes")
            time.sleep(POLL_SECONDS)


POLL_SECONDS = 5
LIB_DONE = {"PREPARE_FOR_SUBMISSION", "COMPLETE", "READY_FOR_REVIEW",
            "WAITING_FOR_REVIEW", "IN_REVIEW", "ACCEPTED", "APPROVED"}
LIB_DEAD = {"FAILED", "REJECTED", "ARCHIVED"}


def shots_via_library(app, locs, val, dry):
    """Apple's App Asset Library: reserve, upload and commit each image once
    in the app's library, wait for processing, then place it on the version's
    localization as an APP_SCREENSHOT in its placement group, in order."""
    d = must("GET", f"/apps/{app['id']}/assetLibrary", None, "asset library", ok=(200,))
    lib = (d.get("data") or {}).get("id")
    if not lib:
        die("asset library: the app has none")
    d = must("GET", "/appAssetLibraryRefData", None, "asset reference data", ok=(200,))
    data = d.get("data") or {}
    ref = (data[0] if isinstance(data, list) and data else data).get("attributes") or {}
    groups = group_shots(val, "library", ref)
    say_plan(groups)

    now = {}
    for loc in locs:
        rows = paged(f"/appStoreVersionLocalizations/{loc['id']}/placements?limit=200",
                     "placements on the version")
        now[loc["id"]] = [r for r in rows
                          if (r.get("attributes") or {}).get("placementType") == "APP_SCREENSHOT"]
        for g in groups:
            n = sum(1 for r in now[loc["id"]]
                    if (r.get("attributes") or {}).get("placementGroup") == g)
            print(f"  [{loc['attributes'].get('locale')}] {g}: shows {n} now, "
                  f"{'would show' if dry else 'will show'} {len(groups[g])}")
    if dry:
        return

    have = paged(f"/appAssetLibraries/{lib}/images?filter[category]=APP_SCREENSHOTS_AND_PREVIEWS"
                 "&limit=200", "library images")
    image_of = {}                      # md5 -> library image id
    fresh = {}
    for shots in groups.values():
        for sh in shots:
            if sh["md5"] in image_of:
                continue
            twin = next((i for i in have
                         if (i.get("attributes") or {}).get("fileName") == sh["name"]
                         and (i.get("attributes") or {}).get("fileSize") == len(sh["data"])), None)
            state = ((twin or {}).get("attributes") or {}).get("state")
            if twin and (state in LIB_DONE or state == "UPLOAD_COMPLETE"):
                image_of[sh["md5"]] = twin["id"]   # uploaded by an earlier run
                fresh[sh["n"]] = twin["id"]
                continue
            if twin:                              # a half-made or failed one: start over
                must("DELETE", f"/appAssetLibraryImages/{twin['id']}", None, "clear a failed upload")
            d = must("POST", "/appAssetLibraryImages", {"data": {
                "type": "appAssetLibraryImages",
                "attributes": {"fileName": sh["name"], "fileSize": len(sh["data"]),
                               "category": "APP_SCREENSHOTS_AND_PREVIEWS",
                               "referenceName": f"Screenshot {sh['n']} ({sh['w']}x{sh['h']})"},
                "relationships": {"assetLibrary": {"data": {
                    "type": "appAssetLibraries", "id": lib}}}}}, "reserve a screenshot")
            img = d.get("data") or {}
            upload_parts(sh, (img.get("attributes") or {}).get("uploadOperations"), "upload a screenshot")
            must("PATCH", f"/appAssetLibraryImages/{img['id']}", {"data": {
                "type": "appAssetLibraryImages", "id": img["id"],
                "attributes": {"uploaded": True}}}, "commit a screenshot")
            image_of[sh["md5"]] = img["id"]
            fresh[sh["n"]] = img["id"]
            print(f"  uploaded file {sh['n']}")
    wait_for(fresh, "/appAssetLibraryImages/{}",
             lambda a: (a.get("state"), a.get("stateDetails")),
             LIB_DONE, LIB_DEAD, "screenshot processing")

    for loc in locs:
        tag = loc["attributes"].get("locale")
        for g, shots in groups.items():
            old = [r for r in now[loc["id"]]
                   if (r.get("attributes") or {}).get("placementGroup") == g]
            # The new ones go on first, so a refusal midway leaves the group
            # with more screenshots, never fewer; only when old and new
            # together pass Apple's limit do the old ones have to go first.
            room = len(old) + len(shots) <= SHOTS_MAX
            if not room:
                for r in old:
                    must("DELETE", f"/appAssetLibraryPlacements/{r['id']}", None, "remove a screenshot")
            placed = []
            for sh in shots:
                d = must("POST", "/appAssetLibraryPlacements", {"data": {
                    "type": "appAssetLibraryPlacements",
                    "attributes": {"placementType": "APP_SCREENSHOT", "placementGroup": g},
                    "relationships": {
                        "image": {"data": {"type": "appAssetLibraryImages",
                                           "id": image_of[sh["md5"]]}},
                        "appStoreVersionLocalization": {"data": {
                            "type": "appStoreVersionLocalizations", "id": loc["id"]}}}}},
                    "place a screenshot")
                placed.append((d.get("data") or {}).get("id"))
            if room:
                for r in old:
                    must("DELETE", f"/appAssetLibraryPlacements/{r['id']}", None, "remove a screenshot")
            if len(placed) > 1:
                must("POST", "/appAssetLibraryPlacementOrderingRequests", {"data": {
                    "type": "appAssetLibraryPlacementOrderingRequests",
                    "attributes": {"placementGroup": g},
                    "relationships": {
                        "orderedPlacements": {"data": [
                            {"type": "appAssetLibraryPlacements", "id": i} for i in placed]},
                        "appStoreVersionLocalization": {"data": {
                            "type": "appStoreVersionLocalizations", "id": loc["id"]}}}}},
                    "order the screenshots")
            print(f"  [{tag}] {g}: {len(placed)} screenshots placed"
                  + (f", {len(old)} removed" if old else ""))


def shots_via_sets(locs, val, dry):
    """The deprecated set-based road: a screenshot set per display type on the
    localization, each file reserved in it, uploaded and committed with its
    MD5, in order."""
    groups = group_shots(val, "sets", {})
    say_plan(groups)
    for loc in locs:
        tag = loc["attributes"].get("locale")
        sets = paged(f"/appStoreVersionLocalizations/{loc['id']}/appScreenshotSets?limit=50",
                     "screenshot sets")
        for g, shots in groups.items():
            st_ = next((x for x in sets
                        if (x.get("attributes") or {}).get("screenshotDisplayType") == g), None)
            old = paged(f"/appScreenshotSets/{st_['id']}/appScreenshots?limit=50",
                        "screenshots in the set") if st_ else []
            print(f"  [{tag}] {g}: shows {len(old)} now, "
                  f"{'would show' if dry else 'will show'} {len(shots)}")
            if dry:
                continue
            if not st_:
                d = must("POST", "/appScreenshotSets", {"data": {
                    "type": "appScreenshotSets",
                    "attributes": {"screenshotDisplayType": g},
                    "relationships": {"appStoreVersionLocalization": {"data": {
                        "type": "appStoreVersionLocalizations", "id": loc["id"]}}}}},
                    "make a screenshot set")
                st_ = d.get("data") or {}
            room = len(old) + len(shots) <= SHOTS_MAX   # as on the library road
            if not room:
                for r in old:
                    must("DELETE", f"/appScreenshots/{r['id']}", None, "remove a screenshot")
            made = {}
            for sh in shots:
                d = must("POST", "/appScreenshots", {"data": {
                    "type": "appScreenshots",
                    "attributes": {"fileName": sh["name"], "fileSize": len(sh["data"])},
                    "relationships": {"appScreenshotSet": {"data": {
                        "type": "appScreenshotSets", "id": st_["id"]}}}}},
                    "reserve a screenshot")
                row = d.get("data") or {}
                upload_parts(sh, (row.get("attributes") or {}).get("uploadOperations"),
                             "upload a screenshot")
                must("PATCH", f"/appScreenshots/{row['id']}", {"data": {
                    "type": "appScreenshots", "id": row["id"],
                    "attributes": {"uploaded": True, "sourceFileChecksum": sh["md5"]}}},
                    "commit a screenshot")
                made[sh["n"]] = row["id"]
                print(f"  uploaded file {sh['n']}")
            wait_for(made, "/appScreenshots/{}",
                     lambda a: ((a.get("assetDeliveryState") or {}).get("state"),
                                (a.get("assetDeliveryState") or {}).get("errors")),
                     {"COMPLETE"}, {"FAILED"}, "screenshot processing")
            if room:
                for r in old:
                    must("DELETE", f"/appScreenshots/{r['id']}", None, "remove a screenshot")
            print(f"  [{tag}] {g}: {len(made)} screenshots in the set"
                  + (f", {len(old)} removed" if old else ""))


def screenshots(app, ver_locs, val, via, locale, dry):
    print(f"\n--- screenshots (through {'the asset library' if via == 'library' else 'screenshot sets'}) ---")
    locs = [l for l in ver_locs if not locale or l["attributes"].get("locale") == locale]
    if not locs:
        die(f"no version localization matched locale '{locale}'")
    if via == "sets":
        shots_via_sets(locs, val, dry)
    else:
        shots_via_library(app, locs, val, dry)



def patch_localizations(kind, locs, fields, locale, dry):
    """PATCH the given fields onto every (or one) localization of a resource."""
    done = 0
    for loc in locs:
        loc_locale = loc["attributes"].get("locale")
        if locale and loc_locale != locale:
            continue
        body = {k: v for k, v in fields.items()}
        if dry:
            for k in body:
                cur = loc["attributes"].get(k)
                print(f"  would set {k} [{loc_locale}] "
                      f"({len(cur or '')} -> {len(body[k] or '')} chars)")
            done += 1
            continue
        st, d = api("PATCH", f"/{kind}/{loc['id']}", tok, {
            "data": {"type": kind, "id": loc["id"], "attributes": body}})
        if st not in (200, 201):
            die(f"patch {kind} [{loc_locale}]: {st} {d}")
        print(f"  wrote {', '.join(sorted(body))} [{loc_locale}]")
        done += 1
    if not done:
        die(f"no {kind} matched locale '{locale}'")


def redact(name, val):
    """These repos are PUBLIC and so are their Actions logs, so a dry run must
    not print the review demo account's password or Sophie's phone number in
    full — the first version of this script did, once, before this existed."""
    if name == "demoAccountPassword":
        return f"(set, {len(val)} chars — hidden, this log is public)"
    if name == "contactPhone":
        return f"…{val[-4:]}" if len(val) > 4 else "(set)"
    if name == "contactEmail" and "@" in val:
        user, _, dom = val.partition("@")
        return f"{user[:2]}…@{dom}"
    return None


def show(attrs, names, label):
    print(f"\n--- {label} ---")
    for n in sorted(names):
        val = attrs.get(n)
        if val is None:
            print(f"  {n}: (unset)")
            continue
        if isinstance(val, str):
            hidden = redact(n, val)
            if hidden is not None:
                print(f"  {n}: {hidden}")
                continue
            if len(val) > 300:
                print(f"  {n}: ({len(val)} chars) {val[:300]}…")
                continue
        print(f"  {n}: {val}")


def copied_contact(bundle):
    """The App Review contact (name, phone, email) another app already gives
    Apple — read from its newest version that has review details."""
    st, d = api("GET", f"/apps?filter[bundleId]={bundle}&limit=1", tok)
    if st != 200 or not d.get("data"):
        die(f"{COPY_KEY}: app {bundle} not found ({st})")
    app_id = d["data"][0]["id"]
    st, d = api("GET", f"/apps/{app_id}/appStoreVersions?limit=10"
                       "&fields[appStoreVersions]=versionString,appVersionState", tok)
    if st != 200:
        die(f"{COPY_KEY}: list versions of {bundle}: {st}")
    for v in d.get("data", []):
        st, rd = api("GET", f"/appStoreVersions/{v['id']}/appStoreReviewDetail", tok)
        attrs = ((rd.get("data") or {}).get("attributes") or {}) if st == 200 else {}
        found = {k: attrs[k] for k in CONTACT_FIELDS
                 if isinstance(attrs.get(k), str) and attrs[k].strip()}
        if found:
            return found
    die(f"{COPY_KEY}: {bundle} has no App Review contact to copy")


def apple_error(st, d):
    """The status plus Apple's own error code, e.g. "403 FORBIDDEN.REQUIRED_
    AGREEMENTS_MISSING_OR_EXPIRED" — the code is what says why."""
    errs = d.get("errors") if isinstance(d, dict) else None
    first = errs[0] if isinstance(errs, list) and errs and isinstance(errs[0], dict) else {}
    return f"{st} {first.get('code') or ''}".strip()


# Age-rating attributes that are not questionnaire answers: Apple's overrides
# and three optional fields (kidsAgeBand is for the Kids category only), so a
# null one is not a missing answer and a set one is not an answered question.
AGE_NOT_ANSWERS = {"ageRatingOverride", "ageRatingOverrideV2", "koreaAgeRatingOverride",
                   "kidsAgeBand", "developerAgeRatingInfoUrl",
                   "gracRatingClassificationNumber"}


def readiness(app, ver, info, ver_locs):
    """A dry run also reads what Apple needs before this version can be
    submitted and this script cannot write: category, age rating, price,
    availability, content rights, copyright, screenshots, the build. All
    GETs; a read Apple refuses, or a network error, is printed in place of the
    value and never fatal."""
    print("\n--- before submitting (read only) ---")

    def get(path):
        try:
            st, d = api("GET", path, tok)
        except Exception as e:   # a timeout, a reset, a body that is not JSON
            return None, f"not read ({type(e).__name__})"
        if st == 200 and isinstance(d, dict):
            return d, None
        return None, apple_error(st, d)

    rights = app["attributes"].get("contentRightsDeclaration")
    print(f"  content rights: {rights or '(unset)'}")

    d, err = get(f"/appStoreVersions/{ver['id']}?fields[appStoreVersions]=copyright")
    copyright_ = (((d or {}).get("data") or {}).get("attributes") or {}).get("copyright")
    print(f"  copyright: {copyright_ or err or '(unset)'}")

    d, err = get(f"/appInfos/{info['id']}/primaryCategory")
    cat = (d or {}).get("data")
    print(f"  primary category: {cat['id'] if cat else err or '(unset)'}")

    d, err = get(f"/appInfos/{info['id']}/ageRatingDeclaration")
    if d and d.get("data"):
        attrs = {k: v for k, v in (d["data"].get("attributes") or {}).items()
                 if k not in AGE_NOT_ANSWERS}
        unset = sorted(k for k, v in attrs.items() if v is None)
        print(f"  age rating: {len(attrs) - len(unset)} of {len(attrs)} questions answered"
              + (f"; unanswered: {', '.join(unset)}" if unset else ""))
    else:
        print(f"  age rating: {err or '(no declaration)'}")

    d, err = get(f"/apps/{app['id']}/appPriceSchedule")
    if d and d.get("data"):
        p, perr = get(f"/appPriceSchedules/{d['data']['id']}/manualPrices"
                      "?include=appPricePoint&limit=5")
        points = [(i.get("attributes") or {}).get("customerPrice")
                  for i in (p or {}).get("included") or []
                  if i.get("type") == "appPricePoints"]
        print(f"  price: {', '.join(str(x) for x in points) if points else _unset(perr)}")
    else:
        print(f"  price: {_unset(err)}")

    d, err = get(f"/apps/{app['id']}/appAvailabilityV2")
    if d and d.get("data"):
        t, terr = get(BASE_V2 + f"/appAvailabilities/{d['data']['id']}"
                      "/territoryAvailabilities?limit=200&fields[territoryAvailabilities]=available")
        n = sum(1 for x in (t or {}).get("data") or []
                if (x.get("attributes") or {}).get("available"))
        print(f"  availability: {n} territories" if t else f"  availability: {_unset(terr)}")
    else:
        print(f"  availability: {_unset(err)}")

    for loc in ver_locs:
        d, err = get(f"/appStoreVersionLocalizations/{loc['id']}/appScreenshotSets?limit=50")
        sets = (d or {}).get("data") or []
        shown = []
        for s in sets:
            sd, serr = get(f"/appScreenshotSets/{s['id']}/appScreenshots?limit=50")
            shown.append(f"{(s.get('attributes') or {}).get('screenshotDisplayType')} "
                         + (f"({serr})" if serr else f"x{len(sd.get('data') or [])}"))
        print(f"  screenshots [{loc['attributes'].get('locale')}]: "
              f"{', '.join(shown) if shown else err or 'none'}")

    for loc in ver_locs:   # the asset library's placements, the newer road
        d, err = get(f"/appStoreVersionLocalizations/{loc['id']}/placements?limit=200")
        tally = {}
        for r in (d or {}).get("data") or []:
            a = r.get("attributes") or {}
            k = f"{a.get('placementType')} {a.get('placementGroup')}"
            tally[k] = tally.get(k, 0) + 1
        print(f"  placements [{loc['attributes'].get('locale')}]: "
              + (", ".join(f"{k} x{n}" for k, n in sorted(tally.items()))
                 if tally else err or "none"))

    d, err = get(f"/appStoreVersions/{ver['id']}/build")
    b = (d or {}).get("data")
    print(f"  build on this version: "
          f"{(b.get('attributes') or {}).get('version') if b else err or 'none'}")
    d, err = get(f"/builds?filter[app]={app['id']}&sort=-uploadedDate&limit=3"
                 "&fields[builds]=version,uploadedDate,processingState,expired")
    for b in (d or {}).get("data") or []:
        a = b.get("attributes") or {}
        print(f"  build {a.get('version')}: {a.get('processingState')}"
              f"{', expired' if a.get('expired') else ''}, uploaded {a.get('uploadedDate')}")
    if err:
        print(f"  builds: {err}")

    d, err = get(f"/reviewSubmissions?filter[app]={app['id']}&limit=5")
    subs = [(s.get("attributes") or {}).get("state") for s in (d or {}).get("data") or []]
    print(f"  review submissions: {', '.join(subs) if subs else err or 'none'}")
    print("  App Privacy: not in Apple's API — only App Store Connect shows it")


def main():
    global tok
    tok = token()
    bundle = os.environ["APP_BUNDLE_ID"].strip()
    version = os.environ.get("VERSION_STRING", "").strip()
    locale = os.environ.get("LOCALE", "").strip()
    dry = os.environ.get("DRY_RUN", "true").lower() != "false"
    fields = collect_fields()
    copy_from = fields.pop(COPY_KEY, "").strip()
    shots = fields.pop(SHOTS_KEY, None)
    shots_via = fields.pop(SHOTS_VIA_KEY, SHOTS_VIA[0])
    if copy_from:
        copied = copied_contact(copy_from)
        # Mask the copied phone and email for the rest of this PUBLIC log, so
        # an error that echoes Apple's answer can't print them either.
        if os.environ.get("GITHUB_ACTIONS") == "true":
            for k in ("contactPhone", "contactEmail"):
                if copied.get(k):
                    print(f"::add-mask::{copied[k]}")
        for k, v in copied.items():
            fields.setdefault(k, v)
        show(copied, CONTACT_FIELDS, f"contact copied from {copy_from}")

    if not dry and not fields and not shots:
        die("nothing to write — supply at least one field, or set DRY_RUN=true "
            "to read the current metadata")

    st, d = api("GET", f"/apps?filter[bundleId]={bundle}&limit=1", tok)
    if st != 200 or not d.get("data"):
        die(f"app {bundle} not found ({st}): {d}")
    app = d["data"][0]
    app_id = app["id"]
    print(f"app {bundle} -> {app_id} ({app['attributes'].get('name')})")

    ver_fields = {k: v for k, v in fields.items() if k in VERSION_FIELDS}
    info_fields = {k: v for k, v in fields.items() if k in APP_INFO_FIELDS}
    review_fields = {k: v for k, v in fields.items() if k in REVIEW_FIELDS}
    setup_fields = {k: v for k, v in fields.items() if k in SETUP_FIELDS}

    # ---- the appStoreVersion (description, keywords, promo text, what's new)
    ver = None
    ver_locs = []
    if ver_fields or review_fields or setup_fields or shots or dry:
        st, d = api("GET", f"/apps/{app_id}/appStoreVersions?limit=10"
                           "&fields[appStoreVersions]=versionString,appVersionState,platform", tok)
        if st != 200:
            die(f"list versions: {st} {d}")
        versions = d.get("data", [])
        if version:
            ver = next((v for v in versions
                        if v["attributes"].get("versionString") == version), None)
            if ver is None:
                have = ", ".join(v["attributes"].get("versionString") for v in versions)
                die(f"version {version} not found — the app has: {have}")
        else:
            ver = next((v for v in versions
                        if v["attributes"].get("appVersionState") in EDITABLE), None)
            if ver is None:
                die("no editable version — every version is live or in review. "
                    "Create the next version first (asc_submit_release.py does "
                    "that), or pass VERSION_STRING explicitly.")
        state = ver["attributes"].get("appVersionState")
        print(f"version {ver['attributes'].get('versionString')} -> {ver['id']} (state={state})")
        if state not in EDITABLE and not dry:
            die(f"version is {state}, which Apple does not allow metadata edits on")

    if ver is not None and (ver_fields or shots or dry):
        st, d = api("GET", f"/appStoreVersions/{ver['id']}/appStoreVersionLocalizations"
                           "?limit=20", tok)
        if st != 200:
            die(f"list version localizations: {st} {d}")
        locs = ver_locs = d.get("data", [])
        if dry:
            for loc in locs:
                show(loc["attributes"], VERSION_FIELDS,
                     f"version metadata [{loc['attributes'].get('locale')}]")
        if ver_fields:
            print("\nversion metadata:")
            patch_localizations("appStoreVersionLocalizations", locs,
                                ver_fields, locale, dry)

    # ---- the appInfo (name, subtitle, privacy policy) — its own record, and
    # only the non-live one is editable, so pick that one deliberately.
    if info_fields or setup_fields or dry:
        st, d = api("GET", f"/apps/{app_id}/appInfos?limit=10", tok)
        if st != 200:
            die(f"list app infos: {st} {d}")
        infos = d.get("data", [])

        def info_state(i):
            a = i["attributes"]
            return a.get("state") or a.get("appStoreState")

        info = next((i for i in infos if info_state(i) in EDITABLE), None) \
            or (infos[0] if infos else None)
        if info is None:
            die("app has no appInfo record")
        print(f"\napp info -> {info['id']} (state={info_state(info)})")
        st, d = api("GET", f"/appInfos/{info['id']}/appInfoLocalizations?limit=20", tok)
        if st != 200:
            die(f"list app info localizations: {st} {d}")
        locs = d.get("data", [])
        if dry:
            for loc in locs:
                show(loc["attributes"], APP_INFO_FIELDS,
                     f"app info [{loc['attributes'].get('locale')}]")
        if info_fields:
            print("\napp info:")
            patch_localizations("appInfoLocalizations", locs,
                                info_fields, locale, dry)

    # ---- the review details (contact, demo account, notes to the reviewer).
    # A singleton on the version, and it may not exist yet.
    if ver is not None and (review_fields or dry):
        st, d = api("GET", f"/appStoreVersions/{ver['id']}/appStoreReviewDetail", tok)
        detail = d.get("data") if st == 200 else None
        if dry:
            show((detail or {}).get("attributes", {}), REVIEW_FIELDS,
                 "app review details")
        if review_fields and dry:
            print(f"\napp review details: would write {', '.join(sorted(review_fields))}")
        if review_fields and not dry:
            if detail:
                st, d = api("PATCH", f"/appStoreReviewDetails/{detail['id']}", tok, {
                    "data": {"type": "appStoreReviewDetails", "id": detail["id"],
                             "attributes": review_fields}})
                if st not in (200, 201):
                    die(f"patch review details: {st} {d}")
            else:
                st, d = api("POST", "/appStoreReviewDetails", tok, {
                    "data": {"type": "appStoreReviewDetails",
                             "attributes": review_fields,
                             "relationships": {"appStoreVersion": {
                                 "data": {"type": "appStoreVersions", "id": ver["id"]}}}}})
                if st not in (200, 201):
                    die(f"create review details: {st} {d}")
            print(f"\napp review details: wrote {', '.join(sorted(review_fields))}")

    setup_stopped = False
    if setup_fields:
        try:
            setup(app, ver, info, setup_fields, dry)
        except SystemExit:
            if not dry:
                raise
            setup_stopped = True   # the reason is printed above; a real run would stop there

    if shots:
        try:
            screenshots(app, ver_locs, shots, shots_via, locale, dry)
        except SystemExit:
            if not dry:
                raise
            setup_stopped = True

    if dry:
        readiness(app, ver, info, ver_locs)
        print("\nDRY_RUN — nothing was written. Re-run with dry_run=false to apply.")
        if setup_stopped:
            sys.exit(1)
    else:
        print("\ndone. The changes are saved on the version but NOT submitted — "
              "run the 'ASC submit release' workflow to send it to review.")


if __name__ == "__main__":
    main()
