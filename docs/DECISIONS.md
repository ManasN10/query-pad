# Decisions

Small choices made while building: what, why, and how to undo it.

| #   | Decision                                                                              | Why                                                                                                               | To undo                                        |
| --- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| 1   | `doc.last_seq` hands out sequence numbers under a row lock, inside one SQL function   | Two servers can write at once and numbers still have no gaps, which is what lets a server notice a missed message | Replace `append_updates`                       |
| 2   | Old updates are kept after a snapshot is verified                                     | Resent edits are still recognized, and a history feature stays possible                                           | Delete rows below the newest verified snapshot |
| 3   | Socket messages are JSON with base64 for document bytes                               | Easy to read and check with Zod. Edits are small                                                                  | Change `protocol.ts`                           |
| 4   | An edit from a connection that failed is never saved after an earlier one was dropped | A later edit can depend on an earlier one, so a gap would hide confirmed text                                     | None: this is needed for correctness           |
| 5   | Cells can't be moved                                                                  | Yjs moves are a delete and an insert, so text typed during a move would vanish                                    | Add an order key per cell                      |
| 6   | TypeScript 6.0, not 7                                                                 | The linter doesn't support 7 yet                                                                                  | Raise the version                              |
| 7   | The server runs TypeScript directly in Node 26                                        | No build step                                                                                                     | Add a bundler                                  |
| 8   | The M0 gate runs against the real server and stays in the browser tests               | A throwaway version would prove less                                                                              | None needed                                    |
