#!/usr/bin/env python3
"""Offline test for ci/asc_metadata.py — stubs the ASC API and checks the
routing, validation and dry-run behaviour without touching a real listing."""
import io, json, os, sys, contextlib, types

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# --- stub the API before asc_metadata imports it -------------------------
calls = []
STATE = {"ver_state": "REJECTED", "no_contact": False,
         "ready": False, "boom": False, "shots_429": False,
         "avail": 403, "paid": False, "emptysched": False, "sched404": False,
         "noincl": False,
         # screenshots
         "placed": [], "lib_images": [], "img_fail": False, "polls": {},
         "seq": 0}
puts = []          # (url, bytes) of every upload operation performed


def fake_token():
    return "tok"


def png(w, h, color=2, pad=4000):
    """A PNG header of the given size and colour type, padded like a file."""
    import struct, zlib
    ihdr = struct.pack(">II5B", w, h, 8, color, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + ihdr
            + struct.pack(">I", zlib.crc32(b"IHDR" + ihdr)) + bytes([w % 251]) * pad)


def fake_fetch(url):
    if "missing" in url:
        raise OSError("no route")
    if "notimage" in url:
        return b"<html>nope</html>"
    if "alpha" in url:
        return png(1320, 2868, color=6)
    if "latetrns" in url:      # a palette PNG whose tRNS sits after a big text chunk
        import struct, zlib
        head = png(1320, 2868, color=3, pad=0)
        chunk = lambda k, d: struct.pack(">I", len(d)) + k + d + struct.pack(">I", zlib.crc32(k + d))
        return (head + chunk(b"tEXt", b"x" * 9000) + chunk(b"PLTE", b"\0\0\0")
                + chunk(b"tRNS", b"\0") + chunk(b"IDAT", b"\0" * 64))
    if "odd" in url:
        return png(1000, 1000)
    n = int(url.rsplit("-", 1)[1].split(".")[0])
    return png(1320, 2868, pad=4000 + n) if "large" in url else png(1206, 2622, pad=3000 + n)


def fake_put(op, chunk):
    puts.append((op["url"], chunk))
    return 200


REF = {"imageSpecs": [
    {"specId": "S-L", "shortName": "i1320x2868a0", "alphaAllowed": False,
     "dimensions": {"minWidth": 1320, "maxWidth": 1320, "minHeight": 2868, "maxHeight": 2868},
     "compatiblePlacementTypes": ["APP_SCREENSHOT", "IMESSAGE_APP_SCREENSHOT"]},
    {"specId": "S-M", "shortName": "i1206x2622a0", "alphaAllowed": False,
     "dimensions": {"minWidth": 1206, "maxWidth": 1206, "minHeight": 2622, "maxHeight": 2622},
     "compatiblePlacementTypes": ["APP_SCREENSHOT"]},
    {"specId": "S-H", "shortName": "i1000x1000a0",
     "dimensions": {"minWidth": 1000, "maxWidth": 1000, "minHeight": 1000, "maxHeight": 1000},
     "compatiblePlacementTypes": ["PRODUCT_PAGE_HEADER_ASSET"]}],
    # Apple's own key names (AppAssetLibraryRefDatum): placementTypeId on the
    # type, placementGroupId on each spec mapping. The first fixture here
    # invented placementType / placementGroup, which the code happened to look
    # for, so the test passed while the real reference could not be read.
    "placementTypes": [
        {"placementTypeId": "APP_PREVIEW", "specMappings": [
            {"placementGroupId": "IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE", "specs": ["V-L"]}]},
        {"placementTypeId": "APP_SCREENSHOT", "specMappings": [
            {"placementGroupId": "IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE", "specs": ["S-L", "S-X"]},
            {"placementGroupId": "IPHONE_DYNAMIC_ISLAND_MEDIUM_PROFILE", "specs": ["S-M"]}]}]}


def fake_shots_api(method, path, body):
    """The asset library and the set-based screenshot resources."""
    if path == "/apps/APP1/assetLibrary":
        return 200, {"data": {"type": "appAssetLibraries", "id": "LIB1"}}
    if path == "/appAssetLibraryRefData":
        return 200, {"data": {"type": "appAssetLibraryRefData", "id": "r", "attributes": REF}}
    if path.startswith("/appStoreVersionLocalizations/L1/placements"):
        return 200, {"data": STATE["placed"]}
    if path.startswith("/appAssetLibraries/LIB1/images"):
        return 200, {"data": STATE["lib_images"]}
    if method == "POST" and path in ("/appAssetLibraryImages", "/appScreenshots"):
        STATE["seq"] += 1
        size = body["data"]["attributes"]["fileSize"]
        half = size // 2
        return 201, {"data": {"id": f"IMG{STATE['seq']}", "attributes": {
            "state": "AWAITING_UPLOAD", "uploadOperations": [
                {"method": "PUT", "url": f"https://upload.example/SECRET-{STATE['seq']}-a",
                 "offset": 0, "length": half,
                 "requestHeaders": [{"name": "Content-Type", "value": "image/png"}]},
                {"method": "PUT", "url": f"https://upload.example/SECRET-{STATE['seq']}-b",
                 "offset": half, "length": size - half, "requestHeaders": []}]}}}
    if method == "PATCH" and (path.startswith("/appAssetLibraryImages/")
                              or path.startswith("/appScreenshots/")):
        return 200, {"data": {"id": path.rsplit("/", 1)[1]}}
    if method == "GET" and path.startswith("/appAssetLibraryImages/"):
        rid = path.rsplit("/", 1)[1]
        STATE["polls"][rid] = STATE["polls"].get(rid, 0) + 1
        if STATE["img_fail"]:
            return 200, {"data": {"id": rid, "attributes": {
                "state": "FAILED", "stateDetails": {"errors": [{"code": "IMAGE_BAD_SIZE"}]}}}}
        state = "UPLOAD_COMPLETE" if STATE["polls"][rid] == 1 else "PREPARE_FOR_SUBMISSION"
        return 200, {"data": {"id": rid, "attributes": {"state": state, "stateDetails": None}}}
    if method == "GET" and path.startswith("/appScreenshots/"):
        return 200, {"data": {"id": path.rsplit("/", 1)[1], "attributes": {
            "assetDeliveryState": {"state": "COMPLETE"}}}}
    if method == "POST" and path == "/appAssetLibraryPlacements":
        STATE["seq"] += 1
        STATE["place_n"] = STATE.get("place_n", 0) + 1
        if STATE.get("place_fail_at") and STATE["place_n"] == STATE["place_fail_at"]:
            return 409, {"errors": [{"code": "STATE_ERROR.INVALID_STATE", "detail": "no"}]}
        return 201, {"data": {"id": f"PL{STATE['seq']}"}}
    if method == "POST" and path == "/appAssetLibraryPlacementOrderingRequests":
        return 201, {"data": {"id": "ORD1"}}
    if method == "POST" and path == "/appScreenshotSets":
        return 201, {"data": {"id": "SS-new", "attributes": body["data"]["attributes"]}}
    if method == "DELETE":
        return 204, None
    return None


def fake_api(method, path, tok, body=None):
    calls.append((method, path, body))
    hit = fake_shots_api(method, path, body)
    if hit is not None:
        return hit
    if method == "POST" and path == asc_metadata.BASE_V2 + "/appAvailabilities":
        STATE["made_avail"] = True          # the read after it finds the new record
        return 201, {"data": {"type": "appAvailabilities", "id": "AV1"}}
    if path.startswith("/apps?filter[bundleId]"):
        return 200, {"data": [{"id": "APP1", "attributes": {"name": "Secretly a Witch"}}]}
    if path.startswith("/apps/APP1/appStoreVersions"):
        return 200, {"data": [
            {"id": "V9", "attributes": {"versionString": "1.0",
                                        "appVersionState": STATE["ver_state"]}},
            {"id": "V8", "attributes": {"versionString": "0.9",
                                        "appVersionState": "READY_FOR_SALE"}}]}
    if path.startswith("/appStoreVersions/V9/appStoreVersionLocalizations"):
        return 200, {"data": [{"id": "L1", "attributes": {
            "locale": "en-US", "description": "old desc", "keywords": "a,b",
            "whatsNew": None, "promotionalText": None,
            "supportUrl": "https://x", "marketingUrl": None}}]}
    if path.startswith("/apps/APP1/appInfos"):
        return 200, {"data": [
            {"id": "I_live", "attributes": {"state": "READY_FOR_SALE"}},
            {"id": "I_edit", "attributes": {"state": "REJECTED"}}]}
    if path.startswith("/appInfos/I_edit/appInfoLocalizations"):
        return 200, {"data": [{"id": "AL1", "attributes": {
            "locale": "en-US", "name": "Secretly a Witch", "subtitle": "old sub",
            "privacyPolicyUrl": None, "privacyPolicyText": None}}]}
    if path.startswith("/appStoreVersions/V9/appStoreReviewDetail") and STATE["no_contact"]:
        return 200, {"data": {"id": "RD1", "attributes": {"notes": "old notes"}}}
    if path.startswith("/appStoreVersions/V8/appStoreReviewDetail"):
        return 200, {"data": None}
    if path.startswith("/appStoreVersions/V9/appStoreReviewDetail"):
        return 200, {"data": {"id": "RD1", "attributes": {
            "notes": "old notes", "contactEmail": "sophie@example.com",
            "contactFirstName": "Test", "contactLastName": "Person",
            "contactPhone": "15555550123",
            "demoAccountPassword": "hunter2secret"}}}
    if method in ("PATCH", "POST"):
        return 200, {"data": {"id": "new"}}
    # the read-only "before submitting" block of a dry run
    if path.startswith("/appStoreVersions/V9?fields"):
        return 200, {"data": {"id": "V9", "attributes": {"copyright": None}}}
    if path.startswith("/appInfos/I_edit/primaryCategory"):
        return 200, {"data": {"type": "appCategories", "id": "LIFESTYLE"} if STATE["ready"] else None}
    if path.startswith("/appInfos/I_edit/ageRatingDeclaration"):
        if STATE["boom"]:
            raise TimeoutError("read timed out")
        return 200, {"data": {"id": "AR1", "attributes": {
            "gambling": False, "horrorOrFearThemes": None, "unrestrictedWebAccess": None,
            "ageRatingOverrideV2": "NONE", "kidsAgeBand": None}}}
    if path.startswith("/apps/APP1/appPriceSchedule"):
        if STATE["sched404"]:   # what Apple answered for Miracles: the app's id, no prices
            return 200, {"data": {"type": "appPriceSchedules", "id": "APP1"}}
        if STATE["ready"] or STATE["emptysched"]:
            return 200, {"data": {"type": "appPriceSchedules", "id": "PS1"}}
        return 404, {"errors": [{"code": "NOT_FOUND"}]}
    if path.startswith("/appPriceSchedules/APP1/manualPrices"):
        return 404, {"errors": [{"code": "NOT_FOUND"}]}
    if path.startswith("/appPriceSchedules/PS1/manualPrices") and STATE["noincl"]:
        return 200, {"data": [{"id": "MP1"}]}
    if path.startswith("/appPriceSchedules/PS1/manualPrices") and STATE["emptysched"]:
        return 200, {"data": [], "included": []}
    if path.startswith("/appPriceSchedules/PS1/manualPrices"):
        return 200, {"data": [{"id": "MP1"}], "included": [
            {"type": "appPricePoints", "id": "PP1",
             "attributes": {"customerPrice": "0.99" if STATE["paid"] else "0.0"}},
            {"type": "territories", "id": "USA"}]}
    if path.startswith("/apps/APP1/appPricePoints?filter[territory]=USA"):
        return 200, {"data": [{"id": "PP-free", "attributes": {"customerPrice": "0.0"}},
                              {"id": "PP-99", "attributes": {"customerPrice": "0.99"}}]}
    if path == "/territories?limit=200":
        return 200, {"data": [{"id": "USA"}, {"id": "GBR"}]}
    if path.startswith("/apps/APP1/appAvailabilityV2"):
        if STATE["ready"] or STATE.get("made_avail"):
            return 200, {"data": {"type": "appAvailabilities", "id": "AV1"}}
        if STATE["avail"] == 404:
            return 404, {"errors": [{"code": "NOT_FOUND"}]}
        return 403, {"errors": [{"code": "FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED"}]}
    if path == asc_metadata.BASE_V2 + ("/appAvailabilities/AV1/territoryAvailabilities"
                                       "?limit=200&include=territory"):
        import base64
        tid = lambda c: base64.urlsafe_b64encode(json.dumps({"s": "APP1", "t": c}).encode()).decode().rstrip("=")
        return 200, {"data": [
            {"id": tid("USA"), "attributes": {"available": True},
             "relationships": {"territory": {"data": {"type": "territories", "id": "USA"}}}},
            {"id": tid("CHN"), "attributes": {"available": True}},      # no relationship: read off the id
            {"id": tid("GBR"), "attributes": {"available": False}}]}
    if path == asc_metadata.BASE_V2 + ("/appAvailabilities/AV1/territoryAvailabilities"
                                       "?limit=200&fields[territoryAvailabilities]=available"):
        return 200, {"data": [{"id": "t1", "attributes": {"available": True}},
                              {"id": "t2", "attributes": {"available": True}},
                              {"id": "t3", "attributes": {"available": False}}]}
    if path.startswith("/appStoreVersionLocalizations/L1/appScreenshotSets"):
        return 200, {"data": [{"id": "SS1", "attributes": {"screenshotDisplayType": "APP_IPHONE_67"}}]}
    if path.startswith("/appScreenshotSets/SS1/appScreenshots"):
        if STATE["shots_429"]:
            return 429, {"errors": [{"code": "RATE_LIMIT_EXCEEDED"}]}
        return 200, {"data": [{"id": "a"}, {"id": "b"}]}
    if path.startswith("/appStoreVersions/V9/build"):
        if STATE["ready"]:
            return 200, {"data": {"id": "B39", "attributes": {"version": "39"}}}
        return 200, {"data": None}
    if path.startswith("/builds?filter[app]=APP1"):
        return 200, {"data": [{"id": "B39", "attributes": {
            "version": "39", "processingState": "VALID", "expired": False,
            "uploadedDate": "2026-10-15T13:24:00-07:00"}}]}
    if path.startswith("/reviewSubmissions?filter[app]=APP1"):
        if STATE["ready"]:
            return 200, {"data": [{"id": "RS1", "attributes": {"state": "WAITING_FOR_REVIEW"}}]}
        return 200, {"data": []}
    raise AssertionError(f"unstubbed {method} {path}")


stub = types.ModuleType("setup_internal_testing")
stub.token = fake_token
stub.api = fake_api
sys.modules["setup_internal_testing"] = stub

import asc_metadata  # noqa: E402
asc_metadata.fetch_bytes = fake_fetch
asc_metadata.put_part = fake_put
asc_metadata.POLL_SECONDS = 0

BASE_ENV = {"ASC_KEY_ID": "k", "ASC_ISSUER_ID": "i", "ASC_KEY_P8": "p",
            "APP_BUNDLE_ID": "com.sageryza.secretlyawitch"}
FIELD_ENVS = ["GITHUB_ACTIONS", "VERSION_STRING", "LOCALE", "DRY_RUN", "FIELDS_JSON",
              "DESCRIPTION", "KEYWORDS", "SUBTITLE", "PROMOTIONAL_TEXT",
              "WHATS_NEW", "REVIEW_NOTES"]


def run(**env):
    calls.clear()
    puts.clear()
    STATE["polls"] = {}
    STATE["place_n"] = 0
    STATE["made_avail"] = False
    for k in FIELD_ENVS:
        os.environ.pop(k, None)
    os.environ.update(BASE_ENV)
    os.environ.update({k: str(v) for k, v in env.items()})
    out = io.StringIO()
    code = 0
    try:
        with contextlib.redirect_stdout(out):
            asc_metadata.main()
    except SystemExit as e:
        code = e.code
    return code, out.getvalue()


fails = []


def check(name, cond, detail=""):
    print(("  ok  " if cond else "  FAIL") + f"  {name}" + (f"  {detail}" if not cond and detail else ""))
    if not cond:
        fails.append(name)


print("1. dry run reads everything, writes nothing")
code, out = run(DRY_RUN="true")
check("exits clean", code == 0, f"code={code}")
check("shows current description", "old desc" in out)
check("shows current subtitle", "old sub" in out)
check("shows current review notes", "old notes" in out)
check("picked the editable version", "V9" in out and "state=REJECTED" in out)
check("picked the editable app info", "I_edit" in out)
check("no writes issued", not [c for c in calls if c[0] in ("PATCH", "POST")],
      str([c[:2] for c in calls if c[0] != "GET"]))
check("says nothing was written", "nothing was written" in out)

print("2. a real write routes each field to the right resource")
code, out = run(DRY_RUN="false", DESCRIPTION="a new description",
                SUBTITLE="new sub", REVIEW_NOTES="hi reviewer")
writes = [c for c in calls if c[0] in ("PATCH", "POST")]
paths = [c[1] for c in writes]
check("exits clean", code == 0, f"code={code} out={out}")
check("description -> version localization",
      "/appStoreVersionLocalizations/L1" in paths, str(paths))
check("subtitle -> app info localization",
      "/appInfoLocalizations/AL1" in paths, str(paths))
check("notes -> review details", "/appStoreReviewDetails/RD1" in paths, str(paths))
vloc = next(c for c in writes if c[1] == "/appStoreVersionLocalizations/L1")
check("version patch carries ONLY its own fields",
      set(vloc[2]["data"]["attributes"]) == {"description"},
      str(vloc[2]["data"]["attributes"]))
iloc = next(c for c in writes if c[1] == "/appInfoLocalizations/AL1")
check("app info patch carries ONLY its own fields",
      set(iloc[2]["data"]["attributes"]) == {"subtitle"},
      str(iloc[2]["data"]["attributes"]))
check("reminds that it is not submitted", "NOT submitted" in out)

print("3. untouched fields are never sent")
code, out = run(DRY_RUN="false", KEYWORDS="witch,tarot,moon")
writes = [c for c in calls if c[0] in ("PATCH", "POST")]
check("one write only", len(writes) == 1, str([c[1] for c in writes]))
check("only keywords in it",
      set(writes[0][2]["data"]["attributes"]) == {"keywords"})

print("4. FIELDS_JSON reaches fields with no input of their own, and clears")
code, out = run(DRY_RUN="false",
                FIELDS_JSON=json.dumps({"supportUrl": "https://secretlyawitch.com",
                                        "promotionalText": ""}))
writes = [c for c in calls if c[0] in ("PATCH", "POST")]
attrs = writes[0][2]["data"]["attributes"]
check("supportUrl written", attrs.get("supportUrl") == "https://secretlyawitch.com")
check("empty string clears promo text", attrs.get("promotionalText") == "")

print("5. validation refuses bad input before touching the API")
code, out = run(DRY_RUN="false", SUBTITLE="x" * 31)
check("over-length subtitle rejected", code == 1 and "limit is 30" in out, out)
code, out = run(DRY_RUN="false", FIELDS_JSON='{"descriptio":"typo"}')
check("unknown field rejected", code == 1 and "unknown field" in out, out)
code, out = run(DRY_RUN="false", FIELDS_JSON="{not json")
check("bad JSON rejected", code == 1 and "not valid JSON" in out, out)
code, out = run(DRY_RUN="false")
check("write with no fields refused", code == 1 and "nothing to write" in out, out)

print("6. a live version cannot be edited by accident")
STATE["ver_state"] = "READY_FOR_SALE"
code, out = run(DRY_RUN="false", DESCRIPTION="nope")
check("no editable version -> hard stop", code == 1 and "no editable version" in out, out)
code, out = run(DRY_RUN="false", VERSION_STRING="1.0", DESCRIPTION="nope")
check("explicit live version -> hard stop",
      code == 1 and "does not allow metadata edits" in out, out)
STATE["ver_state"] = "REJECTED"

code, out = run(DRY_RUN="false", VERSION_STRING="7.7", DESCRIPTION="nope")
check("missing version names what exists", code == 1 and "1.0" in out, out)

print("7. a dry run never prints secrets — these logs are PUBLIC")
code, out = run(DRY_RUN="true")
check("demo password not printed", "hunter2secret" not in out, out)
check("says it is hidden and why", "hidden, this log is public" in out)
check("but confirms it is set", "13 chars" in out)
check("phone shown as last 4 only",
      "15555550123" not in out and "…0123" in out, out)
check("email domain kept, user masked",
      "sophie@example.com" not in out and "so…@example.com" in out, out)

print("8. copyContactFrom copies the contact without printing it")
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps(
    {"copyContactFrom": "com.sageryza.secretlyawitch", "demoAccountRequired": False}))
writes = [c for c in calls if c[0] in ("PATCH", "POST")]
check("exits clean", code == 0, f"code={code} out={out}")
check("one write, to the review details",
      [c[1] for c in writes] == ["/appStoreReviewDetails/RD1"], str([c[1] for c in writes]))
attrs = writes[0][2]["data"]["attributes"] if writes else {}
check("all four contact fields copied",
      attrs.get("contactPhone") == "15555550123" and attrs.get("contactEmail") == "sophie@example.com"
      and attrs.get("contactFirstName") == "Test" and attrs.get("contactLastName") == "Person", str(attrs))
check("the other fields ride along", attrs.get("demoAccountRequired") is False, str(attrs))
check("notes and demo account are not copied",
      "notes" not in attrs and "demoAccountPassword" not in attrs, str(attrs))
check("full phone and email never printed",
      "15555550123" not in out and "sophie@example.com" not in out and "…0123" in out, out)
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps(
    {"copyContactFrom": "com.sageryza.secretlyawitch", "contactEmail": "other@example.com"}))
writes = [c for c in calls if c[0] in ("PATCH", "POST")]
check("a field passed explicitly wins over the copy",
      writes and writes[0][2]["data"]["attributes"].get("contactEmail") == "other@example.com", out)
code, out = run(DRY_RUN="true", FIELDS_JSON=json.dumps({"copyContactFrom": "com.sageryza.secretlyawitch"}))
check("a dry run copies nothing", code == 0 and not [c for c in calls if c[0] in ("PATCH", "POST")], out)
check("and shows what it would copy, redacted",
      "contact copied from com.sageryza.secretlyawitch" in out and "15555550123" not in out, out)
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"copyContactFrom": ""}))
check("an empty bundle id is refused", code == 1 and "must be a bundle id" in out, out)
code, out = run(DRY_RUN="true", GITHUB_ACTIONS="true",
                FIELDS_JSON=json.dumps({"copyContactFrom": "com.sageryza.secretlyawitch"}))
masks = [l for l in out.splitlines() if l.startswith("::add-mask::")]
check("on GitHub the copied phone and email are masked for the rest of the log",
      sorted(masks) == ["::add-mask::15555550123", "::add-mask::sophie@example.com"], str(masks))
check("and nothing else prints them",
      "15555550123" not in "\n".join(l for l in out.splitlines() if not l.startswith("::add-mask::")), out)
os.environ.pop("GITHUB_ACTIONS", None)
STATE["no_contact"] = True
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"copyContactFrom": "com.sageryza.xi"}))
check("an app with no contact is refused, nothing written",
      code == 1 and "no App Review contact" in out
      and not [c for c in calls if c[0] in ("PATCH", "POST")], out)
STATE["no_contact"] = False

print("9. a dry run also reads what is missing before submitting, and writes nothing")
code, out = run(DRY_RUN="true")
check("exits clean", code == 0, f"code={code} out={out}")
check("no writes issued", not [c for c in calls if c[0] in ("PATCH", "POST")])
check("every call is a GET", all(c[0] == "GET" for c in calls), str([c[:2] for c in calls if c[0] != "GET"]))
for line in ("content rights: (unset)", "copyright: (unset)", "primary category: (unset)",
             "age rating: 1 of 3 questions answered; unanswered: horrorOrFearThemes, unrestrictedWebAccess",
             "price: (unset)",
             "availability: 403 FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED",
             "screenshots [en-US]: APP_IPHONE_67 x2", "build on this version: none",
             "build 39: VALID", "review submissions: none", "App Privacy: not in Apple's API"):
    check(f"says '{line}'", line in out, out)
code, out = run(DRY_RUN="false", KEYWORDS="witch,tarot,moon")
check("a write does not run the reads",
      "before submitting" not in out and not [c for c in calls if "/primaryCategory" in c[1]], out)

print("10. the reads also say what IS set, and still only GET")
STATE["ready"] = True
code, out = run(DRY_RUN="true")
check("exits clean", code == 0, f"code={code} out={out}")
check("every call is a GET", all(c[0] == "GET" for c in calls), str([c[:2] for c in calls if c[0] != "GET"]))
for line in ("primary category: LIFESTYLE", "price: 0.0", "availability: 2 territories",
             "build on this version: 39", "review submissions: WAITING_FOR_REVIEW"):
    check(f"says '{line}'", line in out, out)
STATE["ready"] = False

print("11. a read that fails is said in place, and the dry run still finishes")
STATE["boom"] = True
code, out = run(DRY_RUN="true")
check("a network error is not fatal", code == 0 and "nothing was written" in out, out)
check("and is said on its row", "age rating: not read (TimeoutError)" in out, out)
STATE["boom"] = False
STATE["shots_429"] = True
code, out = run(DRY_RUN="true")
check("a refused screenshot read is not shown as zero",
      "APP_IPHONE_67 (429 RATE_LIMIT_EXCEEDED)" in out and "x0" not in out, out)
STATE["shots_429"] = False

print("12. the submission settings: a dry run reads and says, a real run writes")
ANSWERS = {**{k: False for k in asc_metadata.AGE_BOOL},
           **{k: "NONE" for k in asc_metadata.AGE_LEVEL}}
SETTINGS = {"contentRightsDeclaration": "DOES_NOT_USE_THIRD_PARTY_CONTENT",
            "copyright": "2026 Sage Ryza", "primaryCategory": "LIFESTYLE",
            "ageRating": ANSWERS, "price": "free", "availability": "all"}
check("the questions are Apple's 26", len(ANSWERS) == 26
      and not (asc_metadata.AGE_BOOL | asc_metadata.AGE_LEVEL) & asc_metadata.AGE_NOT_ANSWERS)
STATE["avail"] = 404
code, out = run(DRY_RUN="true", FIELDS_JSON=json.dumps(SETTINGS))
check("exits clean", code == 0, f"code={code} out={out}")
check("a dry run writes nothing", not [c for c in calls if c[0] != "GET"],
      str([c[:2] for c in calls if c[0] != "GET"]))
for line in ("would set content rights: DOES_NOT_USE_THIRD_PARTY_CONTENT",
             "would set copyright: 2026 Sage Ryza", "would set primary category: LIFESTYLE",
             "would set age rating: 26 answers; all 26 questions answered",
             "would set price: free (price point PP-free, base territory USA)",
             "would set availability: all 2 territories"):
    check(f"says '{line}'", line in out, out)
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps(SETTINGS))
writes = {(c[0], c[1]): c[2] for c in calls if c[0] != "GET"}
check("exits clean", code == 0, f"code={code} out={out}")
check("content rights -> the app",
      writes.get(("PATCH", "/apps/APP1"), {}).get("data", {}).get("attributes")
      == {"contentRightsDeclaration": "DOES_NOT_USE_THIRD_PARTY_CONTENT"}, str(writes.keys()))
check("copyright -> the version",
      writes.get(("PATCH", "/appStoreVersions/V9"), {}).get("data", {}).get("attributes")
      == {"copyright": "2026 Sage Ryza"}, str(writes.keys()))
cat = writes.get(("PATCH", "/appInfos/I_edit"), {}).get("data", {})
check("category -> the app info, as a relationship",
      cat.get("relationships", {}).get("primaryCategory", {}).get("data")
      == {"type": "appCategories", "id": "LIFESTYLE"} and "attributes" not in cat, str(cat))
check("age rating -> its declaration, every answer",
      writes.get(("PATCH", "/ageRatingDeclarations/AR1"), {}).get("data", {}).get("attributes")
      == ANSWERS)
price = writes.get(("POST", "/appPriceSchedules"), {})
check("a free price schedule, based in the USA",
      price.get("data", {}).get("relationships", {}).get("baseTerritory", {}).get("data", {}).get("id") == "USA"
      and price.get("included", [{}])[0].get("relationships", {}).get("appPricePoint", {})
      .get("data", {}).get("id") == "PP-free", str(price))
avail = writes.get(("POST", asc_metadata.BASE_V2 + "/appAvailabilities"), {})
check("availability in every territory, and new ones",
      avail.get("data", {}).get("attributes") == {"availableInNewTerritories": True}
      and sorted(i["relationships"]["territory"]["data"]["id"] for i in avail.get("included", []))
      == ["GBR", "USA"]
      and all(i["attributes"] == {"available": True} for i in avail.get("included", [])), str(avail))
check("each inline id is one the data names",
      sorted(x["id"] for x in avail.get("data", {}).get("relationships", {})
             .get("territoryAvailabilities", {}).get("data", []))
      == sorted(i["id"] for i in avail.get("included", [])) == ["${t-GBR}", "${t-USA}"])
STATE["avail"] = 403
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"availability": "all"}))
check("an availability read Apple refuses stops the run, nothing written",
      code == 1 and "FORBIDDEN.REQUIRED_AGREEMENTS" in out
      and not [c for c in calls if c[0] != "GET"], out)
STATE["ready"] = True
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"price": "free", "availability": "all"}))
check("a free price and an availability already set are left alone",
      code == 0 and "already free" in out and "availability: already set" in out
      and not [c for c in calls if c[0] != "GET"], out)
STATE["paid"] = True
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"price": "free"}))
check("a paid price is never replaced", code == 1 and "already has a price (0.99)" in out
      and not [c for c in calls if c[0] != "GET"], out)
STATE["paid"] = False
STATE["ready"] = False
STATE["emptysched"] = True
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"price": "free"}))
check("a schedule with no price in it yet gets the free price",
      code == 0 and ("POST", "/appPriceSchedules") in [(c[0], c[1]) for c in calls], out)
STATE["emptysched"] = False
STATE["sched404"] = True
code, out = run(DRY_RUN="true")
check("a schedule whose prices answer 404 reads as unset", "price: (unset)" in out, out)
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"price": "free"}))
check("and gets the free price (what Apple answered for Miracles on 2026-10-30)",
      code == 0 and ("POST", "/appPriceSchedules") in [(c[0], c[1]) for c in calls], out)
STATE["sched404"] = False
STATE["ready"], STATE["noincl"] = True, True
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"price": "free"}))
check("prices whose price points Apple did not list are never replaced",
      code == 1 and "did not list" in out and not [c for c in calls if c[0] != "GET"], out)
STATE["ready"], STATE["noincl"] = False, False
code, out = run(DRY_RUN="true", FIELDS_JSON=json.dumps({"availability": "all"}))
check("a dry run stopped by a refused read still reads the before-submitting block",
      code == 1 and "FORBIDDEN.REQUIRED_AGREEMENTS" in out and "before submitting" in out
      and "nothing was written" in out, out)
for bad, why in (({"contentRightsDeclaration": "MAYBE"}, "contentRightsDeclaration must be"),
                 ({"primaryCategory": "lifestyle"}, "Apple's category id"),
                 ({"ageRating": {"gambling": "no"}}, "takes true or false"),
                 ({"ageRating": {"contests": "SOME"}}, "takes one of"),
                 ({"ageRating": {"kidsAgeBand": None}}, "not one of Apple's 26"),
                 ({"price": "1.99"}, "takes only \"free\""),
                 ({"availability": "USA"}, "takes only \"all\"")):
    code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps(bad))
    check(f"refused before the API: {why}", code == 1 and why in out and not calls, out)

print("13. taking the app off sale in one territory (China mainland's compliance block)")
STATE["ready"] = True
code, out = run(DRY_RUN="true", FIELDS_JSON=json.dumps({"unavailableIn": ["CHN"]}))
check("a dry run says it and writes nothing", code == 0 and "would take off sale in: CHN" in out
      and not [c for c in calls if c[0] != "GET"], out)
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"unavailableIn": ["CHN", "GBR"]}))
pw = [c for c in calls if c[0] == "PATCH"]
check("only the territory named is switched off, by its own availability record",
      code == 0 and len(pw) == 1 and pw[0][1].startswith("/territoryAvailabilities/")
      and asc_metadata._territory_of({"id": pw[0][1].rsplit("/", 1)[1]}) == "CHN"
      and pw[0][2]["data"]["attributes"] == {"available": False}
      and pw[0][2]["data"]["type"] == "territoryAvailabilities", str(pw))
check("one already off sale is left alone", "GBR: already off sale" in out, out)
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"unavailableIn": ["ZZZ"]}))
check("a territory the app does not have stops the run", code == 1 and "no territory ZZZ" in out
      and not [c for c in calls if c[0] != "GET"], out)
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"unavailableIn": ["CHN", "ZZZ"]}))
check("a wrong id after a right one still changes nothing", code == 1 and "no territory ZZZ" in out
      and not [c for c in calls if c[0] != "GET"], str([c[:2] for c in calls if c[0] != "GET"]))
STATE["ready"] = False
STATE["avail"] = 404
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"unavailableIn": ["CHN"]}))
check("with no availability yet it says to set one", code == 1 and "no availability yet" in out, out)
code, out = run(DRY_RUN="true", FIELDS_JSON=json.dumps({"availability": "all", "unavailableIn": ["CHN"]}))
check("a dry run of both together says both and writes nothing",
      code == 0 and "would set availability: all" in out
      and "would take off sale in: CHN (once availability is set)" in out
      and not [c for c in calls if c[0] != "GET"], out)
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"availability": "all", "unavailableIn": ["CHN"]}))
w = [(c[0], c[1]) for c in calls if c[0] != "GET"]
check("a real run of both sets the availability, then takes the one territory off",
      code == 0 and len(w) == 2 and w[0] == ("POST", asc_metadata.BASE_V2 + "/appAvailabilities")
      and w[1][0] == "PATCH" and w[1][1].startswith("/territoryAvailabilities/")
      and "took off sale in: CHN" in out, f"{w} {out}")
STATE["avail"] = 403
for bad in (["chn"], "CHN", [], ["CHINA"]):
    code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"unavailableIn": bad}))
    check(f"refused before the API: unavailableIn {bad!r}", code == 1 and "territory ids" in out and not calls, out)

print("screenshots: the asset library")
L = [f"https://files.example/large-{i}.png" for i in (1, 2, 3)]
M = [f"https://files.example/medium-{i}.png" for i in (1, 2)]
BIG, MED = "IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE", "IPHONE_DYNAMIC_ISLAND_MEDIUM_PROFILE"
STATE["placed"] = [
    {"id": "OLD1", "attributes": {"placementType": "APP_SCREENSHOT", "placementGroup": BIG}},
    {"id": "OLD2", "attributes": {"placementType": "APP_SCREENSHOT", "placementGroup": BIG}},
    {"id": "KEEP1", "attributes": {"placementType": "APP_PREVIEW", "placementGroup": BIG}},
    {"id": "KEEP2", "attributes": {"placementType": "APP_SCREENSHOT", "placementGroup": "IPAD_PROFILE"}}]
writes = lambda: [c for c in calls if c[0] != "GET"]
code, out = run(DRY_RUN="true", FIELDS_JSON=json.dumps({"screenshots": L + M}))
check("a dry run measures the files and groups them by size",
      code == 0 and f"{BIG}: 3 file(s)" in out and f"{MED}: 2 file(s)" in out
      and "1320x2868" in out and "spec i1206x2622a0" in out, out)
check("a dry run says what shows now and what would", f"{BIG}: shows 2 now, would show 3" in out
      and f"{MED}: shows 0 now, would show 2" in out, out)
check("a dry run uploads and writes nothing", not writes() and not puts, str(writes()))
check("a dry run's before-submitting block counts the placements",
      f"placements [en-US]: APP_PREVIEW {BIG} x1" in out and f"APP_SCREENSHOT {BIG} x2" in out, out)

code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"screenshots": L + M}))
check("screenshots alone are something to write", code == 0, out)
res = [c for c in calls if c[0] == "POST" and c[1] == "/appAssetLibraryImages"]
check("each file is reserved once in the app's library", len(res) == 5 and all(
    c[2]["data"]["relationships"]["assetLibrary"]["data"]["id"] == "LIB1"
    and c[2]["data"]["attributes"]["category"] == "APP_SCREENSHOTS_AND_PREVIEWS"
    and c[2]["data"]["attributes"]["fileName"].startswith("screenshot-") for c in res), str(res)[:400])
sizes = [c[2]["data"]["attributes"]["fileSize"] for c in res]
check("every byte is uploaded, in the operations' own ranges",
      len(puts) == 10 and [len(a[1]) + len(b[1]) for a, b in zip(puts[0::2], puts[1::2])] == sizes
      and all(fake_fetch(u) == a[1] + b[1] for u, a, b in zip(L + M, puts[0::2], puts[1::2])))
commits = [c for c in calls if c[0] == "PATCH" and c[1].startswith("/appAssetLibraryImages/")]
check("the commit is uploaded:true and nothing else (no checksum on this road)",
      len(commits) == 5 and all(c[2]["data"]["attributes"] == {"uploaded": True} for c in commits))
dels = [c[1] for c in calls if c[0] == "DELETE"]
check("the group's old screenshots are removed, and nothing else",
      sorted(dels) == ["/appAssetLibraryPlacements/OLD1", "/appAssetLibraryPlacements/OLD2"], str(dels))
big_posts = [i for i, c in enumerate(calls) if c[0] == "POST" and c[1] == "/appAssetLibraryPlacements"
             and c[2]["data"]["attributes"]["placementGroup"] == BIG]
first_del = min(i for i, c in enumerate(calls) if c[0] == "DELETE")
check("they are removed only after the new ones are on (never fewer midway)",
      max(big_posts) < first_del)
pls = [c[2]["data"] for c in calls if c[0] == "POST" and c[1] == "/appAssetLibraryPlacements"]
check("each image is placed as a screenshot in its size's group, in order",
      [p["attributes"]["placementGroup"] for p in pls] == [BIG] * 3 + [MED] * 2
      and all(p["attributes"]["placementType"] == "APP_SCREENSHOT"
              and p["relationships"]["appStoreVersionLocalization"]["data"]["id"] == "L1" for p in pls)
      and [p["relationships"]["image"]["data"]["id"] for p in pls]
      == [c[1].rsplit("/", 1)[1] for c in commits], str(pls)[:600])
order = [c[2]["data"] for c in calls if c[1] == "/appAssetLibraryPlacementOrderingRequests"]
check("the order is sent for each group", len(order) == 2
      and order[0]["attributes"]["placementGroup"] == BIG
      and len(order[0]["relationships"]["orderedPlacements"]["data"]) == 3, str(order)[:400])
first_place = next(i for i, c in enumerate(calls) if c[1] == "/appAssetLibraryPlacements")
last_poll = max(i for i, c in enumerate(calls) if c[0] == "GET" and c[1].startswith("/appAssetLibraryImages/"))
check("nothing is placed until Apple has processed every file", last_poll < first_place)
check("Apple's upload urls are never printed", "SECRET" not in out and "upload.example" not in out, out)

done = fake_fetch(L[0])
import hashlib as _h
STATE["lib_images"] = [{"id": "HAVE1", "attributes": {
    "fileName": f"screenshot-1320x2868-{_h.md5(done).hexdigest()[:12]}.png",
    "fileSize": len(done), "state": "PREPARE_FOR_SUBMISSION"}}]
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"screenshots": L[:2]}))
res = [c for c in calls if c[0] == "POST" and c[1] == "/appAssetLibraryImages"]
pls = [c[2]["data"]["relationships"]["image"]["data"]["id"] for c in calls
       if c[0] == "POST" and c[1] == "/appAssetLibraryPlacements"]
check("a file an earlier run uploaded is placed again, not uploaded twice",
      code == 0 and len(res) == 1 and pls[0] == "HAVE1" and len(puts) == 2, out)
STATE["lib_images"][0]["attributes"]["state"] = "FAILED"
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"screenshots": L[:1]}))
check("a failed earlier upload is cleared and sent again",
      code == 0 and "/appAssetLibraryImages/HAVE1" in [c[1] for c in calls if c[0] == "DELETE"]
      and len([c for c in calls if c[0] == "POST" and c[1] == "/appAssetLibraryImages"]) == 1, out)
STATE["lib_images"] = []

STATE["img_fail"] = True
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"screenshots": L[:2]}))
check("a file Apple cannot process stops the run before anything is placed or removed",
      code == 1 and "IMAGE_BAD_SIZE" in out
      and not [c for c in calls if c[1] == "/appAssetLibraryPlacements" or c[0] == "DELETE"], out)
STATE["img_fail"] = False

STATE["place_fail_at"] = 2
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"screenshots": L}))
check("a placement Apple refuses midway removes nothing the group showed",
      code == 1 and not [c for c in calls if c[0] == "DELETE"], out)
STATE["place_fail_at"] = 0
keep = STATE["placed"]
STATE["placed"] = [{"id": f"FULL{i}", "attributes": {"placementType": "APP_SCREENSHOT",
                                                     "placementGroup": BIG}} for i in range(9)]
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"screenshots": L}))
first_post = min(i for i, c in enumerate(calls) if c[0] == "POST" and c[1] == "/appAssetLibraryPlacements")
last_del = max(i for i, c in enumerate(calls) if c[0] == "DELETE")
check("with no room under Apple's limit, the old ones go first",
      code == 0 and last_del < first_post and len([c for c in calls if c[0] == "DELETE"]) == 9, out)
STATE["placed"] = keep

code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"screenshots": {"MY_GROUP": M}}))
pls = [c[2]["data"]["attributes"]["placementGroup"] for c in calls
       if c[0] == "POST" and c[1] == "/appAssetLibraryPlacements"]
check("a group named by hand is used as named", code == 0 and pls == ["MY_GROUP"] * 2, out)

for bad, why in (({"screenshots": ["https://files.example/alpha-1.png"]}, "alpha channel or transparency"),
                 ({"screenshots": ["https://files.example/latetrns-1.png"]}, "alpha channel or transparency"),
                 ({"screenshots": ["https://files.example/notimage-1.png"]}, "not a PNG or JPEG"),
                 ({"screenshots": ["https://files.example/missing-1.png"]}, "could not download"),
                 ({"screenshots": ["https://files.example/odd-1.png"]}, "no screenshot specification"),
                 ({"screenshots": [f"https://files.example/large-{i}.png" for i in range(11)]},
                  "Apple's limit is 10")):
    code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps(bad))
    check(f"refused before any write: {why}", code == 1 and why in out and not writes() and not puts, out)
for bad, why in (({"screenshots": ["http://files.example/large-1.png"]}, "must be an https url"),
                 ({"screenshots": []}, "must be a list of https urls"),
                 ({"screenshots": "https://files.example/large-1.png"}, "must be a list of https urls"),
                 ({"screenshots": {"G": [f"https://files.example/large-{i}.png" for i in range(11)]}},
                  "Apple's limit is 10"),
                 ({"screenshots": L, "screenshotsVia": "ftp"}, "takes one of")):
    code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps(bad))
    check(f"refused before the API: {why}", code == 1 and why in out and not calls, out)

print("screenshots: the older screenshot sets")
code, out = run(DRY_RUN="true", FIELDS_JSON=json.dumps({"screenshots": L + M, "screenshotsVia": "sets"}))
check("a dry run of the sets road writes nothing and names the display types",
      code == 0 and "APP_IPHONE_67: shows 2 now, would show 3" in out
      and "APP_IPHONE_61: shows 0 now, would show 2" in out and not writes() and not puts, out)
code, out = run(DRY_RUN="false", FIELDS_JSON=json.dumps({"screenshots": L + M, "screenshotsVia": "sets"}))
made = [c[2]["data"]["attributes"]["screenshotDisplayType"] for c in calls
        if c[0] == "POST" and c[1] == "/appScreenshotSets"]
res = [c[2]["data"]["relationships"]["appScreenshotSet"]["data"]["id"] for c in calls
       if c[0] == "POST" and c[1] == "/appScreenshots"]
commits = [c[2]["data"]["attributes"] for c in calls if c[0] == "PATCH" and c[1].startswith("/appScreenshots/")]
check("only the missing set is made, and each file goes into its size's set",
      code == 0 and made == ["APP_IPHONE_61"] and res == ["SS1"] * 3 + ["SS-new"] * 2, out)
dels_at = [i for i, c in enumerate(calls) if c[0] == "DELETE"]
commits_at = [i for i, c in enumerate(calls) if c[0] == "PATCH" and c[1].startswith("/appScreenshots/")]
check("the set's old screenshots are removed, after its new ones are in",
      sorted(calls[i][1] for i in dels_at) == ["/appScreenshots/a", "/appScreenshots/b"]
      and len([i for i in commits_at if i < min(dels_at)]) == 3, str(dels_at))
check("each commit carries the whole file's MD5", len(commits) == 5 and all(
    a == {"uploaded": True, "sourceFileChecksum": _h.md5(fake_fetch(u)).hexdigest()}
    for a, u in zip(commits, L + M)), str(commits))
STATE["placed"] = []

print()
print("FAILED: " + ", ".join(fails) if fails else "all checks passed")
sys.exit(1 if fails else 0)
