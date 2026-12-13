import { vi } from "vitest";
import { auditSink } from "../src/audit";

// Step 16: every tool call writes an audit row in the background. By default
// the row is CAPTURED here instead, so the other tests open no extra Neon
// connections; test/security-audit.test.ts lets it reach the database.
vi.spyOn(auditSink, "write").mockResolvedValue(undefined);
