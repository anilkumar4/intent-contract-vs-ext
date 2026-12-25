# Start Session & Lock Baseline

### Cryptographic Baseline Snapshot in Git

When you start an Intent Contract session:

1. **Snapshot Captured**: An ephemeral Git tree object is captured using an isolated index file (`GIT_INDEX_FILE`). Your working directory and real staging index are left untouched.
2. **Rules Locked**: The contract is read directly from the captured Git baseline ref. The agent cannot bypass rules mid-session by altering `.intent/` files.
3. **Debounced Background Monitoring**: The engine verifies workspace changes asynchronously on file-system events and editor saves (default `300 ms` debounce, using `DIRC` v2/v3 `fast` mode — `~2.0 s` even on `1k`–`10k`-file synthetic repos).

Ready to begin?

[Start Contract Session](command:intentContract.start)

