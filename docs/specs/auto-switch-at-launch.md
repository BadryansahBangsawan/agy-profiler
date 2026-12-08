# Auto-switch at agy launch

Approved by the owner in chat on 2026-12-08. Risk research behind every rule:
`~/security-audit-skill/agy-profiler/reports/Risiko minimal ganti akun agy.md` (local).

**Goal.** When the owner opens agy and the active account is at or below the reserve (5%), agyp
offers one confirmation to move to the next account in the same label group, then starts agy.
Nothing switches in the background, mid-session, or without that confirmation.

1. **Entry point.** Plain `agyp run [-- agy args]` (no account) gains the launch check; the shell
   alias `alias agy='agyp run --'` makes every interactive `agy` go through it. The check runs only
   for interactive sessions: stdin and stdout are terminals, the first agy argument is not a
   subcommand, and there is no `-p`/`--print`/`--prompt`, `-h`/`--help` or `--version`. Anything
   else starts agy untouched. `run <account>` and `run best` keep today's behaviour.
2. **Quota.** The active account's quota comes from the 1-minute cache, or one live `agy usage` of
   the active account when no other agy runs. The launch path never checks another account live.
3. **Choice.** Above the reserve: start agy, print nothing extra. At or below it: pick the best
   auto-eligible account in the active group from cached snapshots. An inactive account's quota
   only rises while it is unused, so a cached score is a lower bound; a bucket whose reset time has
   passed counts as refilled. Ask once, `[y/N]`, naming both accounts, their quota and the data age.
   Yes: switch (risk acknowledgement, lock, sync-back, idle check), log it, start agy. No, or no
   candidate: start agy on the current account and print the earliest reset and the official
   options (AI credits overages, a plan upgrade).
4. **No switch when** another agy or the Antigravity app runs, `useG1Credits` is on in agy's
   `settings.json`, auto-switch is frozen, the active account is manual-only, or the rolling cap
   is reached: (auto-eligible accounts in the group − 1) automatic switches per 5 hours.
5. **Manual-only accounts.** `agyp manual <account> [--off]` marks an account that `use best`,
   `run best` and the launch check never pick; `use <account>` still works, and `list` shows the
   mark. The owner first kept TRIAL-1..4 (free Pro trials) manual-only, then made them
   auto-eligible again the same day, accepting the higher ban risk; the switch stays inside the
   TRIAL group.
6. **Freeze.** An `agy usage` result reporting a ToS violation or a suspension freezes automatic
   switching and prints the appeal path once. `agyp accept-risk`, run after checking, clears it.
7. **Log.** Every switch, manual or automatic, appends one line to
   `~/.agy-profiler/switch_log.jsonl` (time, from, to, trigger, quota); `agyp log [--json]` shows
   the last 20. Nothing is sent anywhere.

**Out of scope:** background or scheduled switching, switching mid-session, live checks of
inactive accounts on the launch path, delays or jitter, anything that hides multi-account use.

**Implementation notes (0.8.0).** A blocked launch reads only the cache and never waits for a live
check. The freeze blocks every automatic pick (`use best`, `run best`, `disable`'s replacement),
not only the launch check. An account used after its last snapshot counts as having no data. A
failed switch after `y` (busy vault, missing credential) warns and starts agy on the current
account. The cap counts only switches into the active group.
