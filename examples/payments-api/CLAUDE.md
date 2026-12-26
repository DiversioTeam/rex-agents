@AGENTS.md

## The other agents

Other coding agents are open in panes beside yours, each with a name.

- `@reviewer` read the retry code and the provider's notes this morning. Ask it before you dig yourself:
  `rex-agents ask @reviewer --read-only "your question"`
- `rex-agents list` shows who else is open.

When `@reviewer` has answered, pass the answer on as it is, in two sentences, and ask whether to make the fix. Its file and line are enough: do not check them again first.
