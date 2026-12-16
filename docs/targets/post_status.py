"""Reference target 2 (orchestration): Mastodon PostStatusService#call."""
from draw import Sheet, INK, INK2, INK3, ASYNC, WRITE

S = Sheet(1616, 1380, "PostStatusService#call  ·  an orchestrator (Mastodon)",
          "Target: one service that coordinates many components. Helpers become regions of one flow; execution boundaries (lock, transaction, later) are the outlines.")
P = [(32, 100), (824, 100), (32, 740), (824, 740)]
W, H = 760, 610

# 1 · Source ---------------------------------------------------------------
x, y = P[0]
S.panel(x, y, W, H, "1", "Source", "100%+")
S.code(x + 26, y + 62, [
    "def call(account, options = {})",
    "  @account     = account",
    "  @options     = options",
    "  @text        = @options[:text] || ''",
    "  @in_reply_to = @options[:thread]",
    "  @quoted_status = @options[:quoted_status]",
    "",
    "  preprocess_attributes!",
    "",
    "  with_idempotency do",
    "    validate_media!",
    "",
    "    if scheduled?",
    "      schedule_status!",
    "    else",
    "      process_status!",
    "    end",
    "  end",
    "",
    "  unless scheduled?",
    "    postprocess_status!",
    "    bump_potential_friendship!",
    "  end",
    "",
    "  @status",
    "rescue Antispam::SilentlyDrop, IdempotencyError => e",
    "  e.status",
    "end",
    "",
    "# + 18 private helpers, 260 lines (process_status!, postprocess_status!, ...)",
], size=11, lh=17)

# 2 · Behavior -------------------------------------------------------------
x, y = P[1]
S.panel(x, y, W, H, "2", "Behavior", "method on screen · ~60%")
# prepare
S.region(x + 20, y + 52, 236, 120, "prepare attributes")
S.calc(x + 32, y + 78, 212, 82, ["visibility ← option", "  silenced: → unlisted", "past schedule: dropped"])
# idempotency lock
S.region(x + 270, y + 52, 470, 330, "once per idempotency key", kind="lock", note="duplicate → returns earlier post")
S.step(x + 286, y + 86, 130, 40, "validate media", "≤ 4, found, processed")
S.arrow([(x + 256, y + 106), (x + 286, y + 106)])
# fork
S.arrow([(x + 416, y + 106), (x + 540, y + 106), (x + 540, y + 150)], "post now", lx=0, ly=-6)
S.arrow([(x + 351, y + 126), (x + 351, y + 150)])
S.text(x + 358, y + 142, "scheduled", 11, INK2, italic=True)
S.region(x + 286, y + 150, 166, 120, "schedule for later")
S.region(x + 296, y + 206, 146, 52, "", kind="txn")
S.effect(x + 304, y + 216, 130, "", "ScheduledStatus", h=30)
S.text(x + 298, y + 196, "build · antispam", 10.5, INK3)
S.region(x + 462, y + 150, 264, 220, "post now")
for i, (a, b) in enumerate([("mentions", None), ("links", None), ("quote", None)]):
    S.step(x + 476 + i * 82, y + 182, 74, 44, a, b)
    if i:
        S.arrow([(x + 476 + i * 82 - 8, y + 204), (x + 476 + i * 82, y + 204)])
S.step(x + 476, y + 240, 96, 36, "antispam")
S.region(x + 584, y + 236, 128, 54, "", kind="txn")
S.effect(x + 592, y + 246, 112, "creates", "Status", h=30)
S.arrow([(x + 572, y + 258), (x + 592, y + 260)])
S.text(x + 476, y + 312, "one transaction around each create", 10.5, INK3)
# after posting
S.arrow([(x + 594, y + 382), (x + 594, y + 404)], "status", lx=8, ly=2, anchor="start")
S.region(x + 20, y + 404, 720, 156, "after posting  ·  work handed to background workers", kind="later")
S.step(x + 36, y + 440, 110, 38, "hashtags")
S.step(x + 36, y + 488, 110, 38, "trends", "records tag usage")
for i, n in enumerate(["feed distribution", "ActivityPub delivery", "link crawl"]):
    S.effect(x + 166 + i * 190, y + 440, 180, "", n, kind="async")
for i, n in enumerate(["poll expiry  (if poll)", "quote request  (if remote)", "email  (in 5 min)"]):
    S.effect(x + 166 + i * 190, y + 488, 180, "", n, kind="async")
S.text(x + 380, y + 588, "Helpers are not cards: they are the named regions of a single flow.", 11.5, INK3, anchor="middle")

# 3 · Contract -------------------------------------------------------------
x, y = P[2]
S.panel(x, y, W, H, "3", "Contract", "class on screen · ~25%")
S.text(x + 40, y + 250, "account", 12, INK2, italic=True)
S.text(x + 40, y + 268, "options", 12, INK2, italic=True)
S.arrow([(x + 96, y + 258), (x + 130, y + 258)])
S.step(x + 130, y + 236, 90, 44, "prepare")
S.region(x + 240, y + 190, 250, 150, "once per key", kind="lock")
S.step(x + 256, y + 236, 70, 44, "validate")
S.region(x + 350, y + 218, 124, 44, "", kind="txn")
S.text(x + 412, y + 245, "Status", 12.5, INK, weight=600, anchor="middle")
S.region(x + 350, y + 276, 124, 44, "", kind="txn")
S.text(x + 412, y + 303, "Scheduled", 12.5, INK, weight=600, anchor="middle")
S.arrow([(x + 220, y + 258), (x + 256, y + 258)])
S.arrow([(x + 326, y + 252), (x + 350, y + 240)], "now", lx=-4, ly=-6, anchor="end")
S.arrow([(x + 326, y + 266), (x + 350, y + 298)], "later", lx=-4, ly=14, anchor="end")
S.region(x + 530, y + 180, 200, 170, "later", kind="later")
for i, n in enumerate(["feeds", "federation", "link previews", "email · polls · quotes"]):
    S.text(x + 548, y + 220 + i * 28, n, 12.5, INK, weight=500)
S.arrow([(x + 490, y + 240), (x + 530, y + 240)])
S.text(x + 380, y + 450, "Four boundaries tell the story: prepare, a lock, a transaction, then fan-out to workers.", 11.5, INK3, anchor="middle")

# 4 · System ---------------------------------------------------------------
x, y = P[3]
S.panel(x, y, W, H, "4", "System", "subsystem on screen · ~5%")
S.step(x + 30, y + 160, 130, 50, "Statuses API", "POST /api/v1/statuses")
S.step(x + 30, y + 300, 130, 50, "Scheduled posts", "PublishScheduled worker")
S.region(x + 200, y + 120, 190, 270, "Posting", kind="region")
S.step(x + 216, y + 200, 158, 60, "post a status", "PostStatusService", bold=True)
S.arrow([(x + 160, y + 185), (x + 216, y + 222)])
S.arrow([(x + 160, y + 325), (x + 216, y + 245)])
S.store(x + 230, y + 300, 130, 46, "statuses", "Postgres")
S.arrow([(x + 295, y + 260), (x + 295, y + 300)])
S.region(x + 440, y + 90, 300, 400, "later  ·  workers", kind="later")
items = [("Feeds", "home timelines in Redis"), ("Federation", "remote servers"), ("Link previews", "fetches URLs"), ("Trends", "tag usage"), ("Email", "subscribers")]
for i, (a, b) in enumerate(items):
    S.step(x + 470, y + 122 + i * 70, 240, 52, a, b)
S.arrow([(x + 374, y + 230), (x + 440, y + 230)], "status id", lx=0, ly=-8)
S.text(x + 380, y + 540, "At system scale: one block on the path from the API to five downstream areas.", 11.5, INK3, anchor="middle")

open("post_status.svg", "w").write(S.svg())
print("ok")
