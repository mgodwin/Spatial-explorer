"""Draw Mastodon's coupling clusters two ways: deterministic names vs. a naming pass.
Layout, membership and nesting come only from experiments/out/mastodon-clusters.json
(produced by experiments/clusters.mjs). Panel B changes nothing but the names."""
import json, sys
sys.path.insert(0, "docs/targets")
from draw import Sheet, INK, INK2, INK3, ASYNC, WRITE

D = json.load(open("experiments/out/mastodon-clusters.json"))[:18]
FOCUS = {"PostStatusService": "PostStatusService", "RemoveStatusService": "RemoveStatusService", "Trends::Tags": "Trends::Tags"}

def short(x):
    x = x.split("::")[-1]
    for suf in ("Service", "Worker", "Controller", "Concern", "Presenter"):
        if x.endswith(suf) and len(x) > len(suf):
            x = x[: -len(suf)]
    return x

def auto_group(o, ents_role=None):
    return short(o["core"][0]) if "::" not in o["core"][0] or o["core"][0].startswith("Trends") else short(o["core"][0])

# naming pass (stand-in for the optional LLM step): keyed by the strongest member
NAMES = {
    "Api::Pagination": "Social graph", "Status": "Posts", "Account": "Accounts & profiles",
    "ErrorResponses": "Read API & timelines", "Tag": "Tags, collections & pins", "User": "Sign-in & users",
    "PreviewCard": "Trends", "Notification": "Notifications", "UserRole": "Account moderation",
    "Request": "Outbound HTTP & previews", "TermsOfService": "Announcements & terms", "DomainBlock": "Domain moderation",
    "MediaAttachment": "Media & cleanup", "AsyncRefresh": "Suggestions & refresh", "Fasp::Provider": "Service providers",
    "AccountReachFilter": "Federation inbox", "Report": "Reports", "Fasp::FollowRecommendation": "Search & recommendations",
    # subgroups
    "ActivityPub::DeliveryWorker": "Follow requests", "Follow": "Followers", "List": "Lists",
    "Form::AccountBatch": "Follower cleanup", "FeedManager": "Home feeds", "ListAccount": "List members",
    "Poll": "Polls", "ActivityPub::Activity::Create": "Incoming remote posts", "Quote": "Quotes",
    "Mention": "Mentions", "PostStatusService": "Posting", "User::HasSettings": "Posting defaults",
    "ActivityPub::UpdateDistributionWorker": "Profile edits", "Account::Suspensions": "Suspension",
    "ValidationErrorFormatter": "Profile API", "ResolveAccountService": "Remote lookup", "MoveService": "Account moves",
    "StatusRelationshipsPresenter": "Timelines", "CacheConcern": "Instance info", "SignatureVerification": "Signed collections",
    "Status::Visibility": "Visibility", "PublicFeed": "Public feeds", "ActivityTracker": "Activity stats",
    "ActivityPub::CollectionRawDistributionWorker": "Collection items", "AnnualReport::Source": "Annual report",
    "ActivityPub::RawDistributionWorker": "Featured tags", "TagFollow": "Followed tags",
    "CreateCollectionService": "Collections", "AccountReachFinder": "Reach",
    "UserMailer": "Two-factor", "User::Confirmation": "Email confirmation", "WebauthnCredential": "Security keys",
    "AccountModerationNote": "Moderator notes", "Admin::ServerCheck": "Server checks", "Trends::Query": "Trend queries",
    "Trends::TagFilter": "Tag review",
}

S = Sheet(1616, 790, "Mastodon grouped by coupling  ·  deterministic groups, two ways to name them",
          "Groups come only from the IR: shared records, calls and jobs, with base classes and hubs damped. Panel B changes names only: same members, same layout, no new edges.")
PW, PH = 760, 640
def panel(px, py, n, title, sub, named):
    S.panel(px, py, PW, PH, n, title, sub)
    cols, cw, gap = 4, 172, 12
    colh = [py + 56] * cols
    for o in D:
        subs = [s for s in o.get("subs", []) if len(s) >= 4][:6]
        rows = (len(subs) + 1) // 2
        h = max(54, 36 + rows * 34 + 6) if subs else max(46, min(70, 30 + o["size"] * 0.8))
        c = min(range(cols), key=lambda i: colh[i])
        x, y = px + 20 + c * (cw + gap), colh[c]
        if y + h > py + PH - 40:
            continue
        colh[c] += h + gap
        hit = [f for f in FOCUS if f in o["members"]]
        name = NAMES.get(o["core"][0], short(o["core"][0])) if named else short(o["core"][0])
        S.region(x, y, cw, h, "", kind="region")
        if hit:
            S.rect(x, y, cw, h, fill="none", stroke=INK, sw=2, r=10)
        S.text(x + 10, y + 19, name, 12, INK, weight=600)
        for i, s in enumerate(subs):
            bx, by = x + 8 + (i % 2) * 80, y + 30 + (i // 2) * 34
            mark = any(f in s for f in FOCUS)
            S.rect(bx, by, 76, 28, fill="#fff", stroke=INK if mark else "#d8d8d4", sw=1.6 if mark else 1, r=6)
            lab = NAMES.get(s[0], short(s[0])) if named else short(s[0])
            if len(lab) > 13:
                lab = lab[:12] + "…"
            S.text(bx + 38, by + 18, lab, 10.5, INK if mark else INK2, weight=500, anchor="middle")
        if not subs and hit:
            S.text(x + 10, y + 36, ", ".join(short(f) for f in hit), 10, INK3)
    return colh

panel(32, 100, "A", "Deterministic only", "named by strongest member", False)
panel(824, 100, "B", "With a naming pass", "names only · cached per commit", True)
S.text(808, 772, "Dark outlines: where PostStatusService, RemoveStatusService and Trends::Tags landed.", 11.5, INK3, anchor="middle")
open("experiments/out/mastodon-groups.svg", "w").write(S.svg())
print("ok")
