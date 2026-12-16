"""Reference target 1 (primarily computational): Mastodon Trends::Tags#calculate_scores."""
from draw import Sheet, INK, INK2, INK3, ASYNC, WRITE

S = Sheet(1616, 1380, "Trends::Tags#calculate_scores  ·  a pure computation (Mastodon)",
          "Target: what zooming from source out to the system should look like. Each level replaces the one before it; nothing that matters disappears.")
P = [(32, 100), (824, 100), (32, 740), (824, 740)]
W, H = 760, 610

# 1 · Source ---------------------------------------------------------------
x, y = P[0]
S.panel(x, y, W, H, "1", "Source", "100%+")
S.code(x + 26, y + 62, [
    "def calculate_scores(tags, at_time)",
    "  items = tags.map do |tag|",
    "    expected  = tag.history.get(at_time - 1.day).accounts.to_f",
    "    expected  = 1.0 if expected.zero?",
    "    observed  = tag.history.get(at_time).accounts.to_f",
    "    max_time  = tag.max_score_at",
    "    max_score = tag.max_score",
    "    max_score = 0 if max_time.nil? || max_time < (at_time - options[:max_score_cooldown])",
    "",
    "    score = if expected > observed || observed < options[:threshold]",
    "              0",
    "            else",
    "              ((observed - expected)**2) / expected",
    "            end",
    "",
    "    if score > max_score",
    "      max_score = score",
    "      max_time  = at_time",
    "      tag.update_columns(max_score: max_score, max_score_at: max_time)",
    "    end",
    "",
    "    decaying_score = max_score * (0.5**((at_time.to_f - max_time.to_f) / options[:max_score_halflife].to_f))",
    "    [decaying_score, tag]",
    "  end",
    "",
    "  to_insert = items.filter { |(score, _)| score >= options[:decay_threshold] }",
    "  to_delete = items.filter { |(score, _)| score < options[:decay_threshold] }",
    "",
    "  TagTrend.upsert_all(to_insert.map { ... }, unique_by: %w(tag_id language)) if to_insert.any?",
    "  TagTrend.where(tag_id: to_delete.map { ... }).delete_all if to_delete.any?",
    "end",
], size=10.4, lh=16.2)

# 2 · Behavior -------------------------------------------------------------
x, y = P[1]
S.panel(x, y, W, H, "2", "Behavior", "method on screen · ~60%")
S.store(x + 24, y + 72, 150, 46, "tag history", "Redis, per day")
S.region(x + 210, y + 58, 410, 410, "for each tag", kind="loop")
# spike
S.calc(x + 228, y + 88, 370, 92, [
    "spike = (observed − expected)² ÷ expected",
    "        0 if observed < expected or < 5",
], title="SPIKE  ·  today vs yesterday")
S.arrow([(x + 174, y + 104), (x + 228, y + 125)])
S.text(x + 30, y + 140, "observed (today),", 11, INK2, italic=True)
S.text(x + 30, y + 155, "expected (yesterday)", 11, INK2, italic=True)
# peak
S.calc(x + 228, y + 212, 370, 74, [
    "peak = max(spike, peak of the last 2 days)",
], title="PEAK  ·  held for 2 days")
S.arrow([(x + 413, y + 180), (x + 413, y + 212)], "spike", lx=8, ly=6, anchor="start")
S.effect(x + 448, y + 300, 150, "writes", "Tag peak")
S.arrow([(x + 560, y + 286), (x + 560, y + 300)])
S.text(x + 446, y + 296, "if new peak", 10.5, INK3, anchor="end", italic=True)
# decay
S.calc(x + 228, y + 348, 370, 74, [
    "score = peak × ½ ^ (hours since peak ÷ 4)",
], title="DECAY  ·  halves every 4 hours")
S.arrow([(x + 330, y + 286), (x + 330, y + 348)], "peak", lx=8, ly=6, anchor="start")
# split + effects
S.arrow([(x + 413, y + 422), (x + 413, y + 500)], "score", lx=8, ly=-8, anchor="start")
S.arrow([(x + 413, y + 500), (x + 300, y + 500), (x + 300, y + 532)], "≥ 1", lx=0, ly=-6)
S.arrow([(x + 413, y + 500), (x + 530, y + 500), (x + 530, y + 532)], "< 1", lx=0, ly=-6)
S.effect(x + 222, y + 532, 160, "upserts", "TagTrend")
S.effect(x + 452, y + 532, 160, "deletes", "TagTrend")
S.text(x + 24, y + 588, "Pure computation stays visible as the formula itself; only the two writes touch the database.", 11.5, INK3)

# 3 · Contract -------------------------------------------------------------
x, y = P[2]
S.panel(x, y, W, H, "3", "Contract", "class on screen · ~25%")
S.store(x + 40, y + 250, 140, 46, "tag history", "Redis")
S.region(x + 230, y + 200, 300, 130, "calculate scores", kind="loop")
S.step(x + 250, y + 230, 70, 44, "spike")
S.step(x + 340, y + 230, 70, 44, "peak")
S.step(x + 430, y + 230, 76, 44, "decay")
S.arrow([(x + 320, y + 252), (x + 340, y + 252)])
S.arrow([(x + 410, y + 252), (x + 430, y + 252)])
S.text(x + 380, y + 312, "per tag, scored against yesterday", 11, INK3, anchor="middle", italic=True)
S.arrow([(x + 180, y + 273), (x + 250, y + 252)], "usage", lx=0, ly=-8)
S.store(x + 590, y + 250, 140, 46, "TagTrend", "Postgres")
S.arrow([(x + 506, y + 252), (x + 590, y + 266)], "score ≥ 1", lx=0, ly=-8)
S.arrow([(x + 506, y + 262), (x + 590, y + 286)])
S.text(x + 560, y + 300, "< 1: removed", 11, INK3, anchor="middle", italic=True)
S.text(x + 380, y + 450, "The formula becomes three named stages: the shape of the computation survives.", 11.5, INK3, anchor="middle")

# 4 · System ---------------------------------------------------------------
x, y = P[3]
S.panel(x, y, W, H, "4", "System", "subsystem on screen · ~5%")
S.step(x + 30, y + 150, 130, 50, "Posting", "PostStatusService")
S.region(x + 200, y + 70, 360, 380, "Trends", kind="region")
S.region(x + 218, y + 104, 324, 196, "tags", kind="plain")
S.step(x + 236, y + 140, 120, 44, "record usage")
S.step(x + 376, y + 230, 148, 50, "spike → peak → decay", bold=True)
S.store(x + 236, y + 226, 120, 46, "tag history", "Redis")
S.arrow([(x + 296, y + 184), (x + 296, y + 226)])
S.arrow([(x + 356, y + 249), (x + 376, y + 252)])
S.region(x + 218, y + 316, 156, 56, "links", kind="plain", note="same shape")
S.region(x + 386, y + 316, 156, 56, "statuses", kind="plain", note="same shape")
S.arrow([(x + 160, y + 170), (x + 236, y + 162)], "tags used", lx=0, ly=-8)
S.step(x + 30, y + 380, 130, 50, "every 5 minutes", "RefreshScheduler")
S.arrow([(x + 160, y + 405), (x + 450, y + 405), (x + 450, y + 280)], dash="5 3", color=ASYNC)
S.store(x + 600, y + 230, 130, 50, "TagTrend", "Postgres")
S.arrow([(x + 524, y + 255), (x + 600, y + 255)], "ranked")
S.step(x + 600, y + 340, 130, 50, "Trending tags", "API")
S.arrow([(x + 665, y + 280), (x + 665, y + 340)])
S.text(x + 380, y + 520, "At system scale the computation is one named block inside the Trends region,", 11.5, INK3, anchor="middle")
S.text(x + 380, y + 538, "still placed on the path from posting to the trending API.", 11.5, INK3, anchor="middle")

open("trends_tags.svg", "w").write(S.svg())
print("ok")
