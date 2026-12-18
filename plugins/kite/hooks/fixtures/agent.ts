export const agent = {
  "tools": {
    "overview": "read", "recall": "read", "query": "read", "history": "read", "request_access": "read",
    "remember": "store", "remember_conversation": "store", "forget": "forget"
  },
  "aliases": ["mcp__codex_apps__kite_memory__recall", "mcp__kite__recall", "mcp__kite_memory_v2__recall", "mcp__kite_memory__kite_recall"],
  "overview": {
    "notes": [{"id": "n1", "action": "share", "by": "codex", "text": "Sprint goals"},
              {"id": "codex.~0123456789abcdef", "action": "share", "by": "codex", "text": "Launch moved up"}],
    "review": {
      "count": 2,
      "notes": [
        {"id": "n1", "action": "share", "by": "codex", "text": "Sprint goals"},
        {"id": "n2", "by": "claude-code", "held": "ask", "action": "summary", "requestable": true, "classes": ["health"]}
      ]
    }
  },
  "schema": {
    "properties": {"answer": {"x-kite-access": {"reason": "Plan the week", "notes": {"n2": ["health"]}}}}
  }
}
