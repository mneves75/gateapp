/** Statements that only add schema. Everything else is treated as one-way. */
const ADDITIVE_STATEMENTS: readonly RegExp[] = [
  /^CREATE TABLE\b/i,
  /^CREATE (?:UNIQUE )?INDEX\b/i,
  /^ALTER TABLE \S+ ADD COLUMN\b/i,
  /^PRAGMA\b/i,
];

const CLOSING_QUOTE: Readonly<Record<string, string>> = { "'": "'", '"': '"', "`": "`", "[": "]" };

/**
 * Splits SQLite text into whitespace-normalized statements with comments removed and quoted text
 * masked, so a `;`, `--`, or `/*` inside a literal can neither hide nor invent a statement.
 * Returns null when a quote or block comment is never closed.
 */
export function splitSqlStatements(sql: string): string[] | null {
  const statements: string[] = [];
  let current = "";
  let i = 0;

  while (i < sql.length) {
    const char = sql.charAt(i);
    const pair = sql.slice(i, i + 2);

    if (pair === "--") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      current += " ";
      continue;
    }
    if (pair === "/*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 2;
      current += " ";
      continue;
    }

    const closing = CLOSING_QUOTE[char];
    if (closing) {
      // A doubled quote ('it''s') simply opens the next literal, which masks to the same result.
      const end = sql.indexOf(closing, i + 1);
      if (end === -1) return null;
      i = end + 1;
      current += "?";
      continue;
    }

    if (char === ";") {
      statements.push(current);
      current = "";
    } else {
      current += char;
    }
    i += 1;
  }
  statements.push(current);

  return statements.map((statement) => statement.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/** Returns one reason per statement that is not provably additive. */
export function findOneWaySql(sql: string): string[] {
  const statements = splitSqlStatements(sql);
  if (statements === null) return ["unterminated quote or comment"];
  return statements
    .filter((statement) => !ADDITIVE_STATEMENTS.some((pattern) => pattern.test(statement)))
    .map((statement) => `not provably additive: ${statement.slice(0, 80)}`);
}
