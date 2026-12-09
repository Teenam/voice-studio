## Who writes the code (T3 Code)
- Claude Opus orchestrates: plans, splits the work, writes each brief and reviews.
- Code writing, reading big files, PDFs and transcripts, research fetches and bulk edits go to Antigravity with the model gemini-4-neon-high through delegate_task, in a worktree when it edits.
- Review Gemini's diff before anything merges. If a brief fails twice, rewrite the brief instead of looping.
- Judgment, plans and anything sent or published stay with Claude.
