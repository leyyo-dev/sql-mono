/**
 * Splits the text of a SQL file into its statements, since `execute` runs one statement at a time.
 * A statement ends at a `;` outside quotes (`'...'`, `"..."`, `` `...` ``, `[...]`), comments
 * (`--`, `/* *\/`), PostgreSQL's dollar quotes (`$$...$$`, `$body$...$body$`) and `BEGIN ... END`
 * or `CASE ... END` blocks (a trigger body of SQLite or MySQL, `BEGIN ATOMIC` of PostgreSQL, a
 * T-SQL block); its last `;` is dropped. A line holding only `GO` ends a statement too (SQL
 * Server's batch separator). On Oracle a PL/SQL unit (`DECLARE`, `BEGIN`, `CREATE [OR REPLACE]
 * PROCEDURE | FUNCTION | PACKAGE | TRIGGER | TYPE`) ends at a line holding only `/`, as in
 * SQL*Plus, and keeps its `END;`.
 *
 * Limits: MySQL's `DELIMITER` is not read; a block whose own words open or close blocks in other
 * ways (`END` as a bare column name, `IF ... END IF` outside `BEGIN`) may be split wrongly. Such a
 * step is written in code instead (`migrations.define`), where each statement is one `execute`.
 * @internal
 */
export interface SqlSplitter {
  /** The statements of `text`, trimmed, without empty ones and without their last `;`. */
  split(text: string, tech: string): string[];
}

const PLSQL_UNIT =
  /^(declare|begin|create\s+(or\s+replace\s+)?((editionable|noneditionable)\s+)?(procedure|function|package|trigger|type))\b/i;
const NOT_A_BLOCK = new Set(['transaction', 'tran', 'work', 'deferred', 'immediate', 'exclusive']);
const KEEPS_BLOCK = new Set(['if', 'loop', 'while', 'repeat', 'for']);

class SqlSplitterImpl implements SqlSplitter {
  split(text: string, tech: string): string[] {
    const statements: string[] = [];
    const isOracle = tech === 'oracle';
    let start = 0;
    let depth = 0;
    let index = 0;
    const push = (end: number, dropSemicolon: boolean): void => {
      let statement = text.slice(start, end).trim();
      if (dropSemicolon && statement.endsWith(';')) {
        statement = statement.slice(0, -1).trimEnd();
      }
      if (this._hasCode(statement)) {
        statements.push(statement);
      }
    };
    while (index < text.length) {
      const char = text[index] ?? '';
      const next = text[index + 1] ?? '';
      // A line of its own: `GO` (SQL Server) or `/` (Oracle) ends the statement.
      if (this._isLineStart(text, index)) {
        const line = this._lineAt(text, index);
        const word = line.trim();
        if ((tech === 'mssql' && /^go$/i.test(word)) || (isOracle && word === '/')) {
          push(index, !this._isPlsql(text.slice(start, index)));
          index += line.length;
          start = index;
          depth = 0;
          continue;
        }
      }
      if (char === '-' && next === '-') {
        index = this._skipTo(text, index, '\n');
        continue;
      }
      if (char === '/' && next === '*') {
        index = this._skipTo(text, index + 2, '*/');
        continue;
      }
      if (char === "'" || char === '"' || char === '`') {
        index = this._skipQuoted(text, index, char, tech === 'mysql');
        continue;
      }
      if (char === '[' && tech === 'mssql') {
        index = this._skipQuoted(text, index, ']', false);
        continue;
      }
      if (char === '$' && !isOracle) {
        const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(index));
        if (tag !== null && !/[A-Za-z0-9_]/.test(text[index - 1] ?? ' ')) {
          index = this._skipTo(text, index + tag[0].length, tag[0]);
          continue;
        }
      }
      if (/[A-Za-z_]/.test(char) && !/[A-Za-z0-9_$#]/.test(text[index - 1] ?? ' ')) {
        const word = /^[A-Za-z_][A-Za-z0-9_$#]*/.exec(text.slice(index))?.[0] ?? char;
        depth = this._depthAfter(word.toLowerCase(), depth, text, index + word.length);
        index += word.length;
        continue;
      }
      if (char === ';' && depth === 0 && !(isOracle && this._isPlsql(text.slice(start, index)))) {
        push(index + 1, true);
        start = index + 1;
      }
      index += 1;
    }
    push(text.length, !(isOracle && this._isPlsql(text.slice(start))));
    return statements;
  }

  /** The block depth after a word: `BEGIN` and `CASE` open a block, `END` closes one. */
  private _depthAfter(word: string, depth: number, text: string, after: number): number {
    const following = /^\s*([A-Za-z_]+|;|$)/.exec(text.slice(after))?.[1]?.toLowerCase() ?? '';
    if (word === 'begin') {
      // `BEGIN;`, `BEGIN TRANSACTION` and the like start a transaction, not a block.
      return following === ';' || following === '' || NOT_A_BLOCK.has(following)
        ? depth
        : depth + 1;
    }
    if (word === 'case') {
      return depth + 1;
    }
    if (word === 'end' && depth > 0 && !KEEPS_BLOCK.has(following)) {
      return depth - 1;
    }
    return depth;
  }

  /** Whether a statement is a PL/SQL unit, which only a `/` line ends. */
  private _isPlsql(statement: string): boolean {
    return PLSQL_UNIT.test(this._withoutLeadingComments(statement));
  }

  /** Whether a statement has more than comments and blanks. */
  private _hasCode(statement: string): boolean {
    return this._withoutLeadingComments(statement) !== '';
  }

  private _withoutLeadingComments(statement: string): string {
    let rest = statement.trimStart();
    for (;;) {
      if (rest.startsWith('--')) {
        const end = rest.indexOf('\n');
        rest = end < 0 ? '' : rest.slice(end + 1).trimStart();
      } else if (rest.startsWith('/*')) {
        const end = rest.indexOf('*/');
        rest = end < 0 ? '' : rest.slice(end + 2).trimStart();
      } else {
        return rest;
      }
    }
  }

  private _isLineStart(text: string, index: number): boolean {
    return index === 0 || text[index - 1] === '\n';
  }

  /** The line at `index`, with its line end. */
  private _lineAt(text: string, index: number): string {
    const end = text.indexOf('\n', index);
    return end < 0 ? text.slice(index) : text.slice(index, end + 1);
  }

  /** The index after `end`, searched from `from`; the end of the text when it is missing. */
  private _skipTo(text: string, from: number, end: string): number {
    const found = text.indexOf(end, from);
    return found < 0 ? text.length : found + end.length;
  }

  /**
   * The index after a quoted text; a doubled closing quote is part of it, and on MySQL a quote
   * after a backslash too.
   */
  private _skipQuoted(text: string, index: number, quote: string, isBackslash: boolean): number {
    let at = index + 1;
    while (at < text.length) {
      if (text[at] === quote) {
        if (text[at + 1] === quote) {
          at += 2;
          continue;
        }
        return at + 1;
      }
      if (isBackslash && text[at] === '\\') {
        at += 2;
        continue;
      }
      at += 1;
    }
    return text.length;
  }
}

/** @internal */
export const sqlSplitter: SqlSplitter = new SqlSplitterImpl();
