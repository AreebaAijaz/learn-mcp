// STEP 16: the identities background work runs under when no person is behind it.
//
// A queue consumer or Workflow step acting FOR a user re-checks that user's
// current membership and role right before each write (book lesson 20.14).
// Work with no person behind it runs under one of these named identities
// instead, each allowed exactly one kind of action. The name appears in logs
// and in the audit log, so a reader can tell a service action from a person's.

export const SERVICE_IDENTITIES = {
  /** Marks rows of an import as failed once their message ran out of retries. Never writes orders. */
  importDeadLetter: { id: "service:import-dlq", may: "record failed import rows for the import's own company" },
  /** Sends committed events to webhook subscribers who are still admins. Never changes business data. */
  eventsPublisher: { id: "service:events-publisher", may: "deliver a company's own events to its current admin subscribers" },
  /** Clears a draft nobody touched for 24 hours. Touches only that user's own Durable Object. */
  draftCleanup: { id: "service:draft-cleanup", may: "clear one user's abandoned draft in their own Durable Object" },
  /** Step 20: applies verified Stripe events to the company their Checkout session belongs to, and stops queued work after a cancellation. */
  billing: { id: "service:billing", may: "change one company's plan from a verified Stripe event, and stop its work queued before a downgrade" },
} as const;

export type ServiceIdentity = (typeof SERVICE_IDENTITIES)[keyof typeof SERVICE_IDENTITIES]["id"];

/** True for a service identity, never for a user ID (Better Auth IDs have no colon). */
export const isServiceIdentity = (actor: string): boolean => actor.startsWith("service:");
