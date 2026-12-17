## Who writes the code (T3 Code)
- Claude Opus orchestrates: plans, splits the work, writes each brief and reviews.
- Code writing, reading big files, PDFs and transcripts, research fetches and bulk edits go to Antigravity through `delegate_task` with `providerInstanceId: "antigravity"`, `model: "gemini-4-neon"`, `options: { "thought_level": "medium" }` (`high` when a miss is costly or a medium run failed; `xhigh` never by default) (the slug `gemini-4-neon-high` finds no model in T3). Use `isolation: "worktree"` when editing, and start every Neon brief with "Execute immediately; do not post a plan-only reply."
- Review Gemini's diff before anything merges. If a brief fails twice, rewrite the brief instead of looping.
- Judgment, plans and anything sent or published stay with Claude.
