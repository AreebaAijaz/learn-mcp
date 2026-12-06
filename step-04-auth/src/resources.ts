import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { NoteId, untrusted, type Note, type NoteStore } from "./notes";

// Resources are the second MCP primitive. A tool is chosen by the MODEL; a
// resource is chosen by the APP or the USER, who attaches it to the
// conversation (for example from an "attach" or "@" menu). Each note is
// published at its own address, note://<id>, so a rep can attach one
// account's note on purpose instead of hoping the model calls get_note.

/** The URI scheme and template for notes. One template covers every note. */
export const NOTE_URI_TEMPLATE = "note://{id}";

export function noteUri(id: string): string {
  return `note://${id}`;
}

/**
 * How many notes resources/list returns. The SDK's list callback is given no
 * cursor, so the list is one page of the newest notes; older notes can still be
 * read by URI, and list_notes pages through all of them.
 */
const RESOURCE_LIST_LIMIT = 100;

/** The text a client puts in the conversation when a note is attached. */
function noteText(note: Note): string {
  // Every field here was typed by a person (title and account too), so the
  // whole note is wrapped as data, exactly as get_note does.
  return untrusted(
    `${note.title}\nAccount: ${note.account} · Tag: ${note.tag} · Created: ${note.createdAt}\n\n${note.body}`,
  );
}

/**
 * `notes` is the SAME owner-scoped store the tools use (built in server.ts
 * from the verified identity), so resources/list and resources/read see only
 * the caller's own notes, under org:<orgId>:user:<userId>:, exactly like
 * list_notes and get_note. A note://<id> of another user reads as not found.
 */
export function registerNoteResources(server: McpServer, notes: NoteStore): void {
  server.registerResource(
    "note",
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      // resources/list: one entry per note, newest first. Clients show these
      // in their attach menu, so the title names the account and the note.
      list: async () => {
        const page = await notes.list(RESOURCE_LIST_LIMIT, undefined);
        return {
          resources: page.notes.map((n) => ({
            uri: noteUri(n.id),
            name: `note-${n.id}`,
            title: `${n.account}: ${n.title}`,
            description: `A ${n.tag} note about ${n.account}, written ${n.createdAt}.`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Account note",
      description:
        "One saved account note (a call, meeting, follow-up or order note about a customer), as plain text. Attach it to give the conversation that note's full text.",
      mimeType: "text/plain",
      // Notes change whenever someone creates or deletes one, and from step 4
      // each user sees only their own, so no cache may keep or share a read.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    // resources/read: the client asks for note://<id>; we return its text.
    async (uri, variables) => {
      // The template fills variables from the URI, so check the ID like any
      // other input: a malformed one is simply "not found".
      const parsed = NoteId.safeParse(variables.id);
      if (!parsed.success) {
        throw new ResourceNotFoundError(uri.href, `${uri.href} is not a note address. Note URIs look like note://<uuid>.`);
      }
      const note = await notes.load(parsed.data);
      if (note === null) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note exists at ${uri.href}. It may have been deleted; list resources again to see the current notes.`,
        );
      }
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: noteText(note) }] };
    },
  );
}
