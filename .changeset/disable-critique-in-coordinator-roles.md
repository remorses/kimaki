---
'kimaki': patch
---

`--disable-prompt critique-diffs` now also removes critique from the coordinator and worker role instructions. Before, only the main "showing diffs" section went away: the coordinator was still told to make a critique URL per commit and read hosted patches, and workers were still told to list critique URLs.

With the section disabled:

- the coordinator reports commit hashes (or changed files) and reviews diffs locally with `git show` or `git diff`
- workers list the files they changed and their commit hashes
- the examples in the coordinator role have no critique.work URLs

Existing coordinator and worker sessions get the updated role text at their next prompt after the bot restarts with the new setting, and get the critique text back when the setting is removed. With the section enabled, the role text is unchanged.

The main "showing diffs" section is still fixed when a session is created: sessions created before the flag keep it, so start a new session to drop it too.

Fixes #274
