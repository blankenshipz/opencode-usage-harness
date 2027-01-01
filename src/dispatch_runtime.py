#!/usr/bin/env python3
"""Read-only dispatch ownership/source IDs without prompt or credential output."""

from __future__ import annotations

import json
import hashlib
import math
import re
import sqlite3
import sys
from pathlib import Path

try:
    from .paths import opencode_db
except ImportError:
    from paths import opencode_db


def _connect(db_path: str | Path | None = None) -> sqlite3.Connection:
    path = opencode_db() if db_path is None else Path(db_path).expanduser()
    connection = sqlite3.connect(f"file:{path.resolve()}?mode=ro", uri=True, timeout=2)
    connection.execute("PRAGMA query_only=ON")
    return connection


def _user_messages(session_id: str, db_path: str | Path | None) -> list[tuple[str, str]]:
    """(id, text) of the session's real user messages; synthetic messages have another type."""
    with _connect(db_path) as connection:
        sources = []
        for ident, raw in connection.execute(
            "SELECT id,data FROM session_message WHERE session_id=? AND type=? ORDER BY seq",
            (session_id, "user"),
        ):
            try:
                item = json.loads(raw)
            except (TypeError, json.JSONDecodeError):
                continue
            body = item.get("text", item.get("payload", {}).get("text", ""))
            if not isinstance(body, str) or not body.strip() or body.startswith("Continue working toward the active session goal."):
                continue
            sources.append((str(ident), body))
        return sources


def intent_sources(session_id: str, *, db_path: str | Path | None = None) -> list[str]:
    return [ident for ident, _ in _user_messages(session_id, db_path)]


# 0.4.19: the line a person (or the launcher that submits their prompt) writes to exempt the
# requested work from the weekly budget brake. Quoted and fenced text is somebody else's.
_PRIORITY_LINE = re.compile(r"\s*routing\.priority\s*[:=]\s*([\"'`]?)user\1\s*", re.IGNORECASE)
_FENCE = re.compile(r"\s*(`{3,}|~{3,})")


def user_priority(session_id: str, *, db_path: str | Path | None = None) -> dict[str, object]:
    """Whether the latest user message itself asks for user priority. Never returns its text."""
    messages = _user_messages(session_id, db_path)
    if not messages:
        return {"messageID": None, "userPriority": False}
    ident, body = messages[-1]
    fence = None
    for line in body.splitlines():
        mark = _FENCE.match(line)
        if mark:
            if fence is None:
                fence = mark.group(1)
            elif mark.group(1).startswith(fence):
                fence = None
        elif fence is None and _PRIORITY_LINE.fullmatch(line):
            return {"messageID": ident, "userPriority": True}
    return {"messageID": ident, "userPriority": False}


def _context_model(item: dict[str, object]) -> dict[str, str] | None:
    """Return the allowlisted model identity for a completed assistant."""
    model = item.get("model")
    if not isinstance(model, dict):
        return None
    if any(not isinstance(model.get(key), str) or not model[key] for key in ("providerID", "id")):
        return None
    if "variant" in model and (not isinstance(model["variant"], str) or not model["variant"]):
        return None
    result = {key: model[key] for key in ("providerID", "id")}
    if isinstance(model.get("variant"), str) and model["variant"]:
        result["variant"] = model["variant"]
    return result


def _completed_context_observation(raw: str, message_id: object) -> tuple[object, object, dict[str, str] | None] | None:
    """Return (completed time, context token count, model) for a usable assistant."""
    try:
        item = json.loads(raw)
    except (TypeError, json.JSONDecodeError):
        return None
    if not isinstance(item, dict) or item.get("error"):
        return None
    if item.get("finish") in ("error", "cancelled", "aborted"):
        return None
    timing = item.get("time")
    completed = timing.get("completed") if isinstance(timing, dict) else None
    if not isinstance(completed, (int, float)) or isinstance(completed, bool) or not math.isfinite(completed) or completed <= 0:
        return None
    tokens = item.get("tokens")
    if not isinstance(tokens, dict):
        return None

    # Native providers use tokens.cache.read/write.  Keep older flat names
    # readable only when the native cache object is absent, while treating
    # present invalid values as invalid rather than silently turning them into
    # zero.
    values = []
    present = False
    if "input" in tokens:
        present = True
        value = tokens["input"]
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or value < 0:
            return None
        values.append(value)
    cache = tokens.get("cache")
    if "cache" in tokens:
        if isinstance(cache, dict):
            for key in ("read", "write"):
                if key in cache:
                    present = True
                    value = cache[key]
                    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or value < 0:
                        return None
                    values.append(value)
        elif isinstance(cache, (int, float)) and not isinstance(cache, bool) and math.isfinite(cache) and cache >= 0:
            present = True
            values.append(cache)
        else:
            return None
    else:
        for aliases in (("cache_read", "cacheRead"), ("cache_write", "cacheWrite")):
            for key in aliases:
                if key in tokens:
                    present = True
                    value = tokens[key]
                    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or value < 0:
                        return None
                    values.append(value)
                    break
    if not present:
        return None
    return completed, sum(values), _context_model(item)


_NATIVE_TOOL_NAMES = {
    "read", "write", "edit", "patch", "apply_patch", "shell", "bash",
    "glob", "grep", "list", "question", "plan_enter", "plan_exit",
    "task_dispatch", "task_dispatch_cancel", "task_dispatch_collect", "task_dispatch_status",
    "task_intent", "task_outcome", "task_artifact", "webfetch",
}
_SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$")


def _safe_activity_id(value: object) -> str | None:
    return value if isinstance(value, str) and _SAFE_ID.fullmatch(value) else None


def _activity_timestamp(value: object) -> int | None:
    return value if _native_timestamp(value) else None


def _tool_timestamp(state: dict[str, object], keys: tuple[str, ...]) -> int | None:
    timing = state.get("time")
    if not isinstance(timing, dict):
        return None
    for key in keys:
        value = _activity_timestamp(timing.get(key))
        if value is not None:
            return value
    return None


def _tool_status(value: object) -> str:
    if value in ("streaming", "running"):
        return "streaming"
    if value == "completed":
        return "completed"
    if value in ("error", "failed"):
        return "error"
    if value in ("cancelled", "aborted"):
        return "cancelled"
    return "other"


def _tool_name(value: object) -> str:
    return value if isinstance(value, str) and value in _NATIVE_TOOL_NAMES else "other"


def _tool_observation(part: dict[str, object], message_id: object, assistant_time: dict[str, object] | None) -> dict[str, object] | None:
    if part.get("type") != "tool":
        return None
    state = part.get("state")
    if not isinstance(state, dict):
        return None
    status = _tool_status(state.get("status"))
    observation: dict[str, object] = {"name": _tool_name(part.get("name")), "status": status}
    safe_message = _safe_activity_id(message_id)
    if safe_message is not None:
        observation["messageID"] = safe_message
    safe_tool = _safe_activity_id(part.get("id"))
    if safe_tool is not None:
        observation["toolID"] = safe_tool
    started = _tool_timestamp(state, ("started", "start", "ran", "created"))
    completed = _tool_timestamp(state, ("completed", "end", "ended"))
    if started is None and status == "streaming" and isinstance(assistant_time, dict):
        started = _activity_timestamp(assistant_time.get("created"))
    if started is not None:
        observation["startedAt"] = started
    if completed is not None:
        observation["completedAt"] = completed
    metadata = state.get("metadata")
    metadata = metadata if isinstance(metadata, dict) else {}
    exit_code = metadata.get("exit")
    if isinstance(exit_code, int) and not isinstance(exit_code, bool):
        observation["exitCode"] = exit_code
    if metadata.get("timeout") is True:
        observation["timedOut"] = True
    return observation


def _native_activity(assistant_rows: list[tuple[object, str]]) -> tuple[dict[str, object], int | None, int | None]:
    """Project bounded assistant activity without retaining native payloads."""
    activity: dict[str, object] = {"runningTools": []}
    latest_response: int | None = None
    latest_visible: int | None = None
    latest_completed: dict[str, object] | None = None
    newest_running: list[dict[str, object]] = []
    newest_assistant_seen = False
    for assistant_id, raw in assistant_rows:
        try:
            assistant = json.loads(raw)
        except (TypeError, json.JSONDecodeError):
            continue
        if not isinstance(assistant, dict):
            continue
        is_newest_assistant = not newest_assistant_seen
        newest_assistant_seen = True
        timing = assistant.get("time")
        timing = timing if isinstance(timing, dict) else None
        completed = _activity_timestamp(timing.get("completed")) if timing else None
        if completed is not None and latest_response is None and assistant.get("finish") not in ("error", "cancelled", "aborted") and not assistant.get("error"):
            latest_response = completed
        content = assistant.get("content")
        if not isinstance(content, list):
            continue
        if completed is not None and latest_visible is None and any(
            isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str) and part["text"].strip()
            for part in content
        ):
            latest_visible = completed
        running: list[dict[str, object]] = []
        for part in content:
            observation = _tool_observation(part, assistant_id, timing) if isinstance(part, dict) else None
            if observation is None:
                continue
            if observation["status"] == "streaming":
                running.append(observation)
            elif observation["status"] != "other":
                previous_completed = latest_completed.get("completedAt") if latest_completed else None
                current_completed = observation.get("completedAt")
                if latest_completed is None or (isinstance(current_completed, int) and (not isinstance(previous_completed, int) or current_completed > previous_completed)):
                    latest_completed = observation
        if is_newest_assistant:
            newest_running = running
    if latest_completed is not None:
        activity["lastCompletedTool"] = latest_completed
    activity["runningTools"] = sorted(newest_running, key=lambda tool: (str(tool.get("toolID", "")), str(tool.get("name", ""))))[:3]
    return activity, latest_response, latest_visible


def sessions(*, db_path: str | Path | None = None) -> list[dict[str, object]]:
    # Pinned V2 contract: claim() sets this historically named column; release()
    # clears it. Non-null means claimed execution, not proof of useful progress.
    with _connect(db_path) as connection:
        columns = {r[1] for r in connection.execute("pragma table_info(session_v2)")}
        extra = ",model" if "model" in columns else ",null"
        extra += ",metadata" if "metadata" in columns else ",null"
        rows = []
        for row in connection.execute("SELECT id,parent_id,agent,directory,time_suspended,time_created" + extra + " FROM session_v2"):
            item = {"id": row[0], "parentID": row[1], "agent": row[2], "directory": row[3], "active": row[4] is not None, "created": row[5]}
            try:
                model = json.loads(row[6] or "null")
                if isinstance(model, dict):
                    item["model"] = {k: model[k] for k in ("id", "providerID", "variant") if isinstance(model.get(k), str)}
                metadata = json.loads(row[7] or "{}")
                migration = metadata.get("harnessMigration", {})
                if migration.get("historical") is True and isinstance(migration.get("canonicalSessionID"), str):
                    item["canonicalSessionID"] = migration["canonicalSessionID"]
            except (ValueError, TypeError, AttributeError):
                pass
            latest = connection.execute("SELECT id FROM session_message WHERE session_id=? AND type='assistant' ORDER BY seq DESC LIMIT 1", (row[0],)).fetchone()
            if latest:
                # This binding is independent of usage validity: an in-flight
                # newest assistant still identifies the native compaction point.
                item["lastAssistantID"] = latest[0]
            if row[1] is None:
                if _native_timestamp(row[4]):
                    item["executionStartedAt"] = row[4]
            compact = connection.execute("SELECT id,json_extract(data,'$.status') FROM session_message WHERE session_id=? AND type='compaction' AND json_extract(data,'$.reason')='manual' ORDER BY seq DESC LIMIT 1", (row[0],)).fetchone()
            if compact and compact[1] in ('running', 'completed', 'failed'):
                item['lastCompaction'] = {'id': compact[0], 'status': compact[1]}
            # A later failed/running manual compaction does not erase the last
            # successful boundary.  Any completed compaction is a boundary.
            boundary = connection.execute("SELECT seq FROM session_message WHERE session_id=? AND type='compaction' AND json_extract(data,'$.status')='completed' ORDER BY seq DESC LIMIT 1", (row[0],)).fetchone()
            query = "SELECT id,data FROM session_message WHERE session_id=? AND type='assistant'"
            params: list[object] = [row[0]]
            if boundary:
                query += " AND seq>?"
                params.append(boundary[0])
            query += " ORDER BY seq DESC LIMIT 64"
            # Keep the existing lazy context scan: fetching/decoding 64 full
            # message payloads for every historical session exceeds the runtime
            # reader deadline on large installations. Activity uses only rows
            # already needed to reach the latest valid context observation.
            assistant_rows = []
            for assistant_id, assistant_data in connection.execute(query, params):
                assistant_rows.append((assistant_id, assistant_data))
                observation = _completed_context_observation(assistant_data, assistant_id)
                if observation is not None:
                    completed, context_tokens, context_model = observation
                    item["contextTokens"] = context_tokens
                    item["contextObservedAt"] = completed
                    item["contextMessageID"] = assistant_id
                    if context_model is not None:
                        item["contextModel"] = context_model
                    break
            activity, last_response, last_visible = _native_activity(assistant_rows)
            activity["scope"] = "latest_assistant_through_latest_valid_context"
            if last_response is not None:
                activity["lastModelResponseAt"] = last_response
            item["activity"] = activity
            if last_visible is not None:
                item["lastVisibleTextAt"] = last_visible
            rows.append(item)
        return rows


_NATIVE_RECOVERY_TEXT = "The previous response was interrupted. Continue from where you left off without repeating completed content."


def _native_timestamp(value):
    return isinstance(value, int) and not isinstance(value, bool) and 0 < value <= 9007199254740991


def _assistant_identity(item):
    model, agent = item.get("model"), item.get("agent")
    if not isinstance(agent, str) or not agent or not isinstance(model, dict):
        return None
    if any(not isinstance(model.get(key), str) or not model[key] for key in ("providerID", "id")):
        return None
    if "variant" in model and (not isinstance(model["variant"], str) or not model["variant"]):
        return None
    return agent, model["providerID"], model["id"], model.get("variant")


def _assistant_error_outcome(item):
    """Classify a terminal assistant error: native aborts are interruptions, not failures."""
    error = item.get("error")
    if isinstance(error, dict) and error.get("type") == "aborted":
        return "interrupted"
    if item.get("finish") in ("cancelled", "aborted") and not error:
        return "interrupted"
    return "failed"


def _native_recovery(item, message_id):
    """Require retained native RetryScheduled evidence, never error text alone."""
    error, retry = item.get("error"), item.get("retry")
    completed = (item.get("time") or {}).get("completed")
    if item.get("finish") != "error" or not isinstance(error, dict) or not isinstance(retry, dict):
        return None
    if error.get("type") not in ("provider.internal", "provider.transport") or retry.get("error") != error:
        return None
    status = error.get("status")
    # r26: a transport reset in the middle of a streamed response keeps the
    # HTTP 200 of the opened stream (13:41 EST Nov 20 ECONNRESET); native
    # retry evidence is still required below.
    transport_mid_stream = error.get("type") == "provider.transport" and status == 200
    if status is not None and not transport_mid_stream and (not isinstance(status, int) or isinstance(status, bool) or not 500 <= status < 600):
        return None
    attempt, at = retry.get("attempt"), retry.get("at")
    if not isinstance(attempt, int) or isinstance(attempt, bool) or not 2 <= attempt <= 1000000:
        return None
    if not _native_timestamp(completed) or not _native_timestamp(at) or at < completed or not _assistant_identity(item):
        return None
    return {"errorID":str(message_id), "type":error["type"], "attempt":attempt}


# Harness mid-run compactions (plugins/v2/mid-run-compaction.mjs) use IDs
# derived from the generation's completion marker. Only these exact manual
# compaction rows may appear inside a generation's terminal chain; any other
# compaction still invalidates the receipt. Keep equal to MAX_MID_RUN_SEQUENCE.
MID_RUN_COMPACTION_SEQUENCES = 10


def mid_run_compaction_ids(marker: str) -> set[str]:
    return {"msg_" + hashlib.sha256(f"{marker}\0mid-run-compaction\0{sequence}".encode()).hexdigest()[:32]
            for sequence in range(1, MID_RUN_COMPACTION_SEQUENCES + 1)}


def _harness_compaction(kind: str, ident: object, data: object, allowed: set[str], statuses: tuple[str, ...]) -> bool:
    if kind != "compaction" or str(ident) not in allowed:
        return False
    try:
        item = json.loads(data)
    except (TypeError, json.JSONDecodeError):
        return False
    return isinstance(item, dict) and item.get("reason") == "manual" and item.get("status") in statuses


_RESUME_TEXT = re.compile(r"^\s*(continue|resume|go on|keep going|proceed|please continue|continue where you left off)[\s.!]*$", re.I)


def completion_receipt(session_id: str, marker: str, prompt_hash: str, *, db_path: str | Path | None = None) -> dict[str, object] | None:
    """Return only a terminal chain bound to one exact dispatched prompt."""
    accepted = set(prompt_hash.split(","))
    with _connect(db_path) as connection:
        connection.execute("BEGIN")
        columns = {r[1] for r in connection.execute("pragma table_info(session_v2)")}
        if "idle_outcome" not in columns:
            return None
        # A queued prompt is not a finished generation, regardless of any older idle.
        pending = connection.execute("SELECT 1 FROM session_inbox WHERE session_id=? AND delivery!='delivered' LIMIT 1", (session_id,)).fetchone()
        if pending:
            return None
        candidates = []
        for ident, payload in connection.execute("SELECT id,payload FROM session_inbox WHERE session_id=?", (session_id,)):
            try: text = json.loads(payload).get("text")
            except (TypeError, json.JSONDecodeError): text = None
            if isinstance(text, str) and marker in text and hashlib.sha256(text.encode()).hexdigest() in accepted:
                candidates.append((str(ident), None))
        for ident, seq, data in connection.execute("SELECT id,seq,data FROM session_message WHERE session_id=? AND type='user' ORDER BY seq", (session_id,)):
            try: text = json.loads(data).get("text")
            except (TypeError, json.JSONDecodeError): text = None
            if isinstance(text, str) and marker in text and hashlib.sha256(text.encode()).hexdigest() in accepted:
                candidates.append((str(ident), int(seq)))
        ids = {item[0] for item in candidates}
        bound = [item for item in candidates if item[1] is not None]
        if len(ids) != 1 or len(bound) != 1:
            return None
        prompt_id, prompt_seq = bound[0]
        after = list(connection.execute("SELECT id,seq,type,data FROM session_message WHERE session_id=? AND seq>? ORDER BY seq", (session_id, prompt_seq)))
        assistant = None
        receipt = None
        recoveries, pending_recovery, recovered_identity = [], None, None
        # r26: an interrupted generation that the same child resumes (one
        # interrupted idle, then a plain user "continue" that is not another
        # dispatch) stays bound to its admitted prompt; only the final
        # stop+succeeded chain after the last resume is the receipt.
        aborted, awaiting_resume, resumes = False, False, []
        harness_compactions = mid_run_compaction_ids(marker)
        for ident, seq, kind, data in after:
            if awaiting_resume:
                if kind != "user" or len(resumes) >= 8: return None
                try: resume_text = json.loads(data).get("text")
                except (TypeError, json.JSONDecodeError, AttributeError): resume_text = None
                # Only a plain resume instruction continues the same assignment; any other
                # message is a different instruction and never binds to this prompt.
                if not isinstance(resume_text, str) or not _RESUME_TEXT.match(resume_text): return None
                resumes.append(str(ident)); awaiting_resume = False
                continue
            # A completed harness mid-run compaction runs at a step boundary
            # (possibly right after the final answer); it neither extends nor
            # supersedes the result.
            if receipt is None and pending_recovery is None and _harness_compaction(kind, ident, data, harness_compactions, ("completed",)):
                continue
            # The terminal answer must immediately precede one successful idle,
            # with no later message that could extend or supersede this result.
            if receipt is not None or (assistant is not None and kind != "idle"):
                return None
            if kind in ("user", "compaction", "model-switched", "agent-switched", "location-switched"):
                return None
            if pending_recovery is not None:
                # Continue emits this exact next projected row only after the
                # native retry decision retained on the failed assistant.
                if kind != "synthetic": return None
                try: recovery = json.loads(data)
                except (TypeError, json.JSONDecodeError): return None
                if not isinstance(recovery, dict) or recovery.get("text") != _NATIVE_RECOVERY_TEXT: return None
                recoveries.append({**pending_recovery, "recoveryID":str(ident)})
                pending_recovery = None
                continue
            if kind == "assistant":
                if receipt is not None or assistant is not None: return None
                try: item = json.loads(data)
                except (TypeError, json.JSONDecodeError): return None
                content = item.get("content")
                text = "".join(x.get("text", "") for x in content if isinstance(x, dict) and x.get("type") == "text") if isinstance(content, list) else ""
                finish=item.get("finish")
                completed=(item.get("time") or {}).get("completed")
                if not isinstance(completed, (int, float)) or isinstance(completed, bool) or not math.isfinite(completed) or completed <= 0:
                    return None
                if recovered_identity is not None and _assistant_identity(item) != recovered_identity:
                    return None
                if item.get("error") or finish in ("error", "cancelled", "aborted"):
                    pending_recovery = _native_recovery(item, ident)
                    if pending_recovery is None:
                        # A user/system abort: acceptable only if the next row
                        # is an interrupted idle that is later resumed.
                        if aborted: return None
                        aborted, assistant = True, None
                        continue
                    if len(recoveries) >= 8: return None
                    recovered_identity = _assistant_identity(item)
                    continue
                if finish == "stop":
                    if receipt is not None or not text.strip(): return None
                    assistant = (str(ident), int(seq))
                elif finish not in ("tool-calls", "tool_calls", None):
                    return None
            elif kind == "idle":
                try:
                    idle = json.loads(data)
                    outcome = idle.get("outcome")
                except (TypeError, json.JSONDecodeError): return None
                if outcome == "interrupted" and receipt is None:
                    aborted, assistant, recovered_identity, awaiting_resume = False, None, None, True
                    continue
                if aborted or assistant is None: return None
                if outcome != "succeeded": return None
                receipt = {"promptID": prompt_id, "assistantID": assistant[0], "assistantSeq": assistant[1], "idleID": str(ident), "idleSeq": int(seq)}
                timing = idle.get("time")
                completed_at = timing.get("created") if isinstance(timing, dict) else None
                if isinstance(completed_at, int) and not isinstance(completed_at, bool) and 0 < completed_at <= 9007199254740991:
                    receipt["completedAt"] = completed_at
                if recoveries:
                    receipt["recoveredProviderErrors"] = recoveries
                if resumes:
                    receipt["resumedAfterInterrupt"] = resumes
        return None if (pending_recovery is not None or awaiting_resume or aborted) else receipt


def _terminal_prompt(connection, session_id: str, marker: str, prompt_hash: str):
    accepted = {value for value in prompt_hash.split(",") if value}
    if not accepted:
        return None
    candidates = []
    try:
        inbox_rows = connection.execute("SELECT id,payload FROM session_inbox WHERE session_id=?", (session_id,))
        for ident, payload in inbox_rows:
            try:
                item = json.loads(payload)
                text = item.get("text") if isinstance(item, dict) else None
            except (TypeError, json.JSONDecodeError):
                text = None
            if isinstance(text, str) and marker in text and hashlib.sha256(text.encode()).hexdigest() in accepted:
                candidates.append((str(ident), None))
    except sqlite3.OperationalError:
        return None
    for ident, seq, data in connection.execute(
        "SELECT id,seq,data FROM session_message WHERE session_id=? AND type='user' ORDER BY seq", (session_id,)
    ):
        try:
            item = json.loads(data)
            text = item.get("text") if isinstance(item, dict) else None
        except (TypeError, json.JSONDecodeError):
            text = None
        if isinstance(text, str) and marker in text and hashlib.sha256(text.encode()).hexdigest() in accepted:
            candidates.append((str(ident), int(seq)))
    ids = {ident for ident, _ in candidates}
    bound = [candidate for candidate in candidates if candidate[1] is not None]
    if len(ids) != 1 or len(bound) != 1:
        return None
    return bound[0]


def terminal_receipt(session_id: str, marker: str, prompt_hash: str, *, db_path: str | Path | None = None) -> dict[str, object] | None:
    """Return a sanitized native terminal outcome for one exact prompt generation."""
    with _connect(db_path) as connection:
        connection.execute("BEGIN")
        columns = {row[1] for row in connection.execute("pragma table_info(session_v2)")}
        if "idle_outcome" not in columns or "time_suspended" not in columns:
            return None
        session_columns = ["time_suspended"]
        if "time_compacting" in columns:
            session_columns.append("time_compacting")
        row = connection.execute(
            "SELECT idle_outcome," + ",".join(session_columns) + " FROM session_v2 WHERE id=?", (session_id,)
        ).fetchone()
        if row is None or row[0] not in ("succeeded", "failed", "interrupted") or row[1] is not None or (len(row) > 2 and row[2] is not None):
            return None
        try:
            pending = connection.execute(
                "SELECT 1 FROM session_inbox WHERE session_id=? AND delivery!='delivered' LIMIT 1", (session_id,)
            ).fetchone()
        except sqlite3.OperationalError:
            return None
        if pending:
            return None
        prompt = _terminal_prompt(connection, session_id, marker, prompt_hash)
        if prompt is None:
            return None
        prompt_id, prompt_seq = prompt
        rows = connection.execute(
            "SELECT id,seq,type,data FROM session_message WHERE session_id=? AND seq>? ORDER BY seq",
            (session_id, prompt_seq),
        )
        assistant = None
        assistant_outcome = None
        terminal_assistant = False
        pending_recovery = None
        recoveries = 0
        recovered_identity = None
        terminal_idle = None
        terminal_idle_data = None
        harness_compactions = mid_run_compaction_ids(marker)
        for ident, seq, kind, data in rows:
            if terminal_idle is not None:
                return None
            # A failed harness compaction is part of a failed run's terminal chain.
            if pending_recovery is None and _harness_compaction(kind, ident, data, harness_compactions, ("completed", "failed")):
                continue
            if kind in ("user", "compaction", "model-switched", "agent-switched", "location-switched"):
                return None
            try:
                item = json.loads(data)
            except (TypeError, json.JSONDecodeError):
                return None
            if not isinstance(item, dict):
                return None
            if terminal_assistant and kind != "idle":
                return None
            if pending_recovery is not None:
                if kind != "synthetic":
                    return None
                if item.get("text") != _NATIVE_RECOVERY_TEXT:
                    return None
                pending_recovery = None
                continue
            if kind == "assistant":
                if assistant is not None:
                    return None
                if recovered_identity is not None and _assistant_identity(item) != recovered_identity:
                    return None
                finish = item.get("finish")
                timing = item.get("time")
                completed = timing.get("completed") if isinstance(timing, dict) else None
                if "error" in item and item["error"] is not None and not isinstance(item["error"], dict):
                    return None
                if item.get("error") or finish in ("error", "cancelled", "aborted"):
                    if not _native_timestamp(completed):
                        return None
                    if item.get("error") or finish == "error":
                        recovery = _native_recovery(item, ident)
                        if recovery is not None:
                            if recoveries >= 8:
                                return None
                            pending_recovery = recovery
                            recoveries += 1
                            recovered_identity = _assistant_identity(item)
                            assistant = None
                            assistant_outcome = None
                            continue
                        if "retry" in item:
                            return None
                    assistant = (str(ident), int(seq), completed)
                    assistant_outcome = _assistant_error_outcome(item)
                    terminal_assistant = True
                elif finish == "stop":
                    if not _native_timestamp(completed):
                        return None
                    content = item.get("content")
                    text = "".join(part.get("text", "") for part in content if isinstance(part, dict) and part.get("type") == "text") if isinstance(content, list) else ""
                    if not text.strip():
                        return None
                    assistant = (str(ident), int(seq), completed)
                    assistant_outcome = "succeeded"
                    terminal_assistant = True
                elif finish in ("tool-calls", "tool_calls", None):
                    continue
                else:
                    return None
            elif kind == "idle":
                outcome = item.get("outcome")
                if outcome not in ("succeeded", "failed", "interrupted"):
                    return None
                if outcome != row[0]:
                    return None
                if terminal_idle is not None:
                    return None
                if outcome == "succeeded" and (assistant is None or assistant_outcome != "succeeded"):
                    return None
                if assistant_outcome == "failed" and outcome != "failed":
                    return None
                if assistant_outcome == "interrupted" and outcome not in ("interrupted", "failed"):
                    return None
                terminal_idle = (str(ident), int(seq), outcome)
                terminal_idle_data = item
            else:
                # Other rows are only acceptable before the terminal idle and
                # carry no completion evidence themselves.
                continue
        if terminal_idle is None:
            return None
        outcome = terminal_idle[2]
        receipt = {"promptID": prompt_id, "idleID": terminal_idle[0], "idleSeq": terminal_idle[1], "outcome": outcome}
        if assistant is not None:
            receipt.update({"assistantID": assistant[0], "assistantSeq": assistant[1]})
        timing = terminal_idle_data.get("time") if isinstance(terminal_idle_data, dict) else None
        completed_at = timing.get("created") if isinstance(timing, dict) else None
        if _native_timestamp(completed_at):
            receipt["completedAt"] = completed_at
        return receipt


def _subagent_notice(item: object, child_id: str) -> dict[str, object] | None:
    """Return a bounded native/harness subagent-result notice for one child."""
    if not isinstance(item, dict):
        return None
    metadata = item.get("metadata")
    if not isinstance(metadata, dict) or metadata.get("source") != "subagent" or metadata.get("childID") != child_id:
        return None
    notice: dict[str, object] = {"harness": metadata.get("harness") == "result_delivery"}
    if isinstance(metadata.get("state"), str) and metadata["state"] in ("completed", "error", "cancelled", "running"):
        notice["state"] = metadata["state"]
    if isinstance(metadata.get("generation"), int) and not isinstance(metadata.get("generation"), bool):
        notice["generation"] = metadata["generation"]
    timing = item.get("time")
    created = timing.get("created") if isinstance(timing, dict) else None
    if _native_timestamp(created):
        notice["created"] = created
    return notice


def delivery_evidence(request: dict[str, object], *, db_path: str | Path | None = None) -> dict[str, object]:
    """Read-only evidence of whether one child's result reached its parent.

    Returns the child's exact terminal receipt (or None), the parent's tool
    part status for the handoff call, subagent-result notices for this child
    in the parent's transcript or pending inbox, and the parent's idle state.
    Never returns report text, tool input or tool output.
    """
    child_id, parent_id = request.get("childID"), request.get("parentID")
    marker, prompt_hash = request.get("marker"), request.get("promptHash")
    message_id, call_id, since = request.get("messageID"), request.get("callID"), request.get("since")
    if not all(isinstance(value, str) and value for value in (child_id, parent_id, marker, prompt_hash)):
        raise ValueError("delivery evidence requires childID, parentID, marker and promptHash")
    since = since if _native_timestamp(since) else 0
    result: dict[str, object] = {"terminal": terminal_receipt(child_id, marker, prompt_hash, db_path=db_path), "tool": None, "notices": []}
    with _connect(db_path) as connection:
        columns = {row[1] for row in connection.execute("pragma table_info(session_v2)")}
        if "time_suspended" in columns:
            idle = ",idle_outcome" if "idle_outcome" in columns else ",null"
            row = connection.execute("SELECT time_suspended" + idle + " FROM session_v2 WHERE id=?", (parent_id,)).fetchone()
            if row is not None:
                result["parentActive"] = row[0] is not None
                if row[1] in ("succeeded", "failed", "interrupted"):
                    result["parentIdleOutcome"] = row[1]
        if isinstance(message_id, str) and message_id and isinstance(call_id, str) and call_id:
            row = connection.execute(
                "SELECT data FROM session_message WHERE session_id=? AND id=? AND type='assistant'", (parent_id, message_id)
            ).fetchone()
            if row is not None:
                try:
                    content = json.loads(row[0]).get("content")
                except (TypeError, json.JSONDecodeError, AttributeError):
                    content = None
                for part in content if isinstance(content, list) else []:
                    if isinstance(part, dict) and part.get("type") == "tool" and part.get("id") == call_id:
                        state = part.get("state") if isinstance(part.get("state"), dict) else {}
                        tool: dict[str, object] = {"status": _tool_status(state.get("status"))}
                        error = state.get("error")
                        if isinstance(error, dict) and isinstance(error.get("type"), str) and _SAFE_ID.fullmatch(error["type"]):
                            tool["errorType"] = error["type"]
                        result["tool"] = tool
                        break
        notices = []
        for kind, query in (
            ("message", "SELECT id,data,null FROM session_message WHERE session_id=? AND type='synthetic'"),
            ("inbox", "SELECT id,payload,time_created FROM session_inbox WHERE session_id=? AND type='synthetic'"),
        ):
            try:
                rows = list(connection.execute(query, (parent_id,)))
            except sqlite3.OperationalError:
                continue
            for ident, raw, created in rows:
                try:
                    item = json.loads(raw)
                except (TypeError, json.JSONDecodeError):
                    continue
                notice = _subagent_notice(item, child_id)
                if notice is None:
                    continue
                if "created" not in notice and _native_timestamp(created):
                    notice["created"] = created
                if notice.get("created", 0) < since:
                    continue
                notice["id"] = _safe_activity_id(ident)
                notice["where"] = kind
                notices.append(notice)
        result["notices"] = notices[:16]
    return result


FINAL_TEXT_LIMIT = 64000


def final_text(session_id: str, assistant_id: str, *, db_path: str | Path | None = None, limit: int = FINAL_TEXT_LIMIT) -> dict[str, object] | None:
    """Return the bounded visible text of one exact completed child answer.

    Callers first bind ``assistant_id`` through ``completion_receipt``; this
    only reads that row and never returns reasoning, tool input or tool output.
    """
    with _connect(db_path) as connection:
        row = connection.execute(
            "SELECT data FROM session_message WHERE session_id=? AND id=? AND type='assistant'",
            (session_id, assistant_id),
        ).fetchone()
    if row is None:
        return None
    try:
        item = json.loads(row[0])
    except (TypeError, json.JSONDecodeError):
        return None
    content = item.get("content") if isinstance(item, dict) else None
    if not isinstance(content, list) or item.get("finish") != "stop":
        return None
    text = "".join(x.get("text", "") for x in content if isinstance(x, dict) and x.get("type") == "text" and isinstance(x.get("text"), str))
    return {"assistantID": assistant_id, "text": text[:limit], "truncated": len(text) > limit, "length": len(text)}


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) == 2 and args[0] == "--intent-sources":
        print(json.dumps(intent_sources(args[1])))
        return 0
    if len(args) == 2 and args[0] == "--user-priority":
        print(json.dumps(user_priority(args[1])))
        return 0
    if len(args) == 4 and args[0] == "--completion-receipt":
        print(json.dumps(completion_receipt(args[1], args[2], args[3])))
        return 0
    if len(args) == 4 and args[0] == "--terminal-receipt":
        print(json.dumps(terminal_receipt(args[1], args[2], args[3])))
        return 0
    if len(args) == 2 and args[0] == "--delivery-evidence":
        print(json.dumps(delivery_evidence(json.loads(args[1]))))
        return 0
    if len(args) == 3 and args[0] == "--final-text":
        print(json.dumps(final_text(args[1], args[2])))
        return 0
    print(json.dumps(sessions()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
