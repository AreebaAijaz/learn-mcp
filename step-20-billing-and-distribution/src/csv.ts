/**
 * A small CSV reader for bulk_import_orders (RFC 4180, the format Excel,
 * Google Sheets and Numbers export):
 *   - fields are separated by commas and records by CRLF or LF;
 *   - a field may be wrapped in double quotes, and then may hold commas,
 *     line breaks and "" (one literal quote);
 *   - a byte-order mark at the start (Excel adds one) is ignored.
 *
 * Written here instead of adding a dependency because it is short, the
 * learner can read all of it, and the Worker bundle stays small.
 */

/** The CSV can't be read at all (an unclosed quote). Nothing is imported. */
export class CsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CsvError";
  }
}

/** One record and the line it starts on (1 = the header line), for error messages. */
export interface CsvRecord {
  line: number;
  fields: string[];
}

/** Splits CSV text into records of fields. Throws CsvError if a quote is never closed. */
export function parseCsv(text: string): CsvRecord[] {
  const input = text.startsWith("﻿") ? text.slice(1) : text;
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  let quoteLine = 1;

  const endField = () => {
    fields.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    records.push({ line: recordLine, fields });
    fields = [];
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "") {
      inQuotes = true;
      quoteLine = line;
    } else if (ch === ",") {
      endField();
    } else if (ch === "\n" || ch === "\r") {
      // CRLF counts as one line break.
      if (ch === "\r" && input[i + 1] === "\n") i++;
      endRecord();
      line++;
      recordLine = line;
    } else {
      field += ch;
    }
  }
  if (inQuotes) {
    throw new CsvError(`The CSV has a quote (") on line ${quoteLine} that is never closed. Nothing was imported. Fix that line and try again.`);
  }
  // The last record, unless the text ended with a line break.
  if (field !== "" || fields.length > 0) endRecord();
  return records;
}

/** A record with no content at all (a blank line, or only commas). */
export function isBlank(record: CsvRecord): boolean {
  return record.fields.every((f) => f.trim() === "");
}
