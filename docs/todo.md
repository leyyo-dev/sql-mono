# Later phases

- **More drivers**: `@leyyo/sql-mysql` (`mysql2`), `@leyyo/sql-mssql` (`mssql`),
  `@leyyo/sql-oracle` (`oracledb`), each with its error mapper and the shared suite.
- **Transactions**: `database.transaction(async (tx) => ...)` with `tx.execute`, committed or
  rolled back as a whole; with it `SqlTransactionError`. Until then through `native`.
- **Streams and batches**: large selects as a stream, many parameter sets for one statement.
- **Parameter rewriting**: one placeholder style for every database, if it is ever needed; today
  every database keeps its own (`design.md` section 7).
