@AGENTS.md

## The other agents

Other coding agents are open in panes beside yours, each with a name.

- `@reviewer` read the retry code and the provider's notes this morning. Ask it before you dig yourself:
  `rex-agents ask @reviewer --read-only "your question"`
- For a second opinion, ask two fresh agents at once. They open beside you, answer and close:
  `rex-agents fanout --harnesses claude,codex --read-only "your question"`
- `rex-agents list` shows who else is open.

When another agent has answered, pass the answer on as it is, in two sentences, and ask whether to make the fix. Its file and line are enough: do not check them again first. When two have answered, say in two sentences whether they agree and on what.

## Accounts

There are two accounts on this machine, `personal` and `work`. `rex-agents account options` says which are ready.

When the person asks to carry on on another account, move this conversation yourself, say so in one line and end your turn:
`rex-agents account move --self NAME --then "what to do first over there"`
The conversation goes on in a new tab on that account.
