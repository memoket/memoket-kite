// Fictional thread/read items, including the notes a Claude Code import produces.
export const importedThread = {
  "turns": [
    {
      "id": "external-import-turn-1",
      "items": [
        {"type": "userMessage", "id": "item-1", "clientId": null, "content": [{"type": "text", "text": "Review my sample agenda", "text_elements": []}], "startedAtMs": null, "completedAtMs": null},
        {"type": "agentMessage", "id": "item-2", "moderation": null, "text": "[external_agent_tool_call: Read]\nfile: agenda.txt\n[/external_agent_tool_call]", "phase": null, "memoryCitation": null, "delivery": null, "questions": null, "startedAtMs": null, "completedAtMs": null},
        {"type": "agentMessage", "id": "item-3", "moderation": null, "text": "[external_agent_tool_result: error]\nFictional diagnostic\n[/external_agent_tool_result]", "phase": null, "memoryCitation": null, "delivery": null, "questions": null, "startedAtMs": null, "completedAtMs": null}
      ],
      "itemsView": "full",
      "rootTurnId": null,
      "status": "completed",
      "error": null,
      "startedAt": 946684800,
      "completedAt": 946684802,
      "durationMs": null
    },
    {
      "id": "external-import-turn-2",
      "items": [
        {"type": "userMessage", "id": "item-4", "clientId": null, "content": [{"type": "text", "text": "[external_agent_tool_result]\nFictional tool output\n\nSecond output paragraph\n[/external_agent_tool_result]\n\nKeep the agenda brief", "text_elements": []}], "startedAtMs": null, "completedAtMs": null},
        {"type": "agentMessage", "id": "item-5", "moderation": null, "text": "A quoted example follows.\n\n[external_agent_tool_call: Bash]\ncommand: echo fiction\n[/external_agent_tool_call]", "phase": null, "memoryCitation": null, "delivery": null, "questions": null, "startedAtMs": null, "completedAtMs": null},
        {"type": "agentMessage", "id": "item-6", "moderation": null, "text": "[external_agent_tool_result]\nFictional unfinished result", "phase": null, "memoryCitation": null, "delivery": null, "questions": null, "startedAtMs": null, "completedAtMs": null},
        {"type": "agentMessage", "id": "item-7", "moderation": null, "text": "<EXTERNAL SESSION IMPORTED>", "phase": null, "memoryCitation": null, "delivery": null, "questions": null, "startedAtMs": null, "completedAtMs": null}
      ],
      "itemsView": "full",
      "rootTurnId": null,
      "status": "completed",
      "error": null,
      "startedAt": 946684800,
      "completedAt": 946684802,
      "durationMs": null
    },
    {
      "id": "native-3",
      "items": [
        {"type": "userMessage", "id": "item-8", "clientId": null, "content": [{"type": "text", "text": "The documentation shows:\n[tool] shell: cat ~/Documents/quoted-only.txt", "text_elements": []}], "startedAtMs": null, "completedAtMs": null},
        {"type": "agentMessage", "id": "item-9", "moderation": null, "text": "Done", "phase": null, "memoryCitation": null, "delivery": null, "questions": null, "startedAtMs": null, "completedAtMs": null}
      ]
    }
  ],
  "expected": {"text": "User: Review my sample agenda\n\nUser: Keep the agenda brief\n\nCodex: A quoted example follows.\n\nUser: The documentation shows:\n[tool] shell: cat ~/Documents/quoted-only.txt\n\nCodex: Done", "tools": [{"name": "Read", "input": "file: agenda.txt"}]}
}
