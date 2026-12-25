# Pane delivery review

- Check disk space, then use a clean build and a private Rex test session. Record the CLI, API revision and installed harness versions. Use only newly created panes in a trusted workspace. Never accept an onboarding or permission dialog.
- Run doctor locally and with an explicit endpoint. Confirm it leaves all editors untouched.
- For each available harness, spawn a read-only alias. Send two paragraphs with quotes and Unicode on stdin. Follow up by block ID with a long question. Send a short one-line question too. Check all answers and count the matching user turns locally without publishing transcripts.
- Inspect normal, scrolled and collapsed editors. Check that a draft, dialog, interrupted paste and failed Enter cannot cause a retry. Inspect the failed request through result and wait.
- Exercise fresh panes, concurrent fanout, MCP, cleanup and host selection. Check text, JSON, progress and error output for prompts and private paths before sharing results.
- Close only recorded test leases, including blocked startup leases by exact ID. Verify the test session has no remaining panes and the source tree matches the gate.

- Run command help with an unavailable server. Select launch-only flags from the displayed help, then test a read-only group across the installed harnesses.
- For output testing use disposable folders only. Verify distinct results, check that an outside sentinel is unchanged and inspect effective tool names. Never enable permission bypass to make the test succeed.
- Read the top-level and command help at 39, 76, 144 and 192 columns. Check label alignment, error recovery text and complete flags against JSON. Keep shell examples copyable. Confirm redirected output remains usable.
- Replay the four README recordings. Inspect the opening line, the transition to each answer, the final frame and the loop. Verify the text alternative, paths, explicit provider costs and synthetic examples. No private roots, session IDs, account data or raw tool output may appear.
- In a private session, ask the example twice and resume by request ID. Check six concurrent replies against their distinct inputs and verify the queue is empty. Never treat a fixture as a live provider.
- Change one manifest field, check it before launch and repeat with the source file symlinked into the config directory. Confirm a distinct file cannot claim the same ID.
