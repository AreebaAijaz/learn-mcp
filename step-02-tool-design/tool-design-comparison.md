# Bad tool vs good tool

The model never reads our code. It picks a tool, and fills in its arguments, only from the tool's **name, description and schema**. This compares the deliberately bad `do_data` ([src/bad-design.ts](src/bad-design.ts)) with `create_note` ([src/server.ts](src/server.ts)).

| | Bad: `do_data` | Good: `create_note` | Why the good one gets called correctly |
| --- | --- | --- | --- |
| **Name** | `do_data` | `create_note` | When a user says "write down that Ali wants a price list", the words *note* and *create* match. Clients that search tools by keyword (claude.ai does) may never even show `do_data` to the model. |
| **Description** | none | Says what it does, when to use it ("write down, record, log or remember") and what it returns (the new ID) | The description is a prompt. With none, the model has to guess. |
| **Schema** | `action`, `x`, `y`, all optional, any value | `account`, `title`, `body` required with length limits, `tag` an enum | Clear field names and limits mean the model fills them in correctly. A bad call is caught before any code runs, with a message saying how to fix it. |
| **One job per tool** | `action` mixes save and get | Four tools, one job each | Each tool gets the right annotations. A read and a write in one tool can't be marked safe or unsafe, so the host has to treat every call as risky. |
| **Annotations** | none | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` | The host knows what the tool changes, and asks the user before a destructive tool like `delete_note`. |
| **Result** | `"ok"` | A short summary plus `structuredContent` with the full note and its ID | The model can tell the user what it saved and use the ID in a follow-up call. Code and widgets can read the structured result without parsing text. |
| **Errors** | `throw new Error("ERR_BAD_ACTION")`; a missing note comes back as the text `"null"` | `isError: true` with what went wrong and what to do next ("call list_notes to find the right ID") | The model can fix the call instead of telling the user "the server is down". |

**In one line:** a good tool is named and described in the user's words, accepts only valid input and says exactly what happened, so the model can call it correctly the first time.
