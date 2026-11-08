# Later phases

- [1][low] **Transactions**: `database.transaction(async (tx) => ...)` with `tx.execute`, committed
  or rolled back as a whole; with it `SqlTransactionError`. Until then through `native`.
- [2][low] **Streams and batches**: large selects as a stream, many parameter sets for one
  statement.
- [3][np] **Parameter rewriting**: one placeholder style for every database, if it is ever needed;
  today every database keeps its own (`design.md` section 7).
- [4][nth] **Knex on MSSQL and SQLite**: knex cannot take an mssql or `node:sqlite` pool, so
  `native` only builds queries there; a knex client of our own over the connection would make
  `await` and transactions work too.
