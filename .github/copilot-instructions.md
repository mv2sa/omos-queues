# Copilot Review Instructions

Focus on correctness, write-boundary safety, and packaging invariants:

- **Manual-only write boundary:** Keep the extension strictly manual-only using the public OpenChamber SDK (`CONTRACT.md`, `docs/MARKETPLACE-CONTRACT.md`). Flag any unintended write paths, automatic edits without diff review, new host capabilities, or shell injection around the `exec: ["opencode"]` `models` invocation.
- **Safe saves & recovery:** Preserve diff review, concurrent-change conflict checks, backup retention, unknown-save handling, and draft recovery.
- **Source-only repository:** Do not allow generated bundles, ZIP archives, receipts, or personal configs/captures to be committed to source PRs.
- **Privacy:** Ensure tests and screenshots use synthetic configuration and model lists only.
