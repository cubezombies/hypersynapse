# How HyperSynapse is tested for stability

A memory vault is only useful if it is still there tomorrow. This page says what is done to a vault to break it, what
is checked afterwards, what came out, and what this does not prove. You can run all of it yourself.

## What is done to a vault

Each round starts with a new vault of 400 memories. Its backup holds the first 300 of them, 20 were changed after the
backup, and 15 were deleted. About half of the vaults are encrypted. Then one of these happens:

| Part | What happens |
|---|---|
| **kills** | The service is killed at a random moment while it writes from four sides at once, does its housekeeping, makes a backup, restores one or repairs the vault. In three of ten rounds it is killed again while it starts. |
| **full disk** | Space runs out during a write, housekeeping or the health check. On Linux a disk of 16 MB really runs full, during backups, restores and repairs too. |
| **damage** | Parts of the file are overwritten with zeros or noise: a few bytes, a page, up to 21 pages, a long run, the start, or everything. In half of the rounds the last 40 memories are only in the write log. |
| **cuts** | The vault or its write log ends at a random place, or the log is only half worked into the vault. |

## What is checked afterwards

- The vault opens, and the database engine finds nothing wrong with it.
- After a kill or a full disk: every write that the service had confirmed is there, with its text. Nothing that was
  deleted is back. What the user decided about lessons, and what the user called wrong, is there too.
- After damage: every memory that can still be read in the damaged file is in the repaired vault with the same text,
  and so is every memory that the backup holds. This is measured with a separate, simple reader that shares no code with the repair.
- After damage: a deleted memory is only back if the report names it, and a memory with an older text is only there if the
  report says that it came from the backup. The number of lost memories in the report is not too low.
- The damaged file is kept in the `damaged` folder, byte for byte as it was.

A test in the project also loses a memory on purpose, to see that the run notices it.

## Results

Version 0.10.0, 2026-12-23, seed 2027, on a computer with a 12-core processor.

| Part | Windows 11 | Linux | Failures |
|---|---|---|---|
| Kills | 2,000 rounds | 500 | 0 |
| Full disk | 500 | 100, and 500 on a 16 MB disk | 0 |
| Damage | 3,000 | 500 | 0 |
| Cuts | 1,000 | 200 | 0 |

That is 8,300 rounds without a failure. The commands were

```
npm run torture -- --seed 2027 --kills 2000 --full 500 --damage 3000 --cuts 1000   # Windows, the built program
npm run torture -- --seed 2027                                                     # Linux, from source
npm run torture -- --seed 2027 --disk /small --full 500                            # Linux, from source
```

Linux ran in a container. In 363 of the 2,000 kills on Windows the service was killed while it repaired a vault.

Earlier runs did find faults, which are fixed in this version. The three that mattered: a kill in the instant a vault was
opened locked it for five seconds; one kind of damage let the write log be worked into the file that is kept as it was; and
a vault stayed locked after a crash if the service got the same process number again, as it often does in a container.

## Run it yourself

```
npm ci
npm run build:service
npm run torture                        # 500 kills, 100 full disks, 500 times damage, 200 cuts: about two minutes
npm run torture -- --seed 7            # other random numbers
npm run torture -- --disk /mnt/small   # full disks only, on a small and empty disk of its own
```

It works on throwaway vaults in `tmp/` and never touches yours. It ends with an error if one round fails, and prints the
command that repeats that round. A short run is part of the tests for every change.

## What this does not prove

- **A killed program is not a power cut.** After a kill the operating system still writes what it was given. In a power
  cut a disk can also lose or mix up what it had promised to keep. The cuts and the damage imitate that, but nobody has
  pulled a plug for this page.
- **Damage can cost memories.** What can be read neither in the damaged file nor in a backup is gone. The report then says
  how many, or that it cannot know.
- **One disk is one disk.** If it fails completely, the backups beside the vault are gone too. Keep a copy somewhere else.
- The vaults here are small, so that thousands of rounds are possible. A repair of 50,000 memories has a test of its own.
