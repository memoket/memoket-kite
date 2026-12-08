"""A stand-in for `codex app-server`: the same JSON-RPC over stdio, answered from a JSON file.

`FAKE_CODEX_STATE` names the state: `sessions` (what detection finds), `target` and `import`
(`complete`, `fail`, `skip` or `hang`), `histories`, and `threads` (each with `cwd`, `updatedAt`
and `turns`). `skip` completes with neither a success nor a failure, as Codex does for a session
whose earlier thread is archived. Every message received is appended to `FAKE_CODEX_LOG`.
"""

from __future__ import annotations

import json
import os
import sys


def send(message: dict) -> None:
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
    sys.stdout.flush()


def answer(state: dict, method: str, params: dict) -> dict:
    threads = {thread["id"]: thread for thread in state.get("threads", [])}
    if method == "config/read":
        return {"config": state.get("config", {})}
    if method == "initialize":
        return {"userAgent": "fake"}
    if method == "externalAgentConfig/detect":
        details = {"sessions": state.get("sessions", []), "skills": []}
        return {"items": [{"itemType": "SESSIONS", "description": "fake", "details": details}]}
    if method == "externalAgentConfig/import":
        return {"importId": "import-1"}
    if method == "externalAgentConfig/import/readHistories":
        return {"data": state.get("histories", []), "connectors": []}
    if method == "thread/list":
        wanted = params.get("cwd")
        mine = [thread for thread in threads.values() if wanted is None or thread["cwd"] in wanted]
        mine.sort(key=lambda thread: -thread["updatedAt"])
        start, limit = int(params.get("cursor") or 0), params["limit"]
        more = start + limit < len(mine)
        page = [thread | {"turns": []} for thread in mine[start : start + limit]]
        return {"data": page, "nextCursor": str(start + limit) if more else None}
    if method == "thread/turns/list":
        turns = threads[params["threadId"]]["turns"]
        start = int(params.get("cursor") or 0)
        more = start + 2 < len(turns)
        page = [{"id": turn["id"], "items": []} for turn in turns[start : start + 2]]
        return {"data": page, "nextCursor": str(start + 2) if more else None}
    if method == "thread/read" and params["threadId"] in threads:
        return {"thread": threads[params["threadId"]]}
    raise LookupError(f"thread not loaded: {params.get('threadId')}")


def main() -> None:
    with open(os.environ["FAKE_CODEX_STATE"], encoding="utf-8") as file:
        state = json.load(file)
    for line in sys.stdin:
        message = json.loads(line)
        with open(os.environ["FAKE_CODEX_LOG"], "a", encoding="utf-8") as log:
            log.write(json.dumps(message) + "\n")
        if "id" not in message:
            continue
        method, params = message["method"], message.get("params") or {}
        try:
            send({"id": message["id"], "result": answer(state, method, params)})
        except LookupError as error:
            send({"id": message["id"], "error": {"code": -32600, "message": str(error)}})
            continue
        if method == "externalAgentConfig/import" and state.get("import") != "hang":
            sessions = params["migrationItems"][0]["details"]["sessions"]
            successes = [
                {"itemType": "SESSIONS", "source": one["path"], "target": state["target"]}
                | {"title": one.get("title")}
                for one in sessions
            ]
            failure = {"itemType": "SESSIONS", "failureStage": "read", "message": "not a session"}
            result = {"itemType": "SESSIONS", "successes": successes, "failures": []}
            if state.get("import") == "fail":
                result = result | {"successes": [], "failures": [failure]}
            if state.get("import") == "skip":
                result = result | {"successes": []}
            send({"method": "thread/started", "params": {"thread": {"id": "unrelated"}}})
            done = {"importId": "import-1", "itemTypeResults": [result]}
            send({"method": "externalAgentConfig/import/completed", "params": done})


if __name__ == "__main__":
    main()
