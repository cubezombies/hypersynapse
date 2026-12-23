# Self-repair: a vault that doesn't lose memories

Status: approved 2026-12-23. Sections 2, 5 and 6 corrected the same day after a second round of measurements (start of the file).
Section 13 says what changed while it was built.

## 1. Intent

HyperSynapse should earn the word "stable" with evidence. Damage to a vault file is found early, repaired without the
user having to do anything, and reported in plain words. A test anyone can run shows how well that works.

## 2. What happens today

Tried on 0.8.0 with a plain vault of 4,000 memories and one backup from the day before.

| Damage | Vault opens | Restore from inside the app |
|---|---|---|
| Start of the file wiped | no | impossible |
| File cut in half | no | impossible |
| One page of memories overwritten | yes | refused: the copy of the current vault fails first |
| One index page overwritten | yes | refused, same reason |
| 20 pages overwritten | yes | refused, same reason |
| Some text inside a memory overwritten | yes | works, but nothing notices the damage |

- A backup can't be made from a vault with damaged pages, so those don't spread into backups. Overwritten text does.
- Most of a damaged vault can be read. Looking up memories one at a time gave 3,992 of 4,000 with one page overwritten and
  3,920 with 20.
- With the start of the file wiped, that page from a backup does not help: a backup is laid out differently. The vault's own
  page, kept from earlier, does. In a harder test (3,334 memories, half of them written after the page was kept), it gave
  2,758, and 2,918 in an encrypted vault.
- A file cut in half can be read again once it is padded to its old length: 1,819 of 3,334, and 1,871 encrypted.
- In an encrypted vault, overwritten text shows up as a bad page. In a plain one nothing shows it.

## 3. Goals

- A damaged vault repairs itself, and the app keeps its memory.
- Damage is found within a day, or at once when a call runs into it.
- Every backup is checked when it is made, and the newest good one is never removed.
- The user sees what happened, what was kept and what was lost.
- A repeatable torture test, with published results.

**Non-goals:** protection from a disk that is lost completely (backups sit beside the vault); copies in the cloud; repairing
a vault whose key is lost.

**Would make this a failure:** a repair that loses something the damaged file still had; a repair that runs on a healthy
vault or a wrong key; deleted memories quietly coming back; the claim "never loses a memory", which nobody can prove.

## 4. Approaches

**What to do when damage is found**
1. *Repair, then tell the user.* The app keeps working. **Picked by the owner.** The damaged file is kept, so nothing is final.
2. *Ask first.* More control, but the app has no memory until the user answers a question few can judge.

**How to repair**
1. *Put back the newest backup.* Simple, but loses up to a day although most of it is readable.
2. *Read what the damaged file still has, and fill the holes from the backup.* Loses the least; more to build. **Used here**,
   as agreed: restore, then recover whatever is newer.
3. *Replay a separate log of every write.* Could lose nothing, but doubles the writes and is a second file that can break.

## 5. Finding damage

- **Daily check:** housekeeping checks the whole vault before it makes the backup. It runs in a worker thread, so recall stays
  under 100 ms on 50,000 memories.
- **On the spot:** opening the vault, or any call, that meets a damage error starts a repair.
- **Text:** each memory gets a fingerprint of its kind, title, body and tags (vault format 5). It is rewritten with every
  change to them, and compared in the daily check. Memories already in the vault get theirs at the upgrade, from their
  text as it is then.
- **The first page:** a copy of the vault's own first page is kept beside it (`<vault>.head`), renewed at every clean close
  and healthy check. In an encrypted vault the copy is encrypted too.
- **Backups:** each new backup is opened and checked. A bad one is removed at once and reported. Rotation never removes the
  newest backup that passed.

## 6. Repair

It holds the vault's lock from start to end. Calls that arrive meanwhile wait.

1. Find the newest backup that passes the check. With none, go on with only the damaged file.
2. Build a new vault file beside the old one, starting from that backup.
3. Read the damaged file one record at a time. A record that is whole and passes its fingerprint replaces the backup's.
   This works on a copy, never on the original. If the start is unreadable the copy gets the kept first page, and if the
   file was cut short the copy is padded.
4. A memory that is only in the backup is kept, unless the damaged file still shows that it was deleted.
5. Rebuild search and indexes, then check the new file completely. If it fails, nothing is replaced.
6. Move the damaged file to `damaged/`, with its write log, and put the new one in its place. A note on disk marks this
   step, so a crash halfway is finished at the next start and never ends in a new, empty vault.

**One memory with damaged text** doesn't need all that: it is put back from the newest backup whose copy passes. If none
does, it is marked damaged, stays visible to the user, and is left out of recall. A damaged rule never reaches the prompt.

**When it does not repair**
- The key opens neither the vault nor any backup: that is a wrong key, reported as today. If it opens a backup but not
  the vault, the vault is damaged and is repaired.
- No key was given and the file isn't readable as a plain vault: it may be encrypted, with old plain backups beside it. The
  error says so, and nothing is touched, unless the kept first page proves otherwise by making it readable.
- The vault belongs to another app or a newer version.
- The vault file is missing. The user may have deleted it on purpose, so a new one is started, as today.
- Two repairs in the last 7 days: the disk is probably failing. The vault opens read-only if it can, and says why.
- Not enough free space: the original stays where it is, and the error gives the space needed.

**Damaged files** are kept for 90 days and at most three of them, then removed by housekeeping. They hold the user's
memories, so the guide and the vault window say where they are, and the user can delete them earlier.

**Restoring by hand** also works on a damaged vault: if the current one can't be copied in the normal way, its file is set
aside as it is.

## 7. What the user sees

In Catch up, until dismissed, and in Settings under Backups:

    Repaired today at 14:02
    1,204 memories kept. 2 could not be recovered.
    3 came from yesterday's backup, so later changes to them may be missing.
    [Show them]   [Show the damaged file]   [Dismiss]

- The number lost is "at least 2" when the damaged file can't tell for certain.
- If signs of a deletion may have been lost, it says that deleted memories could be back, and lists the candidates.
- Settings shows "Last checked today: healthy" and marks each backup as checked or not.

## 8. For apps

- `hello` gains `repaired`: null, or a short summary. New methods: `health.status`, `health.check`, `health.dismiss`, all for
  `userApi` only. Additive: protocol 1.6.0. New event type `repaired`.
- Both clients tell the host when a repair starts and ends. A call that waits for one doesn't time out because of it.
- Nothing for a host to switch on.

## 9. The torture test

`npm run torture` works on throwaway vaults, plain and encrypted, from a fixed seed so a failure can be repeated.

- **Kills:** the service is killed at random moments, 500 times, during writes, housekeeping, backup, restore and repair.
- **Full disk:** space runs out in each of those steps. A size limit inside the database on every system, and a really full
  small disk on Linux.
- **Damage:** every kind in the table above, and random bytes at random places, 500 times.
- **Interrupted writes:** the write log and the file are cut at random places, the way a power cut can leave them.

It passes when: every write that was confirmed before a kill is still there; every damaged vault opens again; everything
readable in the damaged file is in the repaired one; nothing deleted is back without being listed; no original is lost.

A short version (about a minute) runs with every change on GitHub. The full run is done before each release, and its
results go in `docs/stability.md` with the version, the seed and the command. The page also says what it does not show: killing
a program is not the same as cutting the power.

## 10. Order of work

1. Restoring by hand on a damaged vault, and checked backups. Useful alone.
2. Fingerprints and the daily check.
3. Automatic repair, with the messages to the app and the user.
4. The torture test in full, and the page with results.

Each kind of damage in section 2 gets its failing test before its fix. One release at the end: 0.9.0.

## 11. My calls, open to correction

90 days and three damaged files; two repairs in 7 days before it stops; a missing file is not restored on its own; damaged
memories are left out of recall; no extra copy of every write.

## 12. Left to the builder

File and table names, the kind of fingerprint, how the damaged file is walked, how the worker reports, exact wording in the
window within its present style.

## 13. What changed while it was built

- **Reading pages directly.** Where the engine gives up on a table, the repair also reads its pages itself, in the copy. It
  never follows a chain that leads back to itself. Without this, one damaged page near the top of a table cost everything
  below it.
- **The kept first page** is only used when the vault's own is unreadable and the kept one makes it readable. A plain page
  beside an encrypted vault, left from before it was encrypted, is ignored.
- **Check before repair.** Damage met by a call starts a repair only if a full check finds it too. Otherwise the call fails
  and the vault stays as it is, so one bad query cannot use up a repair.
- **Keys.** A key counts as right if it opens any part of the vault, or one of its backups. Otherwise the error is the usual
  one for a wrong key, and nothing is touched.
- **Text that does not match its fingerprint** is kept and marked damaged if no backup has a good copy: losing it would be worse.
  The same goes for a memory whose kind, status, origin or trust cannot be read. It gets the most careful value.
- **The search index** is rebuilt and never read from the damaged file, so damage there costs nothing.
- **A restore by hand followed by a backup:** a deletion counts from the later of the two, so a memory that was restored on
  purpose is not taken for deleted.
- **Closing a damaged vault** never works its write log into it. The torture test found one place that still did.
