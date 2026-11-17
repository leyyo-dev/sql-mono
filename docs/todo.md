# Later phases

- [3][np] **Parameter rewriting**: one placeholder style for every database, if it is ever needed;
  today every database keeps its own (`design.md` section 7).

## From the notes (user, 2026-11-17)

- [5][low] oracle: `commit` closes the connection unguarded after `connection.commit()`
  (`oracle/src/oracle.ts` near 339; `run` near 297 too), so a failed close is reported as a failed
  commit (audit 3, L2).
