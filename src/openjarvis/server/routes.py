"""Route handlers for the OpenAI-compatible API server."""

from __future__ import annotations

import logging
import time
import uuid
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from openjarvis.core.types import Message, Role
from openjarvis.server.models import (
    ChatCompletionChunk,
    ChatCompletionRequest,
    ChatCompletionResponse,
    Choice,
    ChoiceMessage,
    ComplexityInfo,
    DeltaMessage,
    ModelListResponse,
    ModelObject,
    StreamChoice,
    UsageInfo,
)

logger = logging.getLogger(__name__)

router = APIRouter()

# ---------------------------------------------------------------------------
# System prompt assembly — loads persona + user profile from disk
# ---------------------------------------------------------------------------

def _build_system_prompt(config=None) -> str:
    """Assemble a system prompt from the JARVIS persona and user profile.

    Reads ~/.openjarvis/USER.md (user profile) and the bundled persona
    file. Results are dynamic and re-read on every request to ensure
    changes are reflected immediately.
    """
    from pathlib import Path

    sections: list[str] = []

    # 1. Persona / soul — try user-level SOUL.md first, then bundled persona
    soul_path = Path.home() / ".openjarvis" / "SOUL.md"
    if soul_path.exists():
        sections.append(soul_path.read_text().strip())
    else:
        # Fall back to bundled JARVIS persona
        bundled = Path(__file__).resolve().parent.parent.parent.parent / (
            "configs/openjarvis/prompts/personas/jarvis.md"
        )
        if bundled.exists():
            sections.append(bundled.read_text().strip())

    # 2. User profile
    user_path = Path.home() / ".openjarvis" / "USER.md"
    if config is not None:
        custom = getattr(
            getattr(config, "memory_files", None), "user_path", ""
        )
        if custom:
            candidate = Path(custom).expanduser()
            if candidate.exists():
                user_path = candidate
    if user_path.exists():
        user_content = user_path.read_text().strip()
        if user_content:
            sections.append(
                "## User Profile\n\n" + user_content
            )

    # 3. Agent memory (optional)
    memory_path = Path.home() / ".openjarvis" / "MEMORY.md"
    if memory_path.exists():
        mem = memory_path.read_text().strip()
        if mem:
            sections.append("## Agent Memory\n\n" + mem)

    return "\n\n".join(sections)


def _apply_history_window(request_body, config, engine) -> None:
    """Replace ``request_body.messages`` with its windowed version."""
    from openjarvis.server.history import engine_summarizer, window_history
    from openjarvis.server.models import ChatMessage

    try:
        messages = _to_messages(request_body.messages)
        fast_model = config.intelligence.fast_model
        summarize = engine_summarizer(engine, fast_model) if fast_model else None
        windowed = window_history(
            messages, keep=config.agent.history_window, summarize=summarize
        )
    except Exception:
        logger.debug("History window failed", exc_info=True)
        return
    if windowed == messages:
        return
    logger.info(
        "History window: %d → %d messages", len(messages), len(windowed)
    )
    request_body.messages = [
        ChatMessage(
            role=m.role.value,
            content=m.content,
            name=m.name,
            tool_call_id=m.tool_call_id,
        )
        for m in windowed
    ]


def _to_messages(chat_messages) -> list[Message]:
    """Convert Pydantic ChatMessage objects to core Message objects."""
    messages = []
    for m in chat_messages:
        role = Role(m.role) if m.role in {r.value for r in Role} else Role.USER
        messages.append(
            Message(
                role=role,
                content=m.content or "",
                name=m.name,
                tool_call_id=m.tool_call_id,
            )
        )
    return messages


@router.post("/v1/chat/completions")
async def chat_completions(request_body: ChatCompletionRequest, request: Request):
    """Handle chat completion requests (streaming and non-streaming)."""
    engine = request.app.state.engine
    agent = getattr(request.app.state, "agent", None)
    model = request_body.model

    config = getattr(request.app.state, "config", None)
    bus = getattr(request.app.state, "bus", None)

    # ── History window: recent turns verbatim, older ones summarised ──
    if config is not None and config.agent.history_window > 0:
        _apply_history_window(request_body, config, engine)

    # Route through the agent whenever the server-side agent has its own
    # tools (so e.g. knowledge_search runs even though the client doesn't
    # pass tools in the request body).
    agent_has_tools = agent is not None and bool(getattr(agent, "_tools", None))
    if request_body.stream:
        uses_agent = (
            agent is not None
            and bus is not None
            and (bool(request_body.tools) or agent_has_tools)
        )
    else:
        uses_agent = agent is not None

    # ── Inject system prompt (persona + user profile) ──────────────
    # Only add when no system message is present — callers that already
    # provide their own system prompt are not overridden.  Agents that
    # assemble the persona themselves would otherwise receive it twice.
    has_system = any(m.role == "system" for m in request_body.messages)
    skip_persona = uses_agent and getattr(agent, "builds_own_persona", False)
    if not has_system and not skip_persona:
        system_text = _build_system_prompt(config)
        if request_body.spoken_reply:
            from openjarvis.prompt.spoken import SPOKEN_REPLY_PROMPT

            system_text = f"{system_text}\n\n{SPOKEN_REPLY_PROMPT}".strip()
        if system_text:
            from openjarvis.server.models import ChatMessage as _CM

            request_body.messages.insert(
                0, _CM(role="system", content=system_text)
            )

    # Inject memory context into messages before dispatching
    memory_backend = getattr(request.app.state, "memory_backend", None)
    if (
        config is not None
        and memory_backend is not None
        and config.agent.context_from_memory
        and request_body.messages
    ):
        try:
            from openjarvis.tools.storage.context import ContextConfig, inject_context

            # Extract query from the last user message
            query_text = ""
            for m in reversed(request_body.messages):
                if m.role == "user" and m.content:
                    query_text = m.content
                    break

            if query_text:
                messages = _to_messages(request_body.messages)
                ctx_cfg = ContextConfig(
                    top_k=config.memory.context_top_k,
                    min_score=config.memory.context_min_score,
                    max_context_tokens=config.memory.context_max_tokens,
                )
                enriched = inject_context(
                    query_text,
                    messages,
                    memory_backend,
                    config=ctx_cfg,
                )
                # Rebuild request messages from enriched Message objects
                if len(enriched) > len(messages):
                    from openjarvis.server.models import ChatMessage

                    new_msgs = []
                    for msg in enriched:
                        new_msgs.append(
                            ChatMessage(
                                role=msg.role.value,
                                content=msg.content,
                                name=msg.name,
                                tool_call_id=getattr(msg, "tool_call_id", None),
                            )
                        )
                    request_body.messages = new_msgs
        except Exception:
            logging.getLogger("openjarvis.server").debug(
                "Memory context injection failed",
                exc_info=True,
            )

    # Run complexity analysis on the last user message
    complexity_info = None
    query_text_for_complexity = ""
    for m in reversed(request_body.messages):
        if m.role == "user" and m.content:
            query_text_for_complexity = m.content
            break
    if query_text_for_complexity:
        try:
            from openjarvis.learning.routing.complexity import (
                adjust_tokens_for_model,
                score_complexity,
            )

            cr = score_complexity(query_text_for_complexity)
            suggested = adjust_tokens_for_model(
                cr.suggested_max_tokens,
                model,
            )
            complexity_info = ComplexityInfo(
                score=cr.score,
                tier=cr.tier,
                suggested_max_tokens=suggested,
            )
            # Bump max_tokens when complexity suggests more than what
            # the client requested — never reduce below the request value.
            if suggested > request_body.max_tokens:
                request_body.max_tokens = suggested
        except Exception:
            logging.getLogger("openjarvis.server").debug(
                "Complexity analysis failed",
                exc_info=True,
            )

    # ── Tiered routing: fast model by default, strong model when needed ─
    escalation_model = ""
    if config is not None and query_text_for_complexity:
        from openjarvis.learning.routing.tiered import route_tier

        intel = config.intelligence
        decision = route_tier(
            query_text_for_complexity,
            model,
            fast_model=intel.fast_model,
            strong_model=intel.strong_model or intel.default_model,
        )
        if decision.model != model:
            logger.info(
                "Tiered routing: %s → %s (%s)", model, decision.model, decision.reason
            )
        model = decision.model
        if uses_agent:
            escalation_model = decision.escalation_model

    if request_body.stream:
        # The agent stream bridge runs agent.run() synchronously and
        # word-splits the result, which sacrifices true token-by-token
        # streaming — accepted tradeoff to keep tool calls working in the
        # desktop app.
        if uses_agent:
            return await _handle_agent_stream(
                agent, bus, model, request_body, escalation_model
            )
        return await _handle_stream(engine, model, request_body, complexity_info)

    # Non-streaming: use agent if available, otherwise direct engine call
    if uses_agent:
        return _handle_agent(
            agent, model, request_body, complexity_info, escalation_model
        )

    return _handle_direct(
        engine,
        model,
        request_body,
        bus=bus,
        complexity_info=complexity_info,
    )


def _handle_direct(
    engine,
    model: str,
    req: ChatCompletionRequest,
    bus=None,
    complexity_info=None,
) -> ChatCompletionResponse:
    """Direct engine call without agent."""
    messages = _to_messages(req.messages)
    kwargs: dict[str, Any] = {}
    if req.tools:
        kwargs["tools"] = req.tools
    if bus:
        from openjarvis.telemetry.wrapper import instrumented_generate

        result = instrumented_generate(
            engine,
            messages,
            model=model,
            bus=bus,
            temperature=req.temperature,
            max_tokens=req.max_tokens,
            **kwargs,
        )
    else:
        result = engine.generate(
            messages,
            model=model,
            temperature=req.temperature,
            max_tokens=req.max_tokens,
            **kwargs,
        )
    content = result.get("content", "")
    usage = result.get("usage", {})

    choice_msg = ChoiceMessage(role="assistant", content=content)
    # Include tool calls if present
    tool_calls = result.get("tool_calls")
    if tool_calls:
        choice_msg.tool_calls = [
            {
                "id": tc.get("id", ""),
                "type": "function",
                "function": {
                    "name": tc.get("name", ""),
                    "arguments": tc.get("arguments", "{}"),
                },
            }
            for tc in tool_calls
        ]

    return ChatCompletionResponse(
        model=model,
        choices=[
            Choice(
                message=choice_msg,
                finish_reason=result.get("finish_reason", "stop"),
            )
        ],
        usage=UsageInfo(
            prompt_tokens=usage.get("prompt_tokens", 0),
            completion_tokens=usage.get("completion_tokens", 0),
            total_tokens=usage.get("total_tokens", 0),
        ),
        complexity=complexity_info,
    )


def _handle_agent(
    agent,
    model: str,
    req: ChatCompletionRequest,
    complexity_info=None,
    escalation_model: str = "",
) -> ChatCompletionResponse:
    """Run through agent."""
    from openjarvis.agents._stubs import AgentContext

    # Build context from prior messages
    ctx = AgentContext()
    if req.spoken_reply:
        ctx.metadata["spoken_reply"] = True
    if len(req.messages) > 1:
        prior = _to_messages(req.messages[:-1])
        for m in prior:
            ctx.conversation.add(m)

    # Last message is the input
    input_text = req.messages[-1].content if req.messages else ""

    # Per-request copy: the shared agent is never mutated, so concurrent
    # requests cannot swap each other's model.
    agent = agent.for_request(model, escalation_model=escalation_model)
    result = agent.run(input_text, context=ctx)
    # The agent may have escalated or fallen back to another model mid-turn.
    answered_by = getattr(agent, "_model", "")
    if isinstance(answered_by, str) and answered_by:
        model = answered_by

    usage = UsageInfo(
        prompt_tokens=result.metadata.get("prompt_tokens", 0),
        completion_tokens=result.metadata.get("completion_tokens", 0),
        total_tokens=result.metadata.get("total_tokens", 0),
    )

    # Include audio metadata if the agent produced audio (e.g. morning digest)
    audio_meta = None
    audio_path = result.metadata.get("audio_path", "")
    if audio_path:
        from pathlib import Path

        from openjarvis.server.models import AudioMeta

        if Path(audio_path).exists():
            audio_meta = AudioMeta(url="/api/digest/audio")

    return ChatCompletionResponse(
        model=model,
        choices=[
            Choice(
                message=ChoiceMessage(
                    role="assistant",
                    content=result.content,
                    audio=audio_meta,
                ),
                finish_reason="stop",
            )
        ],
        usage=usage,
        complexity=complexity_info,
    )


async def _handle_agent_stream(agent, bus, model, req, escalation_model=""):
    """Stream agent response with EventBus events via SSE."""
    from openjarvis.server.stream_bridge import create_agent_stream

    return await create_agent_stream(
        agent, bus, model, req, escalation_model=escalation_model
    )


async def _handle_stream(
    engine,
    model: str,
    req: ChatCompletionRequest,
    complexity_info=None,
):
    """Stream response using SSE format."""
    from openjarvis.server.cloud_router import (
        is_cloud_model,
        stream_cloud,
        stream_local,
    )

    messages = _to_messages(req.messages)
    chunk_id = f"chatcmpl-{uuid.uuid4().hex[:12]}"

    # Route directly to the right backend — bypasses engine routing entirely
    # so broken MultiEngine state can never misdirect requests.
    use_cloud = is_cloud_model(model)

    async def generate():
        # Send role chunk first
        first_chunk = ChatCompletionChunk(
            id=chunk_id,
            model=model,
            choices=[
                StreamChoice(
                    delta=DeltaMessage(role="assistant"),
                )
            ],
        )
        yield f"data: {first_chunk.model_dump_json()}\n\n"

        try:
            # Cloud models → direct cloud API (reads keys from disk).
            # Local models → engine.stream() first so mock engines work in
            # tests.  Fall back to stream_local() only when the engine would
            # mis-route the request to a cloud backend (MultiEngine routing
            # confusion), which is detected by checking the routed engine's
            # is_cloud attribute.
            if use_cloud:
                token_iter = stream_cloud(
                    model, messages, req.temperature, req.max_tokens
                )
            else:
                # Use engine.stream() by default (preserves mock-engine
                # compatibility in tests).  Only fall back to stream_local()
                # when a real MultiEngine would mis-route the local model to a
                # cloud backend — detected via isinstance so mocks are not
                # accidentally matched.
                _use_local_fallback = False
                try:
                    from openjarvis.engine.multi import MultiEngine

                    _inner = getattr(engine, "_inner", engine)
                    if isinstance(_inner, MultiEngine):
                        _routed = _inner._engine_for(model)
                        if _routed is not None and getattr(_routed, "is_cloud", False):
                            _use_local_fallback = True
                except Exception:
                    pass
                if _use_local_fallback:
                    token_iter = stream_local(
                        model, messages, req.temperature, req.max_tokens
                    )
                else:
                    token_iter = engine.stream(
                        messages,
                        model=model,
                        temperature=req.temperature,
                        max_tokens=req.max_tokens,
                    )
            async for token in token_iter:
                chunk = ChatCompletionChunk(
                    id=chunk_id,
                    model=model,
                    choices=[
                        StreamChoice(
                            delta=DeltaMessage(content=token),
                        )
                    ],
                )
                yield f"data: {chunk.model_dump_json()}\n\n"
        except Exception as exc:
            # Surface errors as a content chunk so the frontend can
            # display them instead of silently failing.
            import logging

            logging.getLogger("openjarvis.server").error(
                "Stream error: %s",
                exc,
                exc_info=True,
            )
            error_chunk = ChatCompletionChunk(
                id=chunk_id,
                model=model,
                choices=[
                    StreamChoice(
                        delta=DeltaMessage(
                            content=f"\n\nError during generation: {exc}",
                        ),
                        finish_reason="stop",
                    )
                ],
            )
            yield f"data: {error_chunk.model_dump_json()}\n\n"
            yield "data: [DONE]\n\n"
            return

        # Send finish chunk with usage data if available
        import json as _json

        finish_data = ChatCompletionChunk(
            id=chunk_id,
            model=model,
            choices=[
                StreamChoice(
                    delta=DeltaMessage(),
                    finish_reason="stop",
                )
            ],
        )
        finish_dict = _json.loads(finish_data.model_dump_json())

        # Tag the finish chunk with the correct engine label.
        # We use the routing decision (use_cloud) directly rather than
        # unwrapping the engine chain, which can be in a broken state.
        finish_dict.setdefault("telemetry", {})
        finish_dict["telemetry"]["engine"] = "cloud" if use_cloud else "ollama"

        if complexity_info is not None:
            finish_dict["complexity"] = complexity_info.model_dump()

        yield f"data: {_json.dumps(finish_dict)}\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
    )


_NVIDIA_MODELS_CACHE: dict[str, Any] = {"ids": [], "fetched_at": 0.0}
_NVIDIA_MODELS_TTL = 600  # seconds


async def _fetch_nvidia_models(api_key: str) -> list[str]:
    """Fetch NVIDIA's available models from the OpenAI-compatible /models endpoint.

    Cached in-process for _NVIDIA_MODELS_TTL seconds. Returns prefixed IDs
    (``nvidia/<model>``) so they route correctly through cloud_router. Returns
    an empty list on failure so the caller can fall back to a hardcoded list.
    """
    now = time.time()
    if (
        _NVIDIA_MODELS_CACHE["ids"]
        and now - _NVIDIA_MODELS_CACHE["fetched_at"] < _NVIDIA_MODELS_TTL
    ):
        return list(_NVIDIA_MODELS_CACHE["ids"])
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(
                "https://integrate.api.nvidia.com/v1/models",
                headers={"Authorization": f"Bearer {api_key}"},
            )
            resp.raise_for_status()
            data = resp.json().get("data", [])
            ids = sorted({f"nvidia/{m['id']}" for m in data if m.get("id")})
            _NVIDIA_MODELS_CACHE["ids"] = ids
            _NVIDIA_MODELS_CACHE["fetched_at"] = now
            return list(ids)
    except Exception as exc:
        logger.warning("Failed to fetch NVIDIA model list: %s", exc)
        return []


def _disabled_cloud_providers(request: Request) -> set[str]:
    """``[engine] disabled_cloud_providers`` as a lowercase set."""
    cfg = getattr(request.app.state, "config", None)
    if cfg is None:
        try:
            from openjarvis.core.config import load_config

            cfg = load_config()
        except Exception:  # noqa: BLE001
            return set()
    names = getattr(getattr(cfg, "engine", None), "disabled_cloud_providers", None)
    return {str(n).strip().lower() for n in (names or []) if str(n).strip()}


@router.get("/v1/models")
async def list_models(request: Request) -> ModelListResponse:
    """List available models: local (Ollama) + cloud models for any set API keys."""
    from openjarvis.server.cloud_router import (
        _load_keys,
        is_cloud_model,
        list_local_models,
    )

    engine = request.app.state.engine
    all_ids = engine.list_models()
    local_ids = [m for m in all_ids if not is_cloud_model(m)]
    if not local_ids:
        local_ids = await list_local_models()

    # Add cloud models for each provider whose key is set
    keys = _load_keys()
    cloud_ids: list[str] = []

    if keys.get("GEMINI_API_KEY") or keys.get("GOOGLE_API_KEY"):
        cloud_ids.extend([
            "gemini-2.5-flash", "gemini-2.5-pro",
            "gemini-3-flash", "gemini-3-pro",
        ])

    if keys.get("OPENAI_API_KEY"):
        cloud_ids.extend([
            "gpt-4o",
            "gpt-4o-mini",
            "gpt-4-turbo",
            "o4-mini",
            "o3-mini",
        ])

    if keys.get("ANTHROPIC_API_KEY"):
        cloud_ids.extend([
            "claude-sonnet-4-6",
            "claude-opus-4-7",
            "claude-haiku-4-5-20251001",
        ])

    if keys.get("OPENROUTER_API_KEY"):
        cloud_ids.extend([
            "openrouter/auto",
            "openrouter/google/gemini-2.5-pro",
            "openrouter/google/gemini-2.5-flash",
            "openrouter/anthropic/claude-sonnet-4-6",
            "openrouter/meta-llama/llama-4-maverick",
            "openrouter/deepseek/deepseek-r1",
        ])

    if keys.get("NVIDIA_API_KEY"):
        nvidia_ids = await _fetch_nvidia_models(keys["NVIDIA_API_KEY"])
        if not nvidia_ids:
            nvidia_ids = [
                "nvidia/nemotron-4-340b-instruct",
                "nvidia/nemotron-4-340b-base",
                "nvidia/nemotron-4-mini",
            ]
        cloud_ids.extend(nvidia_ids)

    # Put the configured default model first so the UI selects it by default.
    default_model = getattr(request.app.state, "model", "") or "claude-sonnet-4-6"
    # (The default may also be a local-chain model such as ``claude-cli/*``.)
    priority = [m for m in cloud_ids + local_ids if m == default_model][:1]
    rest_cloud = [m for m in cloud_ids if m != default_model]
    rest_local = [m for m in local_ids if m != default_model]
    all_model_ids = priority + rest_cloud + rest_local
    disabled = _disabled_cloud_providers(request)
    if disabled:
        from openjarvis.server.cloud_router import get_provider

        all_model_ids = [m for m in all_model_ids if get_provider(m) not in disabled]
    return ModelListResponse(
        data=[ModelObject(id=mid) for mid in all_model_ids],
    )


@router.post("/v1/models/pull")
async def pull_model(request: Request):
    """Pull / download a model from the Ollama registry."""
    body = await request.json()
    model_name = body.get("model", "").strip()
    if not model_name:
        raise HTTPException(status_code=400, detail="'model' field is required")

    engine = request.app.state.engine
    engine_name = getattr(request.app.state, "engine_name", "")
    # Only Ollama supports pulling
    if engine_name != "ollama" and getattr(engine, "engine_id", "") != "ollama":
        raise HTTPException(
            status_code=501,
            detail="Model pulling is only supported with the Ollama engine",
        )

    import httpx as _httpx

    host = getattr(engine, "_host", "http://localhost:11434")
    client = _httpx.Client(base_url=host, timeout=600.0)
    try:
        resp = client.post(
            "/api/pull",
            json={"name": model_name, "stream": False},
        )
        resp.raise_for_status()
    except (_httpx.ConnectError, _httpx.TimeoutException) as exc:
        raise HTTPException(status_code=502, detail=f"Ollama unreachable: {exc}")
    except _httpx.HTTPStatusError as exc:
        raise HTTPException(
            status_code=exc.response.status_code,
            detail=f"Ollama error: {exc.response.text[:300]}",
        )
    finally:
        client.close()

    return {"status": "ok", "model": model_name}


@router.delete("/v1/models/{model_name:path}")
async def delete_model(model_name: str, request: Request):
    """Delete a model from Ollama."""
    engine = request.app.state.engine
    engine_name = getattr(request.app.state, "engine_name", "")
    if engine_name != "ollama" and getattr(engine, "engine_id", "") != "ollama":
        raise HTTPException(status_code=501, detail="Only supported with Ollama engine")

    import httpx as _httpx

    host = getattr(engine, "_host", "http://localhost:11434")
    client = _httpx.Client(base_url=host, timeout=30.0)
    try:
        resp = client.request(
            "DELETE",
            "/api/delete",
            json={"name": model_name},
        )
        resp.raise_for_status()
    except (_httpx.ConnectError, _httpx.TimeoutException) as exc:
        raise HTTPException(status_code=502, detail=f"Ollama unreachable: {exc}")
    except _httpx.HTTPStatusError as exc:
        raise HTTPException(
            status_code=exc.response.status_code,
            detail=f"Ollama error: {exc.response.text[:300]}",
        )
    finally:
        client.close()

    return {"status": "deleted", "model": model_name}


@router.post("/v1/cloud/keys")
async def save_cloud_key(request: Request):
    """Save a cloud API key to ~/.openjarvis/cloud-keys.env and hot-reload."""
    import os
    from pathlib import Path

    body = await request.json()
    env_name: str = body.get("env_name", "").strip()
    key_value: str = body.get("key_value", "").strip()

    _ALLOWED = {
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "OPENROUTER_API_KEY",
        "MINIMAX_API_KEY",
        "NVIDIA_API_KEY",
    }
    if env_name not in _ALLOWED:
        from fastapi import HTTPException
        raise HTTPException(status_code=400, detail=f"Unknown key name: {env_name!r}")

    keys_path = Path.home() / ".openjarvis" / "cloud-keys.env"
    keys_path.parent.mkdir(parents=True, exist_ok=True)

    # Parse existing entries
    existing: dict[str, str] = {}
    if keys_path.exists():
        for raw in keys_path.read_text().splitlines():
            line = raw.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                existing[k.strip()] = v.strip()

    if key_value:
        existing[env_name] = key_value
        os.environ[env_name] = key_value
    else:
        existing.pop(env_name, None)
        os.environ.pop(env_name, None)

    keys_path.write_text(
        "\n".join(f"{k}={v}" for k, v in existing.items()) + ("\n" if existing else "")
    )
    return {"status": "ok", "env_name": env_name, "set": bool(key_value)}


@router.get("/v1/cloud/keys/status")
async def cloud_keys_status():
    """Return which cloud API keys are currently set (values redacted)."""
    from openjarvis.server.cloud_router import _load_keys
    keys = _load_keys()
    return {
        "OPENAI_API_KEY": bool(keys.get("OPENAI_API_KEY")),
        "ANTHROPIC_API_KEY": bool(keys.get("ANTHROPIC_API_KEY")),
        "GEMINI_API_KEY": bool(
            keys.get("GEMINI_API_KEY") or keys.get("GOOGLE_API_KEY")
        ),
        "OPENROUTER_API_KEY": bool(keys.get("OPENROUTER_API_KEY")),
        "MINIMAX_API_KEY": bool(keys.get("MINIMAX_API_KEY")),
        "NVIDIA_API_KEY": bool(keys.get("NVIDIA_API_KEY")),
    }


@router.post("/v1/cloud/reload")
async def reload_cloud_engine(request: Request):
    """Hot-reload cloud API keys and (re-)initialize the cloud engine.

    Called by the desktop app immediately after the user saves a cloud API
    key so that cloud models become available without a full app restart.
    """
    import os
    from pathlib import Path

    # Re-read ~/.openjarvis/cloud-keys.env and update the running process env.
    keys_path = Path.home() / ".openjarvis" / "cloud-keys.env"
    if keys_path.exists():
        for raw_line in keys_path.read_text().splitlines():
            line = raw_line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ[k.strip()] = v.strip()

    # Try to build a fresh CloudEngine.
    try:
        from openjarvis.engine.cloud import CloudEngine
        from openjarvis.engine.multi import MultiEngine

        cloud = CloudEngine()
        if not cloud.health():
            return {
                "status": "no_cloud",
                "message": "No cloud models available (check API keys)",
            }
    except Exception as exc:
        return {"status": "error", "message": str(exc)}

    # Locate the innermost engine, working through InstrumentedEngine layers.
    outer = request.app.state.engine
    inner = getattr(outer, "_inner", outer)

    if isinstance(inner, MultiEngine):
        # Replace or insert the cloud entry in the existing MultiEngine.
        new_engines = [(k, e) for k, e in inner._engines if k != "cloud"]
        new_engines.append(("cloud", cloud))
        inner._engines = new_engines
        inner._refresh_map()
    else:
        # Wrap the existing engine (which may be security-wrapped) with a new
        # MultiEngine that includes the cloud engine.
        engine_name = getattr(request.app.state, "engine_name", "local")
        new_multi = MultiEngine([(engine_name, inner), ("cloud", cloud)])
        if hasattr(outer, "_inner"):
            outer._inner = new_multi
        else:
            request.app.state.engine = new_multi
        request.app.state.engine_name = "multi"

    return {"status": "ok", "message": "Cloud engine reloaded"}


@router.get("/v1/savings")
async def savings(request: Request):
    """Return savings summary compared to cloud providers.

    Only includes telemetry from the current server session so that
    counters start at zero each time a new model + agent is launched.
    """
    from openjarvis.core.config import DEFAULT_CONFIG_DIR
    from openjarvis.server.savings import compute_savings, savings_to_dict
    from openjarvis.telemetry.aggregator import TelemetryAggregator

    db_path = DEFAULT_CONFIG_DIR / "telemetry.db"
    if not db_path.exists():
        empty = compute_savings(0, 0, 0)
        return savings_to_dict(empty)

    session_start = getattr(request.app.state, "session_start", None)

    agg = TelemetryAggregator(db_path)
    try:
        summary = agg.summary(since=session_start)
        # Exclude cloud model tokens from savings — only local
        # inference counts toward cost savings.
        _cloud_prefixes = (
            "gpt-",
            "o1-",
            "o3-",
            "o4-",
            "claude-",
            "gemini-",
            "openrouter/",
        )
        local_models = [
            m
            for m in summary.per_model
            if not any(m.model_id.startswith(p) for p in _cloud_prefixes)
        ]
        result = compute_savings(
            prompt_tokens=sum(m.prompt_tokens for m in local_models),
            completion_tokens=sum(m.completion_tokens for m in local_models),
            total_calls=sum(m.call_count for m in local_models),
            session_start=session_start if session_start else 0.0,
            prompt_tokens_evaluated=sum(
                m.prompt_tokens_evaluated for m in local_models
            ),
        )
        return savings_to_dict(result)
    finally:
        agg.close()


@router.post("/v1/telemetry/reset")
async def reset_telemetry():
    """Clear all stored telemetry records.

    Useful after updating token-counting methodology — clears
    historical records that were computed under the old rules so
    that the savings dashboard and leaderboard submissions start
    fresh with corrected values.
    """
    from openjarvis.core.config import DEFAULT_CONFIG_DIR
    from openjarvis.telemetry.aggregator import TelemetryAggregator

    db_path = DEFAULT_CONFIG_DIR / "telemetry.db"
    if not db_path.exists():
        return {"status": "ok", "records_cleared": 0}

    agg = TelemetryAggregator(db_path)
    try:
        count = agg.clear()
    finally:
        agg.close()
    return {"status": "ok", "records_cleared": count}


@router.get("/v1/info")
async def server_info(request: Request):
    """Return server configuration: model, agent, engine."""
    agent = getattr(request.app.state, "agent", None)
    agent_id = getattr(agent, "agent_id", None) if agent else None
    # Fall back to configured agent name if agent didn't instantiate
    if agent_id is None:
        agent_id = getattr(request.app.state, "agent_name", None)
    return {
        "model": getattr(request.app.state, "model", ""),
        "agent": agent_id,
        "engine": getattr(request.app.state, "engine_name", ""),
    }


@router.get("/health")
async def health(request: Request):
    """Health check endpoint."""
    engine = request.app.state.engine
    healthy = engine.health()
    if not healthy:
        raise HTTPException(status_code=503, detail="Engine unhealthy")
    return {"status": "ok"}


# ---------------------------------------------------------------------------
# Channel endpoints
# ---------------------------------------------------------------------------


@router.get("/v1/channels")
async def list_channels(request: Request):
    """List available messaging channels."""
    bridge = getattr(request.app.state, "channel_bridge", None)
    if bridge is None:
        return {"channels": [], "message": "Channel bridge not configured"}
    channels = bridge.list_channels()
    return {"channels": channels, "status": bridge.status().value}


@router.post("/v1/channels/send")
async def channel_send(request: Request):
    """Send a message to a channel."""
    bridge = getattr(request.app.state, "channel_bridge", None)
    if bridge is None:
        raise HTTPException(status_code=503, detail="Channel bridge not configured")

    body = await request.json()
    channel_name = body.get("channel", "")
    content = body.get("content", "")
    conversation_id = body.get("conversation_id", "")

    if not channel_name or not content:
        raise HTTPException(
            status_code=400,
            detail="'channel' and 'content' are required",
        )

    ok = bridge.send(channel_name, content, conversation_id=conversation_id)
    if not ok:
        raise HTTPException(status_code=502, detail="Failed to send message")
    return {"status": "sent", "channel": channel_name}


@router.get("/v1/channels/status")
async def channel_status(request: Request):
    """Return channel bridge connection status."""
    bridge = getattr(request.app.state, "channel_bridge", None)
    if bridge is None:
        return {"status": "not_configured"}
    return {"status": bridge.status().value}


# ---------------------------------------------------------------------------
# Security scan endpoint
# ---------------------------------------------------------------------------


@router.get("/v1/security/scan")
async def security_scan():
    """Run a read-only security environment audit and return findings."""
    from openjarvis.cli.scan_cmd import PrivacyScanner

    scanner = PrivacyScanner()
    results = scanner.run_all()
    return {
        "has_warnings": any(r.status == "warn" for r in results),
        "has_failures": any(r.status == "fail" for r in results),
        "findings": [
            {
                "name": r.name,
                "status": r.status,
                "message": r.message,
                "platform": r.platform,
            }
            for r in results
        ],
    }


__all__ = ["router"]
