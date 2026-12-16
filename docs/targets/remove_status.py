"""Reference target 3 (persistence + async): Mastodon RemoveStatusService#call."""
from draw import Sheet, INK, INK2, INK3, ASYNC, WRITE

S = Sheet(1616, 1380, "RemoveStatusService#call  ·  persistence + async (Mastodon)",
          "Target: deleting a post undoes everything posting did. Each region is the inverse of a posting step; the lock and the later outlines carry the story.")
P = [(32, 100), (824, 100), (32, 740), (824, 740)]
W, H = 760, 610

# 1 · Source ---------------------------------------------------------------
x, y = P[0]
S.panel(x, y, W, H, "1", "Source", "100%+")
S.code(x + 26, y + 62, [
    "def call(status, **options)",
    "  @payload  = Oj.dump(event: :delete, payload: status.id.to_s)",
    "  @status   = status",
    "  @account  = status.account",
    "  @options  = options",
    "",
    "  with_redis_lock(\"distribute:#{@status.id}\") do",
    "    @status.discard_with_reblogs",
    "    StatusPin.find_by(status: @status)&.destroy",
    "",
    "    remove_from_self if @account.local?",
    "    remove_from_followers",
    "    remove_from_lists",
    "",
    "    if @status.local? && !@options[:original_removed]",
    "      remove_from_remote_reach",
    "    end",
    "",
    "    unless @status.reblog?",
    "      remove_from_mentions",
    "      remove_reblogs",
    "      remove_from_hashtags",
    "      remove_from_public",
    "      remove_from_media if @status.with_media?",
    "      remove_media",
    "    end",
    "",
    "    @status.destroy! if permanently?",
    "  end",
    "end",
    "",
    "# + 14 private helpers, 150 lines (remove_from_followers, remove_reblogs, ...)",
], size=11, lh=16.4)

# 2 · Behavior -------------------------------------------------------------
x, y = P[1]
S.panel(x, y, W, H, "2", "Behavior", "method on screen · ~60%")
S.region(x + 20, y + 52, 720, 500, "under lock  distribute:<id>", kind="lock", note="one removal per post at a time")
# soft delete
S.step(x + 36, y + 86, 150, 44, "hide the post", "soft delete + reblogs", bold=True)
S.effect(x + 36, y + 140, 150, "deletes", "StatusPin")
# feeds
S.region(x + 210, y + 78, 300, 104, "take it out of timelines", kind="loop")
for i, (a, b) in enumerate([("author", "if local"), ("followers", "each home feed"), ("lists", "each list")]):
    S.step(x + 222 + i * 96, y + 104, 88, 44, a, b)
S.text(x + 222, y + 170, "Redis feeds, inline", 10.5, INK3)
S.arrow([(x + 186, y + 108), (x + 210, y + 108)])
# federation later
S.region(x + 534, y + 78, 190, 104, "later  ·  tell other servers", kind="later")
S.effect(x + 548, y + 108, 162, "", "Delete → inboxes", kind="async")
S.text(x + 548, y + 160, "if local and not already gone", 10, INK3)
S.arrow([(x + 518, y + 130), (x + 534, y + 130)])
# original post only
S.region(x + 36, y + 206, 688, 196, "only for an original post, not a reblog", kind="region")
S.region(x + 52, y + 236, 200, 92, "announce the deletion", kind="plain")
S.text(x + 64, y + 278, "mentions · hashtags", 11.5, INK)
S.text(x + 64, y + 296, "public · media timelines", 11.5, INK)
S.text(x + 64, y + 318, "Redis pub/sub → streaming", 10.5, INK3)
# recursive reblogs
S.region(x + 272, y + 236, 200, 92, "for each reblog", kind="loop")
S.step(x + 288, y + 264, 168, 40, "remove it the same way", "this service, recursively")
S.arrow([(x + 456, y + 284), (x + 488, y + 284), (x + 488, y + 222), (x + 380, y + 222), (x + 380, y + 236)], color=INK3, dash="3 3")
# hashtags + media
S.effect(x + 492, y + 240, 214, "decrements", "FeaturedTag count")
S.step(x + 492, y + 282, 214, 44, "media", "destroy if permanent, else make private")
S.text(x + 52, y + 360, "quote by a local account → revoke the quote", 11.5, INK2)
S.effect(x + 52, y + 368, 190, "updates", "Quote (revoked)", h=26)
# permanent
S.arrow([(x + 380, y + 402), (x + 380, y + 438)], "permanently?", lx=8, ly=4, anchor="start")
S.region(x + 280, y + 438, 200, 56, "", kind="txn")
S.effect(x + 290, y + 450, 180, "destroys", "Status")
S.text(x + 500, y + 462, "immediate, or nobody", 10.5, INK3)
S.text(x + 500, y + 477, "reported it", 10.5, INK3)
S.text(x + 380, y + 588, "Inline work runs under the lock; only federation is handed off.", 11.5, INK3, anchor="middle")

# 3 · Contract -------------------------------------------------------------
x, y = P[2]
S.panel(x, y, W, H, "3", "Contract", "class on screen · ~25%")
S.text(x + 40, y + 264, "status", 12, INK2, italic=True)
S.arrow([(x + 86, y + 260), (x + 116, y + 260)])
S.region(x + 116, y + 170, 400, 190, "under lock", kind="lock")
S.step(x + 134, y + 210, 90, 44, "hide")
S.step(x + 244, y + 210, 110, 44, "timelines", "Redis")
S.step(x + 374, y + 210, 124, 44, "announce", "streaming")
S.arrow([(x + 224, y + 232), (x + 244, y + 232)])
S.arrow([(x + 354, y + 232), (x + 374, y + 232)])
S.region(x + 134, y + 278, 120, 50, "", kind="loop")
S.text(x + 194, y + 308, "each reblog ↺", 12, INK, weight=500, anchor="middle")
S.region(x + 290, y + 278, 140, 50, "", kind="txn")
S.text(x + 360, y + 308, "destroy", 12.5, INK, weight=600, anchor="middle")
S.text(x + 440, y + 308, "if permanent", 10.5, INK3)
S.region(x + 556, y + 190, 180, 90, "later", kind="later")
S.text(x + 574, y + 236, "Delete to", 12.5, INK, weight=500)
S.text(x + 574, y + 256, "remote servers", 12.5, INK, weight=500)
S.arrow([(x + 516, y + 232), (x + 556, y + 232)])
S.text(x + 380, y + 450, "The inverse of posting: hide, unwind timelines, announce, then tell remote servers.", 11.5, INK3, anchor="middle")

# 4 · System ---------------------------------------------------------------
x, y = P[3]
S.panel(x, y, W, H, "4", "System", "subsystem on screen · ~5%")
S.step(x + 30, y + 150, 140, 50, "Statuses API", "DELETE /statuses/:id")
S.step(x + 30, y + 230, 140, 50, "Moderation", "suspend, report")
S.step(x + 30, y + 310, 140, 50, "Remote Delete", "ActivityPub inbox")
S.region(x + 210, y + 110, 200, 300, "Posting", kind="region")
S.step(x + 226, y + 190, 168, 60, "remove a status", "RemoveStatusService", bold=True)
for yy in (175, 255, 335):
    S.arrow([(x + 170, y + yy), (x + 226, y + 220)])
S.store(x + 240, y + 300, 140, 46, "statuses", "Postgres")
S.arrow([(x + 310, y + 250), (x + 310, y + 300)])
S.step(x + 450, y + 120, 260, 52, "Feeds", "home + list timelines in Redis")
S.step(x + 450, y + 190, 260, 52, "Streaming", "delete events to open clients")
S.arrow([(x + 394, y + 205), (x + 450, y + 146)])
S.arrow([(x + 394, y + 220), (x + 450, y + 216)])
S.region(x + 440, y + 270, 280, 110, "later  ·  workers", kind="later")
S.step(x + 460, y + 304, 240, 52, "Federation", "Delete to remote servers")
S.arrow([(x + 394, y + 236), (x + 440, y + 300)], "status id", lx=10, ly=4, anchor="start")
S.text(x + 380, y + 540, "Same neighborhood as posting, with the arrows reversed.", 11.5, INK3, anchor="middle")

open("remove_status.svg", "w").write(S.svg())
print("ok")
