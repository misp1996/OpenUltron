"""Sign in to ChatGPT and use an eligible ChatGPT plan from local Ultron.

This is the public Responses API token-sharing flow for open-source clients.
It does not use a platform API key and it does not expose ChatGPT conversations.
OAuth credentials are stored in the user's operating-system credential store.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import queue
import secrets
import threading
import time
import uuid
import webbrowser
from collections.abc import Callable, Iterator, Sequence
from typing import Any
from urllib.parse import urlencode

import httpx

from ultron.core.registry import EngineRegistry
from ultron.core.types import Message
from ultron.engine._stubs import InferenceEngine

logger = logging.getLogger(__name__)

ISSUER = "https://auth.openai.com"
AUTHORIZE_URL = f"{ISSUER}/api/accounts/authorize"
TOKEN_URL = f"{ISSUER}/api/accounts/oauth/token"
JWKS_URL = f"{ISSUER}/.well-known/jwks.json"
RESPONSES_URL = "https://api.openai.com/v1/responses"
MODELS_URL = "https://api.openai.com/v1/models"
RESOURCE = "https://api.openai.com/v1"
SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
SERVICE = "OpenUltron ChatGPT Plan"
ACCOUNT = "primary"
PLACEHOLDER_MODEL = "chatgpt-plan"

_LOCK = threading.RLock()
_PENDING: dict[str, dict[str, str]] = {}
_MODEL_CACHE: tuple[float, list[str]] = (0.0, [])
_REQUIRED_SCOPES = {"chatgpt.tokens.use.direct", "resource.invoke"}


def _keyring():
    try:
        import keyring
    except ImportError as exc:
        raise RuntimeError(
            "ChatGPT plan sign-in needs the desktop OS credential-store package. "
            "Run uv sync --extra desktop."
        ) from exc
    return keyring


def _read_record() -> dict[str, Any] | None:
    raw = _keyring().get_password(SERVICE, ACCOUNT)
    if not raw:
        return None
    try:
        value = json.loads(raw)
    except (TypeError, json.JSONDecodeError):
        logger.warning("Stored ChatGPT plan credentials were unreadable")
        return None
    return value if isinstance(value, dict) else None


def _write_record(value: dict[str, Any]) -> None:
    _keyring().set_password(SERVICE, ACCOUNT, json.dumps(value, separators=(",", ":")))


def status() -> dict[str, Any]:
    """Return connection state without returning any OAuth credential."""
    try:
        record = _read_record()
    except Exception as exc:
        return {"connected": False, "plan_usage": False, "error": type(exc).__name__}
    if not record:
        return {"connected": False, "plan_usage": False}
    scopes = set(record.get("scopes") or [])
    enabled = _REQUIRED_SCOPES.issubset(scopes) and bool(record.get("refresh_token"))
    return {
        "connected": bool(record.get("client_id")),
        "plan_usage": enabled,
        "email": str(record.get("email") or ""),
    }


def disconnect() -> None:
    """Remove the saved ChatGPT-plan credentials from the OS credential store."""
    keyring = _keyring()
    try:
        keyring.delete_password(SERVICE, ACCOUNT)
    except keyring.errors.PasswordDeleteError:
        pass
    with _LOCK:
        global _MODEL_CACHE
        _MODEL_CACHE = (0.0, [])


def _host_id() -> str:
    from ultron.core.paths import get_config_dir

    path = get_config_dir() / "chatgpt-host-id"
    try:
        existing = path.read_text(encoding="utf-8").strip()
        if existing.startswith("urn:uuid:"):
            return existing
    except OSError:
        pass
    value = f"urn:uuid:{uuid.uuid4()}"
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(value, encoding="utf-8")
    temporary.replace(path)
    return value


def start_sign_in(port: int) -> dict[str, str]:
    """Open the system browser to authorize ChatGPT-plan usage."""
    redirect_uri = f"http://127.0.0.1:{port}/auth/callback"
    state = secrets.token_urlsafe(32)
    nonce = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    previous = _read_record()
    client_id = str((previous or {}).get("client_id") or "dynamic_agent_client")
    params = {
        "client_id": client_id,
        "response_type": "code",
        "redirect_uri": redirect_uri,
        "scope": SCOPES,
        "resource": RESOURCE,
        "state": state,
        "nonce": nonce,
        "code_challenge_method": "S256",
        "code_challenge": challenge,
        "ext_agent_host_id": _host_id(),
    }
    if client_id == "dynamic_agent_client":
        params["agent_name_hint"] = "Ultron"
    elif previous and previous.get("id_token"):
        params["id_token_hint"] = str(previous["id_token"])
        if previous.get("email"):
            params["login_hint"] = str(previous["email"])
    with _LOCK:
        _PENDING[state] = {
            "nonce": nonce,
            "verifier": verifier,
            "redirect_uri": redirect_uri,
            "client_id": client_id,
        }
    auth_url = f"{AUTHORIZE_URL}?{urlencode(params)}"
    if not webbrowser.open(auth_url):
        raise RuntimeError("Ultron could not open the sign-in page in your browser.")
    return {"started": "true"}


def finish_sign_in(query: dict[str, str]) -> str:
    """Validate the loopback callback, exchange its code, and save the connection."""
    state = query.get("state", "")
    with _LOCK:
        pending = _PENDING.pop(state, None)
    if not pending or not state:
        raise ValueError("The sign-in request expired or did not match. Start again from Ultron.")
    if query.get("error"):
        raise PermissionError("ChatGPT sign-in was cancelled or not authorized.")
    code = query.get("code", "")
    client_id = query.get("client_id", "") or pending["client_id"]
    if not code or not client_id or (pending["client_id"] != "dynamic_agent_client" and client_id != pending["client_id"]):
        raise ValueError("ChatGPT did not return a valid sign-in code. Start again from Ultron.")
    if pending["client_id"] == "dynamic_agent_client" and client_id == "dynamic_agent_client":
        raise ValueError("ChatGPT did not return the registered app ID. Start sign-in again from Ultron.")

    response = httpx.post(
        TOKEN_URL,
        data={
            "grant_type": "authorization_code",
            "client_id": client_id,
            "code": code,
            "code_verifier": pending["verifier"],
            "redirect_uri": pending["redirect_uri"],
            "resource": RESOURCE,
        },
        timeout=20,
    )
    if not response.is_success:
        raise RuntimeError("ChatGPT sign-in could not be completed. Start sign-in again from Ultron.")
    token = response.json()
    scopes = set(str(token.get("scope") or "").split())
    if not _REQUIRED_SCOPES.issubset(scopes):
        raise PermissionError("Please allow ChatGPT plan usage in the sign-in screen, then try again.")
    identity = _verify_id_token(str(token.get("id_token") or ""), client_id, pending["nonce"])
    record = {
        "client_id": client_id,
        "email": identity.get("email", ""),
        "subject": identity["sub"],
        "id_token": token["id_token"],
        "access_token": token["access_token"],
        "refresh_token": token["refresh_token"],
        "expires_at": time.time() + int(token.get("expires_in", 3600)),
        "scopes": sorted(scopes),
    }
    with _LOCK:
        previous = _read_record()
        if previous and previous.get("client_id") == client_id and previous.get("subject") != record["subject"]:
            raise PermissionError("That sign-in belongs to a different ChatGPT account. Sign in again with the linked account.")
        _write_record(record)
        global _MODEL_CACHE
        _MODEL_CACHE = (0.0, [])
    return "ChatGPT plan connected. You can close this tab and return to Ultron."


def _verify_id_token(token: str, client_id: str, nonce: str) -> dict[str, Any]:
    if not token:
        raise PermissionError("ChatGPT did not return a verified account identity.")
    try:
        import jwt

        signing_key = jwt.PyJWKClient(JWKS_URL, timeout=10).get_signing_key_from_jwt(token)
        claims = jwt.decode(
            token,
            signing_key.key,
            algorithms=["RS256"],
            audience=client_id,
            issuer=ISSUER,
            options={"require": ["exp", "iat", "aud", "iss", "sub", "nonce"]},
        )
    except ImportError as exc:
        raise RuntimeError("ChatGPT sign-in verification needs PyJWT. Run uv sync --extra desktop.") from exc
    except Exception as exc:
        raise PermissionError("ChatGPT account verification failed. Please sign in again.") from exc
    if claims.get("nonce") != nonce or not claims.get("sub"):
        raise PermissionError("ChatGPT account verification failed. Please sign in again.")
    return claims


def _fresh_token() -> str:
    with _LOCK:
        record = _read_record()
        if not record or not status().get("plan_usage"):
            raise PermissionError("Connect your ChatGPT plan in Ultron Settings first.")
        if record.get("access_token") and float(record.get("expires_at", 0)) > time.time() + 90:
            return str(record["access_token"])
        response = httpx.post(
            TOKEN_URL,
            data={
                "grant_type": "refresh_token",
                "client_id": record["client_id"],
                "refresh_token": record["refresh_token"],
                "resource": RESOURCE,
            },
            timeout=20,
        )
        if not response.is_success:
            raise PermissionError("Your ChatGPT connection expired. Reconnect it in Ultron Settings.")
        refreshed = response.json()
        record["access_token"] = refreshed["access_token"]
        record["refresh_token"] = refreshed.get("refresh_token") or record["refresh_token"]
        record["expires_at"] = time.time() + int(refreshed.get("expires_in", 3600))
        if refreshed.get("scope"):
            record["scopes"] = sorted(set(str(refreshed["scope"]).split()))
        _write_record(record)
        return str(record["access_token"])


def list_models() -> list[str]:
    """List account-available model slugs, with a startup placeholder pre-login."""
    global _MODEL_CACHE
    with _LOCK:
        if time.time() - _MODEL_CACHE[0] < 300 and _MODEL_CACHE[1]:
            return list(_MODEL_CACHE[1])
    try:
        response = httpx.get(MODELS_URL, headers={"Authorization": f"Bearer {_fresh_token()}"}, timeout=15)
        response.raise_for_status()
        payload = response.json()
        models = [
            str(item["slug"])
            for item in payload.get("models", [])
            if isinstance(item, dict) and item.get("slug") and item.get("visibility") == "list"
        ]
        if models:
            with _LOCK:
                _MODEL_CACHE = (time.time(), models)
            return models
    except Exception as exc:
        logger.debug("ChatGPT plan model discovery unavailable: %s", type(exc).__name__)
    return [PLACEHOLDER_MODEL]


def _responses_input(messages: Sequence[Message | dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for msg in messages:
        if isinstance(msg, dict):
            role = str(msg.get("role") or "user")
            content = msg.get("content", "")
        else:
            role = str(getattr(msg, "role", "user"))
            content = getattr(msg, "content", "")
        if role not in {"system", "developer", "user", "assistant"}:
            continue
        if isinstance(content, str):
            out.append({"role": role, "content": content})
            continue
        if isinstance(content, list):
            parts: list[dict[str, Any]] = []
            for part in content:
                if not isinstance(part, dict):
                    continue
                if part.get("type") in {"text", "input_text", "output_text"}:
                    parts.append({"type": "input_text", "text": str(part.get("text") or "")})
                image = (part.get("image_url") or {}).get("url") if isinstance(part.get("image_url"), dict) else part.get("image_url")
                if part.get("type") in {"image_url", "input_image"} and isinstance(image, str):
                    parts.append({"type": "input_image", "image_url": image})
            if parts:
                out.append({"role": role, "content": parts})
    return out


def _responses_tools(tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
    converted: list[dict[str, Any]] = []
    for item in tools:
        fn = item.get("function") or {}
        if not fn.get("name"):
            continue
        converted.append(
            {
                "type": "function",
                "name": fn["name"],
                "description": str(fn.get("description") or "")[:4000],
                "parameters": fn.get("parameters") or {"type": "object"},
                "strict": False,
            }
        )
    return converted


def stream(
    messages: Sequence[Message | dict[str, Any]],
    tools: list[dict[str, Any]] | None = None,
    call_tool: Callable[[str, dict[str, Any]], str] | None = None,
    *,
    model: str | None = None,
    max_output_tokens: int = 2048,
) -> Iterator[str]:
    """Stream a Responses API turn and serve Ultron tools locally."""
    token = _fresh_token()
    selected = model or list_models()[0]
    inputs = _responses_input(messages)
    tool_specs = _responses_tools(tools or [])
    for _turn in range(10):
        body: dict[str, Any] = {
            "model": selected,
            "input": inputs,
            "max_output_tokens": max_output_tokens,
            "store": False,
            "stream": True,
        }
        if tool_specs:
            body["tools"] = tool_specs
            body["tool_choice"] = "auto"
        completed: dict[str, Any] | None = None
        for attempt in range(2):
            with httpx.stream(
                "POST",
                RESPONSES_URL,
                headers={"Authorization": f"Bearer {token}"},
                json=body,
                timeout=120,
            ) as response:
                if response.status_code == 401 and attempt == 0:
                    token = _fresh_token()
                    continue
                if not response.is_success:
                    try:
                        payload = response.json().get("error", {})
                        detail = str(payload.get("message") or payload.get("code") or response.status_code)
                    except Exception:
                        detail = str(response.status_code)
                    raise RuntimeError(f"ChatGPT plan request failed ({detail}).")
                for line in response.iter_lines():
                    if not line or not line.startswith("data:"):
                        continue
                    raw = line[5:].strip()
                    if raw == "[DONE]":
                        continue
                    try:
                        event = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    kind = event.get("type")
                    if kind == "response.output_text.delta":
                        delta = event.get("delta")
                        if isinstance(delta, str) and delta:
                            yield delta
                    elif kind == "response.completed":
                        completed = event.get("response") or {}
                    elif kind in {"response.failed", "response.incomplete", "error"}:
                        detail = (event.get("response") or {}).get("error") or event.get("error") or {}
                        code = detail.get("code") if isinstance(detail, dict) else None
                        raise RuntimeError(f"ChatGPT plan request did not complete ({code or kind}).")
                break
        if completed is None:
            raise RuntimeError("ChatGPT plan stream ended before response.completed.")
        calls = [item for item in completed.get("output", []) if item.get("type") == "function_call"]
        if not calls:
            return
        if call_tool is None:
            raise RuntimeError("ChatGPT requested a tool, but this request has no Ultron tool handler.")
        inputs.extend(completed.get("output", []))
        for call in calls:
            try:
                arguments = json.loads(call.get("arguments") or "{}")
            except json.JSONDecodeError:
                arguments = {}
            result = call_tool(str(call.get("name") or ""), arguments if isinstance(arguments, dict) else {})
            inputs.append(
                {
                    "type": "function_call_output",
                    "call_id": call.get("call_id"),
                    "output": str(result),
                }
            )
    raise RuntimeError("ChatGPT used too many tool rounds in one request.")


def complete(messages: Sequence[Message | dict[str, Any]], *, model: str | None = None, max_output_tokens: int = 2048) -> str:
    return "".join(stream(messages, model=model, max_output_tokens=max_output_tokens))


@EngineRegistry.register("chatgpt_plan")
class ChatGPTPlanEngine(InferenceEngine):
    """Framework adapter; health is local so Ultron can start before sign-in."""

    engine_id = "chatgpt_plan"
    is_cloud = True

    def generate(
        self,
        messages: Sequence[Message],
        *,
        model: str,
        temperature: float = 0.7,
        max_tokens: int = 1024,
        **kwargs: Any,
    ) -> dict[str, Any]:
        text = complete(messages, model=list_models()[0], max_output_tokens=max_tokens)
        return {"content": text, "usage": {}}

    async def stream(
        self,
        messages: Sequence[Message],
        *,
        model: str,
        temperature: float = 0.7,
        max_tokens: int = 1024,
        **kwargs: Any,
    ):
        chunks: queue.Queue[tuple[str, Any]] = queue.Queue()

        def produce() -> None:
            try:
                for piece in globals()["stream"](messages, model=list_models()[0], max_output_tokens=max_tokens):
                    chunks.put(("text", piece))
            except Exception as exc:
                chunks.put(("error", exc))
            finally:
                chunks.put(("end", None))

        task = asyncio.create_task(asyncio.to_thread(produce))
        while True:
            kind, value = await asyncio.to_thread(chunks.get)
            if kind == "text":
                yield value
            elif kind == "error":
                raise value
            else:
                break
        await task

    def list_models(self) -> list[str]:
        return list_models()

    def health(self) -> bool:
        return True

    def can_serve(self, model: str) -> bool:
        return True

