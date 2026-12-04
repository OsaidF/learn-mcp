# Bad tool vs good tool: `save` vs `create_note`

Both tools store a sales note in Workers KV. The bad one is [src/bad-example/save.ts](src/bad-example/save.ts), which is never registered. The good one is [src/tools/create-note.ts](src/tools/create-note.ts).

## What the model sees

The model never reads the code. All it sees is the tool's entry in `tools/list`, shown here in shortened form.

**Bad:**

```json
{
  "name": "save",
  "inputSchema": {
    "type": "object",
    "properties": {
      "text": { "type": "string" },
      "type": { "type": "string" },
      "who": { "type": "string" },
      "meta": {}
    },
    "required": ["text"]
  }
}
```

**Good:**

```json
{
  "name": "create_note",
  "title": "Create a note",
  "description": "Save a new sales note and return it with its new ID. Use this when the user asks to write down, save, log or remember something, such as a call, a meeting or a follow-up. Each call creates a separate note; it does not change an existing one.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "title": { "type": "string", "minLength": 1, "maxLength": 100, "description": "A short headline, at most 100 characters, for example \"Call with Ali at Karachi Foods\"." },
      "body": { "type": "string", "minLength": 1, "maxLength": 2000, "description": "The full text of the note, at most 2,000 characters, in the user's words." },
      "category": { "type": "string", "enum": ["call", "meeting", "follow_up", "order", "general"], "default": "general", "description": "What kind of note this is: …" },
      "customer": { "type": "string", "minLength": 1, "maxLength": 80, "description": "The customer company the note is about … Leave it out if none was mentioned." }
    },
    "required": ["title", "body"]
  },
  "outputSchema": { "…": "id, title, body, category, customer, createdAt" },
  "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
}
```

## Side by side

| | Bad `save` | Good `create_note` | What goes wrong with the bad one |
|---|---|---|---|
| **Name** | `save` | `create_note` | Save *what*? Once the server has other tools (orders and drafts in later steps), the model has to guess, and it may call `save` for things it can't do. |
| **Description** | None | What it does, what it returns, when to use it, and what it doesn't do | Without one, the model picks the tool from the name alone. Asked to "jot down that Ali wants a price list", it may not connect "jot down" with `save` at all. |
| **Input fields** | `text`, `type`, `who`, `meta`, all unexplained | `title`, `body`, `category`, `customer`, each described with an example | Does the whole note go in `text`? Is `who` the customer, the rep or the contact? The model guesses differently from call to call. |
| **Limits** | None | Required fields, trimmed, length limits | Empty or huge notes are stored. A 5 MB note later floods the model's context when it's read back. |
| **Choices** | `type` is any string | `category` is one of five values | Notes end up typed `"Call"`, `"phone"`, `"phone call"` and `"calls"`, so they can't be grouped or filtered later. |
| **`meta`** | Accepts anything | Doesn't exist | An open "anything" field invites the model to put data there that nothing reads. |
| **Result** | `"ok"` | The saved note with its ID, as structured content plus a text summary | The model can't refer to what it just saved, so "actually, delete that" has nothing to act on. |
| **Errors** | Thrown | Returned as `isError`, saying what to do next | A KV failure becomes an opaque error and the model can't tell whether the note was saved. |
| **Annotations** | None | All four set | With no hints, a host must assume the worst case, so it can't tell the user what the tool does to their data. |
| **Key** | `Date.now()` | Server-made ID with a random part | Two saves in the same millisecond silently overwrite each other. |

## Why the good version gets called correctly more often

A tool's name, description and schema are all the model has when it chooses what to call ([book lesson 17.2](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/a-tool-is-its-description/)). Each one shapes a different decision:

1. **Choosing the tool.** The description says when to use `create_note` ("write down, save, log or remember"), so the model matches what the user actually said. `save` gives it nothing to match except one vague word.
2. **Filling in the arguments.** Descriptions with examples tell the model what goes in each field. With `title`, `body` and `customer`, "called Ali at Karachi Foods, wants a price list Friday" is split the same way every time.
3. **Choosing values.** An enum turns an open guess into a choice from five options. The model can't invent a sixth.
4. **Recovering from mistakes.** When the input is wrong, the good tool's schema and error messages say how to fix it, so the next attempt succeeds. The bad tool accepts almost anything, so mistakes are stored rather than corrected.
5. **Taking the next step.** Returning the ID lets the model chain calls: create, then get or delete.

Most of the gains come from removing guesses. Each guess the model makes is a chance to get it wrong, and the good design leaves very few. That matters in front of Stockroom's customers, where a wrong call costs trust.

## Try it yourself

The comparison above is reasoning, not a measurement. Two ways to check it:

- **See what the model sees.** Temporarily register `save` in `src/server.ts` (don't commit that change), run `npm run dev`, and open the MCP Inspector on `http://localhost:8787/mcp`. The tool list shows both entries side by side. Call `save` with a blank `text` and a 5,000-character `type` and watch it accept them, then try the same with `create_note`. Remove `save` again afterwards.
- **See what the model does.** The Inspector has no model, so tool choice can only be tested in a real client. Step 7's prompts check that Claude and ChatGPT pick the right notes tool each time.
