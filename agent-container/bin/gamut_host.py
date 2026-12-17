"""Calls from the helpers in /opt/gamut/bin to the app that runs this agent.

The names people give sessions in the Gamut UI are kept by the app, not in the
workspace, so the helpers ask the app for them, and ask it to rename or delete
a session. The decision model's key is the app's too, so the decide helper asks
the app for its answers. The container already holds what that takes: the
app's address and this agent's own token, which lets it act on this agent's
sessions and no other's.
"""

import json
import os
import urllib.error
import urllib.parse
import urllib.request


class HostError(Exception):
    """The app refused the request or could not be reached; the message says which."""


def host_configured():
    return bool(os.environ.get("SUPERAGENT_HOST_API_URL") and os.environ.get("PROXY_TOKEN"))


def _request(method, path, body=None, timeout=10):
    if not host_configured():
        raise HostError("This container has no connection to the app "
                        "(SUPERAGENT_HOST_API_URL and PROXY_TOKEN are not set).")
    request = urllib.request.Request(
        os.environ["SUPERAGENT_HOST_API_URL"].rstrip("/") + path,
        method=method,
        data=None if body is None else json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {os.environ['PROXY_TOKEN']}",
            "Content-Type": "application/json",
        },
    )
    # Straight to the app: a proxy configured for the agent's own web traffic
    # is not the way to the machine next door.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=timeout) as response:
            raw = response.read()
    except urllib.error.HTTPError as error:
        try:
            message = json.loads(error.read()).get("error")
        except (ValueError, AttributeError):
            message = None
        raise HostError(f"{message or 'The app refused the request'} (HTTP {error.code})") from None
    except (urllib.error.URLError, OSError) as error:
        raise HostError(f"The app could not be reached: {getattr(error, 'reason', error)}") from None
    try:
        return json.loads(raw) if raw else None
    except ValueError:
        raise HostError("The app answered with something that is not JSON") from None


def _session_path(session_id):
    return "/x-agent/sessions/" + urllib.parse.quote(session_id, safe="")


def session_history(timeout=5):
    """Resolve eligible files before opening any transcript, including for grep."""
    # Only standalone fixtures have neither setting. A partial configuration
    # or an unreachable app cannot establish which files belong to threads.
    if "SUPERAGENT_HOST_API_URL" not in os.environ and "PROXY_TOKEN" not in os.environ:
        return {}, None
    try:
        history = _request("GET", "/x-agent/sessions", timeout=timeout)
    except HostError as error:
        raise SystemExit(f"Could not check session history: {error}") from None
    ids = history.get("sessionIds") if isinstance(history, dict) else None
    if not isinstance(ids, list) or not all(isinstance(value, str) for value in ids):
        raise SystemExit("Could not check session history: missing or invalid session IDs")
    names = history.get("names")
    return (names if isinstance(names, dict) else {}), {f"{value}.jsonl" for value in ids}


def rename_session(session_id, name):
    return _request("PATCH", _session_path(session_id), {"name": name})


def delete_session(session_id):
    _request("DELETE", _session_path(session_id))


def decide(request, timeout=45):
    """The app's answers to a decision request ({"state", "questions"}): {"source", "answers"}.

    The timeout covers the decision model and, when it fails, the summarizer model.
    """
    return _request("POST", "/x-agent/decide", request, timeout=timeout)


def side_chat_reference(session_id, message_uuid, before=None):
    path = _session_path(session_id) + "/side-chat-references/" + urllib.parse.quote(message_uuid, safe="")
    if before:
        path += "?" + urllib.parse.urlencode({"before": before})
    return _request("GET", path)
