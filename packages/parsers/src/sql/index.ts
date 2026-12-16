import NodeSqlParser from "node-sql-parser";

const { Parser: SqlParser } = NodeSqlParser;

export interface SqlAstAnalysis {
  filePath: string;
  detectedDialect: "mysql" | "postgresql" | "sqlite";
  syntaxValid: boolean;
  tables: string[];
  indexes: string[];
  statementTypes: string[];
  dialectNotes: string[];
  d1CompatibleSql: string;
}

export function analyzeSqlSource(
  sqlContent: string,
  filePath: string
): SqlAstAnalysis {
  const dialectNotes: string[] = [];
  let detectedDialect: SqlAstAnalysis["detectedDialect"] = "sqlite";

  if (/\bAUTO_INCREMENT\b|\bENGINE\s*=\s*InnoDB\b|\bUNSIGNED\b|`/i.test(sqlContent)) {
    detectedDialect = "mysql";
  } else if (/\bSERIAL\b|\bBIGSERIAL\b|\bTIMESTAMPTZ\b|::[a-z]+/i.test(sqlContent)) {
    detectedDialect = "postgresql";
  }

  const parser = new SqlParser();
  const parserDb =
    detectedDialect === "mysql"
      ? "MySQL"
      : detectedDialect === "postgresql"
        ? "Postgresql"
        : "SQLite";

  const tables = new Set<string>();
  const indexes = new Set<string>();
  const statementTypes = new Set<string>();
  let syntaxValid = true;

  try {
    const astResult = parser.astify(sqlContent, { database: parserDb });
    const astList = Array.isArray(astResult) ? astResult : [astResult];
    for (const stmt of astList) {
      if (!stmt || typeof stmt !== "object") continue;
      const rec = stmt as unknown as Record<string, unknown>;
      if (typeof rec.type === "string") {
        statementTypes.add(rec.type.toUpperCase());
      }
      if (rec.type === "create" && rec.keyword === "table" && Array.isArray(rec.table)) {
        const first = rec.table[0] as { table?: string } | undefined;
        if (first?.table) tables.add(first.table);
      }
      if (rec.type === "create" && rec.keyword === "index" && typeof rec.index === "string") {
        indexes.add(rec.index);
      }
    }
  } catch {
    // Fallback structural DDL extraction if vendor-specific DDL extension trips node-sql-parser
    const tableMatches = sqlContent.matchAll(
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([A-Za-z0-9_]+)[`"']?/gi
    );
    for (const m of tableMatches) {
      if (m[1]) tables.add(m[1]);
      statementTypes.add("CREATE");
    }
    const indexMatches = sqlContent.matchAll(
      /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([A-Za-z0-9_]+)[`"']?/gi
    );
    for (const m of indexMatches) {
      if (m[1]) indexes.add(m[1]);
    }
    if (tables.size === 0 && indexes.size === 0) {
      syntaxValid = false;
    }
  }

  if (/\bAUTO_INCREMENT\b/i.test(sqlContent)) {
    dialectNotes.push(
      "MySQL AUTO_INCREMENT detected; mapped to SQLite INTEGER PRIMARY KEY AUTOINCREMENT for Cloudflare D1"
    );
  }
  if (/\bENUM\s*\(/i.test(sqlContent)) {
    dialectNotes.push(
      "MySQL ENUM column detected; mapped to TEXT in D1 (add CHECK constraint if strict enum enforcement is needed)"
    );
  }
  if (/\bSERIAL\b|\bBIGSERIAL\b/i.test(sqlContent)) {
    dialectNotes.push(
      "PostgreSQL SERIAL detected; recommend Cloudflare Hyperdrive to retain native PostgreSQL, or INTEGER PRIMARY KEY for D1"
    );
  }

  const d1CompatibleSql = convertSqlToD1Migration(sqlContent);

  return {
    filePath,
    detectedDialect,
    syntaxValid,
    tables: [...tables],
    indexes: [...indexes],
    statementTypes: [...statementTypes],
    dialectNotes,
    d1CompatibleSql
  };
}

/**
 * Converts common MySQL/PostgreSQL DDL constructs into Cloudflare D1 (SQLite) compatible DDL.
 */
export function convertSqlToD1Migration(sqlContent: string): string {
  return sqlContent
    .replace(/\bINT(?:EGER)?\s+(?:UNSIGNED\s+)?AUTO_INCREMENT\s+PRIMARY\s+KEY\b/gi, "INTEGER PRIMARY KEY AUTOINCREMENT")
    .replace(/\bBIGINT\s+(?:UNSIGNED\s+)?AUTO_INCREMENT\s+PRIMARY\s+KEY\b/gi, "INTEGER PRIMARY KEY AUTOINCREMENT")
    .replace(/\b(?:BIG)?SERIAL\s+PRIMARY\s+KEY\b/gi, "INTEGER PRIMARY KEY AUTOINCREMENT")
    .replace(/\bVARCHAR\s*\(\s*\d+\s*\)/gi, "TEXT")
    .replace(/\bCHAR\s*\(\s*\d+\s*\)/gi, "TEXT")
    .replace(/\bDATETIME\b/gi, "TEXT")
    .replace(/\bTIMESTAMPTZ?\b/gi, "TEXT")
    .replace(/\bINT(?:EGER)?\s+UNSIGNED\b/gi, "INTEGER")
    .replace(/\bENUM\s*\([^)]+\)/gi, "TEXT")
    .replace(/\)\s*ENGINE\s*=\s*[A-Za-z0-9_]+[^;]*/gi, ")")
    .trim();
}
