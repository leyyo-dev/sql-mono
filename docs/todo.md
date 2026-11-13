# Later phases

- [3][np] **Parameter rewriting**: one placeholder style for every database, if it is ever needed;
  today every database keeps its own (`design.md` section 7).
- [4][nth] **Knex on MSSQL and SQLite**: knex cannot take an mssql or `node:sqlite` pool, so
  `native` only builds queries there; a knex client of our own over the connection would make
  `await` and transactions work too.
